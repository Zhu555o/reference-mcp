/**
 * Shared domain contracts for reference-mcp.
 *
 * Kept intentionally free of runtime dependencies so parser, index, search,
 * sync, and MCP layers can share strict types without circular imports.
 */

/** Semantic content classification of a cheatsheet card. */
export type CardType = 'code' | 'shortcuts' | 'table' | 'text';

/** Filter values accepted by query_cheatsheet(content_type). */
export type ContentTypeFilter = 'all' | 'code' | 'shortcuts' | 'tables';

/** Where a document's catalog metadata originated. */
export type DocSourceType = 'readme-catalog' | 'frontmatter' | 'fallback';

/** Completion status of a cheatsheet (mirrors upstream `contributing` flag). */
export type DocStatus = 'complete' | 'contributing';

/** Server transport mode. */
export type ServerMode = 'stdio' | 'http';

/** Metadata extracted dynamically for a cheatsheet from README.md (or fallback). */
export interface CatalogEntry {
  /** Bare document slug matching `docs/<slug>.md` (e.g. `git`, `package.json`). */
  slug: string;
  /** Human-readable display label from catalog (e.g. `RegEx 正则表达式`). */
  displayTitle: string;
  /** All real categories this doc belongs to (excluding WIP/contributor headings). */
  categories: string[];
  /** Primary homepage category for grouping and display. */
  primaryCategory: string;
  /** Normalized tags (e.g. from `data-lang`). */
  tags: string[];
  /** True when marked `class=contributing` or listed as work-in-progress. */
  isWip: boolean;
  /** Dynamic aliases extracted from displayTitle / parentheticals / tags. */
  aliases: string[];
  /** Optional `data-info` tooltip/description attribute from catalog. */
  dataInfo?: string;
}

/** An atomic, fence-safe cheatsheet card produced by the Markdown parser. */
export interface ParsedCard {
  /** Deterministic unique ID: `${docId}#s${sectionIdx}c${cardIdx}p${partIdx}`. */
  cardId: string;
  /** Parent cheatsheet slug. */
  docId: string;
  /** 0-based H2 section index within the document. */
  sectionIdx: number;
  /** 0-based H3 card index within the H2 section (0 for section-intro cards). */
  cardIdx: number;
  /** 0-based sub-part index when an oversized card is split cleanly (at H4 or table rows). */
  partIdx: number;
  /** Parent H2 heading text (empty string if document has content before first H2). */
  sectionH2: string;
  /** H3 card heading text (empty string for H2-level intro/body cards). */
  cardH3: string;
  /** Detected card type (`code`, `shortcuts`, `table`, or `text`). */
  cardType: CardType;
  /** Cleaned Markdown body (rehype comments stripped, headerless tables normalized). */
  bodyMd: string;
  /** Plain prose text extracted for FTS indexing (excluding code fence bodies). */
  proseText: string;
  /** Code block and inline code text extracted for FTS indexing. */
  codeText: string;
  /** Conservative approximate token count for budget packing. */
  approxTokens: number;
  /** 1-based inclusive start line in source Markdown. */
  lineStart: number;
  /** 1-based inclusive end line in source Markdown. */
  lineEnd: number;
}

/** Pre-segmented shadow text fields stored in SQLite FTS5 tables. */
export interface TokenizedCardFields {
  /** CJK-segmented + tech-token-preserved document title. */
  docTitleSeg: string;
  /** CJK-segmented + tech-token-preserved H2 heading. */
  sectionH2Seg: string;
  /** CJK-segmented + tech-token-preserved H3 heading. */
  cardH3Seg: string;
  /** CJK-segmented + tech-token-preserved prose text. */
  proseTextSeg: string;
  /** CJK-segmented + tech-token-preserved code text. */
  codeTextSeg: string;
  /** Raw concatenated text indexed by `cards_trigram` for substring / CLI flag fallback. */
  trigramText: string;
}

/** A parsed card enriched with pre-tokenized FTS shadow fields. */
export interface TokenizedCard extends ParsedCard, TokenizedCardFields {}

/** Complete parsed representation of a single cheatsheet document. */
export interface ParsedDoc {
  /** Bare slug ID (filename without `.md`). */
  id: string;
  /** Raw H1 title from the document (or fallback from displayTitle/id). */
  title: string;
  /** Clean display title from catalog (or derived from H1). */
  displayTitle: string;
  /** Primary category name. */
  category: string;
  /** All categories associated with this document. */
  categories: string[];
  /** Normalized tags. */
  tags: string[];
  /** True if work-in-progress / contributing stub. */
  isWip: boolean;
  /** Cleaned intro summary (between H1 and first H2, badge noise stripped). */
  intro: string;
  /** Atomic parsed cards in document order. */
  cards: ParsedCard[];
  /** Internal target doc slugs referenced via relative `./other.md` links. */
  links: string[];
  /** Sum of approximate tokens across intro + all cards. */
  totalTokens: number;
  /** True if document contains keyboard shortcut cards or belongs to a shortcut category. */
  hasShortcuts: boolean;
  /** Metadata origin for diagnostics and multi-repo fallback support. */
  sourceType: DocSourceType;
  /** Non-fatal parse warnings surfaced by `--doctor`. */
  warnings: string[];
  /** Dynamic aliases extracted from catalog/frontmatter. */
  aliases?: string[];
}

