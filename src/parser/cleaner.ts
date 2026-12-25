const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const REHYPE_COMMENT_RE = /<!--\s*rehype:([\s\S]*?)-->/gi;
const MARKDOWNLINT_COMMENT_RE = /<!--\s*markdownlint-(?:disable|enable)[\s\S]*?-->/gi;
const FECHIN_ATTR_RE = /\{\.[a-zA-Z0-9_-]+(?:\s+\.[a-zA-Z0-9_-]+)*\}/g;
const ALLOWLISTED_UNWRAP_RE = /<\/?(?:pur|yel|red|kbd|sub|sup)(?:\s+[^>]*)?>/gi;
const BR_TAG_RE = /<br\s*\/?>/gi;
const HTML_TABLE_RE = /<table\b[^>]*>[\s\S]*?<\/table>/gi;

const BADGE_LINK_RE =
  /\[!\[[^\]]*\]\(https?:\/\/(?:img\.shields\.io|badgen\.net|github\.com\/[^)\s]+\/badge\.svg)[^)]*\)\]\([^)]*\)/gi;
const BADGE_IMG_RE =
  /!\[[^\]]*\]\(https?:\/\/(?:img\.shields\.io|badgen\.net|github\.com\/[^)\s]+\/badge\.svg)[^)]*\)/gi;
const BADGE_HTML_LINK_RE =
  /<a\b[^>]*>\s*<img\b[^>]*src=["']https?:\/\/(?:img\.shields\.io|badgen\.net)[^"']*["'][^>]*\/?>\s*<\/a>/gi;
const BADGE_HTML_IMG_RE =
  /<img\b[^>]*src=["']https?:\/\/(?:img\.shields\.io|badgen\.net)[^"']*["'][^>]*\/?>/gi;

export interface FenceSegment {
  type: 'text' | 'fence';
  content: string;
  info?: string;
}

/**
 * Splits normalized Markdown (`\n` line endings) into alternating text and
 * fenced-code-block segments, following CommonMark fence rules for ```` ``` ````,
 * ```` ```` ````, and `~~~`.
 */
export function splitByCodeFences(markdown: string): FenceSegment[] {
  const lines = markdown.split('\n');
  const segments: FenceSegment[] = [];
  let buffer: string[] = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let fenceInfo = '';

  const flush = (type: 'text' | 'fence', info?: string): void => {
    if (buffer.length === 0) return;
    segments.push(
      type === 'fence'
        ? { type, content: buffer.join('\n'), info }
        : { type, content: buffer.join('\n') },
    );
    buffer = [];
  };

  for (const line of lines) {
    if (inFence) {
      buffer.push(line);
      const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        flush('fence', fenceInfo);
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
        fenceInfo = '';
      }
      continue;
    }

    const openMatch = FENCE_OPEN_RE.exec(line);
    if (openMatch) {
      const marker = openMatch[1];
      const info = (openMatch[2] ?? '').trim();
      // Per CommonMark, backtick fence info strings cannot contain backticks.
      if (marker[0] !== '`' || !info.includes('`')) {
        flush('text');
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
        fenceInfo = info;
        buffer.push(line);
        continue;
      }
    }

    buffer.push(line);
  }

  flush(inFence ? 'fence' : 'text', inFence ? fenceInfo : undefined);
  return segments;
}

/**
 * Applies `transform` only to parts of a non-fenced text block that lie OUTSIDE
 * inline backtick code spans (`` `...` ``, ```` ``...`` ````).
 */
export function transformOutsideInlineCode(
  text: string,
  transform: (segment: string) => string,
): string {
  let out = '';
  let i = 0;
  let plainStart = 0;

  while (i < text.length) {
    if (text[i] === '`') {
      // Count opening backticks
      let tickCount = 0;
      while (i + tickCount < text.length && text[i + tickCount] === '`') {
        tickCount++;
      }

      // Search for matching closing run of exact same length (not crossing blank lines)
      let searchIdx = i + tickCount;
      let closeIdx = -1;
      while (searchIdx < text.length) {
        if (text[searchIdx] === '`') {
          let run = 0;
          while (searchIdx + run < text.length && text[searchIdx + run] === '`') {
            run++;
          }
          if (run === tickCount) {
            closeIdx = searchIdx;
            break;
          }
          searchIdx += run;
          continue;
        }
        searchIdx++;
      }

      if (closeIdx !== -1) {
        if (i > plainStart) {
          out += transform(text.slice(plainStart, i));
        }
        const spanEnd = closeIdx + tickCount;
        out += text.slice(i, spanEnd);
        i = spanEnd;
        plainStart = i;
        continue;
      }

      i += tickCount;
      continue;
    }
    i++;
  }

  if (plainStart < text.length) {
    out += transform(text.slice(plainStart));
  }

  return out;
}

