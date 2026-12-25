import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { IndexDatabase } from '../../src/index/db.js';
import { LiveIndexManager, syncIndex } from '../../src/index/sync.js';
import {
  NoopReranker,
  ReferenceEngine,
  fuseRankedLists,
  loadAliasRegistry,
  loadSynonymRegistry,
  normalizeDocId,
  packCardHits,
  resolveCheatsheets,
  truncateMarkdownFenceSafe,
} from '../../src/search/index.js';
import type {
  CardRecord,
  CardReranker,
  DocRecord,
  FtsSearchHit,
  QueryCardHit,
} from '../../src/types.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.resolve(THIS_DIR, '../..');
const REAL_DATA_DIR = path.join(PACKAGE_ROOT, 'data');

function makeDoc(overrides: Partial<DocRecord> & { id: string }): DocRecord {
  return {
    id: overrides.id,
    relPath: overrides.relPath ?? `docs/${overrides.id}.md`,
    title: overrides.title ?? overrides.id,
    displayTitle: overrides.displayTitle ?? overrides.id,
    category: overrides.category ?? '编程',
    categories: overrides.categories ?? [overrides.category ?? '编程'],
    tags: overrides.tags ?? [],
    aliases: overrides.aliases ?? [],
    isWip: overrides.isWip ?? false,
    intro: overrides.intro ?? '',
    sectionCount: overrides.sectionCount ?? 2,
    cardCount: overrides.cardCount ?? 4,
    totalTokens: overrides.totalTokens ?? 400,
    hasShortcuts: overrides.hasShortcuts ?? false,
    sourceType: overrides.sourceType ?? 'readme-catalog',
    warnings: overrides.warnings ?? [],
    updatedAt: overrides.updatedAt ?? '2026-01-01T00:00:00.000Z',
  };
}

function makeCard(overrides: Partial<CardRecord> & { cardId: string; docId: string }): CardRecord {
  return {
    cardId: overrides.cardId,
    docId: overrides.docId,
    sectionIdx: overrides.sectionIdx ?? 0,
    cardIdx: overrides.cardIdx ?? 0,
    partIdx: overrides.partIdx ?? 0,
    sectionH2: overrides.sectionH2 ?? 'Basics',
    cardH3: overrides.cardH3 ?? 'Card',
    cardType: overrides.cardType ?? 'code',
    bodyMd: overrides.bodyMd ?? '```bash\necho hello\n```',
    proseText: overrides.proseText ?? 'hello world',
    codeText: overrides.codeText ?? 'echo hello',
    approxTokens: overrides.approxTokens ?? 50,
    lineStart: overrides.lineStart ?? 1,
    lineEnd: overrides.lineEnd ?? 5,
  };
}

function makeFtsHit(card: CardRecord, rank = -1.0): FtsSearchHit {
  return {
    card,
    docTitle: card.docId,
    docDisplayTitle: card.docId,
    rank,
  };
}