/** Persisted file manifest row for incremental change detection. */
export interface FileManifestEntry {
  /** Repo-relative POSIX path (e.g. `README.md`, `docs/git.md`). */
  relPath: string;
  /** File modification timestamp in epoch milliseconds. */
  mtimeMs: number;
  /** File size in bytes. */
  sizeBytes: number;
  /** Lowercase hex SHA-256 content hash. */
  sha256: string;
}

/** Persisted document record returned from `IndexDatabase`. */
export interface DocRecord {
  id: string;
  relPath: string;
  title: string;
  displayTitle: string;
  category: string;
  categories: string[];
  tags: string[];
  aliases: string[];
  isWip: boolean;
  intro: string;
  sectionCount: number;
  cardCount: number;
  totalTokens: number;
  hasShortcuts: boolean;
  sourceType: DocSourceType;
  warnings: string[];
  updatedAt: string;
}

/** Persisted card record returned from `IndexDatabase`. */
export interface CardRecord extends ParsedCard {}

/** Card entry inside a document outline (`get_cheatsheet_outline`). */
export interface OutlineCard {
  cardId: string;
  cardH3: string;
  cardIdx: number;
  partIdx: number;
  cardType: CardType;
  approxTokens: number;
  lineStart: number;
  lineEnd: number;
}

/** H2 section entry inside a document outline (`get_cheatsheet_outline`). */
export interface OutlineSection {
  sectionIdx: number;
  sectionH2: string;
  cardCount: number;
  approxTokens: number;
  cards: OutlineCard[];
}

/** Complete heading tree and token map for a single cheatsheet. */
export interface DocOutline {
  id: string;
  title: string;
  displayTitle: string;
  category: string;
  categories: string[];
  tags: string[];
  status: DocStatus;
  intro: string;
  totalTokens: number;
  sectionCount: number;
  cardCount: number;
  hasShortcuts: boolean;
  sections: OutlineSection[];
  relatedDocs: string[];
}

/** Input options for Stage-1 cheatsheet resolution (`resolve_cheatsheet`). */
export interface ResolveOptions {
  name: string;
  query?: string;
  category?: string;
  limit?: number;
}

/** Ranked candidate returned by Stage-1 cheatsheet resolution. */
export interface ResolveCandidate {
  id: string;
  title: string;
  displayTitle: string;
  category: string;
  categories: string[];
  tags: string[];
  status: DocStatus;
  intro: string;
  sectionCount: number;
  cardCount: number;
  totalTokens: number;
  hasShortcuts: boolean;
  score: number;
  matchReason: string;
  matchingSections: string[];
}

/** Provenance tag for how a card matched a query. */
export type MatchSource = 'fts' | 'trigram' | 'synonym' | 'exact' | 'reranker';

/** Ranked card hit returned by Stage-2 search or cross-sheet search. */
export interface QueryCardHit {
  card: CardRecord;
  docTitle: string;
  docDisplayTitle: string;
  score: number;
  matchedVia: MatchSource[];
}

/**
 * Optional pluggable reranker hook for future semantic / local-embedding
 * reranking (Phase 2) without changing the retrieval pipeline contract.
 */
export interface CardReranker {
  readonly name: string;
  rerank(
    query: string,
    candidates: readonly QueryCardHit[],
    context?: { docId?: string; section?: string },
  ): Promise<QueryCardHit[]> | QueryCardHit[];
}

/** Input options for Stage-2 intra-cheatsheet retrieval (`query_cheatsheet`). */
export interface QueryOptions {
  id: string;
  query: string;
  section?: string;
  contentType?: ContentTypeFilter;
  maxTokens?: number;
  reranker?: CardReranker;
}

/** Compact breadcrumb for a matched card omitted due to token budget. */
export interface OmittedCardSummary {
  cardId: string;
  sectionH2: string;
  cardH3: string;
  approxTokens: number;
}

/** Structured result of `query_cheatsheet`. */
export interface QueryResponse {
  doc: DocRecord;
  query: string;
  sectionFilter?: string;
  contentType: ContentTypeFilter;
  hits: QueryCardHit[];
  totalMatchingCards: number;
  returnedTokens: number;
  maxTokens: number;
  truncated: boolean;
  omittedCards: OmittedCardSummary[];
  availableSections: string[];
}

