import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type {
  CardRecord,
  CardType,
  DbStats,
  DocRecord,
  DocSourceType,
  FileManifestEntry,
  FtsSearchHit,
  FtsSearchOptions,
  FtsWeights,
  ParsedCard,
  ParsedDoc,
  TokenizedCard,
  TrigramSearchOptions,
} from '../types.js';

/**
 * Increment whenever SQLite schema or parser output invariants change.
 * Mismatched on-disk caches are dropped and rebuilt automatically.
 */
export const SCHEMA_VERSION = 1;

/** Default BM25 column weights matching architecture specification. */
export const DEFAULT_FTS_WEIGHTS: Readonly<FtsWeights> = {
  docTitle: 2.0,
  sectionH2: 6.0,
  cardH3: 10.0,
  proseText: 2.5,
  codeText: 4.0,
};

const MAX_BUSY_RETRIES = 6;
const BUSY_BACKOFF_BASE_MS = 25;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

function isSqliteBusyError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const msg = err.message.toLowerCase();
  return msg.includes('database is locked') || msg.includes('sqlite_busy') || msg.includes('database table is locked');
}

function parseJsonStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || raw.length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

interface RawDocRow {
  id: string;
  rel_path: string;
  title: string;
  display_title: string;
  category: string;
  categories_json: string;
  tags_json: string;
  aliases_json: string;
  is_wip: number;
  intro: string;
  section_count: number;
  card_count: number;
  total_tokens: number;
  has_shortcuts: number;
  source_type: string;
  warnings_json: string;
  updated_at: string;
}

interface RawCardRow {
  card_id: string;
  doc_id: string;
  section_idx: number;
  card_idx: number;
  part_idx: number;
  section_h2: string;
  card_h3: string;
  card_type: string;
  body_md: string;
  prose_text: string;
  code_text: string;
  approx_tokens: number;
  line_start: number;
  line_end: number;
}

interface RawSearchRow extends RawCardRow {
  doc_title: string;
  doc_display_title: string;
  rank: number;
}

interface RawFileRow {
  rel_path: string;
  mtime_ms: number;
  size_bytes: number;
  sha256: string;
}

function rowToDocRecord(row: RawDocRow): DocRecord {
  const sourceType: DocSourceType =
    row.source_type === 'readme-catalog' || row.source_type === 'frontmatter'
      ? row.source_type
      : 'fallback';
  return {
    id: row.id,
    relPath: row.rel_path,
    title: row.title,
    displayTitle: row.display_title,
    category: row.category,
    categories: parseJsonStringArray(row.categories_json),
    tags: parseJsonStringArray(row.tags_json),
    aliases: parseJsonStringArray(row.aliases_json),
    isWip: row.is_wip !== 0,
    intro: row.intro,
    sectionCount: row.section_count,
    cardCount: row.card_count,
    totalTokens: row.total_tokens,
    hasShortcuts: row.has_shortcuts !== 0,
    sourceType,
    warnings: parseJsonStringArray(row.warnings_json),
    updatedAt: row.updated_at,
  };
}

function toCardType(raw: string): CardType {
  if (raw === 'code' || raw === 'shortcuts' || raw === 'table') return raw;
  return 'text';
}

function rowToCardRecord(row: RawCardRow): CardRecord {
  return {
    cardId: row.card_id,
    docId: row.doc_id,
    sectionIdx: row.section_idx,
    cardIdx: row.card_idx,
    partIdx: row.part_idx,
    sectionH2: row.section_h2,
    cardH3: row.card_h3,
    cardType: toCardType(row.card_type),
    bodyMd: row.body_md,
    proseText: row.prose_text,
    codeText: row.code_text,
    approxTokens: row.approx_tokens,
    lineStart: row.line_start,
    lineEnd: row.line_end,
  };
}

function rowToFtsHit(row: RawSearchRow): FtsSearchHit {
  return {
    card: rowToCardRecord(row),
    docTitle: row.doc_title,
    docDisplayTitle: row.doc_display_title,
    rank: typeof row.rank === 'number' ? row.rank : 0,
  };
}