function makeFixtureRepo(rootDir: string): void {
  const docsDir = path.join(rootDir, 'docs');
  fs.mkdirSync(docsDir, { recursive: true });

  fs.writeFileSync(
    path.join(rootDir, 'README.md'),
    [
      '# Reference Fixture',
      '',
      '## Git 版本控制',
      '',
      '- [Git](./docs/git.md)<!--rehype:data-lang=Git-->',
      '- [GitLab 快捷键](./docs/gitlab.md)',
      '- [GitLab CI/CD](./docs/gitlab-ci.md)<!--rehype:data-lang=CI-->',
      '',
      '## Docker',
      '',
      '- [Docker](./docs/docker.md)<!--rehype:data-lang=Docker-->',
      '- [Docker Compose](./docs/docker-compose.md)<!--rehype:data-lang=Docker-->',
      '',
      '## 命令',
      '',
      '- [ps](./docs/ps.md)',
      '',
      '## 快捷键 - 创意设计',
      '',
      '- [Photoshop](./docs/adobe-photoshop.md)',
      '',
      '## 快捷键 - 开发工具 / IDE',
      '',
      '- [VSCode](./docs/vscode.md)',
      '',
    ].join('\n'),
    'utf8',
  );

  fs.writeFileSync(
    path.join(docsDir, 'git.md'),
    [
      'Git 备忘清单',
      '===',
      '',
      '常用 Git 版本控制命令速查。',
      '',
      '基础操作',
      '---',
      '',
      '### 撤销与重置',
      '',
      '撤销工作区或暂存区修改：',
      '',
      '```bash',
      'git reset --soft HEAD~1',
      'git reset --hard HEAD',
      'git revert HEAD',
      '```',
      '',
      '### 查看差异',
      '',
      '对比暂存区修改：',
      '',
      '```bash',
      'git diff --staged',
      'git diff --cached',
      '```',
      '',
      '### 贮藏更改',
      '',
      '临时保存当前改动：',
      '',
      '```bash',
      'git stash push -m "wip"',
      'git stash pop',
      '```',
      '',
      '分支管理',
      '---',
      '',
      '### 创建和切换分支',
      '',
      '```bash',
      'git switch -c feature/demo',
      'git branch -d old-branch',
      '```',
      '',
    ].join('\n'),
    'utf8',
  );

  fs.writeFileSync(
    path.join(docsDir, 'docker.md'),
    [
      'Docker 备忘清单',
      '===',
      '',
      '容器与镜像管理命令。',
      '',
      '容器管理',
      '---',
      '',
      '### 运行容器',
      '',
      '```bash',
      'docker run -d -p 8080:80 nginx',
      'docker ps -a',
      '```',
      '',
    ].join('\n'),
    'utf8',
  );

  fs.writeFileSync(
    path.join(docsDir, 'docker-compose.md'),
    [
      'Docker Compose 备忘清单',
      '===',
      '',
      '多容器编排配置与常用命令。',
      '',
      '常用命令',
      '---',
      '',
      '### 启动与停止编排服务',
      '',
      '```bash',
      'docker compose up -d',
      'docker compose down --volumes',
      '```',
      '',
    ].join('\n'),
    'utf8',
  );

  fs.writeFileSync(
    path.join(docsDir, 'gitlab.md'),
    [
      'GitLab 快捷键',
      '===',
      '',
      'GitLab 网页端常用快捷键。',
      '',
      '全局导航',
      '---',
      '',
      '### 通用快捷键',
      '<!--rehype:className=shortcuts-->',
      '',
      '| 快捷键 | 说明 |',
      '| --- | --- |',
      '| `Shift + I` | 打开 Issues 列表 |',
      '| `Shift + M` | 打开 Merge Requests |',
      '',
    ].join('\n'),
    'utf8',
  );

  fs.writeFileSync(
    path.join(docsDir, 'gitlab-ci.md'),
    [
      'GitLab CI/CD 备忘清单',
      '===',
      '',
      'GitLab CI/CD 流水线 `.gitlab-ci.yml` 语法速查。',
      '',
      'Pipeline 配置',
      '---',
      '',
      '### Stages 与 Jobs',
      '',
      '```yaml',
      'stages:',
      '  - build',
      '  - test',
      '  - deploy',
      '```',
      '',
    ].join('\n'),
    'utf8',
  );

  fs.writeFileSync(
    path.join(docsDir, 'ps.md'),
    [
      'ps 备忘清单',
      '===',
      '',
      'Unix/Linux 查看进程状态的 ps 命令。',
      '',
      '常用选项',
      '---',
      '',
      '### 查看全部进程',
      '',
      '```bash',
      'ps aux',
      'ps -ef',
      '```',
      '',
    ].join('\n'),
    'utf8',
  );

  fs.writeFileSync(
    path.join(docsDir, 'adobe-photoshop.md'),
    [
      'Photoshop 快捷键',
      '===',
      '',
      'Adobe Photoshop 常用键盘快捷键。',
      '',
      'Windows',
      '---',
      '',
      '### 图层操作',
      '<!--rehype:className=shortcuts-->',
      '',
      '| 快捷键 | 功能 |',
      '| --- | --- |',
      '| `Ctrl + Shift + N` | 新建图层 (Photoshop layer) |',
      '',
    ].join('\n'),
    'utf8',
  );

  fs.writeFileSync(
    path.join(docsDir, 'vscode.md'),
    [
      'VSCode 快捷键',
      '===',
      '',
      'Visual Studio Code 编辑器快捷键速查。',
      '',
      'Windows',
      '---',
      '',
      '### 多光标与选择',
      '<!--rehype:className=shortcuts-->',
      '',
      '| 快捷键 | 说明 |',
      '| --- | --- |',
      '| `Alt + Click` | 插入光标 (multi cursor) |',
      '| `Ctrl + Alt + Up/Down` | 向上/下插入光标 |',
      '',
      'macOS',
      '---',
      '',
      '### 多光标与选择',
      '<!--rehype:className=shortcuts-->',
      '',
      '| 快捷键 | 说明 |',
      '| --- | --- |',
      '| `Opt + Click` | 插入光标 (multi cursor) |',
      '',
    ].join('\n'),
    'utf8',
  );
}

describe('normalizeDocId', () => {
  it('strips ref/docs prefixes and .md suffix while preserving package.json', () => {
    expect(normalizeDocId('git')).toBe('git');
    expect(normalizeDocId('  /ref/Git.md ')).toBe('git');
    expect(normalizeDocId('ref/docker-compose')).toBe('docker-compose');
    expect(normalizeDocId('./docs/package.json.md')).toBe('package.json');
    expect(normalizeDocId('package.json')).toBe('package.json');
    expect(normalizeDocId('ref://cheatsheets/HTTP-Status-Code')).toBe('http-status-code');
  });
});

