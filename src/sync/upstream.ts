import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { IndexDatabase } from '../index/db.js';
import type {
  DriftIssue,
  DriftReport,
  GitRepoInfo,
  ParsedDoc,
  UpstreamSyncResult,
} from '../types.js';

const execFileAsync = promisify(execFile);

/**
 * Known `<!--rehype:...-->` attribute keys observed in `jaywcjlove/reference`.
 * Any newly introduced key after an upstream pull is flagged by `buildDriftReport`.
 */
export const KNOWN_REHYPE_KEYS: ReadonlySet<string> = new Set([
  'className',
  'class',
  'wrap-class',
  'body-class',
  'style',
  'wrap-style',
  'body-style',
  'tooltips',
  'target',
  'title',
  'id',
  'rel',
  'data-lang',
  'data-info',
  'data-tooltip',
  'ignore',
  'recheck',
  'recheck-done',
  'cols',
]);

export interface UpstreamSyncOptions {
  remote?: string;
  branch?: string;
  timeoutMs?: number;
}

function runGitSync(referenceRoot: string, args: readonly string[]): string | null {
  try {
    return execFileSync('git', ['-C', referenceRoot, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5_000,
    }).trim();
  } catch {
    return null;
  }
}

async function runGitAsync(
  referenceRoot: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync('git', ['-C', referenceRoot, ...args], {
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
  });
  return { stdout: stdout.trim(), stderr: stderr.trim() };
}

/**
 * Reads git metadata for `referenceRoot` gracefully.
 * Never throws even when `git` is unavailable or `referenceRoot` is not a git repo.
 */
export function getGitInfo(referenceRoot: string): GitRepoInfo {
  const empty: GitRepoInfo = {
    isGitRepo: false,
    head: null,
    shortHash: null,
    branch: null,
    commitDate: null,
    isDirty: false,
    dirtyFiles: [],
  };

  if (!fs.existsSync(referenceRoot)) {
    return empty;
  }

  const isInside = runGitSync(referenceRoot, ['rev-parse', '--is-inside-work-tree']);
  if (isInside !== 'true') {
    return empty;
  }

  const head = runGitSync(referenceRoot, ['rev-parse', 'HEAD']);
  const shortHash = runGitSync(referenceRoot, ['rev-parse', '--short', 'HEAD']);
  const branch = runGitSync(referenceRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const commitDate = runGitSync(referenceRoot, ['log', '-1', '--format=%cI']);
  const porcelain = runGitSync(referenceRoot, ['status', '--porcelain']) ?? '';

  const dirtyFiles = porcelain
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0)
    .map((line) => line.slice(3).trim());

  return {
    isGitRepo: true,
    head,
    shortHash,
    branch,
    commitDate,
    isDirty: dirtyFiles.length > 0,
    dirtyFiles,
  };
}

/**
 * Safely fast-forwards the upstream `reference` repository using `git fetch --prune`
 * followed by `git pull --ff-only`.
 *
 * Refuses to run if tracked uncommitted modifications exist in `referenceRoot`.
 */
export async function syncUpstreamRepo(
  referenceRoot: string,
  opts: UpstreamSyncOptions = {},
): Promise<UpstreamSyncResult> {
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const before = getGitInfo(referenceRoot);

  if (!before.isGitRepo) {
    return {
      updated: false,
      previousHead: null,
      currentHead: null,
      changedFiles: [],
      message: `Directory is not a git repository: ${referenceRoot}`,
      abortedReason: 'not-git-repo',
    };
  }

  // Refuse if tracked files have uncommitted local edits (never overwrite user work).
  const trackedDirtyRaw = runGitSync(referenceRoot, ['status', '--porcelain', '--untracked-files=no']) ?? '';
  const trackedDirty = trackedDirtyRaw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (trackedDirty.length > 0) {
    return {
      updated: false,
      previousHead: before.head,
      currentHead: before.head,
      changedFiles: [],
      message: `Refusing to pull: upstream repo has ${trackedDirty.length} uncommitted tracked change(s).`,
      abortedReason: 'dirty-worktree',
    };
  }

  try {
    const fetchArgs = ['fetch', '--prune'];
    if (opts.remote) fetchArgs.push(opts.remote);
    await runGitAsync(referenceRoot, fetchArgs, timeoutMs);

    const pullArgs = ['pull', '--ff-only'];
    if (opts.remote) {
      pullArgs.push(opts.remote);
      if (opts.branch) pullArgs.push(opts.branch);
    }
    await runGitAsync(referenceRoot, pullArgs, timeoutMs);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      updated: false,
      previousHead: before.head,
      currentHead: before.head,
      changedFiles: [],
      message: `Upstream git pull --ff-only failed: ${detail}`,
      abortedReason: 'git-error',
    };
  }

  const after = getGitInfo(referenceRoot);
  const updated = before.head !== null && after.head !== null && before.head !== after.head;
  let changedFiles: string[] = [];

  if (updated && before.head && after.head) {
    try {
      const diff = await runGitAsync(
        referenceRoot,
        ['diff', '--name-only', `${before.head}..${after.head}`],
        15_000,
      );
      changedFiles = diff.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
    } catch {
      changedFiles = [];
    }
  }

  const message = updated
    ? `Updated upstream ${before.shortHash ?? 'unknown'} -> ${after.shortHash ?? 'unknown'} (${changedFiles.length} file(s) changed).`
    : `Upstream is already up to date at ${after.shortHash ?? 'unknown'}.`;

  return {
    updated,
    previousHead: before.head,
    currentHead: after.head,
    changedFiles,
    message,
  };
}