/**
 * Strips `<!--rehype:ignore:start-->...<!--rehype:ignore:end-->` spans and
 * interactive `<script>` `html preview` widgets (e.g. `chmod.md`) outside
 * regular fenced code blocks.
 *
 * When `preserveLineCount` is true, removed lines are replaced with empty lines
 * so downstream AST node positions stay 1:1 aligned with original source lines.
 */
export function stripIgnoredRegions(
  normalizedMarkdown: string,
  preserveLineCount = false,
): string {
  const lines = normalizedMarkdown.split('\n');
  const out: string[] = [];

  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let fenceInfo = '';
  let fenceLines: string[] = [];
  let inIgnore = false;

  const isInteractiveScriptPreview = (info: string, bodyLines: string[]): boolean => {
    if (!/^html\s+preview\b/i.test(info.trim())) return false;
    return bodyLines.some((l) => /<script\b/i.test(l));
  };

  for (const line of lines) {
    if (inIgnore) {
      const endMatch = /<!--\s*rehype:ignore:end\s*-->/i.exec(line);
      if (endMatch) {
        inIgnore = false;
        const after = line.slice(endMatch.index + endMatch[0].length);
        if (preserveLineCount || after.trim().length > 0) {
          out.push(after);
        }
      } else if (preserveLineCount) {
        out.push('');
      }
      continue;
    }

    if (inFence) {
      fenceLines.push(line);
      const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        if (isInteractiveScriptPreview(fenceInfo, fenceLines)) {
          if (preserveLineCount) {
            for (let k = 0; k < fenceLines.length; k++) out.push('');
          }
        } else {
          out.push(...fenceLines);
        }
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
        fenceInfo = '';
        fenceLines = [];
      }
      continue;
    }

    const openMatch = FENCE_OPEN_RE.exec(line);
    if (openMatch) {
      const marker = openMatch[1];
      const info = (openMatch[2] ?? '').trim();
      if (marker[0] !== '`' || !info.includes('`')) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
        fenceInfo = info;
        fenceLines = [line];
        continue;
      }
    }

    // Strip single-line ignore spans outside inline code
    const afterInline = transformOutsideInlineCode(line, (seg) =>
      seg.replace(/<!--\s*rehype:ignore:start\s*-->[\s\S]*?<!--\s*rehype:ignore:end\s*-->/gi, ''),
    );

    // Check for multi-line ignore start outside inline code
    let foundStart = false;
    const processed = transformOutsideInlineCode(afterInline, (seg) => {
      if (foundStart) return '';
      const startMatch = /<!--\s*rehype:ignore:start\s*-->/i.exec(seg);
      if (startMatch) {
        foundStart = true;
        return seg.slice(0, startMatch.index);
      }
      return seg;
    });

    if (foundStart) {
      inIgnore = true;
      if (preserveLineCount || processed.trim().length > 0) {
        out.push(processed);
      }
      continue;
    }

    out.push(processed);
  }

  // Flush any unclosed fence gracefully
  if (fenceLines.length > 0) {
    if (isInteractiveScriptPreview(fenceInfo, fenceLines)) {
      if (preserveLineCount) {
        for (let k = 0; k < fenceLines.length; k++) out.push('');
      }
    } else {
      out.push(...fenceLines);
    }
  }

  return out.join('\n');
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

