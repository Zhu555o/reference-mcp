import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { IndexDatabase } from '../../src/index/db.js';
import { LiveIndexManager, syncIndex } from '../../src/index/sync.js';
import { parseMarkdownDoc, parseReadmeCatalog } from '../../src/parser/index.js';
import { ReferenceEngine } from '../../src/search/index.js';
import { buildDriftReport } from '../../src/sync/upstream.js';
import type { QueryCardHit } from '../../src/types.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.resolve(THIS_DIR, '../..');
const LIVE_REFERENCE_ROOT = path.resolve(PACKAGE_ROOT, '../reference');
const DATA_DIR = path.join(PACKAGE_ROOT, 'data');
const HAS_LIVE_CORPUS = fs.existsSync(path.join(LIVE_REFERENCE_ROOT, 'README.md'));

interface Stage1GoldenCase {
  label: string;
  name: string;
  query?: string;
  category?: string;
  expectedId: string;
}

interface Stage2DocGoldenCase {
  kind: 'doc';
  label: string;
  id: string;
  query: string;
  section?: string;
  contentType?: 'all' | 'code' | 'shortcuts' | 'tables';
  isRelevant: (hit: QueryCardHit) => boolean;
}

interface Stage2CrossGoldenCase {
  kind: 'cross';
  label: string;
  query: string;
  expectedDocId: string;
  isRelevant?: (hit: QueryCardHit) => boolean;
}

type Stage2GoldenCase = Stage2DocGoldenCase | Stage2CrossGoldenCase;

function hasUnclosedFence(markdown: string): boolean {
  const lines = markdown.split('\n');
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (const line of lines) {
    if (inFence) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1]![0] === fenceChar && close[1]!.length >= fenceLen) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
      continue;
    }
    const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (open && (open[1]![0] !== '`' || !(open[2] ?? '').includes('`'))) {
      inFence = true;
      fenceChar = open[1]![0]!;
      fenceLen = open[1]!.length;
    }
  }
  return inFence;
}