describe('Stage-1 Resolver: aliases & collision traps', () => {
  const aliases = loadAliasRegistry(REAL_DATA_DIR);
  const catalogDocs: DocRecord[] = [
    makeDoc({ id: 'c', displayTitle: 'C', title: 'C 语言备忘清单' }),
    makeDoc({ id: 'cs', displayTitle: 'C#', title: 'C# 备忘清单' }),
    makeDoc({ id: 'cpp', displayTitle: 'C++', title: 'C++ 备忘清单' }),
    makeDoc({ id: 'css', displayTitle: 'CSS', title: 'CSS 备忘清单' }),
    makeDoc({ id: 'cargo', displayTitle: 'Cargo', title: 'Cargo 备忘清单' }),
    makeDoc({ id: 'r', displayTitle: 'R', title: 'R 语言备忘清单' }),
    makeDoc({ id: 'react', displayTitle: 'React', title: 'React 备忘清单' }),
    makeDoc({ id: 'redis', displayTitle: 'Redis', title: 'Redis 备忘清单' }),
    makeDoc({ id: 'rust', displayTitle: 'Rust', title: 'Rust 备忘清单' }),
    makeDoc({ id: 'golang', displayTitle: 'Go', title: 'Go 备忘清单' }),
    makeDoc({ id: 'kubernetes', displayTitle: 'Kubernetes', title: 'Kubernetes 备忘清单' }),
    makeDoc({ id: 'python', displayTitle: 'Python', title: 'Python 备忘清单' }),
    makeDoc({ id: 'javascript', displayTitle: 'JavaScript', title: 'JavaScript 备忘清单' }),
    makeDoc({ id: 'typescript', displayTitle: 'TypeScript', title: 'TypeScript 备忘清单' }),
    makeDoc({ id: 'postgres', displayTitle: 'PostgreSQL', title: 'PostgreSQL 备忘清单' }),
    makeDoc({ id: 'subversion', displayTitle: 'Subversion (SVN)', title: 'Subversion 备忘清单' }),
    makeDoc({ id: 'regex', displayTitle: 'RegEx 正则表达式', title: '正则表达式备忘清单' }),
    makeDoc({ id: 'http-status-code', displayTitle: 'HTTP 状态码', title: 'HTTP 状态码' }),
    makeDoc({ id: 'time-zones', displayTitle: 'Time Zones', title: '世界时区表' }),
    makeDoc({ id: 'package.json', displayTitle: 'package.json', title: 'package.json 备忘清单' }),
    makeDoc({ id: 'intelli-j-idea', displayTitle: 'IntelliJ IDEA', title: 'IntelliJ IDEA 快捷键' }),
    makeDoc({ id: 'adobe-ae', displayTitle: 'After Effects', title: 'Adobe After Effects 快捷键' }),
    makeDoc({ id: 'adobe-photoshop', displayTitle: 'Photoshop', title: 'Photoshop 快捷键' }),
    makeDoc({ id: 'powershell', displayTitle: 'PowerShell', title: 'PowerShell 备忘清单' }),
    makeDoc({ id: 'ps', displayTitle: 'ps', title: 'ps 命令备忘清单' }),
    makeDoc({ id: 'twitter', displayTitle: 'Twitter (X)', title: 'Twitter 快捷键' }),
    makeDoc({ id: 'gemma4', displayTitle: 'Gemma 4', title: 'Gemma 4 备忘清单' }),
    makeDoc({ id: 'vue', displayTitle: 'Vue', title: 'Vue 3 备忘清单' }),
    makeDoc({ id: 'vue2', displayTitle: 'Vue 2', title: 'Vue 2 备忘清单' }),
    makeDoc({ id: 'grok', displayTitle: 'Grok CLI (官方)', title: 'Grok CLI 官方' }),
    makeDoc({ id: 'grok-cli', displayTitle: 'Grok CLI (非官方)', title: 'Grok CLI 非官方' }),
    makeDoc({ id: 'gitlab', displayTitle: 'GitLab', title: 'GitLab 快捷键' }),
    makeDoc({ id: 'gitlab-ci', displayTitle: 'GitLab CI', title: 'GitLab CI/CD' }),
    makeDoc({ id: 'docker', displayTitle: 'Docker', title: 'Docker 备忘清单' }),
    makeDoc({ id: 'docker-compose', displayTitle: 'Docker Compose', title: 'Docker Compose' }),
    makeDoc({ id: 'git', displayTitle: 'Git', title: 'Git 备忘清单' }),
    makeDoc({ id: 'claude', displayTitle: 'Claude Code', title: 'Claude Code CLI' }),
  ];

  it('resolves common developer shorthands and bilingual aliases to #1', () => {
    const cases: Array<[string, string]> = [
      ['c#', 'cs'],
      ['csharp', 'cs'],
      ['c++', 'cpp'],
      ['k8s', 'kubernetes'],
      ['kubectl', 'kubernetes'],
      ['py', 'python'],
      ['js', 'javascript'],
      ['ts', 'typescript'],
      ['go', 'golang'],
      ['psql', 'postgres'],
      ['svn', 'subversion'],
      ['正则表达式', 'regex'],
      ['状态码', 'http-status-code'],
      ['时区', 'time-zones'],
      ['package.json', 'package.json'],
      ['intellij', 'intelli-j-idea'],
      ['after effects', 'adobe-ae'],
      ['x', 'twitter'],
      ['gemma 4', 'gemma4'],
      ['claude-code', 'claude'],
    ];

    for (const [query, expectedId] of cases) {
      const results = resolveCheatsheets(catalogDocs, aliases, { name: query });
      expect(results[0]?.id, `expected '${query}' -> '${expectedId}'`).toBe(expectedId);
    }
  });

  it('protects 1-letter slugs c and r from prefix/fuzzy collisions', () => {
    const cResults = resolveCheatsheets(catalogDocs, aliases, { name: 'c' });
    expect(cResults.map((r) => r.id)).toEqual(['c']);

    const rResults = resolveCheatsheets(catalogDocs, aliases, { name: 'r' });
    expect(rResults.map((r) => r.id)).toEqual(['r']);

    // Unrelated 2-char queries must not fuzzy-match 1-letter slugs c or r
    const zzResults = resolveCheatsheets(catalogDocs, aliases, { name: 'zz' });
    expect(zzResults.map((r) => r.id)).not.toContain('c');
    expect(zzResults.map((r) => r.id)).not.toContain('r');
  });

  it('handles ps, vue/vue2, grok/grok-cli, gitlab/gitlab-ci, and docker/docker-compose disambiguation', () => {
    // ps without query -> Unix ps #1
    expect(resolveCheatsheets(catalogDocs, aliases, { name: 'ps' })[0]?.id).toBe('ps');
    // ps with query='photoshop' -> adobe-photoshop #1
    expect(
      resolveCheatsheets(catalogDocs, aliases, { name: 'ps', query: 'photoshop' })[0]?.id,
    ).toBe('adobe-photoshop');
    // ps with query='powershell' -> powershell #1
    expect(
      resolveCheatsheets(catalogDocs, aliases, { name: 'ps', query: 'powershell' })[0]?.id,
    ).toBe('powershell');

    // vue vs vue2
    expect(resolveCheatsheets(catalogDocs, aliases, { name: 'vue' })[0]?.id).toBe('vue');
    expect(resolveCheatsheets(catalogDocs, aliases, { name: 'vue3' })[0]?.id).toBe('vue');
    expect(resolveCheatsheets(catalogDocs, aliases, { name: 'vue2' })[0]?.id).toBe('vue2');
    expect(
      resolveCheatsheets(catalogDocs, aliases, { name: 'vue', query: 'vue2' })[0]?.id,
    ).toBe('vue2');

    // grok vs grok-cli
    expect(resolveCheatsheets(catalogDocs, aliases, { name: 'grok' })[0]?.id).toBe('grok');
    expect(resolveCheatsheets(catalogDocs, aliases, { name: 'grok-cli' })[0]?.id).toBe('grok-cli');
    expect(
      resolveCheatsheets(catalogDocs, aliases, { name: 'grok', query: '非官方' })[0]?.id,
    ).toBe('grok-cli');

    // gitlab vs gitlab-ci
    expect(resolveCheatsheets(catalogDocs, aliases, { name: 'gitlab' })[0]?.id).toBe('gitlab');
    expect(
      resolveCheatsheets(catalogDocs, aliases, { name: 'gitlab', query: 'pipeline ci' })[0]?.id,
    ).toBe('gitlab-ci');

    // docker vs docker-compose
    expect(resolveCheatsheets(catalogDocs, aliases, { name: 'docker' })[0]?.id).toBe('docker');
    expect(
      resolveCheatsheets(catalogDocs, aliases, { name: 'docker', query: 'compose' })[0]?.id,
    ).toBe('docker-compose');
  });

  it('recovers from single-edit typos via Damerau-Levenshtein', () => {
    expect(resolveCheatsheets(catalogDocs, aliases, { name: 'gti' })[0]?.id).toBe('git');
    expect(resolveCheatsheets(catalogDocs, aliases, { name: 'doker' })[0]?.id).toBe('docker');
    expect(resolveCheatsheets(catalogDocs, aliases, { name: 'pyhton' })[0]?.id).toBe('python');
  });

  it('prefers completed sheets over WIP stubs on tie scores', () => {
    const docs = [
      makeDoc({ id: 'alpha', displayTitle: 'Demo Tool', isWip: true }),
      makeDoc({ id: 'beta', displayTitle: 'Demo Tool', isWip: false }),
    ];
    const results = resolveCheatsheets(docs, aliases, { name: 'Demo Tool' });
    expect(results[0]?.id).toBe('beta');
    expect(results[0]?.status).toBe('complete');
    expect(results[1]?.status).toBe('contributing');
  });
});

