import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Logger } from '../config.js';
import type { IndexDatabase } from './db.js';
import {
  parseMarkdownDoc,
  parseReadmeCatalog,
  tokenizeDocCards,
} from '../parser/index.js';
import { getGitInfo } from '../sync/upstream.js';
import type {
  CatalogEntry,
  DocRecord,
  FileManifestEntry,
  IndexStatus,
  ParsedDoc,
  ServerConfig,
  SyncSummary,
  TokenizedCard,
} from '../types.js';

interface DiskFileStat {
  slug: string;
  relPath: string;
  absPath: string;
  mtimeMs: number;
  sizeBytes: number;
}

function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function statChanged(tracked: FileManifestEntry | undefined, mtimeMs: number, sizeBytes: number): boolean {
  if (!tracked) return true;
  return Math.trunc(tracked.mtimeMs) !== Math.trunc(mtimeMs) || tracked.sizeBytes !== sizeBytes;
}

function catalogDiffersFromDoc(doc: DocRecord, entry: CatalogEntry | undefined): boolean {
  if (!entry) {
    return doc.sourceType === 'readme-catalog';
  }
  if (doc.sourceType !== 'readme-catalog') return true;
  if (doc.displayTitle !== entry.displayTitle) return true;
  if (doc.category !== entry.primaryCategory) return true;
  if (doc.isWip !== entry.isWip) return true;
  if (!arraysEqual(doc.categories, entry.categories)) return true;
  if (!arraysEqual(doc.tags, entry.tags)) return true;
  if (!arraysEqual(doc.aliases, entry.aliases)) return true;
  return false;
}

function scanDiskDocs(referenceRoot: string): {
  hasReadme: boolean;
  readmePath: string;
  readmeStat: { mtimeMs: number; sizeBytes: number } | null;
  diskDocs: DiskFileStat[];
} {
  const readmePath = path.join(referenceRoot, 'README.md');
  let hasReadme = false;
  let readmeStat: { mtimeMs: number; sizeBytes: number } | null = null;
  if (fs.existsSync(readmePath)) {
    const stat = fs.statSync(readmePath);
    if (stat.isFile()) {
      hasReadme = true;
      readmeStat = { mtimeMs: stat.mtimeMs, sizeBytes: stat.size };
    }
  }

  const docsDir = path.join(referenceRoot, 'docs');
  const diskDocs: DiskFileStat[] = [];

  if (fs.existsSync(docsDir)) {
    const entries = fs.readdirSync(docsDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const slug = entry.name.slice(0, -3);
      const relPath = `docs/${entry.name}`;
      const absPath = path.join(docsDir, entry.name);
      const stat = fs.statSync(absPath);
      diskDocs.push({
        slug,
        relPath,
        absPath,
        mtimeMs: stat.mtimeMs,
        sizeBytes: stat.size,
      });
    }
  }

  return { hasReadme, readmePath, readmeStat, diskDocs };
}

/**
 * Incrementally synchronizes `referenceRoot` (`README.md` + `docs/*.md`) into `IndexDatabase`.
 *
 * Warm-hit optimization: when schema matches and every tracked file's `(mtimeMs, sizeBytes)`
 * is unchanged with no added/removed files, returns immediately with 0 file reads, 0 hashes,
 * and 0 Markdown parses.
 */
