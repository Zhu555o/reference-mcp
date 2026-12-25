import type { IndexDatabase } from '../index/db.js';
import type { LiveIndexManager } from '../index/sync.js';
import type {
  CardRecord,
  CardReranker,
  DocOutline,
  DocRecord,
  IndexStatus,
  OmittedCardSummary,
  OutlineCard,
  OutlineSection,
  QueryOptions,
  QueryResponse,
  ResolveCandidate,
  ResolveOptions,
  SearchAllOptions,
  SearchAllResponse,
} from '../types.js';
import { loadAliasRegistry, type AliasRegistry } from './aliases.js';
import { packCardHits, packCardRecords } from './packer.js';
import { executeCardSearch } from './query.js';
import { NoopReranker } from './reranker.js';
import { normalizeDocId as normalizeSlugId, resolveCheatsheets } from './resolver.js';
import { loadSynonymRegistry, type SynonymRegistry } from './synonyms.js';

const DEFAULT_QUERY_MAX_TOKENS = 2500;
const DEFAULT_SECTION_MAX_TOKENS = 4000;
const MIN_MAX_TOKENS = 200;
const MAX_MAX_TOKENS = 20_000;

export interface SectionReadOptions {
  id: string;
  section?: string;
  card?: string;
  maxTokens?: number;
}

export interface SectionReadResult {
  doc: DocRecord;
  cards: CardRecord[];
  sectionFilter?: string;
  cardFilter?: string;
  totalMatchingCards: number;
  returnedTokens: number;
  maxTokens: number;
  truncated: boolean;
  omittedCards: OmittedCardSummary[];
  availableSections: string[];
}

function clampTokens(raw: number | undefined, fallback: number): number {
  const value = typeof raw === 'number' && Number.isFinite(raw) ? Math.floor(raw) : fallback;
  return Math.max(MIN_MAX_TOKENS, Math.min(value, MAX_MAX_TOKENS));
}

function collectAvailableSections(cards: readonly CardRecord[]): string[] {
  const sections: string[] = [];
  const seen = new Set<string>();
  for (const card of cards) {
    if (!card.sectionH2) continue;
    const key = card.sectionH2.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    sections.push(card.sectionH2);
  }
  return sections;
}

/**
 * Facade over `IndexDatabase`, `LiveIndexManager`, Stage-1 resolver,
 * Stage-2 RRF search, outline/section navigation, and token-budget packing.
 */
export class ReferenceEngine {
  private readonly db: IndexDatabase;
  private readonly manager: LiveIndexManager;
  private readonly aliases: AliasRegistry;
  private readonly synonyms: SynonymRegistry;
  private readonly reranker: CardReranker;

  constructor(
    db: IndexDatabase,
    manager: LiveIndexManager,
    dataDir: string,
    reranker: CardReranker = new NoopReranker(),
  ) {
    this.db = db;
    this.manager = manager;
    this.aliases = loadAliasRegistry(dataDir);
    this.synonyms = loadSynonymRegistry(dataDir);
    this.reranker = reranker;
  }

  /** Normalizes a raw user-provided cheatsheet ID into a bare slug. */
  public normalizeDocId(rawId: string): string {
    return normalizeSlugId(rawId);
  }

  /** Suggests top matching cheatsheet slugs for error recovery on unknown IDs. */
  public suggestDocIds(rawId: string, limit = 3): string[] {
    const trimmed = rawId.trim();
    if (trimmed.length === 0) return [];
    const docs = this.db.listDocs();
    const candidates = resolveCheatsheets(docs, this.aliases, {
      name: trimmed,
      limit: Math.max(1, Math.min(limit, 10)),
    });
    return candidates.map((c) => c.id);
  }

  /** Stage-1 cheatsheet resolution with optional query disambiguation and section preview. */
  public resolveCheatsheet(opts: ResolveOptions): ResolveCandidate[] {
    this.ensureFresh();
    const docs = this.db.listDocs();
    return resolveCheatsheets(docs, this.aliases, opts, (docId, query, limit) =>
      executeCardSearch(this.db, this.synonyms, {
        docId,
        query,
        candidateLimit: Math.max(limit * 2, 12),
      }).slice(0, limit),
    );
  }