describe('Bilingual synonym expansion', () => {
  const synonyms = loadSynonymRegistry(REAL_DATA_DIR);

  it('expands Chinese dev terms into English equivalents and vice versa', () => {
    const undoExpanded = synonyms.expand(['撤销']);
    expect(undoExpanded).toContain('reset');
    expect(undoExpanded).toContain('revert');
    expect(undoExpanded).toContain('undo');

    const cursorExpanded = synonyms.expand(['多光标']);
    expect(cursorExpanded).toContain('multi');
    expect(cursorExpanded).toContain('cursor');

    const branchExpanded = synonyms.expand(['branch']);
    expect(branchExpanded).toContain('分支');
  });

  it('detects multi-character CJK synonym phrases from rawQuery even if split into sub-tokens', () => {
    const expanded = synonyms.expand(['正则', '表达', '式'], '正则表达式');
    expect(expanded).toContain('regex');
    expect(expanded).toContain('regexp');
  });
});

describe('RRF merging (fuseRankedLists)', () => {
  it('boosts cards found across multiple retrieval sources and exact heading matches', () => {
    const cardA = makeCard({ cardId: 'git#s0c0p0', docId: 'git', cardH3: 'Revert commit' });
    const cardB = makeCard({ cardId: 'git#s0c1p0', docId: 'git', cardH3: 'Stash changes' });
    const cardC = makeCard({ cardId: 'git#s0c2p0', docId: 'git', cardH3: 'Log history' });

    const fused = fuseRankedLists(
      [
        { hits: [makeFtsHit(cardA), makeFtsHit(cardB)], weight: 1.0, source: 'fts' },
        { hits: [makeFtsHit(cardB), makeFtsHit(cardC)], weight: 0.9, source: 'trigram' },
      ],
      'stash changes',
      ['stash', 'changes'],
    );

    expect(fused[0].card.cardId).toBe('git#s0c1p0');
    expect(fused[0].matchedVia).toContain('fts');
    expect(fused[0].matchedVia).toContain('trigram');
    expect(fused[0].matchedVia).toContain('exact');
  });
});

