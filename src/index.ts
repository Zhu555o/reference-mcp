#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, logger } from './config.js';
import { IndexDatabase } from './index/db.js';
import { LiveIndexManager } from './index/sync.js';
import { startHttpServer, startStdioServer } from './mcp/index.js';
import { ReferenceEngine } from './search/index.js';
import { buildDriftReport, syncUpstreamRepo } from './sync/upstream.js';
import type { DriftReport, IndexStatus, SyncSummary, UpstreamSyncResult } from './types.js';

function readPackageVersion(packageRoot: string): string {
  try {
    const raw = fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === 'string' && parsed.version.length > 0 ? parsed.version : '1.0.0';
  } catch {
    return '1.0.0';
  }
}

function writeCliStdout(text: string): void {
  process.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
}

function formatSyncSummary(summary: SyncSummary): string {
  const lines = [
    `Index sync complete (${summary.durationMs} ms):`,
    `  Docs: ${summary.totalDocs} | Cards: ${summary.totalCards}`,
    `  Added: ${summary.added}, Updated: ${summary.updated}, Removed: ${summary.removed}, Unchanged: ${summary.unchanged}`,
    `  Catalog changed: ${summary.catalogChanged ? 'yes' : 'no'} | Schema reset: ${summary.schemaReset ? 'yes' : 'no'}`,
  ];
  if (summary.warnings.length > 0) {
    lines.push(`  Warnings (${summary.warnings.length}):`);
    for (const w of summary.warnings.slice(0, 10)) {
      lines.push(`    - ${w}`);
    }
    if (summary.warnings.length > 10) {
      lines.push(`    - ... and ${summary.warnings.length - 10} more`);
    }
  }
  return lines.join('\n');
}

function formatUpstreamReport(
  upstream: UpstreamSyncResult,
  indexSummary?: SyncSummary,
  drift?: DriftReport,
): string {
  const lines = [
    `Upstream sync: ${upstream.message}`,
    `  Updated: ${upstream.updated ? 'yes' : 'no'} | HEAD: ${upstream.previousHead?.slice(0, 8) ?? 'none'} -> ${upstream.currentHead?.slice(0, 8) ?? 'none'}`,
  ];
  if (upstream.abortedReason) {
    lines.push(`  Aborted reason: ${upstream.abortedReason}`);
  }
  if (upstream.changedFiles.length > 0) {
    lines.push(`  Changed files (${upstream.changedFiles.length}): ${upstream.changedFiles.slice(0, 15).join(', ')}`);
    if (upstream.changedFiles.length > 15) {
      lines.push(`  ... and ${upstream.changedFiles.length - 15} more`);
    }
  }
  if (indexSummary) {
    lines.push('');
    lines.push(formatSyncSummary(indexSummary));
  }
  if (drift) {
    lines.push('');
    lines.push(formatDriftReport(drift));
  }
  return lines.join('\n');
}

function formatDriftReport(drift: DriftReport, status?: IndexStatus): string {
  const lines = [
    `Doctor status: ${drift.healthy ? 'HEALTHY' : 'ISSUES DETECTED'}`,
    `  Reference root: ${drift.referenceRoot}`,
    `  Docs on disk: ${drift.docCountOnDisk} | Indexed: ${drift.docCountIndexed}`,
    `  Stale files: ${drift.staleFiles.length} | Missing docs: ${drift.missingDocs.length} | Orphan docs: ${drift.orphanDocs.length}`,
    `  Unknown rehype keys: ${drift.unknownRehypeKeys.length} | Parse warnings: ${drift.parseWarnings.length} | Broken links: ${drift.brokenInternalLinks.length}`,
  ];
  if (status) {
    const gitSummary = status.git.isGitRepo
      ? `${status.git.branch ?? 'detached'} @ ${status.git.shortHash ?? 'unknown'}${status.git.isDirty ? ' (dirty)' : ''}`
      : 'not a git repository';
    lines.push(`  Git: ${gitSummary} | Cards: ${status.cardCount} | Categories: ${status.categoryCount}`);
  }
  if (drift.issues.length > 0) {
    lines.push(`  Diagnostics (${drift.issues.length}):`);
    for (const issue of drift.issues.slice(0, 20)) {
      const prefix = issue.docId ? `[${issue.severity.toUpperCase()}] [${issue.code}] (${issue.docId})` : `[${issue.severity.toUpperCase()}] [${issue.code}]`;
      lines.push(`    - ${prefix} ${issue.message}`);
    }
    if (drift.issues.length > 20) {
      lines.push(`    - ... and ${drift.issues.length - 20} more diagnostic(s)`);
    }
  }
  return lines.join('\n');
}