  /** Stage-2 intra-cheatsheet retrieval with RRF fusion, optional reranker, and token-budget packing. */
  public async queryCheatsheet(opts: QueryOptions): Promise<QueryResponse> {
    this.ensureFresh();
    const normalizedId = this.normalizeDocId(opts.id);
    const doc = this.db.getDoc(normalizedId);

    if (!doc) {
      const suggestions = this.suggestDocIds(opts.id, 3);
      const hint =
        suggestions.length > 0
          ? ` Did you mean: ${suggestions.map((s) => `'${s}'`).join(', ')}?`
          : '';
      throw new Error(`Unknown cheatsheet '${opts.id}'.${hint}`);
    }

    const maxTokens = clampTokens(opts.maxTokens, DEFAULT_QUERY_MAX_TOKENS);
    const contentType = opts.contentType ?? 'all';
    const sectionFilter = opts.section?.trim() || undefined;
    const allDocCards = this.db.getDocCards(doc.id);
    const availableSections = collectAvailableSections(allDocCards);

    const rawHits = executeCardSearch(this.db, this.synonyms, {
      docId: doc.id,
      query: opts.query,
      section: sectionFilter,
      contentType,
      candidateLimit: 60,
    });

    const activeReranker = opts.reranker ?? this.reranker;
    const rerankedHits = await activeReranker.rerank(opts.query, rawHits, {
      docId: doc.id,
      section: sectionFilter,
    });

    const packed = packCardHits(rerankedHits, maxTokens);

    return {
      doc,
      query: opts.query,
      sectionFilter,
      contentType,
      hits: packed.hits,
      totalMatchingCards: rerankedHits.length,
      returnedTokens: packed.returnedTokens,
      maxTokens,
      truncated: packed.truncated,
      omittedCards: packed.omittedCards,
      availableSections,
    };
  }

  /** Builds a compact H2 -> H3 outline and token map for a single cheatsheet. */
  public getOutline(id: string): DocOutline | null {
    this.ensureFresh();
    const normalizedId = this.normalizeDocId(id);
    const doc = this.db.getDoc(normalizedId);
    if (!doc) return null;

    const cards = this.db.getDocCards(doc.id);
    const relatedDocs = this.db.getDocLinks(doc.id);

    const sectionsByIdx = new Map<number, OutlineSection>();
    const orderedSections: OutlineSection[] = [];

    for (const card of cards) {
      let section = sectionsByIdx.get(card.sectionIdx);
      if (!section) {
        section = {
          sectionIdx: card.sectionIdx,
          sectionH2: card.sectionH2,
          cardCount: 0,
          approxTokens: 0,
          cards: [],
        };
        sectionsByIdx.set(card.sectionIdx, section);
        orderedSections.push(section);
      }

      const outlineCard: OutlineCard = {
        cardId: card.cardId,
        cardH3: card.cardH3,
        cardIdx: card.cardIdx,
        partIdx: card.partIdx,
        cardType: card.cardType,
        approxTokens: card.approxTokens,
        lineStart: card.lineStart,
        lineEnd: card.lineEnd,
      };

      section.cards.push(outlineCard);
      section.cardCount += 1;
      section.approxTokens += card.approxTokens;
    }

    return {
      id: doc.id,
      title: doc.title,
      displayTitle: doc.displayTitle,
      category: doc.category,
      categories: doc.categories,
      tags: doc.tags,
      status: doc.isWip ? 'contributing' : 'complete',
      intro: doc.intro,
      totalTokens: doc.totalTokens,
      sectionCount: orderedSections.length,
      cardCount: cards.length,
      hasShortcuts: doc.hasShortcuts,
      sections: orderedSections,
      relatedDocs,
    };
  }

