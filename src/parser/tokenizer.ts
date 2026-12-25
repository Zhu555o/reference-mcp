import type { ParsedCard, ParsedDoc, TokenizedCard } from '../types.js';

const zhWordSegmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' });

const LONG_FLAG_RE = /(?:^|[\s([{'",;`])(--[a-zA-Z0-9][a-zA-Z0-9-]*)/g;
const SHORT_FLAG_RE = /(?:^|[\s([{'",;`])(-[a-zA-Z0-9]+)(?=$|[\s)\]}'",;:=`])/g;
const SPECIAL_LANG_RE = /(?<![a-zA-Z0-9])(c\+\+|c#|f#|\.net)(?![a-zA-Z0-9+#])/gi;
const DOTFILE_RE = /(?:^|[\s([{'",;`])(\.[a-zA-Z0-9_][a-zA-Z0-9_.-]*)/g;
const COMPOUND_TECH_RE =
  /(?<![a-zA-Z0-9_])(\.?[a-zA-Z0-9_]+(?:[./:+-][a-zA-Z0-9_]+)+)/g;

const COMPOUND_SPLIT_RE = /[./:+-]+/;

function trimTrailingSymbolNoise(token: string): string {
  return token.replace(/[.:/]+$/, '');
}

function extractTechTokens(text: string): string[] {
  const found: string[] = [];
  const seenLower = new Set<string>();

  const push = (raw: string): void => {
    const cleaned = trimTrailingSymbolNoise(raw.trim());
    if (!cleaned || cleaned.length < 2) return;
    const lower = cleaned.toLowerCase();
    if (!seenLower.has(lower)) {
      seenLower.add(lower);
      found.push(cleaned);
    }
  };

  for (const regex of [LONG_FLAG_RE, SHORT_FLAG_RE, SPECIAL_LANG_RE, DOTFILE_RE, COMPOUND_TECH_RE]) {
    regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      const captured = match[1];
      if (captured) push(captured);
    }
  }

  return found;
}

/**
 * Segments CJK + English mixed text using Node's built-in `Intl.Segmenter('zh-CN')`
 * while preserving CLI flags (`--staged`, `-rf`) and code symbols (`c++`, `c#`,
 * `.gitignore`, `v-for`, `package.json`) so both full tech tokens and sub-parts
 * are searchable in SQLite FTS5 (`unicode61` with `tokenchars '-_+#./:'`).
 */
export function segmentForFts(text: string): string {
  if (!text || !text.trim()) return '';

  const tokens: string[] = [];
  const emittedLower = new Set<string>();

  for (const seg of zhWordSegmenter.segment(text)) {
    if (!seg.isWordLike) continue;
    const word = seg.segment.trim();
    if (!word) continue;

    tokens.push(word);
    emittedLower.add(word.toLowerCase());

    // If ICU kept a compound symbol together (e.g. `package.json`, `v_for`),
    // also emit its alphanumeric sub-parts so partial queries match under FTS5 tokenchars.
    if (COMPOUND_SPLIT_RE.test(word)) {
      for (const sub of word.split(COMPOUND_SPLIT_RE)) {
        if (sub && sub.toLowerCase() !== word.toLowerCase()) {
          tokens.push(sub);
          emittedLower.add(sub.toLowerCase());
        }
      }
    }
  }

  // Append preserved CLI flags and code symbols not already emitted verbatim
  const techTokens = extractTechTokens(text);
  for (const tech of techTokens) {
    const lower = tech.toLowerCase();
    if (!emittedLower.has(lower)) {
      tokens.push(tech);
      emittedLower.add(lower);
    }

    // Ensure sub-parts of compound tech tokens (e.g. `v-for` -> `v`, `for`) are searchable too
    if (COMPOUND_SPLIT_RE.test(tech)) {
      for (const sub of tech.split(COMPOUND_SPLIT_RE)) {
        if (sub && !emittedLower.has(sub.toLowerCase())) {
          tokens.push(sub);
          emittedLower.add(sub.toLowerCase());
        }
      }
    }
  }

  return tokens.join(' ');
}

/**
 * Produces pre-segmented FTS5 shadow fields + raw trigram text for a single card.
 */
export function tokenizeCardForFts(docTitle: string, card: ParsedCard): TokenizedCard {
  const trigramText = [docTitle, card.sectionH2, card.cardH3, card.proseText, card.codeText]
    .filter((part) => part.trim().length > 0)
    .join('\n');

  return {
    ...card,
    docTitleSeg: segmentForFts(docTitle),
    sectionH2Seg: segmentForFts(card.sectionH2),
    cardH3Seg: segmentForFts(card.cardH3),
    proseTextSeg: segmentForFts(card.proseText),
    codeTextSeg: segmentForFts(card.codeText),
    trigramText,
  };
}

/**
 * Tokenizes every card of a `ParsedDoc` for insertion into `cards_fts` and `cards_trigram`.
 */
export function tokenizeDocCards(doc: ParsedDoc): TokenizedCard[] {
  const titleParts = [doc.displayTitle, doc.title].filter((t) => t.trim().length > 0);
  const uniqueTitleParts = Array.from(new Set(titleParts));
  const combinedTitle = uniqueTitleParts.join(' ') || doc.id;

  return doc.cards.map((card) => tokenizeCardForFts(combinedTitle, card));
}