function findLeakedRehypeLines(markdown: string): string[] {
  const lines = markdown.split('\n');
  const leaked: string[] = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (const line of lines) {
    if (inFence) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1]![0] === fenceChar && close[1]!.length >= fenceLen) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
      continue;
    }
    const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (open && (open[1]![0] !== '`' || !(open[2] ?? '').includes('`'))) {
      inFence = true;
      fenceChar = open[1]![0]!;
      fenceLen = open[1]!.length;
      continue;
    }
    const outsideInlineCode = line.replace(/`+[^`]*`+/g, '');
    if (/<!--\s*rehype:/i.test(outsideInlineCode)) {
      leaked.push(line.slice(0, 100));
    }
  }
  return leaked;
}

function hitText(hit: QueryCardHit): string {
  return `${hit.card.sectionH2}\n${hit.card.cardH3}\n${hit.card.bodyMd}`;
}

const STAGE1_GOLDEN_CASES: Stage1GoldenCase[] = [
  // Common developer shorthands (12)
  { label: 'shorthand k8s', name: 'k8s', expectedId: 'kubernetes' },
  { label: 'shorthand c#', name: 'c#', expectedId: 'cs' },
  { label: 'shorthand c++', name: 'c++', expectedId: 'cpp' },
  { label: 'shorthand py', name: 'py', expectedId: 'python' },
  { label: 'shorthand js', name: 'js', expectedId: 'javascript' },
  { label: 'shorthand ts', name: 'ts', expectedId: 'typescript' },
  { label: 'shorthand pg', name: 'pg', expectedId: 'postgres' },
  { label: 'shorthand svn', name: 'svn', expectedId: 'subversion' },
  { label: 'shorthand gh', name: 'gh', expectedId: 'github-cli' },
  { label: 'shorthand 7z', name: '7z', expectedId: '7zip' },
  { label: 'shorthand idea', name: 'idea', expectedId: 'intelli-j-idea' },
  { label: 'shorthand 正则', name: '正则', expectedId: 'regex' },

  // Chinese topic queries (5)
  { label: 'zh 时区', name: '时区', expectedId: 'time-zones' },
  { label: 'zh 状态码', name: '状态码', expectedId: 'http-status-code' },
  { label: 'zh 端口', name: '端口', expectedId: 'ports' },
  { label: 'zh 前端导航', name: '前端导航', expectedId: 'feds' },
  { label: 'zh excel 函数', name: 'excel 函数', expectedId: 'excel-fn' },

  // Collision & disambiguation traps (13)
  { label: '1-letter c', name: 'c', expectedId: 'c' },
  { label: '1-letter r', name: 'r', expectedId: 'r' },
  { label: 'ps + process', name: 'ps', query: 'process', expectedId: 'ps' },
  { label: 'ps + photoshop', name: 'ps', query: 'photoshop', expectedId: 'adobe-photoshop' },
  { label: 'ps + powershell', name: 'ps', query: 'powershell', expectedId: 'powershell' },
  { label: 'vue (Vue 3)', name: 'vue', expectedId: 'vue' },
  { label: 'vue2', name: 'vue2', expectedId: 'vue2' },
  { label: 'grok (official)', name: 'grok', expectedId: 'grok' },
  { label: 'grok-cli (unofficial)', name: 'grok-cli', expectedId: 'grok-cli' },
  { label: 'gitlab + 快捷键', name: 'gitlab', query: '快捷键', expectedId: 'gitlab' },
  { label: 'gitlab + ci pipeline', name: 'gitlab', query: 'ci pipeline', expectedId: 'gitlab-ci' },
  { label: 'docker + compose', name: 'docker', query: 'compose', expectedId: 'docker-compose' },
  { label: 'docker + dockerfile', name: 'docker', query: 'dockerfile', expectedId: 'dockerfile' },

  // Dot-slug & typos (3)
  { label: 'dot-slug package.json', name: 'package.json', expectedId: 'package.json' },
  { label: 'typo kubernets', name: 'kubernets', expectedId: 'kubernetes' },
  { label: 'typo typescipt', name: 'typescipt', expectedId: 'typescript' },
];

const STAGE2_GOLDEN_CASES: Stage2GoldenCase[] = [
  // Chinese-to-English CLI (6)
  {
    kind: 'doc',
    label: 'git 撤销提交',
    id: 'git',
    query: '撤销提交',
    isRelevant: (h) => /git\s+(reset|revert)/i.test(hitText(h)),
  },
  {
    kind: 'doc',
    label: 'docker 查看容器日志',
    id: 'docker',
    query: '查看容器日志',
    isRelevant: (h) => /docker\s+logs|\blogs\b/i.test(hitText(h)),
  },
  {
    kind: 'doc',
    label: 'tar 解压 tar.gz',
    id: 'tar',
    query: '解压 tar.gz',
    isRelevant: (h) => /tar\.gz/i.test(hitText(h)) && /tar\s+-?[a-z]*x|解压/i.test(hitText(h)),
  },
  {
    kind: 'doc',
    label: 'chmod 修改权限',
    id: 'chmod',
    query: '修改权限',
    isRelevant: (h) => /chmod/i.test(hitText(h)) && /755|700|644|rwx|权限/i.test(hitText(h)),
  },
  {
    kind: 'doc',
    label: 'kubernetes 查看日志',
    id: 'kubernetes',
    query: '查看日志',
    isRelevant: (h) => /kubectl\s+logs/i.test(hitText(h)),
  },
  {
    kind: 'doc',
    label: 'systemd 查看服务状态',
    id: 'systemd',
    query: '启动 停止 服务',
    isRelevant: (h) => /systemctl\s+(start|stop|restart|status)/i.test(hitText(h)),
  },

  // Exact CLI flags (5)
  {
    kind: 'doc',
    label: 'git --staged',
    id: 'git',
    query: '--staged',
    isRelevant: (h) => /--staged/i.test(hitText(h)),
  },
  {
    kind: 'doc',
    label: 'grep -rn',
    id: 'grep',
    query: '-rn',
    isRelevant: (h) => /-rn|-r\s+-n|递归/i.test(hitText(h)),
  },
  {
    kind: 'doc',
    label: 'curl -H header',
    id: 'curl',
    query: '-H',
    isRelevant: (h) => /curl[^\n]*-H|\|\s*`-H`/i.test(hitText(h)),
  },
  {
    kind: 'doc',
    label: 'ssh ProxyJump',
    id: 'ssh',
    query: 'ProxyJump',
    isRelevant: (h) => /ProxyJump|-J/i.test(hitText(h)),
  },
  {
    kind: 'doc',
    label: 'find -name',
    id: 'find',
    query: '-name',
    isRelevant: (h) => /-name/i.test(hitText(h)),
  },

  // OS-split & multi-section shortcuts (5)
  {
    kind: 'doc',
    label: 'vscode Windows 多光标',
    id: 'vscode',
    query: '多光标',
    section: 'Windows',
    contentType: 'shortcuts',
    isRelevant: (h) =>
      h.card.sectionH2.toLowerCase().includes('windows') &&
      /多光标|Alt|Ctrl/i.test(hitText(h)),
  },
  {
    kind: 'doc',
    label: 'finder macOS 快捷键',
    id: 'finder',
    query: 'Spotlight 搜索',
    section: '键盘快捷键',
    contentType: 'shortcuts',
    isRelevant: (h) => /Cmd/i.test(hitText(h)) && /Spotlight/i.test(hitText(h)),
  },
  {
    kind: 'doc',
    label: 'google-chrome 开发者工具 section filter',
    id: 'google-chrome',
    query: '控制台',
    section: 'Chrome 开发者工具键盘快捷键',
    contentType: 'shortcuts',
    isRelevant: (h) => h.card.sectionH2.includes('开发者工具'),
  },
  {
    kind: 'doc',
    label: 'vim 保存退出',
    id: 'vim',
    query: '保存 退出',
    isRelevant: (h) => /:wq|:q!|ZZ|保存/i.test(hitText(h)),
  },
  {
    kind: 'doc',
    label: 'tmux 拆分窗格',
    id: 'tmux',
    query: '拆分 窗格',
    isRelevant: (h) => /窗格|%|split/i.test(hitText(h)),
  },

  // Mega-table lookups (5)
  {
    kind: 'doc',
    label: 'excel-fn VLOOKUP',
    id: 'excel-fn',
    query: 'VLOOKUP',
    isRelevant: (h) => /VLOOKUP/i.test(hitText(h)),
  },
  {
    kind: 'doc',
    label: 'http-status-code 429',
    id: 'http-status-code',
    query: '429',
    isRelevant: (h) => /\b429\b/.test(hitText(h)),
  },
  {
    kind: 'doc',
    label: 'time-zones UTC+8',
    id: 'time-zones',
    query: 'UTC+8',
    isRelevant: (h) => /UTC\+8/i.test(hitText(h)),
  },
  {
    kind: 'doc',
    label: 'time-zones Shanghai',
    id: 'time-zones',
    query: 'Shanghai',
    isRelevant: (h) => /Shanghai/i.test(hitText(h)),
  },
  {
    kind: 'doc',
    label: 'nginx 负载均衡',
    id: 'nginx',
    query: '负载均衡',
    isRelevant: (h) => /upstream|负载/i.test(hitText(h)),
  },

  // Additional bilingual intra-doc lookups (3)
  {
    kind: 'doc',
    label: 'cron 定时任务格式',
    id: 'cron',
    query: '定时任务 格式',
    isRelevant: (h) => /\*\s+\*\s+\*\s+\*\s+\*|crontab|格式/i.test(hitText(h)),
  },
  {
    kind: 'doc',
    label: 'postgres psql 常用命令',
    id: 'postgres',
    query: 'psql',
    isRelevant: (h) => /psql|\\dt|\\l|\\d/i.test(hitText(h)),
  },
  {
    kind: 'doc',
    label: 'regex 断言 lookahead',
    id: 'regex',
    query: '断言',
    isRelevant: (h) => /\(\?=|\(\?!|断言/i.test(hitText(h)),
  },

  // Cross-sheet unknown-tool queries (5)
  {
    kind: 'cross',
    label: 'cross port 5432',
    query: 'port 5432',
    expectedDocId: 'ports',
    isRelevant: (h) => h.card.docId === 'ports' && /\b5432\b/.test(hitText(h)),
  },
  {
    kind: 'cross',
    label: 'cross tar.xz 解压',
    query: 'tar.xz 解压',
    expectedDocId: 'tar',
    isRelevant: (h) =>
      (h.card.docId === 'tar' || h.card.docId === '7zip' || h.card.docId === 'linux-command') &&
      /tar|解压/i.test(hitText(h)),
  },
  {
    kind: 'cross',
    label: 'cross HTTP 404',
    query: 'HTTP 404',
    expectedDocId: 'http-status-code',
    isRelevant: (h) => h.card.docId === 'http-status-code' && /\b404\b/.test(hitText(h)),
  },
  {
    kind: 'cross',
    label: 'cross Asia/Shanghai',
    query: 'Asia/Shanghai',
    expectedDocId: 'time-zones',
    isRelevant: (h) => h.card.docId === 'time-zones' && /Shanghai/i.test(hitText(h)),
  },
  {
    kind: 'cross',
    label: 'cross git stash pop',
    query: 'git stash pop',
    expectedDocId: 'git',
    isRelevant: (h) => h.card.docId === 'git' && /stash/i.test(hitText(h)),
  },
];

describe.skipIf(!HAS_LIVE_CORPUS)('Tier-3 Full-Corpus Invariants & Bilingual Relevance Eval', () => {
  let tmpCacheDir: string;
  let dbPath: string;
  let db: IndexDatabase;
  let manager: LiveIndexManager;
  let engine: ReferenceEngine;

  beforeAll(() => {
    tmpCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reference-mcp-eval-'));
    const config = loadConfig(
      [
        '--reference-root',
        LIVE_REFERENCE_ROOT,
        '--cache-dir',
        tmpCacheDir,
        '--refresh-ttl-ms',
        '60000',
      ],
      {},
      PACKAGE_ROOT,
    );
    dbPath = config.dbPath;
    db = new IndexDatabase(dbPath).open();
    manager = new LiveIndexManager(db, config);
    const coldSummary = manager.initialSync(false);
    expect(coldSummary.totalDocs).toBeGreaterThanOrEqual(216);
    engine = new ReferenceEngine(db, manager, DATA_DIR);
  });

  afterAll(() => {
    manager?.close();
    db?.close();
    if (tmpCacheDir) {
      fs.rmSync(tmpCacheDir, { recursive: true, force: true });
    }
  });

  it('enforces full-corpus invariants across all live docs (0 parse errors, 0 empty docs, 0 leaked rehype, 0 broken fences)', () => {
    const readmeRaw = fs.readFileSync(path.join(LIVE_REFERENCE_ROOT, 'README.md'), 'utf8');
    const catalog = parseReadmeCatalog(readmeRaw);
    expect(catalog.warnings).toEqual([]);

    const docsDir = path.join(LIVE_REFERENCE_ROOT, 'docs');
    const files = fs
      .readdirSync(docsDir)
      .filter((f) => f.endsWith('.md'))
      .sort();
    expect(files.length).toBeGreaterThanOrEqual(216);

    const parseErrors: string[] = [];
    const emptyDocs: string[] = [];
    const leakedRehype: string[] = [];
    const brokenFences: string[] = [];

    for (const file of files) {
      const slug = file.slice(0, -3);
      try {
        const raw = fs.readFileSync(path.join(docsDir, file), 'utf8');
        const parsed = parseMarkdownDoc(slug, raw, catalog.entries.get(slug));
        if (parsed.cards.length === 0) {
          emptyDocs.push(slug);
        }
        if (parsed.warnings.length > 0) {
          parseErrors.push(`${slug}: ${parsed.warnings.join('; ')}`);
        }
        for (const card of parsed.cards) {
          if (hasUnclosedFence(card.bodyMd)) {
            brokenFences.push(card.cardId);
          }
          const leaked = findLeakedRehypeLines(card.bodyMd);
          for (const line of leaked) {
            leakedRehype.push(`${card.cardId}: ${line}`);
          }
        }
      } catch (err) {
        parseErrors.push(`${slug}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    expect(parseErrors, 'parse errors/warnings').toEqual([]);
    expect(emptyDocs, 'empty docs').toEqual([]);
    expect(leakedRehype, 'leaked rehype comments outside code fences').toEqual([]);
    expect(brokenFences, 'broken/unclosed code fences').toEqual([]);
  });

  it('achieves warm startup latency < 200 ms (IndexDatabase open + syncIndex cache hit)', () => {
    const samples: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      const start = performance.now();
      const warmDb = new IndexDatabase(dbPath).open();
      try {
        const summary = syncIndex(warmDb, LIVE_REFERENCE_ROOT, { force: false });
        const elapsed = performance.now() - start;
        samples.push(elapsed);
        expect(summary.added).toBe(0);
        expect(summary.updated).toBe(0);
        expect(summary.removed).toBe(0);
        expect(summary.unchanged).toBeGreaterThanOrEqual(216);
      } finally {
        warmDb.close();
      }
    }

    const medianMs = [...samples].sort((a, b) => a - b)[Math.floor(samples.length / 2)]!;
    const minMs = Math.min(...samples);
    process.stderr.write(
      `[EVAL] Warm startup latency (IndexDatabase.open + syncIndex cache hit): median=${medianMs.toFixed(2)}ms, min=${minMs.toFixed(2)}ms, samples=[${samples.map((s) => s.toFixed(2)).join(', ')}]\n`,
    );
    expect(medianMs).toBeLessThan(200);
  });

  it('reports healthy=true and unknownRehypeKeys=[] in buildDriftReport', () => {
    const drift = buildDriftReport(db, LIVE_REFERENCE_ROOT);
    expect(drift.docCountOnDisk).toBeGreaterThanOrEqual(216);
    expect(drift.docCountIndexed).toBe(drift.docCountOnDisk);
    expect(drift.staleFiles).toEqual([]);
    expect(drift.missingDocs).toEqual([]);
    expect(drift.orphanDocs).toEqual([]);
    expect(drift.unknownRehypeKeys).toEqual([]);
    expect(drift.parseWarnings).toEqual([]);
    expect(drift.healthy).toBe(true);
  });

  it('passes Stage-1 resolve_cheatsheet bilingual golden benchmark (Top-1 >= 95%)', () => {
    expect(STAGE1_GOLDEN_CASES.length).toBeGreaterThanOrEqual(25);

    let top1Hits = 0;
    const misses: string[] = [];

    for (const tc of STAGE1_GOLDEN_CASES) {
      const candidates = engine.resolveCheatsheet({
        name: tc.name,
        query: tc.query,
        category: tc.category,
        limit: 5,
      });
      const actual = candidates[0]?.id ?? '<none>';
      if (actual === tc.expectedId) {
        top1Hits += 1;
      } else {
        misses.push(
          `${tc.label} (name="${tc.name}", query="${tc.query ?? ''}"): expected=${tc.expectedId}, got=${actual} (top5=[${candidates.map((c) => `${c.id}:${c.score}`).join(', ')}])`,
        );
      }
    }

    const top1Rate = top1Hits / STAGE1_GOLDEN_CASES.length;
    process.stderr.write(
      `[EVAL] Stage-1 Top-1: ${top1Hits}/${STAGE1_GOLDEN_CASES.length} (${(top1Rate * 100).toFixed(2)}%)\n`,
    );
    if (misses.length > 0) {
      process.stderr.write(`[EVAL] Stage-1 Misses:\n  - ${misses.join('\n  - ')}\n`);
    }

    expect(top1Rate, `Stage-1 Top-1 below 95%. Misses:\n${misses.join('\n')}`).toBeGreaterThanOrEqual(
      0.95,
    );
  });

  it('passes Stage-2 query_cheatsheet & search_all_cheatsheets bilingual golden benchmark (MRR@5 >= 0.85)', async () => {
    expect(STAGE2_GOLDEN_CASES.length).toBeGreaterThanOrEqual(25);
    expect(STAGE1_GOLDEN_CASES.length + STAGE2_GOLDEN_CASES.length).toBeGreaterThanOrEqual(50);

    let rrSum = 0;
    const details: string[] = [];

    for (const tc of STAGE2_GOLDEN_CASES) {
      let top5: QueryCardHit[];
      if (tc.kind === 'doc') {
        const resp = await engine.queryCheatsheet({
          id: tc.id,
          query: tc.query,
          section: tc.section,
          contentType: tc.contentType,
          maxTokens: 6000,
        });
        top5 = resp.hits.slice(0, 5);
      } else {
        const resp = await engine.searchAll({
          query: tc.query,
          mode: 'cards',
          limit: 5,
          maxTokens: 6000,
        });
        top5 = resp.cards.slice(0, 5);
      }

      const relevantIdx = top5.findIndex((hit) =>
        tc.kind === 'doc'
          ? tc.isRelevant(hit)
          : tc.isRelevant
            ? tc.isRelevant(hit)
            : hit.card.docId === tc.expectedDocId,
      );

      const rr = relevantIdx === -1 ? 0 : 1 / (relevantIdx + 1);
      rrSum += rr;

      if (rr < 1) {
        const preview = top5
          .map((h) => `${h.card.docId}#${h.card.sectionH2}>${h.card.cardH3}`)
          .join(' | ');
        details.push(`${tc.label}: rank=${relevantIdx === -1 ? 'MISS' : relevantIdx + 1} (rr=${rr.toFixed(2)}) top5=[${preview}]`);
      }
    }

    const mrr5 = rrSum / STAGE2_GOLDEN_CASES.length;
    process.stderr.write(
      `[EVAL] Stage-2 MRR@5: ${mrr5.toFixed(4)} across ${STAGE2_GOLDEN_CASES.length} queries\n`,
    );
    if (details.length > 0) {
      process.stderr.write(`[EVAL] Stage-2 non-rank-1 cases:\n  - ${details.join('\n  - ')}\n`);
    }

    expect(mrr5, `Stage-2 MRR@5 below 0.85.\n${details.join('\n')}`).toBeGreaterThanOrEqual(0.85);
  });

  it('isolates OS section filtering cleanly on vscode (Windows hits vs non-existent macOS section)', async () => {
    const winRes = await engine.queryCheatsheet({
      id: 'vscode',
      query: '多光标',
      section: 'Windows',
      contentType: 'shortcuts',
    });
    expect(winRes.hits.length).toBeGreaterThan(0);
    expect(winRes.hits.every((h) => h.card.sectionH2 === 'Windows')).toBe(true);

    // Upstream jaywcjlove/reference docs/vscode.md only defines `## Windows` (no `## macOS` section).
    // Filtering by `section: 'macOS'` must NOT leak Windows shortcuts and must report availableSections.
    const macRes = await engine.queryCheatsheet({
      id: 'vscode',
      query: '多光标',
      section: 'macOS',
      contentType: 'shortcuts',
    });
    expect(macRes.hits).toEqual([]);
    expect(macRes.availableSections).toEqual(['Windows']);
  });
});