  /**
   * Direct card-boundary section/card reader (`get_cheatsheet_section`).
   * Supports case-insensitive exact match with automatic substring fallback on `section` and `card`.
   */
  public getSection(opts: SectionReadOptions): SectionReadResult | null {
    this.ensureFresh();
    const normalizedId = this.normalizeDocId(opts.id);
    const doc = this.db.getDoc(normalizedId);
    if (!doc) return null;

    const allCards = this.db.getDocCards(doc.id);
    const availableSections = collectAvailableSections(allCards);
    const sectionFilter = opts.section?.trim() || undefined;
    const cardFilter = opts.card?.trim() || undefined;
    const maxTokens = clampTokens(opts.maxTokens, DEFAULT_SECTION_MAX_TOKENS);

    let matched = allCards;

    if (sectionFilter) {
      const needle = sectionFilter.toLowerCase();
      const exact = matched.filter((c) => c.sectionH2.toLowerCase() === needle);
      matched =
        exact.length > 0
          ? exact
          : matched.filter((c) => c.sectionH2.toLowerCase().includes(needle));
    }

    if (cardFilter) {
      const needle = cardFilter.toLowerCase();
      const exact = matched.filter(
        (c) => c.cardH3.toLowerCase() === needle || c.cardId.toLowerCase() === needle,
      );
      matched =
        exact.length > 0
          ? exact
          : matched.filter((c) => c.cardH3.toLowerCase().includes(needle));
    }

    const packed = packCardRecords(matched, maxTokens);

    return {
      doc,
      cards: packed.cards,
      sectionFilter,
      cardFilter,
      totalMatchingCards: matched.length,
      returnedTokens: packed.returnedTokens,
      maxTokens,
      truncated: packed.truncated,
      omittedCards: packed.omittedCards,
      availableSections,
    };
  }

  /** Reconstructs cleaned full Markdown for a cheatsheet (used by `ref://cheatsheets/{id}`). */
  public getFullDocument(id: string): { doc: DocRecord; markdown: string } | null {
    this.ensureFresh();
    const normalizedId = this.normalizeDocId(id);
    const doc = this.db.getDoc(normalizedId);
    if (!doc) return null;

    const cards = this.db.getDocCards(doc.id);
    const parts: string[] = [];

    parts.push(`# ${doc.title || doc.displayTitle || doc.id}`);
    if (doc.intro.trim().length > 0) {
      parts.push(doc.intro.trim());
    }

    let lastSectionIdx = -1;
    let lastCardHeadingKey = '';

    for (const card of cards) {
      if (card.sectionIdx !== lastSectionIdx) {
        lastSectionIdx = card.sectionIdx;
        lastCardHeadingKey = '';
        if (card.sectionH2.trim().length > 0) {
          parts.push(`## ${card.sectionH2.trim()}`);
        }
      }

      if (card.cardH3.trim().length > 0) {
        const headingKey = `${card.sectionIdx}:${card.cardIdx}`;
        if (headingKey !== lastCardHeadingKey) {
          parts.push(`### ${card.cardH3.trim()}`);
          lastCardHeadingKey = headingKey;
        }
      }

      if (card.bodyMd.trim().length > 0) {
        parts.push(card.bodyMd.trim());
      }
    }

    return {
      doc,
      markdown: `${parts.join('\n\n')}\n`,
    };
  }

  /** Cross-sheet card search or catalog/category/tag browse (`search_all_cheatsheets`). */
  public async searchAll(opts: SearchAllOptions): Promise<SearchAllResponse> {
    this.ensureFresh();

    const query = (opts.query ?? '').trim();
    const category = opts.category?.trim() || undefined;
    const tag = opts.tag?.trim() || undefined;
    const mode: 'cards' | 'cheatsheets' =
      opts.mode ?? (query.length === 0 ? 'cheatsheets' : 'cards');
    const limit = Math.max(1, Math.min(opts.limit ?? 10, 50));
    const maxTokens = clampTokens(opts.maxTokens, DEFAULT_QUERY_MAX_TOKENS);

    if (mode === 'cheatsheets' || query.length === 0) {
      const filteredDocs = this.db.listDocs({ category, tag });

      if (query.length === 0) {
        const sliced = filteredDocs.slice(0, limit);
        return {
          mode,
          query,
          category,
          tag,
          cards: [],
          cheatsheets: sliced,
          totalMatches: filteredDocs.length,
          returnedTokens: 0,
          maxTokens,
          truncated: filteredDocs.length > sliced.length,
          omittedCount: Math.max(0, filteredDocs.length - sliced.length),
        };
      }

      // Query-driven cheatsheet discovery: combine Stage-1 name resolution + cross-sheet card hits.
      const docById = new Map(filteredDocs.map((d) => [d.id, d]));
      const scoreByDocId = new Map<string, number>();

      const stage1 = resolveCheatsheets(filteredDocs, this.aliases, {
        name: query,
        query,
        limit: Math.min(limit * 2, 15),
      });
      for (const cand of stage1) {
        scoreByDocId.set(cand.id, (scoreByDocId.get(cand.id) ?? 0) + cand.score);
      }

      const cardHits = executeCardSearch(this.db, this.synonyms, {
        query,
        category,
        tag,
        candidateLimit: 60,
      });
      for (let i = 0; i < cardHits.length; i += 1) {
        const hit = cardHits[i];
        if (!docById.has(hit.card.docId)) continue;
        const contribution = Math.round(300 / (1 + i * 0.25));
        scoreByDocId.set(hit.card.docId, (scoreByDocId.get(hit.card.docId) ?? 0) + contribution);
      }

      const rankedDocs = Array.from(scoreByDocId.entries())
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([docId]) => docById.get(docId))
        .filter((d): d is DocRecord => d !== undefined);

      const sliced = rankedDocs.slice(0, limit);
      return {
        mode: 'cheatsheets',
        query,
        category,
        tag,
        cards: [],
        cheatsheets: sliced,
        totalMatches: rankedDocs.length,
        returnedTokens: 0,
        maxTokens,
        truncated: rankedDocs.length > sliced.length,
        omittedCount: Math.max(0, rankedDocs.length - sliced.length),
      };
    }

