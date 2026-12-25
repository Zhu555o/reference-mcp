import type { CatalogEntry } from '../types.js';

const TAG_NORMALIZATION_MAP: Readonly<Record<string, string>> = {
  swift: 'Swift',
  js: 'JavaScript',
  javascript: 'JavaScript',
  ts: 'TypeScript',
  typescript: 'TypeScript',
  '#c': 'C#',
  'c#': 'C#',
  csharp: 'C#',
  'c++': 'C++',
  cpp: 'C++',
  'c/c++': 'C/C++',
  py: 'Python',
  python: 'Python',
  sql: 'SQL',
  css: 'CSS',
  html: 'HTML',
  json: 'JSON',
  ai: 'AI',
  php: 'PHP',
  java: 'Java',
  react: 'React',
  vue: 'Vue',
  rust: 'Rust',
  docker: 'Docker',
  kubernetes: 'Kubernetes',
  k8s: 'Kubernetes',
  macos: 'macOS',
  linux: 'Linux',
  android: 'Android',
  dart: 'Dart',
  elixir: 'Elixir',
  redhat: 'RedHat',
};

const TITLE_NOISE_SUFFIX_RE =
  /(?:\s*(?:快速参考备忘清单|快速参考备忘单|备忘清单|快速参考|备忘单|速查表|键盘快捷键|快捷键|\(速查表\)|（速查表）|cheatsheet|cheat\s+sheet|quick\s+reference|reference))+$/i;

const LEADING_DECORATION_RE = /^(?:<\/?>|[^\p{L}\p{N}.+#])+\s*/u;

const GENERIC_ALIAS_STOPWORDS: ReadonlySet<string> = new Set([
  '语言',
  '工具',
  '其它',
  '其他',
  '代码',
  '列表',
  '指南',
  '参考',
  '文档',
  '命令',
  '函数',
  '导航',
  '设备',
  '网络设备',
  'cli',
  'code',
  'tool',
  'tools',
  'lang',
  'language',
]);

const WIP_HEADING_RE = /(?:正在建设中|建设中|work\s+in\s+progress|\bwip\b|contributing|todo)/i;

const IGNORED_HEADING_RE =
  /(?:赞助|sponsor|感谢|贡献者|contributor|缺少什么|missing|license|许可|about|关于|\bfaq\b|目录|table\s+of\s+contents)/i;

const CATALOG_LINK_LINE_RE =
  /^\s*(?:[-*+]\s+)?\[([^\]]+)\]\((?:\.\/)?docs\/([^)\s]+?)\.md\)(?:\s*<!--\s*rehype:([\s\S]*?)-->)?\s*$/i;

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/**
 * Normalizes dirty tag strings from README `data-lang` or frontmatter into
 * canonical casing (e.g. `swift` -> `Swift`, `js` -> `JavaScript`, `#C` -> `C#`).
 */
export function normalizeTag(tag: string): string {
  const cleaned = tag.trim().replace(/\s+/g, ' ');
  if (!cleaned) return '';
  const mapped = TAG_NORMALIZATION_MAP[cleaned.toLowerCase()];
  return mapped ?? cleaned;
}

/**
 * Strips common cheatsheet title suffixes (`备忘清单`, `键盘快捷键`, `cheatsheet`, etc.)
 * and decorative prefixes (`</>`).
 */
export function stripTitleNoise(title: string): string {
  let result = title.trim().replace(/\s+/g, ' ');
  result = result.replace(LEADING_DECORATION_RE, '');
  result = result.replace(TITLE_NOISE_SUFFIX_RE, '').trim();
  return result;
}

function addAliasCandidate(
  aliases: Set<string>,
  raw: string,
  allowSingleChar = false,
): void {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
  if (!normalized) return;
  if (GENERIC_ALIAS_STOPWORDS.has(normalized)) return;
  if (normalized.length === 1 && !allowSingleChar) return;
  aliases.add(normalized);
}

