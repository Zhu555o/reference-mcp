import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { toString as mdastToString } from 'mdast-util-to-string';
import { gfm } from 'micromark-extension-gfm';
import type { Content, Heading, Link, Root } from 'mdast';
import type { CardType, CatalogEntry, DocSourceType, ParsedCard, ParsedDoc } from '../types.js';
import {
  cleanMarkdownBody,
  splitByCodeFences,
  stripBadges,
  stripIgnoredRegions,
} from './cleaner.js';
import { extractDynamicAliases, normalizeTag, stripTitleNoise } from './readmeCatalog.js';

/** Soft ceiling for oversized card splitting (in approximate tokens). */
export const MAX_CARD_TOKENS = 800;

const GFM_EXTENSIONS = [gfm()];
const GFM_MDAST_EXTENSIONS = [gfmFromMarkdown()];

const INTERNAL_MD_LINK_RE = /^(?:\.\/)?([^/#?]+?)\.md(?:#.*)?$/i;
const SHORTCUT_KEYWORD_RE = /快捷键|\bshortcuts?\b/i;
const KEY_COMBO_RE = /`(?:Ctrl|Cmd|Command|Alt|Option|Shift|Enter|Esc|Tab|Space|F[1-9]|F1[0-2]|⌘|⌥|⌃|⇧)`/i;

function isCjkCode(code: number): boolean {
  return (
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x3040 && code <= 0x30ff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff)
  );
}

function isAsciiWordCode(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) || // 0-9
    (code >= 0x41 && code <= 0x5a) || // A-Z
    (code >= 0x61 && code <= 0x7a)    // a-z
  );
}