    // Cross-sheet `cards` mode with non-empty query.
    const rawHits = executeCardSearch(this.db, this.synonyms, {
      query,
      category,
      tag,
      candidateLimit: Math.max(limit * 4, 60),
    });

    const activeReranker = opts.reranker ?? this.reranker;
    const reranked = await activeReranker.rerank(query, rawHits);

    const capped = reranked.slice(0, limit);
    const packed = packCardHits(capped, maxTokens);
    const omittedCount = Math.max(0, reranked.length - packed.hits.length);

    return {
      mode: 'cards',
      query,
      category,
      tag,
      cards: packed.hits,
      cheatsheets: [],
      totalMatches: reranked.length,
      returnedTokens: packed.returnedTokens,
      maxTokens,
      truncated: packed.truncated || reranked.length > capped.length,
      omittedCount,
    };
  }

  /** Lists all categories and their cheatsheets sorted by count descending. */
  public listCategories(): Array<{ category: string; count: number; docs: DocRecord[] }> {
    this.ensureFresh();
    const docs = this.db.listDocs();
    const buckets = new Map<string, DocRecord[]>();

    for (const doc of docs) {
      const cats =
        doc.categories.length > 0
          ? doc.categories
          : doc.category.trim().length > 0
            ? [doc.category]
            : ['未分类'];

      const seenDocCats = new Set<string>();
      for (const rawCat of cats) {
        const cat = rawCat.trim();
        if (cat.length === 0 || seenDocCats.has(cat)) continue;
        seenDocCats.add(cat);
        let list = buckets.get(cat);
        if (!list) {
          list = [];
          buckets.set(cat, list);
        }
        list.push(doc);
      }
    }

    return Array.from(buckets.entries())
      .map(([category, list]) => ({
        category,
        count: list.length,
        docs: list.sort((a, b) => a.id.localeCompare(b.id)),
      }))
      .sort((a, b) => b.count - a.count || a.category.localeCompare(b.category));
  }

  /** Lists all normalized tags and their document counts sorted by count descending. */
  public listTags(): Array<{ tag: string; count: number }> {
    this.ensureFresh();
    const docs = this.db.listDocs();
    const counts = new Map<string, number>();

    for (const doc of docs) {
      const seen = new Set<string>();
      for (const rawTag of doc.tags) {
        const tag = rawTag.trim();
        if (tag.length === 0 || seen.has(tag)) continue;
        seen.add(tag);
        counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
    }

    return Array.from(counts.entries())
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
  }

  /** Returns live index health and git status from `LiveIndexManager`. */
  public getStatus(): IndexStatus {
    return this.manager.getStatus();
  }

  /** Triggers a throttled freshness check via `LiveIndexManager`. */
  public ensureFresh(): void {
    this.manager.ensureFresh();
  }
}
