import { escapeFtsToken, type IndexDatabase } from '../index/db.js';
import { segmentForFts } from '../parser/index.js';
import type {
  CardType,
  ContentTypeFilter,
  FtsSearchHit,
  MatchSource,
  QueryCardHit,
} from '../types.js';
import type { SynonymRegistry } from './synonyms.js';

export const RRF_K = 60;

export interface RankedSourceList {
  hits: readonly FtsSearchHit[];
  weight: number;
  source: MatchSource;
}

export interface CardSearchParams {
  query: string;
  docId?: string;
  section?: string;
  contentType?: ContentTypeFilter;
  category?: string;
  tag?: string;
  candidateLimit?: number;
}

const CLI_FLAG_RE = /(?:^|\s)(--[a-zA-Z0-9][a-zA-Z0-9_-]*|-[a-zA-Z0-9]{1,8})(?=\s|$)/g;
const COMBINED_SHORT_FLAG_RE = /^-([a-zA-Z]{2,5})$/;
const PURE_PUNCT_RE = /^[^\p{L}\p{N}]+$/u;
const SAFE_PREFIX_TOKEN_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{2,}$/;

/** Maps user-facing `ContentTypeFilter` into SQLite `card_type` values. */
export function contentTypeToCardTypes(filter?: ContentTypeFilter): CardType[] | undefined {
  switch (filter) {
    case 'code':
      return ['code'];
    case 'shortcuts':
      return ['shortcuts'];
    case 'tables':
      return ['table'];
    case 'all':
    case undefined:
      return undefined;
  }
}

/** Extracts clean deduplicated search tokens from `segmentForFts(query)` plus raw CLI flags. */
export function extractQueryTokens(rawQuery: string): {
  tokens: string[];
  cliFlags: string[];
} {
  const trimmed = rawQuery.trim();
  if (trimmed.length === 0) {
    return { tokens: [], cliFlags: [] };
  }

  const cliFlags: string[] = [];
  const seenFlags = new Set<string>();
  CLI_FLAG_RE.lastIndex = 0;
  let flagMatch: RegExpExecArray | null;
  while ((flagMatch = CLI_FLAG_RE.exec(trimmed)) !== null) {
    const flag = flagMatch[1];
    const key = flag.toLowerCase();
    if (!seenFlags.has(key)) {
      seenFlags.add(key);
      cliFlags.push(flag);
    }
  }

  const segmented = segmentForFts(trimmed);
  const rawParts = segmented.split(/\s+/).filter((p) => p.length > 0);
  const tokens: string[] = [];
  const seen = new Set<string>();

  for (const part of rawParts) {
    if (PURE_PUNCT_RE.test(part)) continue;
    const key = part.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tokens.push(part);
  }

  for (const flag of cliFlags) {
    const key = flag.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      tokens.push(flag);
    }
  }

  return { tokens, cliFlags };
}

/**
 * Merges multiple ranked FTS/trigram/synonym result lists via Reciprocal Rank Fusion (RRF, k=60)
 * and applies exact heading / phrase / multi-token coverage bonuses.
 */