describe('Token-budget packer & fence-safe truncation', () => {
  it('deduplicates cards, packs within maxTokens, and records omittedCards', () => {
    const c1 = makeCard({ cardId: 'doc#s0c0p0', docId: 'doc', cardH3: 'First', approxTokens: 120 });
    const c2 = makeCard({ cardId: 'doc#s0c1p0', docId: 'doc', cardH3: 'Second', approxTokens: 120 });
    const c3 = makeCard({ cardId: 'doc#s0c2p0', docId: 'doc', cardH3: 'Third', approxTokens: 120 });

    const hits: QueryCardHit[] = [
      { card: c1, docTitle: 'Doc', docDisplayTitle: 'Doc', score: 0.9, matchedVia: ['fts'] },
      { card: c1, docTitle: 'Doc', docDisplayTitle: 'Doc', score: 0.8, matchedVia: ['trigram'] },
      { card: c2, docTitle: 'Doc', docDisplayTitle: 'Doc', score: 0.7, matchedVia: ['fts'] },
      { card: c3, docTitle: 'Doc', docDisplayTitle: 'Doc', score: 0.6, matchedVia: ['fts'] },
    ];

    const packed = packCardHits(hits, 250);
    expect(packed.hits.map((h) => h.card.cardId)).toEqual(['doc#s0c0p0', 'doc#s0c1p0']);
    expect(packed.returnedTokens).toBe(240);
    expect(packed.truncated).toBe(true);
    expect(packed.omittedCards).toHaveLength(1);
    expect(packed.omittedCards[0].cardId).toBe('doc#s0c2p0');
  });

  it('always includes rank-1 and never leaves an unclosed code fence when truncating', () => {
    const bigCodeBody = [
      'Intro text line.',
      '```bash',
      ...Array.from({ length: 80 }, (_, idx) => `echo "command line number ${idx} with extra payload"`),
      '```',
      'Trailing paragraph.',
    ].join('\n');

    const truncated = truncateMarkdownFenceSafe(bigCodeBody, 120);
    expect(truncated).toContain('truncated to fit token budget');
    const fenceCount = (truncated.match(/^```/gm) ?? []).length;
    expect(fenceCount % 2).toBe(0);

    const bigCard = makeCard({
      cardId: 'doc#big',
      docId: 'doc',
      cardH3: 'Huge Card',
      bodyMd: bigCodeBody,
      approxTokens: 900,
    });
    const packed = packCardHits(
      [{ card: bigCard, docTitle: 'Doc', docDisplayTitle: 'Doc', score: 1, matchedVia: ['fts'] }],
      150,
    );
    expect(packed.hits).toHaveLength(1);
    expect(packed.truncated).toBe(true);
    const bodyFences = (packed.hits[0].card.bodyMd.match(/^```/gm) ?? []).length;
    expect(bodyFences % 2).toBe(0);
  });
});