function cleanHtmlTableCell(attrs: string, innerHtml: string): string {
  let content = innerHtml
    .replace(REHYPE_COMMENT_RE, '')
    .replace(BR_TAG_RE, ' ')
    .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, code: string) => `\`${code.trim()}\``)
    .replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, label: string) => {
      const cleanLabel = label.replace(/<\/?[a-zA-Z][^>]*>/g, '').trim();
      return cleanLabel ? `[${cleanLabel}](${href})` : href;
    })
    .replace(/<\/?(?:pur|yel|red|kbd|sub|sup|b|strong|i|em|span|div|p|small|mark|ins|del|font)(?:\s+[^>]*)?>/gi, '');

  content = decodeHtmlEntities(content).replace(/\s+/g, ' ').trim();

  // Preserve swatch colors on empty color-grid cells (e.g. colors-named.md)
  if (!content && attrs) {
    const bgMatch = /background(?:-color)?\s*:\s*([^;"']+)/i.exec(attrs);
    if (bgMatch?.[1]) {
      content = bgMatch[1].trim();
    }
  }

  return content.replace(/\|/g, '\\|');
}

/**
 * Converts a single raw HTML `<table>...</table>` block into a clean GFM Markdown table.
 */
export function convertHtmlTableToMarkdown(htmlTable: string): string {
  const rows: string[][] = [];
  const trRegex = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  let trMatch: RegExpExecArray | null;

  while ((trMatch = trRegex.exec(htmlTable)) !== null) {
    const rowHtml = trMatch[1] ?? '';
    const cells: string[] = [];
    const cellRegex = /<t[hd]\b([^>]*)>([\s\S]*?)<\/t[hd]>/gi;
    let cellMatch: RegExpExecArray | null;

    while ((cellMatch = cellRegex.exec(rowHtml)) !== null) {
      cells.push(cleanHtmlTableCell(cellMatch[1] ?? '', cellMatch[2] ?? ''));
    }

    if (cells.length > 0) {
      rows.push(cells);
    }
  }

  if (rows.length === 0) {
    return '';
  }

  const colCount = Math.max(...rows.map((r) => r.length));
  if (colCount === 0) return '';

  const padRow = (row: string[]): string => {
    const padded = [...row];
    while (padded.length < colCount) padded.push('');
    return `| ${padded.join(' | ')} |`;
  };

  const sepRow = `| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`;
  const mdLines: string[] = [padRow(rows[0]!), sepRow];

  for (let i = 1; i < rows.length; i++) {
    mdLines.push(padRow(rows[i]!));
  }

  return `\n${mdLines.join('\n')}\n`;
}

function splitTableRowCells(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) {
    trimmed = trimmed.slice(0, -1);
  }
  // Split on unescaped pipes
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === '\\' && i + 1 < trimmed.length && trimmed[i + 1] === '|') {
      current += '\\|';
      i++;
      continue;
    }
    if (trimmed[i] === '|') {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += trimmed[i];
  }
  cells.push(current.trim());
  return cells;
}

function isDummyHeaderRow(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return false;
  if (!/^\|?[\s:|-]+\|?$/.test(trimmed)) return false;
  const cells = splitTableRowCells(trimmed);
  if (cells.length < 2) return false;
  return cells.every((cell) => /^:?-+:?$/.test(cell));
}

function isGfmDelimiterRow(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return false;
  if (!/^\|?[\s:|-]+\|?$/.test(trimmed)) return false;
  const cells = splitTableRowCells(trimmed);
  if (cells.length < 2) return false;
  return cells.every((cell) => /^:?-+:?$/.test(cell));
}

/**
 * Normalizes QuickRef headerless Markdown tables whose first two lines are both
 * dummy alignment/dash rows (`:- | -\n:- | -`, `| - | - |\n|---|----|`, etc.)
 * into clean valid GFM tables with empty header cells instead of `:-` placeholders.
 */
export function normalizeHeaderlessTables(text: string): string {
  const lines = text.split('\n');
  const out: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const next = i + 1 < lines.length ? (lines[i + 1] ?? '') : '';

    if (isDummyHeaderRow(line) && isGfmDelimiterRow(next)) {
      const cells = splitTableRowCells(next);
      const colCount = cells.length;
      const emptyHeader = `| ${Array.from({ length: colCount }, () => '').join(' | ')} |`;
      const cleanSep = `| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`;
      out.push(emptyHeader);
      out.push(cleanSep);
      i++; // Skip original delimiter line
      continue;
    }

    out.push(line);
  }

  return out.join('\n');
}