export function fuseRankedLists(
  lists: readonly RankedSourceList[],
  rawQuery: string,
  queryTokens: readonly string[],
): QueryCardHit[] {
  const merged = new Map<
    string,
    {
      hit: FtsSearchHit;
      score: number;
      sources: Set<MatchSource>;
    }
  >();

  for (const list of lists) {
    for (let i = 0; i < list.hits.length; i += 1) {
      const hit = list.hits[i];
      const contribution = list.weight / (RRF_K + i + 1);
      const existing = merged.get(hit.card.cardId);

      if (existing) {
        existing.score += contribution;
        existing.sources.add(list.source);
      } else {
        merged.set(hit.card.cardId, {
          hit,
          score: contribution,
          sources: new Set<MatchSource>([list.source]),
        });
      }
    }
  }

  const normQuery = rawQuery.trim().toLowerCase();
  const normTokens = queryTokens.map((t) => t.toLowerCase()).filter((t) => t.length > 0);
  const results: QueryCardHit[] = [];

  for (const entry of merged.values()) {
    let score = entry.score;
    const card = entry.hit.card;
    const h2Lower = card.sectionH2.toLowerCase();
    const h3Lower = card.cardH3.toLowerCase();
    const proseLower = card.proseText.toLowerCase();
    const codeLower = card.codeText.toLowerCase();

    if (normQuery.length >= 2) {
      if (h3Lower === normQuery || h2Lower === normQuery) {
        score += 0.025;
        entry.sources.add('exact');
      } else if (h3Lower.includes(normQuery) || h2Lower.includes(normQuery)) {
        score += 0.015;
        entry.sources.add('exact');
      } else if (codeLower.includes(normQuery) || proseLower.includes(normQuery)) {
        score += 0.008;
        entry.sources.add('exact');
      }
    }

    if (normTokens.length >= 2) {
      const combined = `${h2Lower}\n${h3Lower}\n${proseLower}\n${codeLower}`;
      let matchedCount = 0;
      for (const token of normTokens) {
        if (combined.includes(token)) {
          matchedCount += 1;
        }
      }
      if (matchedCount === normTokens.length) {
        score += 0.01;
      } else if (matchedCount > 0) {
        score += 0.004 * (matchedCount / normTokens.length);
      }
    }

    results.push({
      card,
      docTitle: entry.hit.docTitle,
      docDisplayTitle: entry.hit.docDisplayTitle,
      score,
      matchedVia: Array.from(entry.sources),
    });
  }

  results.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.card.docId !== b.card.docId) return a.card.docId.localeCompare(b.card.docId);
    if (a.card.sectionIdx !== b.card.sectionIdx) return a.card.sectionIdx - b.card.sectionIdx;
    if (a.card.cardIdx !== b.card.cardIdx) return a.card.cardIdx - b.card.cardIdx;
    return a.card.partIdx - b.card.partIdx;
  });

  return results;
}

/**
 * Executes Stage-2 card retrieval combining:
 * 1. Primary `cards_fts` strict AND query (with soft-OR fallback when < 3 hits, and prefix fallback)
 * 2. Lower-weighted bilingual synonym expansion via `synonyms.json`
 * 3. Auxiliary `cards_trigram` substring / CLI-flag query
 * 4. Reciprocal Rank Fusion (RRF, k=60) + exact heading/phrase bonus
 */
