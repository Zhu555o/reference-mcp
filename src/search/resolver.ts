import type { DocRecord, QueryCardHit, ResolveCandidate, ResolveOptions } from '../types.js';
import {
  compactAliasKey,
  normalizeAliasKey,
  type AliasRegistry,
} from './aliases.js';

/**
 * Normalizes a raw user-provided cheatsheet ID into a bare slug.
 * Tolerates optional `ref://cheatsheets/`, `/ref/`, `ref/`, `docs/`, `./docs/` prefixes
 * and optional `.md` suffix while preserving dots in slugs like `package.json`.
 */
export function normalizeDocId(rawId: string): string {
  let value = rawId.trim();
  if (value.length === 0) return '';

  value = value.replace(/^ref:\/\/cheatsheets\//i, '');
  value = value.replace(/^\.\/+/, '');
  value = value.replace(/^\/+/, '');
  value = value.replace(/^(?:ref|docs)\//i, '');
  value = value.replace(/\.md$/i, '');
  return value.trim().toLowerCase();
}

/**
 * Optimal String Alignment / Damerau-Levenshtein distance (treats adjacent
 * transpositions like `gti` <-> `git` as edit distance 1).
 */
export function damerauLevenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = 0; i <= m; i += 1) dp[i][0] = i;
  for (let j = 0; j <= n; j += 1) dp[0][j] = j;

  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let val = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + cost,
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        val = Math.min(val, dp[i - 2][j - 2] + 1);
      }
      dp[i][j] = val;
    }
  }
  return dp[m][n];
}

/** Dice coefficient over character bigrams (works cleanly for both Latin and CJK strings). */
export function bigramSimilarity(a: string, b: string): number {
  if (a.length < 2 || b.length < 2) return 0;
  if (a === b) return 1;

  const aBigrams = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i += 1) {
    const bg = a.slice(i, i + 2);
    aBigrams.set(bg, (aBigrams.get(bg) ?? 0) + 1);
  }

  let intersection = 0;
  for (let i = 0; i < b.length - 1; i += 1) {
    const bg = b.slice(i, i + 2);
    const count = aBigrams.get(bg) ?? 0;
    if (count > 0) {
      intersection += 1;
      aBigrams.set(bg, count - 1);
    }
  }

  return (2 * intersection) / (a.length - 1 + (b.length - 1));
}

function splitWordTokens(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[\s\-_/.,()[\]:;!?|]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
}

function matchesCategoryFilter(doc: DocRecord, categoryFilter: string): boolean {
  const needle = normalizeAliasKey(categoryFilter);
  if (needle.length === 0) return true;

  const candidates = [doc.category, ...doc.categories].map(normalizeAliasKey);
  return candidates.some((cat) => cat === needle || cat.includes(needle));
}

interface ScoredDoc {
  doc: DocRecord;
  score: number;
  matchReason: string;
}