/**
 * Conservative approximate token estimator:
 * `Math.ceil(cjk * 1.5 + asciiNonWs / 3.8 + wsPunct * 0.25)`.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;

  let cjk = 0;
  let asciiNonWs = 0;
  let wsPunct = 0;

  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      if (isAsciiWordCode(code)) {
        asciiNonWs++;
      } else {
        wsPunct++;
      }
    } else if (isCjkCode(code)) {
      cjk++;
    } else if (code >= 0x3000 && code <= 0x303f) {
      wsPunct++;
    } else {
      asciiNonWs++;
    }
  }

  return Math.ceil(cjk * 1.5 + asciiNonWs / 3.8 + wsPunct * 0.25);
}

interface FrontmatterData {
  title?: string;
  categories: string[];
  tags: string[];
  intro?: string;
  aliases: string[];
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parseInlineYamlList(raw: string): string[] {
  const inner = raw.trim().slice(1, -1).trim();
  if (!inner) return [];
  return inner
    .split(',')
    .map((item) => unquoteYamlScalar(item))
    .filter((item) => item.length > 0);
}

function extractFrontmatter(normalizedMarkdown: string): {
  frontmatter: FrontmatterData | null;
  body: string;
  lineOffset: number;
} {
  if (!/^---[ \t]*\n/.test(normalizedMarkdown)) {
    return { frontmatter: null, body: normalizedMarkdown, lineOffset: 0 };
  }

  const lines = normalizedMarkdown.split('\n');
  let closeLine = -1;
  for (let i = 1; i < lines.length; i++) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[i] ?? '')) {
      closeLine = i;
      break;
    }
  }

  if (closeLine === -1) {
    return { frontmatter: null, body: normalizedMarkdown, lineOffset: 0 };
  }

  const fmLines = lines.slice(1, closeLine);
  // Sanity check: must contain at least one `key:` YAML field so we never misparse `<hr>`
  if (!fmLines.some((l) => /^[a-zA-Z_][a-zA-Z0-9_-]*\s*:/.test(l))) {
    return { frontmatter: null, body: normalizedMarkdown, lineOffset: 0 };
  }

  const data: FrontmatterData = {
    categories: [],
    tags: [],
    aliases: [],
  };

  let currentKey = '';
  let blockScalarMode: '' | '|' | '>' = '';
  let blockScalarLines: string[] = [];

  const flushBlockScalar = (): void => {
    if (!blockScalarMode || !currentKey) return;
    const joined =
      blockScalarMode === '|'
        ? blockScalarLines.join('\n').trim()
        : blockScalarLines.join(' ').replace(/\s+/g, ' ').trim();
    if ((currentKey === 'intro' || currentKey === 'description') && joined) {
      if (!data.intro || currentKey === 'intro') data.intro = joined;
    } else if (currentKey === 'title' && joined) {
      data.title = joined;
    }
    blockScalarMode = '';
    blockScalarLines = [];
  };

  const assignListValue = (key: string, val: string): void => {
    if (!val) return;
    if (key === 'categories' || key === 'category') {
      if (!data.categories.includes(val)) data.categories.push(val);
    } else if (key === 'tags' || key === 'tag') {
      const normalized = normalizeTag(val);
      if (normalized && !data.tags.includes(normalized)) data.tags.push(normalized);
    } else if (key === 'aliases' || key === 'alias') {
      const lower = val.toLowerCase();
      if (!data.aliases.includes(lower)) data.aliases.push(lower);
    }
  };

  for (const rawLine of fmLines) {
    if (blockScalarMode) {
      if (/^[ \t]+/.test(rawLine) || rawLine.trim() === '') {
        blockScalarLines.push(rawLine.trim());
        continue;
      }
      flushBlockScalar();
    }

    const listItemMatch = /^[ \t]*-\s+(.+)$/.exec(rawLine);
    if (listItemMatch && currentKey) {
      assignListValue(currentKey, unquoteYamlScalar(listItemMatch[1] ?? ''));
      continue;
    }

    const kvMatch = /^([a-zA-Z_][a-zA-Z0-9_-]*)\s*:\s*(.*)$/.exec(rawLine);
    if (!kvMatch) continue;

    const key = (kvMatch[1] ?? '').toLowerCase();
    const rawVal = (kvMatch[2] ?? '').trim();
    currentKey = key;

    if (rawVal === '|' || rawVal === '|-' || rawVal === '>' || rawVal === '>-') {
      blockScalarMode = rawVal.startsWith('|') ? '|' : '>';
      blockScalarLines = [];
      continue;
    }

    if (!rawVal) continue;

    if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
      for (const item of parseInlineYamlList(rawVal)) {
        assignListValue(key, item);
      }
      continue;
    }

    const scalar = unquoteYamlScalar(rawVal);
    if (key === 'title') {
      data.title = scalar;
    } else if (key === 'intro' || key === 'description') {
      if (!data.intro || key === 'intro') data.intro = scalar;
    } else if (key === 'categories' || key === 'category' || key === 'tags' || key === 'tag' || key === 'aliases' || key === 'alias') {
      for (const part of scalar.split(/[,，]+/)) {
        assignListValue(key, part.trim());
      }
    }
  }

  flushBlockScalar();

  return {
    frontmatter: data,
    body: lines.slice(closeLine + 1).join('\n'),
    lineOffset: closeLine + 1,
  };
}

function parseMdast(markdown: string): Root {
  return fromMarkdown(markdown, {
    extensions: GFM_EXTENSIONS,
    mdastExtensions: GFM_MDAST_EXTENSIONS,
  });
}

function cleanHeadingText(heading: Heading): { text: string; isShortcuts: boolean } {
  const raw = mdastToString(heading);
  const { cleaned, isShortcuts } = cleanMarkdownBody(raw);
  return {
    text: cleaned.replace(/\s+/g, ' ').trim(),
    isShortcuts,
  };
}

function extractInternalLinks(tree: Root, selfSlug: string): string[] {
  const seen = new Set<string>();
  const links: string[] = [];

  const visit = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    const typed = node as { type?: string; url?: string; children?: unknown[] };
    if (typed.type === 'code' || typed.type === 'inlineCode') return;

    if (typed.type === 'link' && typeof typed.url === 'string') {
      const link = typed as Link;
      const url = link.url.trim();
      if (!/^(?:https?:|mailto:|tel:|#|\.\.\/)/i.test(url)) {
        const match = INTERNAL_MD_LINK_RE.exec(url);
        if (match?.[1]) {
          const target = match[1].trim();
          if (target && target !== selfSlug && !seen.has(target)) {
            seen.add(target);
            links.push(target);
          }
        }
      }
    }

    if (Array.isArray(typed.children)) {
      for (const child of typed.children) {
        visit(child);
      }
    }
  };

  visit(tree);
  return links;
}

interface ExtractedCardText {
  proseText: string;
  codeText: string;
  codeBlockChars: number;
  tableChars: number;
  otherChars: number;
  hasTable: boolean;
}

function analyzeCardBody(bodyMd: string): ExtractedCardText {
  const tree = parseMdast(bodyMd);
  const proseParts: string[] = [];
  const codeParts: string[] = [];
  let codeBlockChars = 0;
  let tableChars = 0;
  let otherChars = 0;
  let hasTable = false;

  const collectInlineCode = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    const typed = node as { type?: string; value?: string; children?: unknown[] };
    if (typed.type === 'inlineCode' && typeof typed.value === 'string') {
      const val = typed.value.trim();
      if (val) codeParts.push(val);
      return;
    }
    if (typed.type === 'code') return;
    if (Array.isArray(typed.children)) {
      for (const child of typed.children) collectInlineCode(child);
    }
  };

  const collectProseWithoutCodeFences = (node: unknown): string => {
    if (!node || typeof node !== 'object') return '';
    const typed = node as { type?: string; value?: string; children?: unknown[] };
    if (typed.type === 'code') return '';
    if (typed.type === 'text' || typed.type === 'inlineCode') {
      return typeof typed.value === 'string' ? typed.value : '';
    }
    if (Array.isArray(typed.children)) {
      const isRowOrBlock =
        typed.type === 'tableRow' ||
        typed.type === 'paragraph' ||
        typed.type === 'heading' ||
        typed.type === 'listItem' ||
        typed.type === 'blockquote';
      const sep = typed.type === 'tableRow' ? ' ' : isRowOrBlock ? '' : '\n';
      return typed.children.map(collectProseWithoutCodeFences).filter(Boolean).join(sep);
    }
    return '';
  };

  const visitTop = (node: Content): void => {
    if (node.type === 'code') {
      const val = node.value.trim();
      if (val) {
        codeParts.push(val);
        codeBlockChars += val.length;
      }
      return;
    }

    if (node.type === 'table') {
      hasTable = true;
      collectInlineCode(node);
      const tableText = collectProseWithoutCodeFences(node).trim();
      if (tableText) {
        proseParts.push(tableText);
        tableChars += tableText.length;
      }
      return;
    }

    // Recurse into blockquotes / lists so nested fenced code blocks are separated cleanly
    if (node.type === 'list' || node.type === 'blockquote') {
      const nestedVisit = (child: unknown): void => {
        if (!child || typeof child !== 'object') return;
        const typed = child as { type?: string; value?: string; children?: unknown[] };
        if (typed.type === 'code') {
          const val = (typed.value ?? '').trim();
          if (val) {
            codeParts.push(val);
            codeBlockChars += val.length;
          }
          return;
        }
        if (typed.type === 'table') {
          hasTable = true;
          collectInlineCode(typed);
          const tableText = collectProseWithoutCodeFences(typed).trim();
          if (tableText) {
            proseParts.push(tableText);
            tableChars += tableText.length;
          }
          return;
        }
        if (
          typed.type === 'paragraph' ||
          typed.type === 'heading'
        ) {
          collectInlineCode(typed);
          const text = collectProseWithoutCodeFences(typed).trim();
          if (text) {
            proseParts.push(text);
            otherChars += text.length;
          }
          return;
        }
        if (Array.isArray(typed.children)) {
          for (const grandChild of typed.children) nestedVisit(grandChild);
        }
      };
      nestedVisit(node);
      return;
    }

    collectInlineCode(node);
    const text = collectProseWithoutCodeFences(node).trim();
    if (text) {
      proseParts.push(text);
      otherChars += text.length;
    }
  };

  for (const child of tree.children) {
    visitTop(child);
  }

  return {
    proseText: proseParts.join('\n').replace(/\n{3,}/g, '\n\n').trim(),
    codeText: codeParts.join('\n').replace(/\n{3,}/g, '\n\n').trim(),
    codeBlockChars,
    tableChars,
    otherChars,
    hasTable,
  };
}

function detectCardType(params: {
  isShortcutsHint: boolean;
  rawKbdCount: number;
  isShortcutDoc: boolean;
  sectionH2: string;
  cardH3: string;
  bodyMd: string;
  analysis: ExtractedCardText;
}): CardType {
  const { isShortcutsHint, rawKbdCount, isShortcutDoc, sectionH2, cardH3, bodyMd, analysis } =
    params;

  if (isShortcutsHint) return 'shortcuts';
  if (rawKbdCount >= 2 || (rawKbdCount >= 1 && analysis.hasTable)) return 'shortcuts';

  const headingIndicatesShortcut =
    SHORTCUT_KEYWORD_RE.test(sectionH2) || SHORTCUT_KEYWORD_RE.test(cardH3);
  if (
    (isShortcutDoc || headingIndicatesShortcut) &&
    (analysis.hasTable || rawKbdCount > 0 || KEY_COMBO_RE.test(bodyMd))
  ) {
    return 'shortcuts';
  }

  if (
    analysis.codeBlockChars > 0 &&
    analysis.codeBlockChars >= analysis.tableChars &&
    analysis.codeBlockChars >= analysis.otherChars * 0.4
  ) {
    return 'code';
  }

  if (analysis.tableChars > 0 && analysis.tableChars >= analysis.otherChars * 0.4) {
    return 'table';
  }

  return 'text';
}

interface TextPart {
  body: string;
  relLineStart: number; // 0-based line offset within cleaned body
  relLineEnd: number;   // 0-based inclusive line offset within cleaned body
}

function isGfmSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return false;
  if (!/^\|?[\s:|-]+\|?$/.test(trimmed)) return false;
  const cells = trimmed
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
  return cells.length >= 2 && cells.every((c) => /^:?-+:?$/.test(c));
}

function isTableRowLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.length > 0 && trimmed.includes('|');
}

interface AtomicBlock {
  kind: 'fence' | 'table' | 'other';
  lines: string[];
  startOffset: number;
  endOffset: number;
}

function segmentIntoAtomicBlocks(body: string, baseOffset: number): AtomicBlock[] {
  const segments = splitByCodeFences(body);
  const blocks: AtomicBlock[] = [];
  let cursor = baseOffset;

  for (const seg of segments) {
    const segLines = seg.content.split('\n');
    if (seg.type === 'fence') {
      blocks.push({
        kind: 'fence',
        lines: segLines,
        startOffset: cursor,
        endOffset: cursor + segLines.length - 1,
      });
      cursor += segLines.length;
      continue;
    }

    let i = 0;
    while (i < segLines.length) {
      // Skip blank lines between blocks
      if ((segLines[i] ?? '').trim() === '') {
        i++;
        cursor++;
        continue;
      }

      // Detect GFM table block: header line + separator line + contiguous pipe rows
      if (
        i + 1 < segLines.length &&
        isTableRowLine(segLines[i] ?? '') &&
        isGfmSeparatorLine(segLines[i + 1] ?? '')
      ) {
        const tableStart = cursor;
        const tableLines: string[] = [segLines[i]!, segLines[i + 1]!];
        i += 2;
        cursor += 2;
        while (i < segLines.length && isTableRowLine(segLines[i] ?? '')) {
          tableLines.push(segLines[i]!);
          i++;
          cursor++;
        }
        blocks.push({
          kind: 'table',
          lines: tableLines,
          startOffset: tableStart,
          endOffset: cursor - 1,
        });
        continue;
      }

      // Accumulate prose/list/heading block until blank line or table start
      const blockStart = cursor;
      const otherLines: string[] = [];
      while (i < segLines.length) {
        const currentLine = segLines[i] ?? '';
        if (currentLine.trim() === '') break;
        if (
          otherLines.length > 0 &&
          i + 1 < segLines.length &&
          isTableRowLine(currentLine) &&
          isGfmSeparatorLine(segLines[i + 1] ?? '')
        ) {
          break;
        }
        otherLines.push(currentLine);
        i++;
        cursor++;
      }

      if (otherLines.length > 0) {
        blocks.push({
          kind: 'other',
          lines: otherLines,
          startOffset: blockStart,
          endOffset: cursor - 1,
        });
      }
    }
  }

  return blocks;
}

function splitTableBlockByRows(block: AtomicBlock, maxTokens: number): TextPart[] {
  const headerLine = block.lines[0] ?? '';
  const sepLine = block.lines[1] ?? '';
  const dataRows = block.lines.slice(2);

  if (dataRows.length === 0) {
    return [
      {
        body: block.lines.join('\n'),
        relLineStart: block.startOffset,
        relLineEnd: block.endOffset,
      },
    ];
  }

  const headerPrefix = `${headerLine}\n${sepLine}`;
  const headerTokens = estimateTokens(headerPrefix);
  const parts: TextPart[] = [];

  let currentRows: string[] = [];
  let currentTokens = headerTokens;
  let partStart = block.startOffset;

  for (let i = 0; i < dataRows.length; i++) {
    const row = dataRows[i]!;
    const rowTokens = estimateTokens(row) + 1;

    if (currentRows.length > 0 && currentTokens + rowTokens > maxTokens) {
      parts.push({
        body: `${headerPrefix}\n${currentRows.join('\n')}`,
        relLineStart: partStart,
        relLineEnd: block.startOffset + 2 + i - 1,
      });
      currentRows = [row];
      currentTokens = headerTokens + rowTokens;
      partStart = block.startOffset + 2 + i;
    } else {
      currentRows.push(row);
      currentTokens += rowTokens;
    }
  }

  if (currentRows.length > 0) {
    parts.push({
      body: `${headerPrefix}\n${currentRows.join('\n')}`,
      relLineStart: partStart,
      relLineEnd: block.endOffset,
    });
  }

  return parts;
}

function splitPlainBlockByLines(block: AtomicBlock, maxTokens: number): TextPart[] {
  const parts: TextPart[] = [];
  let currentLines: string[] = [];
  let currentTokens = 0;
  let partStart = block.startOffset;

  for (let i = 0; i < block.lines.length; i++) {
    const line = block.lines[i]!;
    const lineTokens = estimateTokens(line) + 1;
    if (currentLines.length > 0 && currentTokens + lineTokens > maxTokens) {
      parts.push({
        body: currentLines.join('\n'),
        relLineStart: partStart,
        relLineEnd: block.startOffset + i - 1,
      });
      currentLines = [line];
      currentTokens = lineTokens;
      partStart = block.startOffset + i;
    } else {
      currentLines.push(line);
      currentTokens += lineTokens;
    }
  }

  if (currentLines.length > 0) {
    parts.push({
      body: currentLines.join('\n'),
      relLineStart: partStart,
      relLineEnd: block.endOffset,
    });
  }

  return parts;
}

function splitChunkByAtomicBlocks(chunk: TextPart, maxTokens: number): TextPart[] {
  if (estimateTokens(chunk.body) <= maxTokens) {
    return [chunk];
  }

  const blocks = segmentIntoAtomicBlocks(chunk.body, chunk.relLineStart);
  if (blocks.length === 0) return [chunk];

  const expandedParts: TextPart[] = [];
  for (const block of blocks) {
    const blockText = block.lines.join('\n');
    const blockTokens = estimateTokens(blockText);

    if (blockTokens <= maxTokens || block.kind === 'fence') {
      // Never split inside a fenced code block!
      expandedParts.push({
        body: blockText,
        relLineStart: block.startOffset,
        relLineEnd: block.endOffset,
      });
    } else if (block.kind === 'table') {
      expandedParts.push(...splitTableBlockByRows(block, maxTokens));
    } else {
      expandedParts.push(...splitPlainBlockByLines(block, maxTokens));
    }
  }

  // Greedily pack adjacent small parts together up to maxTokens
  const packed: TextPart[] = [];
  let current: TextPart | null = null;
  let currentTokens = 0;

  for (const part of expandedParts) {
    const partTokens = estimateTokens(part.body);
    if (!current) {
      current = { ...part };
      currentTokens = partTokens;
      continue;
    }

    if (currentTokens + partTokens + 2 <= maxTokens) {
      current.body = `${current.body}\n\n${part.body}`;
      current.relLineEnd = part.relLineEnd;
      currentTokens += partTokens + 2;
    } else {
      packed.push(current);
      current = { ...part };
      currentTokens = partTokens;
    }
  }

  if (current) packed.push(current);
  return packed.length > 0 ? packed : [chunk];
}

function splitOversizedBody(bodyMd: string, maxTokens: number): TextPart[] {
  const totalLines = bodyMd.split('\n').length;
  const fullPart: TextPart = {
    body: bodyMd,
    relLineStart: 0,
    relLineEnd: Math.max(0, totalLines - 1),
  };

  if (estimateTokens(bodyMd) <= maxTokens) {
    return [fullPart];
  }

  // Step 1: Split at H4 boundaries outside fenced code blocks
  const segments = splitByCodeFences(bodyMd);
  const h4Chunks: TextPart[] = [];
  let currentLines: string[] = [];
  let chunkStart = 0;
  let cursor = 0;

  const flushH4Chunk = (endOffset: number): void => {
    const text = currentLines.join('\n').trim();
    if (text) {
      h4Chunks.push({
        body: text,
        relLineStart: chunkStart,
        relLineEnd: Math.max(chunkStart, endOffset),
      });
    }
    currentLines = [];
  };

  for (const seg of segments) {
    const segLines = seg.content.split('\n');
    if (seg.type === 'fence') {
      currentLines.push(...segLines);
      cursor += segLines.length;
      continue;
    }

    for (const line of segLines) {
      if (/^ {0,3}####\s+/.test(line) && currentLines.some((l) => l.trim().length > 0)) {
        flushH4Chunk(cursor - 1);
        chunkStart = cursor;
      }
      currentLines.push(line);
      cursor++;
    }
  }
  flushH4Chunk(cursor - 1);

  // Step 2: Greedily group small H4 chunks, and split any oversized H4 chunk by atomic blocks / table rows
  const finalParts: TextPart[] = [];
  let pending: TextPart | null = null;
  let pendingTokens = 0;

  const flushPending = (): void => {
    if (pending) {
      finalParts.push(pending);
      pending = null;
      pendingTokens = 0;
    }
  };

  for (const chunk of h4Chunks) {
    const chunkTokens = estimateTokens(chunk.body);
    if (chunkTokens > maxTokens) {
      flushPending();
      finalParts.push(...splitChunkByAtomicBlocks(chunk, maxTokens));
      continue;
    }

    if (!pending) {
      pending = { ...chunk };
      pendingTokens = chunkTokens;
    } else if (pendingTokens + chunkTokens + 2 <= maxTokens) {
      pending.body = `${pending.body}\n\n${chunk.body}`;
      pending.relLineEnd = chunk.relLineEnd;
      pendingTokens += chunkTokens + 2;
    } else {
      flushPending();
      pending = { ...chunk };
      pendingTokens = chunkTokens;
    }
  }
  flushPending();

  return finalParts.length > 0 ? finalParts : [fullPart];
}

interface RawCardSlice {
  sectionIdx: number;
  cardIdx: number;
  sectionH2: string;
  cardH3: string;
  rawBody: string;
  lineStart: number; // 1-based inclusive in original doc
  lineEnd: number;   // 1-based inclusive in original doc
  sectionShortcuts: boolean;
  headingShortcuts: boolean;
}

function sliceLines(lines: string[], startLine1: number, endLine1: number): string {
  if (startLine1 > endLine1) return '';
  const start = Math.max(0, startLine1 - 1);
  const end = Math.min(lines.length, endLine1);
  return lines.slice(start, end).join('\n');
}

/**
 * Parses a cheatsheet Markdown document into a structured `ParsedDoc` with
 * fence-safe AST parsing, optional YAML frontmatter fallback, H2->H3 card
 * hierarchy, and oversized card splitting (H4 + table-row with repeated header).
 */