describe('Incremental sync, LiveIndexManager, and ReferenceEngine end-to-end', () => {
  let tmpRoot: string;
  let refRoot: string;
  let cacheDir: string;
  let db: IndexDatabase;
  let manager: LiveIndexManager;
  let engine: ReferenceEngine;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ref-mcp-search-test-'));
    refRoot = path.join(tmpRoot, 'reference');
    cacheDir = path.join(tmpRoot, 'cache');
    makeFixtureRepo(refRoot);

    const config = loadConfig(
      [
        '--reference-root',
        refRoot,
        '--cache-dir',
        cacheDir,
        '--refresh-ttl-ms',
        '60000',
      ],
      {},
      PACKAGE_ROOT,
    );

    db = new IndexDatabase(config.dbPath).open();
    manager = new LiveIndexManager(db, config);
    manager.initialSync(false);
    engine = new ReferenceEngine(db, manager, REAL_DATA_DIR, new NoopReranker());
  });

  afterEach(() => {
    manager.close();
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('performs warm-hit sync with 0 parses, detects edits/additions/deletions, and skips unchanged sha256', () => {
    // Immediate warm hit
    const warm = syncIndex(db, refRoot);
    expect(warm.added).toBe(0);
    expect(warm.updated).toBe(0);
    expect(warm.removed).toBe(0);
    expect(warm.unchanged).toBe(8);

    // Touch mtime without changing content -> sha256 unchanged, 0 updates
    const gitPath = path.join(refRoot, 'docs', 'git.md');
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(gitPath, future, future);
    const touchSync = syncIndex(db, refRoot);
    expect(touchSync.updated).toBe(0);
    expect(touchSync.unchanged).toBe(8);

    // Modify git.md content -> 1 updated
    fs.appendFileSync(
      gitPath,
      '\n### 交互式变基\n\n```bash\ngit rebase -i HEAD~3\n```\n',
      'utf8',
    );
    const editSync = syncIndex(db, refRoot);
    expect(editSync.updated).toBe(1);
    expect(editSync.added).toBe(0);

    // Add a new cheatsheet -> 1 added
    const newDocPath = path.join(refRoot, 'docs', 'jq.md');
    fs.writeFileSync(
      newDocPath,
      'jq 备忘清单\n===\n\nJSON 命令行处理工具。\n\n基础\n---\n\n### 提取字段\n\n```bash\njq ".name" data.json\n```\n',
      'utf8',
    );
    const addSync = syncIndex(db, refRoot);
    expect(addSync.added).toBe(1);
    expect(addSync.totalDocs).toBe(9);

    // Delete the new cheatsheet -> 1 removed
    fs.unlinkSync(newDocPath);
    const delSync = syncIndex(db, refRoot);
    expect(delSync.removed).toBe(1);
    expect(delSync.totalDocs).toBe(8);
  });

  it('LiveIndexManager throttles ensureFresh within TTL and picks up changes when TTL expires', () => {
    // Inside 60s TTL -> skipped (returns null)
    expect(manager.ensureFresh()).toBeNull();

    // Create a second manager with 0ms TTL to verify automatic live detection on disk edits
    const zeroTtlConfig = loadConfig(
      ['--reference-root', refRoot, '--cache-dir', cacheDir, '--refresh-ttl-ms', '0'],
      {},
      PACKAGE_ROOT,
    );
    const fastManager = new LiveIndexManager(db, zeroTtlConfig);
    const fastEngine = new ReferenceEngine(db, fastManager, REAL_DATA_DIR);

    const gitPath = path.join(refRoot, 'docs', 'git.md');
    fs.appendFileSync(
      gitPath,
      '\n### 二分排错\n\n```bash\ngit bisect start\n```\n',
      'utf8',
    );

    const statusBefore = fastManager.getStatus();
    expect(statusBefore.isStale).toBe(true);

    const freshSummary = fastManager.ensureFresh();
    expect(freshSummary).not.toBeNull();
    expect(freshSummary?.updated).toBe(1);

    const outline = fastEngine.getOutline('git');
    expect(outline?.sections.flatMap((s) => s.cards).some((c) => c.cardH3 === '二分排错')).toBe(
      true,
    );
    fastManager.close();
  });

  it('resolves with Stage-2 preview sections and disambiguates multi-sheet families', () => {
    const dockerCompose = engine.resolveCheatsheet({ name: 'docker', query: 'compose' });
    expect(dockerCompose[0]?.id).toBe('docker-compose');
    expect(dockerCompose[0]?.matchingSections.length).toBeGreaterThan(0);

    const gitlabCi = engine.resolveCheatsheet({ name: 'gitlab', query: 'pipeline ci' });
    expect(gitlabCi[0]?.id).toBe('gitlab-ci');

    const photoshop = engine.resolveCheatsheet({ name: 'ps', query: 'photoshop' });
    expect(photoshop[0]?.id).toBe('adobe-photoshop');
  });

  it('executes Stage-2 bilingual synonym queries, CLI flag queries, section filters, and reranker hooks', async () => {
    // Bilingual synonym query: 'undo' matches '撤销与重置' card containing reset/revert
    const undoResp = await engine.queryCheatsheet({ id: 'git', query: 'undo' });
    expect(undoResp.hits.length).toBeGreaterThan(0);
    expect(undoResp.hits[0].card.cardH3).toBe('撤销与重置');

    // CLI flag query: '--staged' matches '查看差异'
    const flagResp = await engine.queryCheatsheet({ id: 'git', query: '--staged' });
    expect(flagResp.hits.length).toBeGreaterThan(0);
    expect(flagResp.hits[0].card.cardH3).toBe('查看差异');

    // OS section filter on VSCode shortcut sheet
    const macResp = await engine.queryCheatsheet({
      id: 'vscode',
      query: '多光标',
      section: 'macOS',
      contentType: 'shortcuts',
    });
    expect(macResp.hits.length).toBe(1);
    expect(macResp.hits[0].card.sectionH2).toBe('macOS');
    expect(macResp.hits[0].card.bodyMd).toContain('Opt + Click');

    // Custom reranker hook reverses order
    const reverseReranker: CardReranker = {
      name: 'reverse',
      rerank: (_q, candidates) => [...candidates].reverse(),
    };
    const normal = await engine.queryCheatsheet({ id: 'git', query: 'git' });
    const reversed = await engine.queryCheatsheet({
      id: 'git',
      query: 'git',
      reranker: reverseReranker,
    });
    expect(normal.hits.length).toBeGreaterThan(1);
    expect(reversed.hits[0].card.cardId).toBe(normal.hits[normal.hits.length - 1].card.cardId);

    // Unknown ID error includes fuzzy suggestions
    await expect(engine.queryCheatsheet({ id: 'gti', query: 'reset' })).rejects.toThrow(/git/);
  });

  it('supports outline, section read, full doc, cross-sheet searchAll, categories, and tags', async () => {
    const outline = engine.getOutline('vscode');
    expect(outline).not.toBeNull();
    expect(outline?.sections.map((s) => s.sectionH2)).toEqual(['Windows', 'macOS']);

    const sec = engine.getSection({ id: 'vscode', section: 'Windows' });
    expect(sec).not.toBeNull();
    expect(sec?.cards).toHaveLength(1);
    expect(sec?.cards[0].sectionH2).toBe('Windows');

    const full = engine.getFullDocument('git');
    expect(full).not.toBeNull();
    expect(full?.markdown).toContain('# Git 备忘清单');
    expect(full?.markdown).toContain('git diff --staged');

    // Cross-sheet cards search
    const cardSearch = await engine.searchAll({ query: '多光标', mode: 'cards' });
    expect(cardSearch.cards.length).toBeGreaterThan(0);
    expect(cardSearch.cards[0].card.docId).toBe('vscode');

    // Cross-sheet cheatsheets browse by category
    const dockerBrowse = await engine.searchAll({ category: 'Docker', mode: 'cheatsheets' });
    expect(dockerBrowse.cheatsheets.map((d) => d.id).sort()).toEqual(['docker', 'docker-compose']);

    // Categories and tags aggregation
    const categories = engine.listCategories();
    expect(categories.some((c) => c.category === 'Docker' && c.count === 2)).toBe(true);

    const tags = engine.listTags();
    expect(tags.some((t) => t.tag === 'Docker' && t.count === 2)).toBe(true);
  });

  it('propagates README.md catalog metadata changes to affected docs incrementally', () => {
    const readmePath = path.join(refRoot, 'README.md');
    const original = fs.readFileSync(readmePath, 'utf8');
    const updated = original.replace(
      '- [Git](./docs/git.md)<!--rehype:data-lang=Git-->',
      '- [Git](./docs/git.md)<!--rehype:data-lang=Git,VCS-->',
    );
    fs.writeFileSync(readmePath, updated, 'utf8');

    const summary = syncIndex(db, refRoot);
    expect(summary.catalogChanged).toBe(true);
    expect(summary.updated).toBe(1);
    expect(summary.unchanged).toBe(7);

    const gitDoc = db.getDoc('git');
    expect(gitDoc?.tags).toContain('VCS');
  });

  it('starts and stops fs.watch cleanly on Windows without errors', () => {
    expect(() => manager.startWatching()).not.toThrow();
    expect(() => manager.startWatching()).not.toThrow(); // idempotent
    expect(() => manager.stopWatching()).not.toThrow();
  });
});