/**
 * Extracts `<!--rehype:...-->` attribute keys outside fenced code blocks.
 * Used by `buildDriftReport` to detect new upstream layout/semantic directives.
 */
function findUnknownRehypeKeysInMarkdown(markdown: string): string[] {
  const unknown = new Set<string>();
  const lines = markdown.split(/\r?\n/);

  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  const commentRe = /<!--\s*rehype:([\s\S]*?)-->/g;

  for (const line of lines) {
    const trimmed = line.trimStart();
    if (!inFence) {
      const openMatch = /^(`{3,}|~{3,})/.exec(trimmed);
      if (openMatch) {
        inFence = true;
        fenceChar = openMatch[1][0];
        fenceLen = openMatch[1].length;
        continue;
      }
    } else {
      const closeMatch = new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`).exec(trimmed);
      if (closeMatch) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
      continue;
    }

    commentRe.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = commentRe.exec(line)) !== null) {
      const payload = match[1].trim();
      if (payload.length === 0 || payload.startsWith('ignore:')) continue;

      for (const segment of payload.split('&')) {
        const trimmedSeg = segment.trim();
        if (trimmedSeg.length === 0) continue;
        const eqIdx = trimmedSeg.indexOf('=');
        const key = (eqIdx === -1 ? trimmedSeg : trimmedSeg.slice(0, eqIdx)).trim();
        if (key.length > 0 && !KNOWN_REHYPE_KEYS.has(key)) {
          unknown.add(key);
        }
      }
    }
  }

  return Array.from(unknown).sort();
}

/**
 * Inspects corpus health and upstream drift against the local SQLite index.
 * Surfaces stale files, unlisted/orphan docs, missing docs, broken internal links,
 * parse warnings, and newly introduced `<!--rehype:...-->` directive keys.
 */