/** Quotes a single token or phrase safely for SQLite FTS5 MATCH queries. */
export function escapeFtsToken(input: string): string {
  return `"${input.replaceAll('"', '""')}"`;
}

function toSafeFtsFallbackQuery(raw: string): string {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0);
  return tokens.map(escapeFtsToken).join(' ');
}

function fallbackTokenizeCard(doc: ParsedDoc, card: ParsedCard): TokenizedCard {
  const title = doc.displayTitle || doc.title || doc.id;
  return {
    ...card,
    docTitleSeg: title,
    sectionH2Seg: card.sectionH2,
    cardH3Seg: card.cardH3,
    proseTextSeg: card.proseText,
    codeTextSeg: card.codeText,
    trigramText: [card.sectionH2, card.cardH3, card.proseText, card.codeText].filter(Boolean).join('\n'),
  };
}

const SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS files (
  rel_path TEXT PRIMARY KEY,
  mtime_ms REAL NOT NULL,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS docs (
  id TEXT PRIMARY KEY,
  rel_path TEXT NOT NULL,
  title TEXT NOT NULL,
  display_title TEXT NOT NULL,
  category TEXT NOT NULL,
  categories_json TEXT NOT NULL,
  tags_json TEXT NOT NULL,
  aliases_json TEXT NOT NULL,
  is_wip INTEGER NOT NULL DEFAULT 0,
  intro TEXT NOT NULL DEFAULT '',
  section_count INTEGER NOT NULL DEFAULT 0,
  card_count INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  has_shortcuts INTEGER NOT NULL DEFAULT 0,
  source_type TEXT NOT NULL DEFAULT 'fallback',
  warnings_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_docs_category ON docs(category);

CREATE TABLE IF NOT EXISTS cards (
  card_id TEXT PRIMARY KEY,
  doc_id TEXT NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
  section_idx INTEGER NOT NULL,
  card_idx INTEGER NOT NULL,
  part_idx INTEGER NOT NULL DEFAULT 0,
  section_h2 TEXT NOT NULL DEFAULT '',
  card_h3 TEXT NOT NULL DEFAULT '',
  card_type TEXT NOT NULL DEFAULT 'text',
  body_md TEXT NOT NULL,
  prose_text TEXT NOT NULL DEFAULT '',
  code_text TEXT NOT NULL DEFAULT '',
  approx_tokens INTEGER NOT NULL DEFAULT 0,
  line_start INTEGER NOT NULL DEFAULT 1,
  line_end INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS idx_cards_doc_order ON cards(doc_id, section_idx, card_idx, part_idx);
CREATE INDEX IF NOT EXISTS idx_cards_doc_type ON cards(doc_id, card_type);

CREATE TABLE IF NOT EXISTS doc_links (
  from_doc_id TEXT NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
  to_doc_id TEXT NOT NULL,
  PRIMARY KEY (from_doc_id, to_doc_id)
);

CREATE INDEX IF NOT EXISTS idx_doc_links_to ON doc_links(to_doc_id);

CREATE VIRTUAL TABLE IF NOT EXISTS cards_fts USING fts5(
  card_id UNINDEXED,
  doc_id UNINDEXED,
  doc_title,
  section_h2,
  card_h3,
  prose_text,
  code_text,
  tokenize="unicode61 remove_diacritics 2 tokenchars '-_+#./:'"
);

CREATE VIRTUAL TABLE IF NOT EXISTS cards_trigram USING fts5(
  card_id UNINDEXED,
  doc_id UNINDEXED,
  content,
  tokenize="trigram"
);
`;

const DROP_ALL_DDL = `
DROP TABLE IF EXISTS cards_trigram;
DROP TABLE IF EXISTS cards_fts;
DROP TABLE IF EXISTS doc_links;
DROP TABLE IF EXISTS cards;
DROP TABLE IF EXISTS docs;
DROP TABLE IF EXISTS files;
DROP TABLE IF EXISTS meta;
`;

/**
 * Typed SQLite index store backed by Node's built-in `node:sqlite` (`DatabaseSync`).
 *
 * Uses WAL mode, `BEGIN IMMEDIATE` write transactions with busy-retry,
 * `PRAGMA user_version` schema versioning, and dual FTS5 indexes
 * (`unicode61` pre-segmented + `trigram`).
 */
export class IndexDatabase {
  public readonly dbPath: string;
  private db: DatabaseSync | null = null;
  private txDepth = 0;
  private schemaResetOnOpen = false;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
  }

  /** Opens the database, configures WAL/pragmas, and ensures schema matches `SCHEMA_VERSION`. */
  public open(): this {
    if (this.db !== null) return this;

    if (this.dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    }

    const db = new DatabaseSync(this.dbPath);
    this.db = db;

    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec('PRAGMA foreign_keys = ON;');

    const versionRow = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
    const currentVersion = typeof versionRow?.user_version === 'number' ? versionRow.user_version : 0;

    if (currentVersion === 0) {
      this.transaction(() => {
        db.exec(SCHEMA_DDL);
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
      });
      this.schemaResetOnOpen = false;
    } else if (currentVersion !== SCHEMA_VERSION) {
      this.resetAll();
      this.schemaResetOnOpen = true;
    } else {
      // Ensure all tables exist even if someone partially initialized a file.
      this.transaction(() => {
        db.exec(SCHEMA_DDL);
      });
      this.schemaResetOnOpen = false;
    }

    return this;
  }

  /** Returns true if the underlying SQLite handle is currently open. */
  public isOpen(): boolean {
    return this.db !== null;
  }

  /** True when `open()` detected a mismatched `user_version` and rebuilt the schema. */
  public wasSchemaReset(): boolean {
    return this.schemaResetOnOpen;
  }

  /** Closes the database cleanly. Safe to call multiple times. */
  public close(): void {
    if (this.db !== null) {
      this.db.close();
      this.db = null;
      this.txDepth = 0;
    }
  }

  /**
   * Executes `fn` inside a `BEGIN IMMEDIATE` transaction (or nested SAVEPOINT).
   * Retries top-level `BEGIN IMMEDIATE` when another process briefly holds the write lock.
   */
  public transaction<T>(fn: () => T): T {
    const db = this.requireDb();
    if (this.txDepth > 0) {
      const savepoint = `sp_${this.txDepth}`;
      this.txDepth += 1;
      db.exec(`SAVEPOINT ${savepoint}`);
      try {
        const result = fn();
        db.exec(`RELEASE SAVEPOINT ${savepoint}`);
        return result;
      } catch (err) {
        try {
          db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
          db.exec(`RELEASE SAVEPOINT ${savepoint}`);
        } catch {
          // Preserve original error if rollback fails.
        }
        throw err;
      } finally {
        this.txDepth -= 1;
      }
    }

    for (let attempt = 0; ; attempt += 1) {
      try {
        db.exec('BEGIN IMMEDIATE');
        break;
      } catch (err) {
        if (attempt < MAX_BUSY_RETRIES && isSqliteBusyError(err)) {
          sleepSync(BUSY_BACKOFF_BASE_MS * (attempt + 1));
          continue;
        }
        throw err;
      }
    }

    this.txDepth = 1;
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Preserve original error.
      }
      throw err;
    } finally {
      this.txDepth = 0;
    }
  }

  /** Drops and recreates all tables and virtual tables, resetting `user_version`. */
  public resetAll(): void {
    const db = this.requireDb();
    this.transaction(() => {
      db.exec(DROP_ALL_DDL);
      db.exec(SCHEMA_DDL);
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
    });
  }

  /** Loads the full tracked file manifest keyed by repo-relative POSIX path. */
  public getFileManifest(): Map<string, FileManifestEntry> {
    const db = this.requireDb();
    const rows = db
      .prepare('SELECT rel_path, mtime_ms, size_bytes, sha256 FROM files ORDER BY rel_path ASC')
      .all() as unknown as RawFileRow[];
    const map = new Map<string, FileManifestEntry>();
    for (const row of rows) {
      map.set(row.rel_path, {
        relPath: row.rel_path,
        mtimeMs: row.mtime_ms,
        sizeBytes: row.size_bytes,
        sha256: row.sha256,
      });
    }
    return map;
  }

  /** Inserts or updates a file manifest entry. */
  public upsertFile(entry: FileManifestEntry): void {
    const db = this.requireDb();
    db.prepare(
      `INSERT INTO files (rel_path, mtime_ms, size_bytes, sha256)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(rel_path) DO UPDATE SET
         mtime_ms = excluded.mtime_ms,
         size_bytes = excluded.size_bytes,
         sha256 = excluded.sha256`,
    ).run(entry.relPath, entry.mtimeMs, entry.sizeBytes, entry.sha256);
  }

  /** Removes a file entry from the manifest. */
  public deleteFile(relPath: string): void {
    const db = this.requireDb();
    db.prepare('DELETE FROM files WHERE rel_path = ?').run(relPath);
  }

  /**
   * Atomically upserts a parsed document, its cards, its outgoing doc links,
   * and both FTS5 shadow indexes (`cards_fts` and `cards_trigram`).
   */
  public upsertDocAndCards(
    doc: ParsedDoc,
    tokenizedCards?: readonly TokenizedCard[],
    relPath?: string,
  ): void {
    const db = this.requireDb();
    const cardsToStore: readonly TokenizedCard[] =
      tokenizedCards !== undefined
        ? tokenizedCards
        : doc.cards.map((card) => fallbackTokenizeCard(doc, card));

    const distinctSections = new Set<number>();
    for (const card of cardsToStore) {
      distinctSections.add(card.sectionIdx);
    }

    const effectiveRelPath = relPath ?? `docs/${doc.id}.md`;
    const nowIso = new Date().toISOString();

    this.transaction(() => {
      // Virtual FTS5 tables do not support ON DELETE CASCADE; clear them explicitly.
      db.prepare('DELETE FROM cards_fts WHERE doc_id = ?').run(doc.id);
      db.prepare('DELETE FROM cards_trigram WHERE doc_id = ?').run(doc.id);
      db.prepare('DELETE FROM doc_links WHERE from_doc_id = ?').run(doc.id);
      db.prepare('DELETE FROM cards WHERE doc_id = ?').run(doc.id);

      db.prepare(
        `INSERT INTO docs (
          id, rel_path, title, display_title, category,
          categories_json, tags_json, aliases_json, is_wip, intro,
          section_count, card_count, total_tokens, has_shortcuts,
          source_type, warnings_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          rel_path = excluded.rel_path,
          title = excluded.title,
          display_title = excluded.display_title,
          category = excluded.category,
          categories_json = excluded.categories_json,
          tags_json = excluded.tags_json,
          aliases_json = excluded.aliases_json,
          is_wip = excluded.is_wip,
          intro = excluded.intro,
          section_count = excluded.section_count,
          card_count = excluded.card_count,
          total_tokens = excluded.total_tokens,
          has_shortcuts = excluded.has_shortcuts,
          source_type = excluded.source_type,
          warnings_json = excluded.warnings_json,
          updated_at = excluded.updated_at`,
      ).run(
        doc.id,
        effectiveRelPath,
        doc.title,
        doc.displayTitle,
        doc.category,
        JSON.stringify(doc.categories),
        JSON.stringify(doc.tags),
        JSON.stringify(doc.aliases ?? []),
        doc.isWip ? 1 : 0,
        doc.intro,
        distinctSections.size,
        cardsToStore.length,
        doc.totalTokens,
        doc.hasShortcuts ? 1 : 0,
        doc.sourceType,
        JSON.stringify(doc.warnings),
        nowIso,
      );

      const insertCard = db.prepare(
        `INSERT INTO cards (
          card_id, doc_id, section_idx, card_idx, part_idx,
          section_h2, card_h3, card_type, body_md, prose_text,
          code_text, approx_tokens, line_start, line_end
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      const insertFts = db.prepare(
        `INSERT INTO cards_fts (
          card_id, doc_id, doc_title, section_h2, card_h3, prose_text, code_text
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );

      const insertTrigram = db.prepare(
        `INSERT INTO cards_trigram (card_id, doc_id, content) VALUES (?, ?, ?)`,
      );

      for (const card of cardsToStore) {
        insertCard.run(
          card.cardId,
          card.docId,
          card.sectionIdx,
          card.cardIdx,
          card.partIdx,
          card.sectionH2,
          card.cardH3,
          card.cardType,
          card.bodyMd,
          card.proseText,
          card.codeText,
          card.approxTokens,
          card.lineStart,
          card.lineEnd,
        );

        insertFts.run(
          card.cardId,
          card.docId,
          card.docTitleSeg,
          card.sectionH2Seg,
          card.cardH3Seg,
          card.proseTextSeg,
          card.codeTextSeg,
        );

        insertTrigram.run(card.cardId, card.docId, card.trigramText);
      }

      const uniqueLinks = new Set<string>();
      for (const target of doc.links) {
        const cleaned = target.trim();
        if (cleaned.length > 0 && cleaned !== doc.id) {
          uniqueLinks.add(cleaned);
        }
      }

      if (uniqueLinks.size > 0) {
        const insertLink = db.prepare(
          'INSERT OR IGNORE INTO doc_links (from_doc_id, to_doc_id) VALUES (?, ?)',
        );
        for (const target of uniqueLinks) {
          insertLink.run(doc.id, target);
        }
      }
    });
  }

  /** Atomically deletes a document and all associated cards, links, and FTS rows. */
  public deleteDoc(docId: string): void {
    const db = this.requireDb();
    this.transaction(() => {
      db.prepare('DELETE FROM cards_fts WHERE doc_id = ?').run(docId);
      db.prepare('DELETE FROM cards_trigram WHERE doc_id = ?').run(docId);
      db.prepare('DELETE FROM doc_links WHERE from_doc_id = ?').run(docId);
      db.prepare('DELETE FROM cards WHERE doc_id = ?').run(docId);
      db.prepare('DELETE FROM docs WHERE id = ?').run(docId);
    });
  }

  /** Fetches a single document record by bare slug ID, or `null` if not found. */
  public getDoc(docId: string): DocRecord | null {
    const db = this.requireDb();
    const row = db
      .prepare('SELECT * FROM docs WHERE id = ?')
      .get(docId) as unknown as RawDocRow | undefined;
    return row ? rowToDocRecord(row) : null;
  }

  /** Lists all indexed documents, optionally filtered by category and/or tag. */
  public listDocs(filter?: { category?: string; tag?: string }): DocRecord[] {
    const db = this.requireDb();
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];

    if (filter?.category) {
      clauses.push(
        `(LOWER(category) = LOWER(?) OR EXISTS (SELECT 1 FROM json_each(categories_json) WHERE LOWER(value) = LOWER(?)))`,
      );
      params.push(filter.category, filter.category);
    }

    if (filter?.tag) {
      clauses.push(
        `EXISTS (SELECT 1 FROM json_each(tags_json) WHERE LOWER(value) = LOWER(?))`,
      );
      params.push(filter.tag);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = db
      .prepare(`SELECT * FROM docs ${whereSql} ORDER BY id ASC`)
      .all(...params) as unknown as RawDocRow[];
    return rows.map(rowToDocRecord);
  }

  /** Fetches cards for a document in canonical document order, with optional section/type filters. */
  public getDocCards(
    docId: string,
    filter?: { section?: string; cardType?: CardType },
  ): CardRecord[] {
    const db = this.requireDb();
    const clauses: string[] = ['doc_id = ?'];
    const params: SQLInputValue[] = [docId];

    if (filter?.section) {
      clauses.push(`LOWER(section_h2) LIKE '%' || LOWER(?) || '%'`);
      params.push(filter.section);
    }

    if (filter?.cardType) {
      clauses.push('card_type = ?');
      params.push(filter.cardType);
    }

    const rows = db
      .prepare(
        `SELECT * FROM cards
         WHERE ${clauses.join(' AND ')}
         ORDER BY section_idx ASC, card_idx ASC, part_idx ASC`,
      )
      .all(...params) as unknown as RawCardRow[];
    return rows.map(rowToCardRecord);
  }

  /** Returns outgoing related cheatsheet slugs referenced by `docId`. */
  public getDocLinks(docId: string): string[] {
    const db = this.requireDb();
    const rows = db
      .prepare('SELECT to_doc_id FROM doc_links WHERE from_doc_id = ? ORDER BY to_doc_id ASC')
      .all(docId) as unknown as Array<{ to_doc_id: string }>;
    return rows.map((row) => row.to_doc_id);
  }

  /** Returns all outgoing internal doc links across the entire corpus (used by drift doctor). */
  public getAllDocLinks(): Array<{ fromDocId: string; toDocId: string }> {
    const db = this.requireDb();
    const rows = db
      .prepare('SELECT from_doc_id, to_doc_id FROM doc_links ORDER BY from_doc_id ASC, to_doc_id ASC')
      .all() as unknown as Array<{ from_doc_id: string; to_doc_id: string }>;
    return rows.map((row) => ({ fromDocId: row.from_doc_id, toDocId: row.to_doc_id }));
  }

  /** Reads a key from the `meta` table, or returns `null` if unset. */
  public getMeta(key: string): string | null {
    const db = this.requireDb();
    const row = db
      .prepare('SELECT value FROM meta WHERE key = ?')
      .get(key) as { value?: string } | undefined;
    return typeof row?.value === 'string' ? row.value : null;
  }

  /** Upserts a key/value pair into the `meta` table. */
  public setMeta(key: string, value: string): void {
    const db = this.requireDb();
    db.prepare(
      `INSERT INTO meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(key, value);
  }

  /** Deletes a key from the `meta` table. */
  public deleteMeta(key: string): void {
    const db = this.requireDb();
    db.prepare('DELETE FROM meta WHERE key = ?').run(key);
  }

  /**
   * Executes a BM25-ranked query against `cards_fts` (`unicode61` segmented index).
   * Lower (more negative) `rank` indicates a stronger match.
   */
  public searchFts(ftsQuery: string, options: FtsSearchOptions = {}): FtsSearchHit[] {
    const trimmed = ftsQuery.trim();
    if (trimmed.length === 0) return [];

    const db = this.requireDb();
    const w: FtsWeights = {
      ...DEFAULT_FTS_WEIGHTS,
      ...options.weights,
    };

    const clauses: string[] = ['cards_fts MATCH ?'];
    const params: SQLInputValue[] = [trimmed];
    this.appendSearchFilters(clauses, params, options);

    const limit = Math.max(1, Math.min(options.limit ?? 50, 500));
    params.push(limit);

    const sql = `
      SELECT
        c.*,
        d.title AS doc_title,
        d.display_title AS doc_display_title,
        bm25(cards_fts, 0.0, 0.0, ${w.docTitle}, ${w.sectionH2}, ${w.cardH3}, ${w.proseText}, ${w.codeText}) AS rank
      FROM cards_fts
      JOIN cards c ON c.card_id = cards_fts.card_id
      JOIN docs d ON d.id = c.doc_id
      WHERE ${clauses.join(' AND ')}
      ORDER BY rank ASC, c.section_idx ASC, c.card_idx ASC, c.part_idx ASC
      LIMIT ?
    `;

    const stmt = db.prepare(sql);
    try {
      const rows = stmt.all(...params) as unknown as RawSearchRow[];
      return rows.map(rowToFtsHit);
    } catch (err) {
      if (err instanceof Error && err.message.toLowerCase().includes('fts5: syntax error')) {
        const safeExpr = toSafeFtsFallbackQuery(trimmed);
        if (safeExpr.length === 0 || safeExpr === trimmed) return [];
        const fallbackParams: SQLInputValue[] = [safeExpr, ...params.slice(1)];
        const rows = stmt.all(...fallbackParams) as unknown as RawSearchRow[];
        return rows.map(rowToFtsHit);
      }
      throw err;
    }
  }

  /**
   * Executes a substring/CLI-flag fallback query against `cards_trigram`.
   * Unless `options.rawQuery` is true, `trigramQuery` is escaped as an exact phrase
   * and queries shorter than 3 characters return `[]`.
   */
  public searchTrigram(trigramQuery: string, options: TrigramSearchOptions = {}): FtsSearchHit[] {
    const trimmed = trigramQuery.trim();
    if (trimmed.length === 0) return [];
    if (!options.rawQuery && Array.from(trimmed).length < 3) return [];

    const db = this.requireDb();
    const matchExpr = options.rawQuery ? trimmed : escapeFtsToken(trimmed);

    const clauses: string[] = ['cards_trigram MATCH ?'];
    const params: SQLInputValue[] = [matchExpr];
    this.appendSearchFilters(clauses, params, options);

    const limit = Math.max(1, Math.min(options.limit ?? 50, 500));
    params.push(limit);

    const sql = `
      SELECT
        c.*,
        d.title AS doc_title,
        d.display_title AS doc_display_title,
        bm25(cards_trigram) AS rank
      FROM cards_trigram
      JOIN cards c ON c.card_id = cards_trigram.card_id
      JOIN docs d ON d.id = c.doc_id
      WHERE ${clauses.join(' AND ')}
      ORDER BY rank ASC, c.section_idx ASC, c.card_idx ASC, c.part_idx ASC
      LIMIT ?
    `;

    const stmt = db.prepare(sql);
    try {
      const rows = stmt.all(...params) as unknown as RawSearchRow[];
      return rows.map(rowToFtsHit);
    } catch (err) {
      if (err instanceof Error && err.message.toLowerCase().includes('fts5: syntax error')) {
        const safeExpr = toSafeFtsFallbackQuery(trimmed);
        if (safeExpr.length === 0 || safeExpr === trimmed) return [];
        const fallbackParams: SQLInputValue[] = [safeExpr, ...params.slice(1)];
        const rows = stmt.all(...fallbackParams) as unknown as RawSearchRow[];
        return rows.map(rowToFtsHit);
      }
      throw err;
    }
  }

  /** Computes aggregate counts and last sync timestamp from the index. */
  public getStats(): DbStats {
    const db = this.requireDb();
    const counts = db
      .prepare(
        `SELECT
          (SELECT COUNT(*) FROM docs) AS doc_count,
          (SELECT COUNT(*) FROM cards) AS card_count,
          (SELECT COUNT(*) FROM files) AS file_count,
          (SELECT COUNT(*) FROM doc_links) AS link_count,
          (SELECT COUNT(DISTINCT category) FROM docs WHERE category != '') AS category_count,
          (SELECT COALESCE(SUM(total_tokens), 0) FROM docs) AS total_tokens`,
      )
      .get() as {
      doc_count: number;
      card_count: number;
      file_count: number;
      link_count: number;
      category_count: number;
      total_tokens: number;
    };

    return {
      schemaVersion: SCHEMA_VERSION,
      docCount: counts.doc_count,
      cardCount: counts.card_count,
      fileCount: counts.file_count,
      linkCount: counts.link_count,
      categoryCount: counts.category_count,
      totalTokens: counts.total_tokens,
      lastSyncAt: this.getMeta('last_sync_at'),
    };
  }

  private appendSearchFilters(
    clauses: string[],
    params: SQLInputValue[],
    options: Pick<FtsSearchOptions, 'docId' | 'section' | 'cardTypes' | 'category' | 'tag'>,
  ): void {
    if (options.docId) {
      clauses.push('c.doc_id = ?');
      params.push(options.docId);
    }

    if (options.section) {
      clauses.push(`LOWER(c.section_h2) LIKE '%' || LOWER(?) || '%'`);
      params.push(options.section);
    }

    if (options.cardTypes && options.cardTypes.length > 0) {
      const placeholders = options.cardTypes.map(() => '?').join(', ');
      clauses.push(`c.card_type IN (${placeholders})`);
      for (const ct of options.cardTypes) {
        params.push(ct);
      }
    }

    if (options.category) {
      clauses.push(
        `(LOWER(d.category) = LOWER(?) OR EXISTS (SELECT 1 FROM json_each(d.categories_json) WHERE LOWER(value) = LOWER(?)))`,
      );
      params.push(options.category, options.category);
    }

    if (options.tag) {
      clauses.push(
        `EXISTS (SELECT 1 FROM json_each(d.tags_json) WHERE LOWER(value) = LOWER(?))`,
      );
      params.push(options.tag);
    }
  }

  private requireDb(): DatabaseSync {
    if (this.db === null) {
      throw new Error(`IndexDatabase is not open (dbPath=${this.dbPath}). Call open() first.`);
    }
    return this.db;
  }
}