function addCompactAndSpacedForms(aliases: Set<string>, value: string): void {
  const lower = value.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!lower) return;

  if (lower.includes('-')) {
    addAliasCandidate(aliases, lower.replace(/-/g, ''));
    addAliasCandidate(aliases, lower.replace(/-/g, ' '));
  }

  if (lower.includes(' ')) {
    const noSpace = lower.replace(/\s+/g, '');
    addAliasCandidate(aliases, noSpace);
    addAliasCandidate(aliases, lower.replace(/\s+/g, '-'));
    if (noSpace.includes('.')) {
      addAliasCandidate(aliases, noSpace.replace(/\./g, ''));
    }
  }

  if (lower.includes('.')) {
    addAliasCandidate(aliases, lower.replace(/\./g, ''));
    addAliasCandidate(aliases, lower.replace(/\./g, ' '));
    if (lower.endsWith('.js') && lower.length > 3) {
      addAliasCandidate(aliases, lower.slice(0, -3));
    }
    if (lower.startsWith('.net')) {
      addAliasCandidate(aliases, lower.replace(/^\.net/, 'dotnet'));
    }
  }
}

function extractBilingualSegments(aliases: Set<string>, text: string): void {
  const hasCjk = /[\u3400-\u4dbf\u4e00-\u9fff]/.test(text);
  const hasLatin = /[a-zA-Z0-9]/.test(text);
  if (!hasCjk || !hasLatin) return;

  const latinParts = text.match(/[a-zA-Z0-9.#+_-]+(?:\s+[a-zA-Z0-9.#+_-]+)*/g) ?? [];
  for (const part of latinParts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    // Allow single-letter programming language prefixes like `C 语言`, `R 语言`.
    const isSingleLangLetter = trimmed.length === 1 && /^[a-zA-Z]$/.test(trimmed);
    addAliasCandidate(aliases, trimmed, isSingleLangLetter);
    addCompactAndSpacedForms(aliases, trimmed);
  }

  const cjkParts = text.match(/[\u3400-\u4dbf\u4e00-\u9fff]+/g) ?? [];
  for (const part of cjkParts) {
    const trimmed = part.trim();
    if (trimmed.length >= 2) {
      addAliasCandidate(aliases, trimmed);
    }
  }
}

/**
 * Automatically extracts search aliases from a cheatsheet's display title and slug
 * so newly added upstream docs get high-recall aliases with zero code edits.
 */
export function extractDynamicAliases(
  displayTitle: string,
  slug: string,
  _tags?: string[],
): string[] {
  const aliases = new Set<string>();
  const normalizedSlug = slug.trim().toLowerCase();
  const strippedTitle = stripTitleNoise(displayTitle);

  if (normalizedSlug) {
    addAliasCandidate(aliases, normalizedSlug, normalizedSlug.length === 1);
    addCompactAndSpacedForms(aliases, normalizedSlug);
  }

  if (strippedTitle) {
    const lowerTitle = strippedTitle.toLowerCase();
    addAliasCandidate(aliases, lowerTitle, lowerTitle.length === 1);
    addCompactAndSpacedForms(aliases, lowerTitle);
    extractBilingualSegments(aliases, strippedTitle);

    // Parenthetical extraction: `Subversion (SVN)` -> `svn`, `subversion`; `Twitter(X)` -> `x`, `twitter`
    const parenRegex = /[（(]([^()（）]+)[)）]/g;
    let match: RegExpExecArray | null;
    while ((match = parenRegex.exec(strippedTitle)) !== null) {
      const inner = stripTitleNoise(match[1] ?? '');
      if (inner) {
        addAliasCandidate(aliases, inner, inner.length === 1);
        addCompactAndSpacedForms(aliases, inner);
        extractBilingualSegments(aliases, inner);
      }
    }

    const withoutParens = strippedTitle
      .replace(/[（(][^()（）]*[)）]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (withoutParens && withoutParens !== strippedTitle) {
      const cleanOuter = stripTitleNoise(withoutParens);
      if (cleanOuter) {
        addAliasCandidate(aliases, cleanOuter, cleanOuter.length === 1);
        addCompactAndSpacedForms(aliases, cleanOuter);
        extractBilingualSegments(aliases, cleanOuter);
      }
    }

    // Comma / enumeration splits: `ADB, Android Debug Bridge` -> `adb`, `android debug bridge`
    if (/[,，、]/.test(strippedTitle)) {
      for (const part of strippedTitle.split(/[,，、]+/)) {
        const cleanPart = stripTitleNoise(part);
        if (!cleanPart) continue;
        addAliasCandidate(aliases, cleanPart, cleanPart.length === 1);
        addCompactAndSpacedForms(aliases, cleanPart);
        extractBilingualSegments(aliases, cleanPart);
      }
    }

    // Spaced dash splits: `Biome - JS 语言格式化` -> `biome`
    if (/\s+-\s+/.test(strippedTitle)) {
      for (const part of strippedTitle.split(/\s+-\s+/)) {
        const cleanPart = stripTitleNoise(part);
        if (!cleanPart) continue;
        addAliasCandidate(aliases, cleanPart, false);
        addCompactAndSpacedForms(aliases, cleanPart);
      }
    }
  }

  return Array.from(aliases);
}

interface ParsedRehypeAttrs {
  classes: string[];
  tags: string[];
  dataInfo?: string;
}

function parseRehypePayload(payload: string): ParsedRehypeAttrs {
  const classes: string[] = [];
  const tags: string[] = [];
  let dataInfo: string | undefined;

  if (!payload.trim()) {
    return { classes, tags };
  }

  for (const part of payload.split('&')) {
    const trimmedPart = part.trim();
    if (!trimmedPart) continue;
    const eqIdx = trimmedPart.indexOf('=');
    const key = (eqIdx >= 0 ? trimmedPart.slice(0, eqIdx) : trimmedPart).trim().toLowerCase();
    const value = (eqIdx >= 0 ? trimmedPart.slice(eqIdx + 1) : '').trim();

    if (key === 'class' || key === 'classname') {
      for (const cls of value.split(/\s+/)) {
        if (cls) classes.push(cls.toLowerCase());
      }
    } else if (key === 'data-lang') {
      for (const rawTag of value.split(/[,，\s]+/)) {
        const normalized = normalizeTag(rawTag);
        if (normalized) tags.push(normalized);
      }
    } else if (key === 'data-info' && value) {
      dataInfo = value;
    }
  }

  return { classes, tags, dataInfo };
}

function stripReadmeIgnoreBlocks(markdown: string): string {
  const lines = markdown.split('\n');
  const output: string[] = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let inIgnore = false;

  for (const line of lines) {
    if (inIgnore) {
      const endMatch = /<!--\s*rehype:ignore:end\s*-->/i.exec(line);
      if (endMatch) {
        inIgnore = false;
        const after = line.slice(endMatch.index + endMatch[0].length);
        if (after.trim()) output.push(after);
      }
      continue;
    }

    if (inFence) {
      const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        inFence = false;
      }
      output.push(line);
      continue;
    }

    const fenceOpen = FENCE_OPEN_RE.exec(line);
    if (fenceOpen) {
      const marker = fenceOpen[1];
      const info = fenceOpen[2] ?? '';
      if (marker[0] !== '`' || !info.includes('`')) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
        output.push(line);
        continue;
      }
    }

    // Handle inline start..end on the same line
    let current = line.replace(/<!--\s*rehype:ignore:start\s*-->[\s\S]*?<!--\s*rehype:ignore:end\s*-->/gi, '');
    const startMatch = /<!--\s*rehype:ignore:start\s*-->/i.exec(current);
    if (startMatch) {
      const before = current.slice(0, startMatch.index);
      if (before.trim()) output.push(before);
      inIgnore = true;
      continue;
    }

    output.push(current);
  }

  return output.join('\n');
}

function cleanHeadingLabel(raw: string): string {
  return raw
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\{\.[a-zA-Z0-9_-]+(?:\s+\.[a-zA-Z0-9_-]+)*\}/g, '')
    .trim();
}