async function main(): Promise<void> {
  const config = loadConfig(process.argv.slice(2));
  logger.setVerbose(config.verbose);
  const version = readPackageVersion(config.packageRoot);

  const db = new IndexDatabase(config.dbPath).open();
  const manager = new LiveIndexManager(db, config, logger);

  // CLI Mode 1: --sync-upstream (with optional --doctor / --json)
  if (config.syncUpstream) {
    try {
      const upstream = await syncUpstreamRepo(config.referenceRoot);
      if (upstream.abortedReason) {
        const drift = config.doctor ? buildDriftReport(db, config.referenceRoot) : undefined;
        if (config.json) {
          writeCliStdout(JSON.stringify({ ok: false, upstream, doctor: drift }, null, 2));
        } else {
          writeCliStdout(formatUpstreamReport(upstream, undefined, drift));
        }
        process.exitCode = 1;
        return;
      }

      const indexSummary = manager.forceSync();
      const drift = config.doctor ? buildDriftReport(db, config.referenceRoot) : undefined;
      const ok = drift ? drift.healthy : true;

      if (config.json) {
        writeCliStdout(JSON.stringify({ ok, upstream, index: indexSummary, doctor: drift }, null, 2));
      } else {
        writeCliStdout(formatUpstreamReport(upstream, indexSummary, drift));
      }
      process.exitCode = ok ? 0 : 1;
      return;
    } finally {
      manager.close();
      db.close();
    }
  }

  // CLI Mode 2: --doctor (with optional --reindex / --json)
  if (config.doctor) {
    try {
      const indexSummary = manager.initialSync(config.reindex);
      const drift = buildDriftReport(db, config.referenceRoot);
      const status = manager.getStatus();

      if (config.json) {
        writeCliStdout(JSON.stringify({ ok: drift.healthy, index: indexSummary, status, doctor: drift }, null, 2));
      } else {
        writeCliStdout(formatDriftReport(drift, status));
      }
      process.exitCode = drift.healthy ? 0 : 1;
      return;
    } finally {
      manager.close();
      db.close();
    }
  }

  // CLI Mode 3: --reindex (with optional --json)
  if (config.reindex) {
    try {
      const summary = manager.forceSync();
      if (config.json) {
        writeCliStdout(JSON.stringify(summary, null, 2));
      } else {
        writeCliStdout(formatSyncSummary(summary));
      }
      process.exitCode = 0;
      return;
    } finally {
      manager.close();
      db.close();
    }
  }

  // Mode 4: MCP Server (default stdio, or --http)
  // NOTE: ZERO stdout writes outside MCP JSON-RPC frames!
  const initialSummary = manager.initialSync(false);
  logger.info('Initial index ready', {
    docs: initialSummary.totalDocs,
    cards: initialSummary.totalCards,
    added: initialSummary.added,
    updated: initialSummary.updated,
    removed: initialSummary.removed,
    durationMs: initialSummary.durationMs,
  });
  manager.startWatching();

  const engine = new ReferenceEngine(db, manager, config.dataDir);
  let closeTransport: (() => Promise<void>) | undefined;

  if (config.mode === 'http') {
    const running = await startHttpServer(engine, {
      host: config.httpHost,
      port: config.httpPort,
      version,
      logger,
    });
    closeTransport = running.close;
  } else {
    const running = await startStdioServer(engine, { version, logger });
    closeTransport = running.close;
  }

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`Received ${signal}, shutting down reference-mcp...`);
    try {
      await closeTransport?.();
    } catch (err) {
      logger.error('Error closing MCP transport', err);
    } finally {
      manager.close();
      db.close();
    }
    process.exit(0);
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
}

main().catch((err) => {
  logger.error('Fatal error in reference-mcp', err);
  process.exit(1);
});