export function executeCardSearch(
  db: IndexDatabase,
  synonyms: SynonymRegistry,
  params: CardSearchParams,
): QueryCardHit[] {
  const trimmed = params.query.trim();
  if (trimmed.length === 0) return [];

  const cardTypes = contentTypeToCardTypes(params.contentType);
  const limit = Math.max(10, Math.min(params.candidateLimit ?? 40, 200));
  const baseOpts = {
    docId: params.docId,
    section: params.section,
    cardTypes,
    category: params.category,
    tag: params.tag,
    limit,
  };

  const { tokens, cliFlags } = extractQueryTokens(trimmed);
  const rankedLists: RankedSourceList[] = [];

  // 1. Primary FTS5 search (strict AND, soft OR fallback when < 3 hits)
  let primaryFtsHitCount = 0;
  if (tokens.length === 1) {
    const tok = tokens[0];
    const exactHits = db.searchFts(escapeFtsToken(tok), baseOpts);
    primaryFtsHitCount = exactHits.length;
    if (exactHits.length > 0) {
      rankedLists.push({ hits: exactHits, weight: 1.0, source: 'fts' });
    }
    if (exactHits.length < 3 && SAFE_PREFIX_TOKEN_RE.test(tok)) {
      const prefixHits = db.searchFts(`${escapeFtsToken(tok)}*`, baseOpts);
      if (prefixHits.length > 0) {
        rankedLists.push({ hits: prefixHits, weight: 0.65, source: 'fts' });
      }
    }
  } else if (tokens.length > 1) {
    const andExpr = tokens.map(escapeFtsToken).join(' AND ');
    const andHits = db.searchFts(andExpr, baseOpts);
    primaryFtsHitCount = andHits.length;
    if (andHits.length > 0) {
      rankedLists.push({ hits: andHits, weight: 1.15, source: 'fts' });
    }

    if (andHits.length < 3) {
      const orExpr = tokens.map(escapeFtsToken).join(' OR ');
      const orHits = db.searchFts(orExpr, baseOpts);
      if (orHits.length > 0) {
        rankedLists.push({ hits: orHits, weight: 0.75, source: 'fts' });
      }
    }
  }

  // 1b. POSIX combined short-flag fallback (e.g. `-rn` -> `-r AND -n`, then `-r OR -n`)
  // when literal FTS returned < 3 hits.
  if (primaryFtsHitCount < 3 && cliFlags.length > 0) {
    const nonClusterTokens = tokens.filter((t) => !COMBINED_SHORT_FLAG_RE.test(t));
    for (const flag of cliFlags) {
      const match = COMBINED_SHORT_FLAG_RE.exec(flag);
      if (!match) continue;
      const splitFlags = Array.from(new Set(Array.from(match[1]).map((ch) => `-${ch}`)));
      if (splitFlags.length < 2) continue;

      const andTerms = [...nonClusterTokens, ...splitFlags];
      const splitAndHits = db.searchFts(andTerms.map(escapeFtsToken).join(' AND '), baseOpts);
      if (splitAndHits.length > 0) {
        rankedLists.push({ hits: splitAndHits, weight: 0.85, source: 'fts' });
      }

      if (splitAndHits.length < 3) {
        const splitOrHits = db.searchFts(splitFlags.map(escapeFtsToken).join(' OR '), baseOpts);
        if (splitOrHits.length > 0) {
          rankedLists.push({ hits: splitOrHits, weight: 0.45, source: 'fts' });
        }
      }
    }
  }

  // 2. Bilingual synonym expansion (lower-weighted OR query)
  const expandedTerms = synonyms.expand(tokens, trimmed, 16);
  if (expandedTerms.length > 0) {
    const synExpr = expandedTerms.map(escapeFtsToken).join(' OR ');
    const synHits = db.searchFts(synExpr, baseOpts);
    if (synHits.length > 0) {
      rankedLists.push({ hits: synHits, weight: 0.55, source: 'synonym' });
    }
  }

  // 3. Trigram substring & CLI-flag retrieval
  const trigramTargets: Array<{ term: string; weight: number }> = [];
  const seenTrigram = new Set<string>();

  for (const flag of cliFlags) {
    if (Array.from(flag).length >= 3) {
      const key = flag.toLowerCase();
      if (!seenTrigram.has(key)) {
        seenTrigram.add(key);
        trigramTargets.push({ term: flag, weight: 1.0 });
      }
    }
  }

  if (Array.from(trimmed).length >= 3 && !/\s/.test(trimmed)) {
    const key = trimmed.toLowerCase();
    if (!seenTrigram.has(key)) {
      seenTrigram.add(key);
      trigramTargets.push({ term: trimmed, weight: 0.8 });
    }
  } else {
    // For multi-term queries, run trigram on the longest distinct contiguous tokens (>= 3 chars)
    const sortedTokens = [...tokens]
      .filter((t) => Array.from(t).length >= 3)
      .sort((a, b) => b.length - a.length)
      .slice(0, 3);
    for (const tok of sortedTokens) {
      const key = tok.toLowerCase();
      if (!seenTrigram.has(key)) {
        seenTrigram.add(key);
        trigramTargets.push({ term: tok, weight: 0.7 });
      }
    }
  }

  for (const target of trigramTargets) {
    const triHits = db.searchTrigram(target.term, baseOpts);
    if (triHits.length > 0) {
      rankedLists.push({ hits: triHits, weight: target.weight, source: 'trigram' });
    }
  }

  if (rankedLists.length === 0) {
    return [];
  }

  return fuseRankedLists(rankedLists, trimmed, tokens);
}