export function syncIndex(
  db: IndexDatabase,
  referenceRoot: string,
  opts?: { force?: boolean; logger?: Logger },
): SyncSummary {
  const startMs = performance.now();
  const force = opts?.force === true;
  const log = opts?.logger;

  const manifest = db.getFileManifest();
  const schemaReset = db.wasSchemaReset() && manifest.size === 0;
  const { hasReadme, readmePath, readmeStat, diskDocs } = scanDiskDocs(referenceRoot);

  // Fast warm-hit check: zero file reads, zero SHA-256, zero parses.
  if (!force && !schemaReset) {
    const trackedReadme = manifest.get('README.md');
    const readmeMatches = hasReadme
      ? readmeStat !== null && !statChanged(trackedReadme, readmeStat.mtimeMs, readmeStat.sizeBytes)
      : trackedReadme === undefined;

    if (readmeMatches) {
      const expectedManifestCount = diskDocs.length + (hasReadme ? 1 : 0);
      if (manifest.size === expectedManifestCount) {
        let allDocsMatch = true;
        for (const item of diskDocs) {
          if (statChanged(manifest.get(item.relPath), item.mtimeMs, item.sizeBytes)) {
            allDocsMatch = false;
            break;
          }
        }

        if (allDocsMatch) {
          const stats = db.getStats();
          if (stats.docCount === diskDocs.length) {
            const durationMs = Math.max(0, Math.round(performance.now() - startMs));
            log?.debug('Index warm-hit (0 parses)', { docs: stats.docCount, durationMs });
            return {
              added: 0,
              updated: 0,
              removed: 0,
              unchanged: diskDocs.length,
              totalDocs: stats.docCount,
              totalCards: stats.cardCount,
              catalogChanged: false,
              schemaReset: false,
              durationMs,
              warnings: [],
            };
          }
        }
      }
    }
  }

  const warnings: string[] = [];
  const existingDocs = db.listDocs();
  const existingById = new Map(existingDocs.map((doc) => [doc.id, doc]));
  const diskRelPaths = new Set<string>(diskDocs.map((item) => item.relPath));
  const diskSlugs = new Set<string>(diskDocs.map((item) => item.slug));

  // Evaluate README.md catalog changes.
  let catalogChanged = false;
  let catalogEntries = new Map<string, CatalogEntry>();
  let catalogLoaded = false;
  let readmeManifestUpdate: FileManifestEntry | null = null;
  let deleteReadmeManifest = false;

  const loadCatalog = (rawContent?: string): void => {
    if (catalogLoaded || !hasReadme) return;
    const text = rawContent ?? fs.readFileSync(readmePath, 'utf8');
    const parsedCatalog = parseReadmeCatalog(text);
    catalogEntries = parsedCatalog.entries;
    for (const w of parsedCatalog.warnings) {
      warnings.push(`README.md: ${w}`);
    }
    catalogLoaded = true;
  };

  const trackedReadme = manifest.get('README.md');
  if (hasReadme && readmeStat !== null) {
    if (force || statChanged(trackedReadme, readmeStat.mtimeMs, readmeStat.sizeBytes)) {
      const buf = fs.readFileSync(readmePath);
      const sha = sha256Buffer(buf);
      readmeManifestUpdate = {
        relPath: 'README.md',
        mtimeMs: readmeStat.mtimeMs,
        sizeBytes: readmeStat.sizeBytes,
        sha256: sha,
      };
      if (force || !trackedReadme || trackedReadme.sha256 !== sha) {
        catalogChanged = true;
        loadCatalog(buf.toString('utf8'));
      }
    }
  } else if (!hasReadme && trackedReadme) {
    catalogChanged = true;
    deleteReadmeManifest = true;
  }

  // Determine which existing docs had catalog metadata changes due to README.md edits.
  const catalogAffectedSlugs = new Set<string>();
  if (catalogChanged && !force) {
    for (const [slug, doc] of existingById) {
      if (!diskSlugs.has(slug)) continue;
      if (catalogDiffersFromDoc(doc, catalogEntries.get(slug))) {
        catalogAffectedSlugs.add(slug);
      }
    }
  }

  const docsToUpsert: Array<{
    doc: ParsedDoc;
    tokenizedCards: TokenizedCard[];
    fileEntry: FileManifestEntry;
  }> = [];
  const mtimeOnlyUpdates: FileManifestEntry[] = [];

  let added = 0;
  let updated = 0;
  let unchanged = 0;

  for (const item of diskDocs) {
    const tracked = manifest.get(item.relPath);
    const hasExistingDoc = existingById.has(item.slug);
    const needsInspect =
      force ||
      !hasExistingDoc ||
      statChanged(tracked, item.mtimeMs, item.sizeBytes) ||
      catalogAffectedSlugs.has(item.slug);

    if (!needsInspect) {
      unchanged += 1;
      continue;
    }

    const buf = fs.readFileSync(item.absPath);
    const sha = sha256Buffer(buf);
    const contentUnchanged =
      !force &&
      hasExistingDoc &&
      tracked !== undefined &&
      tracked.sha256 === sha &&
      !catalogAffectedSlugs.has(item.slug);

    if (contentUnchanged) {
      mtimeOnlyUpdates.push({
        relPath: item.relPath,
        mtimeMs: item.mtimeMs,
        sizeBytes: item.sizeBytes,
        sha256: sha,
      });
      unchanged += 1;
      continue;
    }

    // Lazily load README catalog once if at least one document needs parsing.
    if (hasReadme && !catalogLoaded) {
      loadCatalog();
    }

    const rawMarkdown = buf.toString('utf8');
    const parsed = parseMarkdownDoc(item.slug, rawMarkdown, catalogEntries.get(item.slug));
    const tokenizedCards = tokenizeDocCards(parsed);

    for (const w of parsed.warnings) {
      warnings.push(`${item.slug}: ${w}`);
    }

    docsToUpsert.push({
      doc: parsed,
      tokenizedCards,
      fileEntry: {
        relPath: item.relPath,
        mtimeMs: item.mtimeMs,
        sizeBytes: item.sizeBytes,
        sha256: sha,
      },
    });

    if (hasExistingDoc) {
      updated += 1;
    } else {
      added += 1;
    }
  }

  // Identify removed documents and stale manifest paths.
  const removedDocIds: string[] = [];
  for (const doc of existingDocs) {
    if (!diskSlugs.has(doc.id)) {
      removedDocIds.push(doc.id);
    }
  }

  const staleManifestPaths: string[] = [];
  for (const relPath of manifest.keys()) {
    if (relPath === 'README.md') {
      if (!hasReadme) staleManifestPaths.push(relPath);
      continue;
    }
    if (!diskRelPaths.has(relPath)) {
      staleManifestPaths.push(relPath);
    }
  }

  const hasMutations =
    force ||
    readmeManifestUpdate !== null ||
    deleteReadmeManifest ||
    mtimeOnlyUpdates.length > 0 ||
    docsToUpsert.length > 0 ||
    removedDocIds.length > 0 ||
    staleManifestPaths.length > 0;

  if (hasMutations) {
    db.transaction(() => {
      if (force) {
        db.resetAll();
      }

      if (readmeManifestUpdate !== null) {
        db.upsertFile(readmeManifestUpdate);
      } else if (deleteReadmeManifest) {
        db.deleteFile('README.md');
      }

      for (const entry of mtimeOnlyUpdates) {
        db.upsertFile(entry);
      }

      for (const batchItem of docsToUpsert) {
        db.upsertDocAndCards(batchItem.doc, batchItem.tokenizedCards, batchItem.fileEntry.relPath);
        db.upsertFile(batchItem.fileEntry);
      }

      if (!force) {
        for (const docId of removedDocIds) {
          db.deleteDoc(docId);
        }
        for (const relPath of staleManifestPaths) {
          db.deleteFile(relPath);
        }
      }

      db.setMeta('last_sync_at', new Date().toISOString());
    });
  }

  const stats = db.getStats();
  const durationMs = Math.max(0, Math.round(performance.now() - startMs));
  log?.info('Index sync complete', {
    added,
    updated,
    removed: removedDocIds.length,
    unchanged,
    totalDocs: stats.docCount,
    totalCards: stats.cardCount,
    catalogChanged,
    durationMs,
  });

  return {
    added,
    updated,
    removed: removedDocIds.length,
    unchanged,
    totalDocs: stats.docCount,
    totalCards: stats.cardCount,
    catalogChanged,
    schemaReset,
    durationMs,
    warnings,
  };
}