function scoreCandidate(
  doc: DocRecord,
  normName: string,
  compactName: string,
  slugCandidate: string,
  aliases: AliasRegistry,
): ScoredDoc | null {
  const docId = doc.id.toLowerCase();
  const normTitle = normalizeAliasKey(doc.title);
  const normDisplay = normalizeAliasKey(doc.displayTitle);
  const { curated, dynamic } = aliases.getDocAliases(doc);
  const normCurated = curated.map(normalizeAliasKey);
  const normDynamic = dynamic.map(normalizeAliasKey);

  let bestScore = 0;
  let bestReason = '';

  const consider = (score: number, reason: string): void => {
    if (score > bestScore) {
      bestScore = score;
      bestReason = reason;
    }
  };

  // 1. Exact slug match (1000)
  if (docId === slugCandidate || docId === normName) {
    consider(1000, 'exact-slug');
  }

  // 2. Exact curated alias match (950)
  if (aliases.hasCuratedAlias(docId, normName) || (slugCandidate !== normName && aliases.hasCuratedAlias(docId, slugCandidate))) {
    consider(950, 'curated-alias');
  }

  // 3. Exact normalized title / displayTitle / dynamic alias (900)
  if (
    normTitle === normName ||
    normDisplay === normName ||
    normDynamic.includes(normName) ||
    (compactName.length >= 2 &&
      (compactAliasKey(docId) === compactName ||
        compactAliasKey(doc.displayTitle) === compactName ||
        normDynamic.some((a) => compactAliasKey(a) === compactName)))
  ) {
    consider(900, 'exact-title-or-alias');
  }

  // Anti-collision guard: 1-character queries (e.g. `c`, `r`, `x`) must ONLY match
  // exact slug, exact curated alias, or exact title/dynamic alias — never prefix/fuzzy.
  const isShortSingleChar = normName.length < 2;

  if (!isShortSingleChar) {
    // 4. Prefix match on slug / curated alias / dynamic alias / title (700..745)
    const prefixTargets: Array<{ text: string; bonus: number; reason: string }> = [
      { text: docId, bonus: 15, reason: 'slug-prefix' },
      ...normCurated.map((t) => ({ text: t, bonus: 10, reason: 'alias-prefix' })),
      ...normDynamic.map((t) => ({ text: t, bonus: 5, reason: 'alias-prefix' })),
      { text: normDisplay, bonus: 5, reason: 'title-prefix' },
      { text: normTitle, bonus: 0, reason: 'title-prefix' },
    ];

    for (const target of prefixTargets) {
      if (target.text.length < 2) continue;
      if (target.text.startsWith(normName)) {
        const specificity = Math.round(30 * (normName.length / target.text.length));
        consider(700 + target.bonus + specificity, target.reason);
      } else if (compactName.length >= 2) {
        const compactTarget = compactAliasKey(target.text);
        if (compactTarget.length >= 2 && compactTarget.startsWith(compactName)) {
          const specificity = Math.round(25 * (compactName.length / compactTarget.length));
          consider(690 + target.bonus + specificity, target.reason);
        }
      }
    }

    // 5. Word-boundary match (600..640)
    const slugWords = splitWordTokens(docId);
    const titleWords = [
      ...splitWordTokens(doc.displayTitle),
      ...splitWordTokens(doc.title),
      ...normCurated.flatMap(splitWordTokens),
      ...normDynamic.flatMap(splitWordTokens),
    ];

    if (slugWords.includes(normName)) {
      consider(635, 'slug-word');
    } else if (titleWords.includes(normName)) {
      consider(615, 'title-word');
    } else if (normName.includes(' ')) {
      const queryWords = splitWordTokens(normName);
      if (queryWords.length >= 2) {
        const allDocWords = new Set([...slugWords, ...titleWords]);
        if (queryWords.every((w) => allDocWords.has(w))) {
          consider(630, 'multi-word-match');
        }
      }
    }

    // 6. Substring match on slug / title / aliases (500..540) — never on 1-char slugs
    if (docId.length >= 2 && docId.includes(normName)) {
      consider(525 + Math.round(15 * (normName.length / docId.length)), 'slug-substring');
    } else if (normDisplay.length >= 2 && normDisplay.includes(normName)) {
      consider(510 + Math.round(15 * (normName.length / normDisplay.length)), 'title-substring');
    } else if (normCurated.some((a) => a.length >= 2 && a.includes(normName))) {
      consider(515, 'alias-substring');
    } else if (normDynamic.some((a) => a.length >= 2 && a.includes(normName))) {
      consider(505, 'alias-substring');
    }

    // 7. Tag / Category / Intro match (380..450)
    const normTags = doc.tags.map(normalizeAliasKey);
    if (normTags.includes(normName)) {
      consider(450, 'tag-match');
    } else if (normTags.some((t) => t.length >= 2 && (t.includes(normName) || normName.includes(t)))) {
      consider(420, 'tag-partial');
    }

    const normCategories = [doc.category, ...doc.categories].map(normalizeAliasKey);
    if (normCategories.some((c) => c.length >= 2 && (c === normName || c.includes(normName)))) {
      consider(400, 'category-match');
    }

    const normIntro = normalizeAliasKey(doc.intro);
    if (normIntro.length > 0 && normIntro.includes(normName)) {
      consider(380, 'intro-match');
    }

    // 8. Fuzzy match: Damerau-Levenshtein + bigram similarity (never against 1-char slugs!)
    if (bestScore < 380) {
      const fuzzyTargets = [docId, ...normCurated, ...normDynamic, normDisplay].filter(
        (t) => t.length >= 2,
      );

      for (const target of fuzzyTargets) {
        const maxLen = Math.max(normName.length, target.length);
        const maxAllowedDist = maxLen >= 5 ? 2 : maxLen >= 3 ? 1 : 0;

        if (maxAllowedDist > 0 && Math.abs(normName.length - target.length) <= maxAllowedDist) {
          const dist = damerauLevenshtein(normName, target);
          if (dist <= maxAllowedDist) {
            const similarity = 1 - dist / maxLen;
            consider(Math.round(280 + similarity * 90 - dist * 25), 'fuzzy-typo');
          }
        }

        const sim = bigramSimilarity(normName, target);
        if (sim >= 0.45) {
          consider(Math.round(200 + sim * 140), 'fuzzy-bigram');
        }
      }
    }
  }

  if (bestScore <= 0) return null;

  // Tie-break boost for completed sheets over WIP stubs.
  const finalScore = bestScore + (doc.isWip ? 0 : 15);
  return { doc, score: finalScore, matchReason: bestReason };
}