/** Input options for cross-sheet search / catalog browse (`search_all_cheatsheets`). */
export interface SearchAllOptions {
  query?: string;
  category?: string;
  tag?: string;
  mode?: 'cards' | 'cheatsheets';
  limit?: number;
  maxTokens?: number;
  reranker?: CardReranker;
}

/** Structured result of `search_all_cheatsheets`. */
export interface SearchAllResponse {
  mode: 'cards' | 'cheatsheets';
  query: string;
  category?: string;
  tag?: string;
  cards: QueryCardHit[];
  cheatsheets: DocRecord[];
  totalMatches: number;
  returnedTokens: number;
  maxTokens: number;
  truncated: boolean;
  omittedCount: number;
}

/** Raw SQLite FTS5 hit returned by `IndexDatabase.searchFts` / `searchTrigram`. */
export interface FtsSearchHit {
  card: CardRecord;
  docTitle: string;
  docDisplayTitle: string;
  /** SQLite BM25 rank (more negative = stronger match). */
  rank: number;
}

/** Column weight overrides for `cards_fts` BM25 scoring. */
export interface FtsWeights {
  docTitle: number;
  sectionH2: number;
  cardH3: number;
  proseText: number;
  codeText: number;
}

/** Filter and limit options for `IndexDatabase.searchFts`. */
export interface FtsSearchOptions {
  docId?: string;
  section?: string;
  cardTypes?: readonly CardType[];
  category?: string;
  tag?: string;
  limit?: number;
  weights?: Partial<FtsWeights>;
}

/** Filter and limit options for `IndexDatabase.searchTrigram`. */
export interface TrigramSearchOptions {
  docId?: string;
  section?: string;
  cardTypes?: readonly CardType[];
  category?: string;
  tag?: string;
  limit?: number;
  /** When true, treat query string as a raw FTS5 expression instead of escaping as literal phrase. */
  rawQuery?: boolean;
}

/** Aggregate database statistics returned by `IndexDatabase.getStats()`. */
export interface DbStats {
  schemaVersion: number;
  docCount: number;
  cardCount: number;
  fileCount: number;
  linkCount: number;
  categoryCount: number;
  totalTokens: number;
  lastSyncAt: string | null;
}

/** Git repository status of the upstream reference directory. */
export interface GitRepoInfo {
  isGitRepo: boolean;
  head: string | null;
  shortHash: string | null;
  branch: string | null;
  commitDate: string | null;
  isDirty: boolean;
  dirtyFiles: string[];
}

/** Summary of an incremental or full index sync run. */
export interface SyncSummary {
  added: number;
  updated: number;
  removed: number;
  unchanged: number;
  totalDocs: number;
  totalCards: number;
  catalogChanged: boolean;
  schemaReset: boolean;
  durationMs: number;
  warnings: string[];
}

/** Result of pulling upstream changes via `syncUpstreamRepo`. */
export interface UpstreamSyncResult {
  updated: boolean;
  previousHead: string | null;
  currentHead: string | null;
  changedFiles: string[];
  message: string;
  abortedReason?: 'not-git-repo' | 'dirty-worktree' | 'git-error';
}

/** Single diagnostic item inside a `DriftReport`. */
export interface DriftIssue {
  severity: 'info' | 'warning' | 'error';
  code: string;
  docId?: string;
  message: string;
}

/** Corpus health and upstream-drift report produced by `--doctor` and `ref://status`. */
export interface DriftReport {
  checkedAt: string;
  referenceRoot: string;
  healthy: boolean;
  docCountOnDisk: number;
  docCountIndexed: number;
  staleFiles: string[];
  orphanDocs: string[];
  missingDocs: string[];
  brokenInternalLinks: Array<{ fromDocId: string; target: string }>;
  unknownRehypeKeys: Array<{ docId: string; keys: string[] }>;
  parseWarnings: Array<{ docId: string; warnings: string[] }>;
  issues: DriftIssue[];
}

/** Runtime index and freshness status exposed by `ref://status`. */
export interface IndexStatus {
  schemaVersion: number;
  dbPath: string;
  referenceRoot: string;
  docCount: number;
  cardCount: number;
  categoryCount: number;
  lastSyncAt: string | null;
  lastCheckedAt: string | null;
  isStale: boolean;
  git: GitRepoInfo;
  warningCount: number;
}

/** Resolved runtime configuration for the CLI and MCP server. */
export interface ServerConfig {
  packageRoot: string;
  referenceRoot: string;
  cacheDir: string;
  dbPath: string;
  dataDir: string;
  mode: ServerMode;
  httpHost: string;
  httpPort: number;
  refreshTtlMs: number;
  verbose: boolean;
  json: boolean;
  reindex: boolean;
  syncUpstream: boolean;
  doctor: boolean;
}