const WATCH_DEBOUNCE_MS = 300;

/**
 * Manages live index freshness for long-lived MCP server processes.
 *
 * Combines:
 * 1. Throttled TTL stat checks on `ensureFresh()` (default 15s) so upstream `git pull`
 *    changes are picked up automatically with near-zero per-query overhead.
 * 2. Optional debounced `fs.watch` on `docs/` and `README.md` (with graceful Windows error
 *    handling and `persistent: false` so background watchers never block process exit).
 */
export class LiveIndexManager {
  private readonly db: IndexDatabase;
  private readonly config: ServerConfig;
  private readonly logger?: Logger;

  private watchers: fs.FSWatcher[] = [];
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private dirty = false;
  private lastCheckedAtMs = 0;
  private lastCheckedAtIso: string | null = null;
  private closed = false;

  constructor(db: IndexDatabase, config: ServerConfig, logger?: Logger) {
    this.db = db;
    this.config = config;
    this.logger = logger;
  }

  /** Performs the initial startup sync (incremental unless `force` is true). */
  public initialSync(force = false): SyncSummary {
    const summary = syncIndex(this.db, this.config.referenceRoot, {
      force,
      logger: this.logger,
    });
    this.dirty = false;
    this.lastCheckedAtMs = Date.now();
    this.lastCheckedAtIso = new Date(this.lastCheckedAtMs).toISOString();
    return summary;
  }

  /** Starts debounced `fs.watch` monitors on `docs/` and `README.md` (safe on Windows). */
  public startWatching(): void {
    if (this.closed || this.watchers.length > 0) return;

    const docsDir = path.join(this.config.referenceRoot, 'docs');
    if (fs.existsSync(docsDir)) {
      this.attachWatcher(docsDir, (filename) => {
        if (filename !== null && !filename.endsWith('.md')) return;
        this.markDirtyAndScheduleSync();
      });
    }

    if (fs.existsSync(this.config.referenceRoot)) {
      this.attachWatcher(this.config.referenceRoot, (filename) => {
        if (filename !== null && filename.toLowerCase() !== 'readme.md') return;
        this.markDirtyAndScheduleSync();
      });
    }
  }

  /** Stops all active file watchers and clears any pending debounce timer. */
  public stopWatching(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }

    for (const watcher of this.watchers) {
      try {
        watcher.close();
      } catch {
        // Ignore platform watcher close errors.
      }
    }
    this.watchers = [];
  }

  /**
   * Ensures the index is fresh.
   *
   * Skips disk scanning when within `config.refreshTtlMs` and no file-watch dirty event
   * has occurred (returning `null`). Otherwise runs an incremental sync and returns its summary.
   */
  public ensureFresh(): SyncSummary | null {
    if (this.closed) return null;

    const now = Date.now();
    if (
      !this.dirty &&
      this.lastCheckedAtMs > 0 &&
      this.config.refreshTtlMs > 0 &&
      now - this.lastCheckedAtMs < this.config.refreshTtlMs
    ) {
      return null;
    }

    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }

    const summary = syncIndex(this.db, this.config.referenceRoot, {
      force: false,
      logger: this.logger,
    });
    this.dirty = false;
    this.lastCheckedAtMs = Date.now();
    this.lastCheckedAtIso = new Date(this.lastCheckedAtMs).toISOString();
    return summary;
  }

  /** Forces a full index rebuild regardless of file mtimes or TTL. */
  public forceSync(): SyncSummary {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }

    const summary = syncIndex(this.db, this.config.referenceRoot, {
      force: true,
      logger: this.logger,
    });
    this.dirty = false;
    this.lastCheckedAtMs = Date.now();
    this.lastCheckedAtIso = new Date(this.lastCheckedAtMs).toISOString();
    return summary;
  }

  /** Returns live index health, counts, freshness state, and upstream git info. */
  public getStatus(): IndexStatus {
    const stats = this.db.getStats();
    const docs = this.db.listDocs();
    const warningCount = docs.reduce((sum, doc) => sum + doc.warnings.length, 0);
    const isStale = this.dirty || this.detectDiskStaleness();

    return {
      schemaVersion: stats.schemaVersion,
      dbPath: this.db.dbPath,
      referenceRoot: this.config.referenceRoot,
      docCount: stats.docCount,
      cardCount: stats.cardCount,
      categoryCount: stats.categoryCount,
      lastSyncAt: stats.lastSyncAt,
      lastCheckedAt: this.lastCheckedAtIso,
      isStale,
      git: getGitInfo(this.config.referenceRoot),
      warningCount,
    };
  }

  /** Stops watchers and marks this manager closed. */
  public close(): void {
    this.closed = true;
    this.stopWatching();
  }

  private attachWatcher(
    targetDir: string,
    onChange: (filename: string | null) => void,
  ): void {
    try {
      const watcher = fs.watch(
        targetDir,
        { persistent: false, recursive: false },
        (_eventType, filename) => {
          onChange(typeof filename === 'string' ? filename : null);
        },
      );
      watcher.on('error', (err) => {
        this.logger?.warn(`File watcher error on ${targetDir}`, err);
      });
      this.watchers.push(watcher);
    } catch (err) {
      this.logger?.warn(`Unable to start file watcher on ${targetDir}`, err);
    }
  }

  private markDirtyAndScheduleSync(): void {
    if (this.closed) return;
    this.dirty = true;

    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      if (this.closed) return;
      try {
        const summary = syncIndex(this.db, this.config.referenceRoot, {
          force: false,
          logger: this.logger,
        });
        this.dirty = false;
        this.lastCheckedAtMs = Date.now();
        this.lastCheckedAtIso = new Date(this.lastCheckedAtMs).toISOString();
        if (summary.added + summary.updated + summary.removed > 0 || summary.catalogChanged) {
          this.logger?.info('Live watcher refreshed index', {
            added: summary.added,
            updated: summary.updated,
            removed: summary.removed,
          });
        }
      } catch (err) {
        this.logger?.warn('Background watcher sync failed', err);
      }
    }, WATCH_DEBOUNCE_MS);
    this.debounceTimer.unref();
  }

  private detectDiskStaleness(): boolean {
    try {
      const manifest = this.db.getFileManifest();
      const { hasReadme, readmeStat, diskDocs } = scanDiskDocs(this.config.referenceRoot);

      const trackedReadme = manifest.get('README.md');
      if (hasReadme) {
        if (!readmeStat || statChanged(trackedReadme, readmeStat.mtimeMs, readmeStat.sizeBytes)) {
          return true;
        }
      } else if (trackedReadme) {
        return true;
      }

      if (manifest.size !== diskDocs.length + (hasReadme ? 1 : 0)) {
        return true;
      }

      for (const item of diskDocs) {
        if (statChanged(manifest.get(item.relPath), item.mtimeMs, item.sizeBytes)) {
          return true;
        }
      }
      return false;
    } catch {
      return false;
    }
  }
}