export function parseMarkdownDoc(
  slug: string,
  rawMarkdown: string,
  catalogEntry?: CatalogEntry,
): ParsedDoc {
  const warnings: string[] = [];
  const normalized = rawMarkdown.replace(/\r\n?/g, '\n');

  // Optional YAML frontmatter adapter (Fechin/reference & custom cheatsheets)
  const { frontmatter, body: bodyWithoutFm, lineOffset } = extractFrontmatter(normalized);

  // Strip ignored spans & interactive script widgets while keeping line numbers aligned
  const sanitized = stripIgnoredRegions(bodyWithoutFm, true);
  const sanitizedLines = sanitized.split('\n');
  const tree = parseMdast(sanitized);

  const sourceType: DocSourceType = catalogEntry
    ? 'readme-catalog'
    : frontmatter
      ? 'frontmatter'
      : 'fallback';

  // Extract internal relative `./other.md` links across the whole doc
  const links = extractInternalLinks(tree, slug);

  // Walk top-level AST children to split into H1, intro, H2 sections, and H3 cards
  const children = tree.children;
  let rawH1 = '';
  let h1NodeIdx = -1;

  for (let i = 0; i < children.length; i++) {
    const node = children[i]!;
    if (node.type === 'heading' && node.depth === 1) {
      rawH1 = cleanHeadingText(node).text;
      h1NodeIdx = i;
      break;
    }
  }

  if (!rawH1 && !frontmatter?.title && !catalogEntry?.displayTitle) {
    warnings.push(`Document "${slug}" is missing an H1 heading.`);
  }

  // Locate first H2 or H3 boundary after H1
  let firstSectionIdx = children.length;
  let firstH3BeforeH2Idx = -1;
  for (let i = h1NodeIdx + 1; i < children.length; i++) {
    const node = children[i]!;
    if (node.type === 'heading' && node.depth === 2) {
      firstSectionIdx = i;
      break;
    }
    if (node.type === 'heading' && node.depth === 3 && firstH3BeforeH2Idx === -1) {
      firstH3BeforeH2Idx = i;
    }
  }

  const introEndNodeIdx = firstH3BeforeH2Idx !== -1 ? firstH3BeforeH2Idx : firstSectionIdx;
  const introStartNodeIdx = h1NodeIdx + 1;

  // Build intro from nodes between H1 and first H2/H3
  let intro = '';
  if (introStartNodeIdx < introEndNodeIdx) {
    const introNodes = children.slice(introStartNodeIdx, introEndNodeIdx);
    const hasOnlyIntroContent = introNodes.length > 0;
    if (hasOnlyIntroContent) {
      const startL = introNodes[0]!.position?.start.line ?? 1;
      const endL = introNodes[introNodes.length - 1]!.position?.end.line ?? startL;
      const rawIntro = sliceLines(sanitizedLines, startL, endL);
      const { cleaned: cleanedIntro } = cleanMarkdownBody(rawIntro);
      intro = stripBadges(cleanedIntro);
    }
  }

  if (!intro && frontmatter?.intro) {
    intro = stripBadges(cleanMarkdownBody(frontmatter.intro).cleaned);
  }

  // Collect raw card slices
  const rawSlices: RawCardSlice[] = [];
  let sectionIdx = -1;
  let currentSectionH2 = '';
  let currentSectionShortcuts = false;
  let cardIdxCounter = 0;

  let activeCardH3 = '';
  let activeCardStartLine = 0;
  let activeCardEndLine = 0;
  let activeCardHeadingShortcuts = false;
  let activeCardHasNodes = false;
  let isIntroCardInSection = false;

  const flushActiveCard = (): void => {
    if (!activeCardHasNodes) return;
    const rawBody = sliceLines(sanitizedLines, activeCardStartLine, activeCardEndLine);
    rawSlices.push({
      sectionIdx: Math.max(0, sectionIdx),
      cardIdx: isIntroCardInSection ? 0 : cardIdxCounter++,
      sectionH2: currentSectionH2,
      cardH3: activeCardH3,
      rawBody,
      lineStart: activeCardStartLine + lineOffset,
      lineEnd: activeCardEndLine + lineOffset,
      sectionShortcuts: currentSectionShortcuts,
      headingShortcuts: activeCardHeadingShortcuts,
    });
    activeCardHasNodes = false;
  };

  // Start iterating from firstH3BeforeH2Idx (if H3 appeared before H2) or firstSectionIdx
  const bodyStartIdx = firstH3BeforeH2Idx !== -1 ? firstH3BeforeH2Idx : firstSectionIdx;
  if (firstH3BeforeH2Idx !== -1) {
    sectionIdx = 0;
    currentSectionH2 = '';
    currentSectionShortcuts = false;
    cardIdxCounter = 0;
  }

  for (let i = bodyStartIdx; i < children.length; i++) {
    const node = children[i]!;
    const nodeStartLine = node.position?.start.line ?? 1;
    const nodeEndLine = node.position?.end.line ?? nodeStartLine;

    if (node.type === 'heading' && node.depth === 2) {
      flushActiveCard();
      sectionIdx++;
      const headingInfo = cleanHeadingText(node);
      currentSectionH2 = headingInfo.text;
      currentSectionShortcuts = headingInfo.isShortcuts;
      cardIdxCounter = 0;
      activeCardH3 = '';
      activeCardHeadingShortcuts = false;
      isIntroCardInSection = true;
      continue;
    }

    if (node.type === 'heading' && node.depth === 3) {
      // Flush any H2 intro prose before first H3
      if (activeCardHasNodes && isIntroCardInSection) {
        const rawIntroBody = sliceLines(sanitizedLines, activeCardStartLine, activeCardEndLine);
        const { cleaned: checkCleaned, isShortcuts: introShortcuts } = cleanMarkdownBody(rawIntroBody);
        if (introShortcuts) currentSectionShortcuts = true;
        if (checkCleaned.length > 0) {
          flushActiveCard();
          cardIdxCounter = 1; // Intro card took index 0; first H3 starts at 1
        } else {
          activeCardHasNodes = false;
          cardIdxCounter = 0;
        }
      } else {
        flushActiveCard();
      }

      if (sectionIdx < 0) sectionIdx = 0;
      const headingInfo = cleanHeadingText(node);
      activeCardH3 = headingInfo.text;
      activeCardHeadingShortcuts = headingInfo.isShortcuts;
      isIntroCardInSection = false;
      activeCardStartLine = nodeEndLine + 1;
      activeCardEndLine = nodeEndLine;
      activeCardHasNodes = false;
      continue;
    }

    if (!activeCardHasNodes) {
      activeCardStartLine = nodeStartLine;
      activeCardEndLine = nodeEndLine;
      activeCardHasNodes = true;
    } else {
      activeCardEndLine = nodeEndLine;
    }
  }
  flushActiveCard();

  // Fallback: document has no H2 and no H3 sections at all -> emit single card from body
  if (rawSlices.length === 0 && intro.length > 0) {
    const startL = children[introStartNodeIdx]?.position?.start.line ?? 1;
    const endL = children[children.length - 1]?.position?.end.line ?? sanitizedLines.length;
    rawSlices.push({
      sectionIdx: 0,
      cardIdx: 0,
      sectionH2: '',
      cardH3: '',
      rawBody: sliceLines(sanitizedLines, startL, endL),
      lineStart: startL + lineOffset,
      lineEnd: endL + lineOffset,
      sectionShortcuts: false,
      headingShortcuts: false,
    });
  }

  // Resolve document-level metadata
  const title = rawH1 || frontmatter?.title || catalogEntry?.displayTitle || slug;
  const displayTitle =
    catalogEntry?.displayTitle || frontmatter?.title || stripTitleNoise(rawH1) || slug;
  const categories =
    catalogEntry && catalogEntry.categories.length > 0
      ? [...catalogEntry.categories]
      : frontmatter && frontmatter.categories.length > 0
        ? [...frontmatter.categories]
        : [];
  const category = catalogEntry?.primaryCategory || categories[0] || '其它';
  const tags = Array.from(
    new Set([
      ...(catalogEntry?.tags ?? []),
      ...(frontmatter?.tags ?? []),
    ].map(normalizeTag).filter(Boolean)),
  );
  const isWip = catalogEntry?.isWip ?? false;

  const isShortcutDoc =
    categories.some((c) => SHORTCUT_KEYWORD_RE.test(c)) ||
    SHORTCUT_KEYWORD_RE.test(category) ||
    SHORTCUT_KEYWORD_RE.test(title);

  // Convert raw slices into cleaned, split ParsedCards
  const cards: ParsedCard[] = [];

  for (const slice of rawSlices) {
    const rawKbdCount = (slice.rawBody.match(/<kbd\b/gi) ?? []).length;
    const { cleaned: bodyMd, isShortcuts: bodyShortcuts } = cleanMarkdownBody(slice.rawBody);

    if (!bodyMd) continue;

    const isShortcutsHint =
      slice.sectionShortcuts || slice.headingShortcuts || bodyShortcuts;

    const parts = splitOversizedBody(bodyMd, MAX_CARD_TOKENS);
    const cleanedTotalLines = Math.max(1, bodyMd.split('\n').length);
    const rawSpanLines = Math.max(1, slice.lineEnd - slice.lineStart + 1);

    for (let partIdx = 0; partIdx < parts.length; partIdx++) {
      const part = parts[partIdx]!;
      const partBody = part.body.trim();
      if (!partBody) continue;

      const analysis = analyzeCardBody(partBody);
      const cardType = detectCardType({
        isShortcutsHint,
        rawKbdCount,
        isShortcutDoc,
        sectionH2: slice.sectionH2,
        cardH3: slice.cardH3,
        bodyMd: partBody,
        analysis,
      });

      const approxTokens = estimateTokens(partBody);

      // Map part offsets back to source lines (exact when unsplit, proportional when split)
      let lineStart = slice.lineStart;
      let lineEnd = slice.lineEnd;
      if (parts.length > 1) {
        const startRatio = part.relLineStart / cleanedTotalLines;
        const endRatio = (part.relLineEnd + 1) / cleanedTotalLines;
        lineStart = slice.lineStart + Math.floor(startRatio * rawSpanLines);
        lineEnd = Math.max(
          lineStart,
          Math.min(slice.lineEnd, slice.lineStart + Math.ceil(endRatio * rawSpanLines) - 1),
        );
      }

      cards.push({
        cardId: `${slug}#s${slice.sectionIdx}c${slice.cardIdx}p${partIdx}`,
        docId: slug,
        sectionIdx: slice.sectionIdx,
        cardIdx: slice.cardIdx,
        partIdx,
        sectionH2: slice.sectionH2,
        cardH3: slice.cardH3,
        cardType,
        bodyMd: partBody,
        proseText: analysis.proseText,
        codeText: analysis.codeText,
        approxTokens,
        lineStart,
        lineEnd,
      });
    }
  }

  if (cards.length === 0) {
    warnings.push(`Document "${slug}" produced 0 cards.`);
  }

  // Merge aliases from catalog, frontmatter, displayTitle, and H1 title
  const aliasSet = new Set<string>([
    ...(catalogEntry?.aliases ?? []),
    ...(frontmatter?.aliases ?? []),
    ...extractDynamicAliases(displayTitle, slug, tags),
    ...(title !== displayTitle ? extractDynamicAliases(title, slug, tags) : []),
  ]);

  const totalTokens =
    estimateTokens(intro) + cards.reduce((sum, card) => sum + card.approxTokens, 0);
  const hasShortcuts = isShortcutDoc || cards.some((card) => card.cardType === 'shortcuts');

  return {
    id: slug,
    title,
    displayTitle,
    category,
    categories,
    tags,
    isWip,
    intro,
    cards,
    links,
    totalTokens,
    hasShortcuts,
    sourceType,
    warnings,
    aliases: Array.from(aliasSet),
  };
}