/**
 * Computes query-to-document identity bonus for intent disambiguation
 * (e.g. `name='docker', query='compose'` -> boosts `docker-compose`;
 * `name='gitlab', query='pipeline ci'` -> boosts `gitlab-ci`;
 * `name='ps', query='photoshop'` -> boosts `adobe-photoshop`).
 */
function computeQueryIdentityBoost(
  doc: DocRecord,
  normQuery: string,
  nameTokens: ReadonlySet<string>,
  aliases: AliasRegistry,
): number {
  const queryTokens = splitWordTokens(normQuery).filter(
    (t) => t.length >= 2 && !nameTokens.has(t),
  );
  const { curated, dynamic } = aliases.getDocAliases(doc);
  const docId = doc.id.toLowerCase();
  const slugWords = new Set(splitWordTokens(docId));
  const titleWords = new Set([
    ...splitWordTokens(doc.displayTitle),
    ...splitWordTokens(doc.title),
  ]);
  const allAliasesNorm = [...curated, ...dynamic].map(normalizeAliasKey);
  const aliasWords = new Set(allAliasesNorm.flatMap(splitWordTokens));

  let boost = 0;

  // Direct phrase match on full query (if distinct from name)
  if (!nameTokens.has(normQuery) && normQuery.length >= 2) {
    if (
      docId === normQuery ||
      allAliasesNorm.includes(normQuery) ||
      normalizeAliasKey(doc.displayTitle).includes(normQuery)
    ) {
      boost = Math.max(boost, 360);
    }
  }

  for (const token of queryTokens) {
    if (slugWords.has(token)) {
      boost = Math.max(boost, 350);
    } else if (allAliasesNorm.includes(token) || aliasWords.has(token)) {
      boost = Math.max(boost, 340);
    } else if (titleWords.has(token) || normalizeAliasKey(doc.displayTitle).includes(token)) {
      boost = Math.max(boost, 320);
    }
  }

  return boost;
}

export type Stage2PreviewFn = (docId: string, query: string, limit: number) => QueryCardHit[];

function extractMatchingSections(hits: readonly QueryCardHit[], maxSections = 4): string[] {
  const sections: string[] = [];
  const seen = new Set<string>();

  for (const hit of hits) {
    const label =
      hit.card.sectionH2 && hit.card.cardH3
        ? `${hit.card.sectionH2} > ${hit.card.cardH3}`
        : hit.card.sectionH2 || hit.card.cardH3;
    if (!label) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    sections.push(label);
    if (sections.length >= maxSections) break;
  }

  return sections;
}