/**
 * Dynamically parses `README.md` into a slug-keyed catalog map with zero hardcoded
 * category lists or document counts.
 */
export function parseReadmeCatalog(
  readmeMarkdown: string,
): { entries: Map<string, CatalogEntry>; warnings: string[] } {
  const normalized = readmeMarkdown.replace(/\r\n?/g, '\n');
  const cleaned = stripReadmeIgnoreBlocks(normalized);
  const lines = cleaned.split('\n');

  const entries = new Map<string, CatalogEntry>();
  const warnings: string[] = [];

  let currentHeading = '';
  let inWipSection = false;
  let inIgnoredSection = false;
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';

    if (inFence) {
      const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        inFence = false;
      }
      continue;
    }

    const fenceOpen = FENCE_OPEN_RE.exec(line);
    if (fenceOpen) {
      const marker = fenceOpen[1];
      const info = fenceOpen[2] ?? '';
      if (marker[0] !== '`' || !info.includes('`')) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
        continue;
      }
    }

    // Detect ATX H2 heading (`## Category`)
    const atxH2 = /^ {0,3}##\s+(.+?)\s*#*$/.exec(line);
    if (atxH2) {
      currentHeading = cleanHeadingLabel(atxH2[1] ?? '');
      inWipSection = WIP_HEADING_RE.test(currentHeading);
      inIgnoredSection = !inWipSection && IGNORED_HEADING_RE.test(currentHeading);
      continue;
    }

    // Detect Setext H2 heading (`Category\n---`)
    if (
      i + 1 < lines.length &&
      line.trim().length > 0 &&
      !line.trim().startsWith('#') &&
      !line.trim().startsWith('[') &&
      !line.trim().startsWith('<!--') &&
      /^ {0,3}-{3,}\s*$/.test(lines[i + 1] ?? '')
    ) {
      currentHeading = cleanHeadingLabel(line);
      inWipSection = WIP_HEADING_RE.test(currentHeading);
      inIgnoredSection = !inWipSection && IGNORED_HEADING_RE.test(currentHeading);
      i++;
      continue;
    }

    if (inIgnoredSection) continue;

    const linkMatch = CATALOG_LINK_LINE_RE.exec(line);
    if (!linkMatch) continue;

    const displayTitle = (linkMatch[1] ?? '').trim();
    const slug = (linkMatch[2] ?? '').trim();
    const rehypePayload = linkMatch[3] ?? '';

    if (!slug) {
      warnings.push(`Empty slug on README line ${i + 1}`);
      continue;
    }

    const attrs = parseRehypePayload(rehypePayload);
    const isWip = inWipSection || attrs.classes.includes('contributing');
    const isRealCategory = currentHeading.length > 0 && !inWipSection && !inIgnoredSection;

    const existing = entries.get(slug);
    if (!existing) {
      const categories = isRealCategory ? [currentHeading] : [];
      const uniqueTags = Array.from(new Set(attrs.tags));
      entries.set(slug, {
        slug,
        displayTitle: displayTitle || slug,
        categories,
        primaryCategory: categories[0] ?? '',
        tags: uniqueTags,
        isWip,
        aliases: [],
        ...(attrs.dataInfo ? { dataInfo: attrs.dataInfo } : {}),
      });
    } else {
      // Preserve contributing/WIP flag even if the real category omits `class=contributing`
      existing.isWip = existing.isWip || isWip;

      if (isRealCategory) {
        if (!existing.categories.includes(currentHeading)) {
          existing.categories.push(currentHeading);
        }
        if (!existing.primaryCategory) {
          existing.primaryCategory = currentHeading;
        }
        // Prefer display title from a real category section over the WIP section
        if (displayTitle) {
          existing.displayTitle = displayTitle;
        }
      }

      for (const tag of attrs.tags) {
        if (!existing.tags.includes(tag)) {
          existing.tags.push(tag);
        }
      }

      if (attrs.dataInfo && (!existing.dataInfo || isRealCategory)) {
        existing.dataInfo = attrs.dataInfo;
      }
    }
  }

  for (const entry of entries.values()) {
    if (!entry.primaryCategory) {
      entry.primaryCategory = entry.categories[0] ?? '其它';
    }
    entry.aliases = extractDynamicAliases(entry.displayTitle, entry.slug, entry.tags);
  }

  return { entries, warnings };
}