export function buildDriftReport(
  db: IndexDatabase,
  referenceRoot: string,
  parsedDocs?: readonly ParsedDoc[],
): DriftReport {
  const checkedAt = new Date().toISOString();
  const issues: DriftIssue[] = [];
  const docsDir = path.join(referenceRoot, 'docs');
  const readmePath = path.join(referenceRoot, 'README.md');
  const hasReadme = fs.existsSync(readmePath);

  const manifest = db.getFileManifest();
  const indexedDocs = db.listDocs();
  const indexedById = new Map(indexedDocs.map((doc) => [doc.id, doc]));

  const diskDocSlugs = new Set<string>();
  const staleFiles: string[] = [];
  const unknownRehypeKeys: Array<{ docId: string; keys: string[] }> = [];

  if (hasReadme) {
    const stat = fs.statSync(readmePath);
    const tracked = manifest.get('README.md');
    if (
      !tracked ||
      Math.trunc(tracked.mtimeMs) !== Math.trunc(stat.mtimeMs) ||
      tracked.sizeBytes !== stat.size
    ) {
      staleFiles.push('README.md');
    }
  }

  if (!fs.existsSync(docsDir)) {
    issues.push({
      severity: 'error',
      code: 'DOCS_DIR_MISSING',
      message: `Expected docs directory does not exist: ${docsDir}`,
    });
  } else {
    const entries = fs.readdirSync(docsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const slug = entry.name.slice(0, -3);
      diskDocSlugs.add(slug);

      const relPath = `docs/${entry.name}`;
      const absPath = path.join(docsDir, entry.name);
      const stat = fs.statSync(absPath);
      const tracked = manifest.get(relPath);
      if (
        !tracked ||
        Math.trunc(tracked.mtimeMs) !== Math.trunc(stat.mtimeMs) ||
        tracked.sizeBytes !== stat.size
      ) {
        staleFiles.push(relPath);
      }

      // Skip quickreference.md when scanning rehype keys because it documents rehype syntax in prose.
      if (slug !== 'quickreference') {
        try {
          const content = fs.readFileSync(absPath, 'utf8');
          const unknown = findUnknownRehypeKeysInMarkdown(content);
          if (unknown.length > 0) {
            unknownRehypeKeys.push({ docId: slug, keys: unknown });
          }
        } catch (err) {
          issues.push({
            severity: 'error',
            code: 'DOC_READ_ERROR',
            docId: slug,
            message: `Failed to read ${relPath}: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      }
    }
  }

  const missingDocs: string[] = [];
  for (const doc of indexedDocs) {
    if (!diskDocSlugs.has(doc.id)) {
      missingDocs.push(doc.id);
    }
  }

  const orphanDocs: string[] = [];
  const parseWarnings: Array<{ docId: string; warnings: string[] }> = [];

  if (parsedDocs !== undefined) {
    for (const doc of parsedDocs) {
      if (hasReadme && doc.sourceType === 'fallback') {
        orphanDocs.push(doc.id);
      }
      if (doc.warnings.length > 0) {
        parseWarnings.push({ docId: doc.id, warnings: [...doc.warnings] });
      }
    }
  } else {
    for (const doc of indexedDocs) {
      if (hasReadme && doc.sourceType === 'fallback') {
        orphanDocs.push(doc.id);
      }
      if (doc.warnings.length > 0) {
        parseWarnings.push({ docId: doc.id, warnings: [...doc.warnings] });
      }
    }
  }

  const knownDocIds = new Set<string>([...diskDocSlugs, ...indexedById.keys()]);
  const brokenInternalLinks: Array<{ fromDocId: string; target: string }> = [];
  for (const link of db.getAllDocLinks()) {
    if (!knownDocIds.has(link.toDocId)) {
      brokenInternalLinks.push({ fromDocId: link.fromDocId, target: link.toDocId });
    }
  }

  staleFiles.sort();
  orphanDocs.sort();
  missingDocs.sort();
  unknownRehypeKeys.sort((a, b) => a.docId.localeCompare(b.docId));
  parseWarnings.sort((a, b) => a.docId.localeCompare(b.docId));

  if (staleFiles.length > 0) {
    issues.push({
      severity: 'warning',
      code: 'INDEX_STALE',
      message: `${staleFiles.length} file(s) changed on disk since last index sync.`,
    });
  }

  if (missingDocs.length > 0) {
    issues.push({
      severity: 'warning',
      code: 'DOCS_DELETED_ON_DISK',
      message: `${missingDocs.length} indexed doc(s) no longer exist on disk: ${missingDocs.slice(0, 10).join(', ')}`,
    });
  }

  for (const slug of orphanDocs) {
    issues.push({
      severity: 'info',
      code: 'ORPHAN_DOC',
      docId: slug,
      message: `Document '${slug}' exists in docs/ but was not listed in README.md catalog.`,
    });
  }

  for (const item of unknownRehypeKeys) {
    issues.push({
      severity: 'warning',
      code: 'UNKNOWN_REHYPE_KEY',
      docId: item.docId,
      message: `Unrecognized rehype directive key(s) in '${item.docId}': ${item.keys.join(', ')}`,
    });
  }

  for (const broken of brokenInternalLinks) {
    issues.push({
      severity: 'info',
      code: 'BROKEN_INTERNAL_LINK',
      docId: broken.fromDocId,
      message: `Internal link target '${broken.target}' referenced from '${broken.fromDocId}' does not match any cheatsheet.`,
    });
  }

  for (const item of parseWarnings) {
    issues.push({
      severity: 'warning',
      code: 'PARSE_WARNING',
      docId: item.docId,
      message: `${item.warnings.length} parse warning(s) in '${item.docId}': ${item.warnings.join('; ')}`,
    });
  }

  const hasErrors = issues.some((issue) => issue.severity === 'error');
  const healthy = !hasErrors && staleFiles.length === 0 && missingDocs.length === 0;

  return {
    checkedAt,
    referenceRoot,
    healthy,
    docCountOnDisk: diskDocSlugs.size,
    docCountIndexed: indexedDocs.length,
    staleFiles,
    orphanDocs,
    missingDocs,
    brokenInternalLinks,
    unknownRehypeKeys,
    parseWarnings,
    issues,
  };
}