/**
 * Strips shields.io / badgen.net / GitHub badge links and images from intro text.
 */
export function stripBadges(text: string): string {
  return text
    .replace(BADGE_LINK_RE, '')
    .replace(BADGE_IMG_RE, '')
    .replace(BADGE_HTML_LINK_RE, '')
    .replace(BADGE_HTML_IMG_RE, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function cleanTextSegment(segment: string): { text: string; isShortcuts: boolean } {
  let isShortcuts = false;

  // Step 1: Strip rehype comments, markdownlint comments, Fechin {.class} attrs outside inline code
  const lines = segment.split('\n');
  const afterCommentLines: string[] = [];

  for (const line of lines) {
    const hadContent = line.trim().length > 0;
    const processedLine = transformOutsideInlineCode(line, (chunk) => {
      let next = chunk.replace(REHYPE_COMMENT_RE, (_m, payload: string) => {
        if (/\bshortcuts(?:-last)?\b/i.test(payload)) {
          isShortcuts = true;
        }
        return '';
      });
      next = next.replace(MARKDOWNLINT_COMMENT_RE, '');
      next = next.replace(FECHIN_ATTR_RE, (match) => {
        if (/\.shortcuts\b/i.test(match)) {
          isShortcuts = true;
        }
        return '';
      });
      return next;
    });

    // If a line only contained comments/attrs, drop the now-blank line to avoid noise gaps
    if (hadContent && processedLine.trim().length === 0) {
      continue;
    }
    afterCommentLines.push(processedLine.replace(/[ \t]+$/, ''));
  }

  let text = afterCommentLines.join('\n');

  // Step 2: Convert raw HTML <table>...</table> blocks outside inline code
  text = transformOutsideInlineCode(text, (chunk) =>
    chunk.replace(HTML_TABLE_RE, (tableHtml) => convertHtmlTableToMarkdown(tableHtml)),
  );

  // Step 3: Unwrap ONLY allowlisted custom/presentational HTML tags & normalize <br>
  const unwrappedLines = text.split('\n').map((line) => {
    const isTableLine = line.includes('|');
    return transformOutsideInlineCode(line, (chunk) => {
      let next = chunk.replace(BR_TAG_RE, isTableLine ? ' ' : '\n');
      next = next.replace(ALLOWLISTED_UNWRAP_RE, '');
      return next;
    });
  });

  text = unwrappedLines.join('\n');

  // Step 4: Normalize headerless Markdown tables (`:- | -\n:- | -` etc.)
  text = normalizeHeaderlessTables(text);

  return { text, isShortcuts };
}

/**
 * Cleans a cheatsheet Markdown body strictly outside fenced code blocks:
 * - Normalizes CRLF -> LF
 * - Strips `<!--rehype:ignore:start-->...<!--rehype:ignore:end-->` & interactive `<script>` preview widgets
 * - Strips `<!--rehype:...-->` comments (detecting `shortcuts` / `shortcuts-last`) & Fechin `{.class}` attrs
 * - Converts raw HTML `<table>` blocks to Markdown tables
 * - Unwraps ONLY allowlisted HTML tags (`<pur>`, `<yel>`, `<red>`, `<kbd>`, `<sub>`, `<sup>`, `<br>`)
 *   preserving raw CLI placeholders like `<file>`, `<package>`, `<command>`
 * - Normalizes headerless Markdown tables into clean GFM tables
 */
export function cleanMarkdownBody(raw: string): { cleaned: string; isShortcuts: boolean } {
  const normalized = raw.replace(/\r\n?/g, '\n');
  const withoutIgnored = stripIgnoredRegions(normalized, false);
  const segments = splitByCodeFences(withoutIgnored);

  let isShortcuts = false;
  const parts: string[] = [];

  for (const seg of segments) {
    if (seg.type === 'fence') {
      parts.push(seg.content);
    } else {
      const cleanedSeg = cleanTextSegment(seg.content);
      if (cleanedSeg.isShortcuts) isShortcuts = true;
      parts.push(cleanedSeg.text);
    }
  }

  const cleaned = parts
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { cleaned, isShortcuts };
}