/**
 * Stage-1 cheatsheet resolver (`resolve_cheatsheet`).
 *
 * Combines curated `aliases.json` + dynamic SQLite `doc.aliases` with anti-collision scoring
 * and optional Stage-2 query disambiguation + section preview.
 */
export function resolveCheatsheets(
  allDocs: readonly DocRecord[],
  aliases: AliasRegistry,
  opts: ResolveOptions,
  stage2Preview?: Stage2PreviewFn,
): ResolveCandidate[] {
  const limit = Math.max(1, Math.min(opts.limit ?? 5, 15));
  const rawName = opts.name.trim();
  const normName = normalizeAliasKey(rawName);
  const compactName = compactAliasKey(rawName);
  const slugCandidate = normalizeDocId(rawName);
  const rawQuery = (opts.query ?? '').trim();
  const normQuery = normalizeAliasKey(rawQuery);

  const filteredDocs = opts.category
    ? allDocs.filter((doc) => matchesCategoryFilter(doc, opts.category!))
    : allDocs;

  if (normName.length === 0) {
    return filteredDocs.slice(0, limit).map((doc) => ({
      id: doc.id,
      title: doc.title,
      displayTitle: doc.displayTitle,
      category: doc.category,
      categories: doc.categories,
      tags: doc.tags,
      status: doc.isWip ? 'contributing' : 'complete',
      intro: doc.intro,
      sectionCount: doc.sectionCount,
      cardCount: doc.cardCount,
      totalTokens: doc.totalTokens,
      hasShortcuts: doc.hasShortcuts,
      score: doc.isWip ? 10 : 25,
      matchReason: 'catalog',
      matchingSections: [],
    }));
  }

  const scored: ScoredDoc[] = [];
  for (const doc of filteredDocs) {
    const result = scoreCandidate(doc, normName, compactName, slugCandidate, aliases);
    if (result !== null) {
      scored.push(result);
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.doc.isWip !== b.doc.isWip) return a.doc.isWip ? 1 : -1;
    return a.doc.id.localeCompare(b.doc.id);
  });

  // Evaluate Stage-2 preview & query disambiguation on top candidates when `query` is provided.
  const previewPoolSize = Math.min(scored.length, Math.max(limit * 3, 15));
  const topPool = scored.slice(0, previewPoolSize);
  const nameTokens = new Set<string>([
    normName,
    slugCandidate,
    ...splitWordTokens(normName),
  ]);

  const enriched: ResolveCandidate[] = topPool.map((item) => {
    let score = item.score;
    let matchReason = item.matchReason;
    let matchingSections: string[] = [];

    if (normQuery.length > 0) {
      const identityBoost = computeQueryIdentityBoost(item.doc, normQuery, nameTokens, aliases);
      if (identityBoost > 0) {
        score += identityBoost;
        matchReason = `${matchReason}+query-intent`;
      }

      if (stage2Preview) {
        const previewHits = stage2Preview(item.doc.id, rawQuery, 6);
        matchingSections = extractMatchingSections(previewHits, 4);
        if (previewHits.length > 0) {
          // Calibrated Stage-2 relevance boost (bounded so unrelated weak hits don't beat exact matches).
          const topHitScore = previewHits[0].score;
          const hitCountBoost = Math.min(previewHits.length, 4) * 18;
          const strengthBoost = Math.min(90, Math.round(topHitScore * 1600));
          score += hitCountBoost + strengthBoost;
        }
      }
    }

    return {
      id: item.doc.id,
      title: item.doc.title,
      displayTitle: item.doc.displayTitle,
      category: item.doc.category,
      categories: item.doc.categories,
      tags: item.doc.tags,
      status: item.doc.isWip ? 'contributing' : 'complete',
      intro: item.doc.intro,
      sectionCount: item.doc.sectionCount,
      cardCount: item.doc.cardCount,
      totalTokens: item.doc.totalTokens,
      hasShortcuts: item.doc.hasShortcuts,
      score,
      matchReason,
      matchingSections,
    };
  });

  enriched.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.status !== b.status) return a.status === 'complete' ? -1 : 1;
    return a.id.localeCompare(b.id);
  });

  return enriched.slice(0, limit);
}