const LIVE_CORPUS_ROOT = path.resolve(PACKAGE_ROOT, '../reference');
const HAS_LIVE_CORPUS = fs.existsSync(path.join(LIVE_CORPUS_ROOT, 'docs'));

describe.skipIf(!HAS_LIVE_CORPUS)('Live corpus smoke test (216 docs)', () => {
  it('indexes all live docs, hits fast warm-cache path, and resolves/queries real sheets accurately', async () => {
    const tmpCache = fs.mkdtempSync(path.join(os.tmpdir(), 'ref-mcp-live-smoke-'));
    const config = loadConfig(
      ['--reference-root', LIVE_CORPUS_ROOT, '--cache-dir', tmpCache],
      {},
      PACKAGE_ROOT,
    );
    const liveDb = new IndexDatabase(config.dbPath).open();
    const liveManager = new LiveIndexManager(liveDb, config);

    try {
      const cold = liveManager.initialSync(false);
      expect(cold.totalDocs).toBeGreaterThanOrEqual(200);
      expect(cold.totalCards).toBeGreaterThan(1000);

      // Warm hit: 0 parses, fast stat-only return
      const warm = syncIndex(liveDb, LIVE_CORPUS_ROOT);
      expect(warm.added).toBe(0);
      expect(warm.updated).toBe(0);
      expect(warm.removed).toBe(0);
      expect(warm.unchanged).toBe(cold.totalDocs);
      expect(warm.durationMs).toBeLessThan(200);

      const liveEngine = new ReferenceEngine(liveDb, liveManager, REAL_DATA_DIR);

      expect(liveEngine.resolveCheatsheet({ name: 'k8s' })[0]?.id).toBe('kubernetes');
      expect(liveEngine.resolveCheatsheet({ name: 'c#' })[0]?.id).toBe('cs');
      expect(liveEngine.resolveCheatsheet({ name: 'c' })[0]?.id).toBe('c');
      expect(liveEngine.resolveCheatsheet({ name: 'r' })[0]?.id).toBe('r');
      expect(liveEngine.resolveCheatsheet({ name: 'ps' })[0]?.id).toBe('ps');
      expect(
        liveEngine.resolveCheatsheet({ name: 'ps', query: 'process' })[0]?.id,
      ).toBe('ps');
      expect(
        liveEngine.resolveCheatsheet({ name: 'ps', query: 'photoshop' })[0]?.id,
      ).toBe('adobe-photoshop');
      expect(
        liveEngine.resolveCheatsheet({ name: 'ps', query: 'powershell' })[0]?.id,
      ).toBe('powershell');
      expect(
        liveEngine.resolveCheatsheet({ name: 'docker', query: 'compose' })[0]?.id,
      ).toBe('docker-compose');
      expect(
        liveEngine.resolveCheatsheet({ name: 'gitlab', query: 'pipeline ci' })[0]?.id,
      ).toBe('gitlab-ci');
      expect(liveEngine.resolveCheatsheet({ name: 'package.json' })[0]?.id).toBe('package.json');

      const gitUndo = await liveEngine.queryCheatsheet({ id: 'git', query: '撤销提交' });
      expect(gitUndo.hits.length).toBeGreaterThan(0);

      const grepRn = await liveEngine.queryCheatsheet({ id: 'grep', query: '-rn' });
      expect(grepRn.hits.length).toBeGreaterThan(0);
      expect(grepRn.hits[0].card.bodyMd).toContain('-r');
      expect(grepRn.hits[0].card.bodyMd).toContain('-n');

      const vscodeWin = await liveEngine.queryCheatsheet({
        id: 'vscode',
        query: '多光标',
        section: 'Windows',
      });
      expect(vscodeWin.hits.length).toBeGreaterThan(0);
      expect(vscodeWin.hits[0].card.sectionH2.toLowerCase()).toContain('windows');
    } finally {
      liveManager.close();
      liveDb.close();
      fs.rmSync(tmpCache, { recursive: true, force: true });
    }
  });
});
