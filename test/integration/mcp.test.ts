import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { loadConfig } from '../../src/config.js';
import { IndexDatabase } from '../../src/index/db.js';
import { LiveIndexManager } from '../../src/index/sync.js';
import {
  createReferenceMcpServer,
  isAllowedLocalhostHost,
  isAllowedLocalhostOrigin,
  resolveLoopbackHost,
  startHttpServer,
} from '../../src/mcp/index.js';
import { ReferenceEngine } from '../../src/search/index.js';

function getTextFromToolResult(result: Awaited<ReturnType<Client['callTool']>>): string {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content ?? [];
  return content
    .filter((item) => item.type === 'text' && typeof item.text === 'string')
    .map((item) => item.text as string)
    .join('\n');
}

function getTextFromResourceResult(result: Awaited<ReturnType<Client['readResource']>>): string {
  const first = result.contents[0];
  if (!first || !('text' in first)) {
    throw new Error('Expected text resource content');
  }
  return first.text;
}

const FIXTURE_README = `# QuickRef Fixtures

## 命令

- [Git](./docs/git.md) <!--rehype:data-lang=Git,CLI-->
- [Docker Compose](./docs/docker-compose.md) <!--rehype:data-lang=Docker,YAML-->

## 快捷键 - 开发工具 / IDE

- [VSCode](./docs/vscode.md) <!--rehype:data-lang=IDE,Editor-->

## 其它

- [HTTP 状态码](./docs/http-status-code.md) <!--rehype:data-lang=HTTP,Network-->
`;

const FIXTURE_GIT_MD = `Git 备忘清单
===

[![Stars](https://img.shields.io/github/stars/jaywcjlove/reference)](https://github.com/jaywcjlove/reference)

Git 分布式版本控制常用命令与参数速查。相关清单：[Docker Compose](./docker-compose.md)。

## 入门 <!--rehype:wrap-class=row-span-2-->

### 暂存与储藏 <!--rehype:className=style-list-->

将未提交的更改临时保存到栈中或查看已暂存差异：

\`\`\`bash
git status
git diff --staged
git stash push -m "wip"
git stash pop
git stash drop
\`\`\`

### 使用分支

创建、切换和合并分支：

\`\`\`bash
git branch -a
git switch -c feature/mcp
git merge feature/mcp
\`\`\`

## 撤销操作

### 重置与回滚

\`\`\`bash
git reset --soft HEAD~1
git revert <commit>
\`\`\`
`;

const FIXTURE_VSCODE_MD = `VSCode 快捷键
===

Visual Studio Code 键盘快捷键备忘清单。

## Windows

### 多光标与选择 <!--rehype:className=shortcuts-->

| 快捷键 | 功能 |
| --- | --- |
| <kbd>Alt</kbd> + Click | 插入多光标 |
| <kbd>Ctrl</kbd> + <kbd>D</kbd> | 选择下一个匹配项 |
| <kbd>Ctrl</kbd> + <kbd>Alt</kbd> + <kbd>Down</kbd> | 向下插入光标 |

### 基本编辑 <!--rehype:className=shortcuts-->

| 快捷键 | 功能 |
| --- | --- |
| <kbd>Ctrl</kbd> + <kbd>Shift</kbd> + <kbd>K</kbd> | 删除行 |
| <kbd>Alt</kbd> + <kbd>Up</kbd> | 向上移动行 |

## macOS

### 多光标与选择 <!--rehype:className=shortcuts-->

| 快捷键 | 功能 |
| --- | --- |
| <kbd>Option</kbd> + Click | 插入多光标 |
| <kbd>Cmd</kbd> + <kbd>D</kbd> | 选择下一个匹配项 |
| <kbd>Cmd</kbd> + <kbd>Option</kbd> + <kbd>Down</kbd> | 向下插入光标 |
`;

const FIXTURE_COMPOSE_MD = `Docker Compose 备忘清单
===

使用 YAML 定义和运行多容器 Docker 应用。

## 常用命令

### 生命周期与卷管理

\`\`\`bash
docker compose up -d
docker compose down -v
docker compose logs -f
\`\`\`
`;

const FIXTURE_HTTP_MD = `HTTP 状态码
===

常见 HTTP 响应状态码速查表。

## 4xx 客户端错误

### 认证与限流

| 状态码 | 含义 | 说明 |
| --- | --- | --- |
| 401 | Unauthorized | 需要身份认证 |
| 403 | Forbidden | 无权访问 |
| 429 | Too Many Requests | 请求过于频繁，触发限流 |

### 资源问题

| 状态码 | 含义 | 说明 |
| --- | --- | --- |
| 404 | Not Found | 资源不存在 |
| 409 | Conflict | 资源状态冲突 |

## 5xx 服务端错误

### 网关与过载

| 状态码 | 含义 | 说明 |
| --- | --- | --- |
| 502 | Bad Gateway | 上游网关响应无效 |
| 503 | Service Unavailable | 服务暂时不可用 |
| 504 | Gateway Timeout | 上游响应超时 |
`;

describe('MCP Server End-to-End Integration', () => {
  let tmpDir: string;
  let referenceRoot: string;
  let db: IndexDatabase;
  let manager: LiveIndexManager;
  let engine: ReferenceEngine;
  let server: McpServer;
  let client: Client;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reference-mcp-int-'));
    referenceRoot = path.join(tmpDir, 'reference');
    const docsDir = path.join(referenceRoot, 'docs');
    const cacheDir = path.join(tmpDir, 'cache');
    fs.mkdirSync(docsDir, { recursive: true });
    fs.mkdirSync(cacheDir, { recursive: true });

    fs.writeFileSync(path.join(referenceRoot, 'README.md'), FIXTURE_README, 'utf8');
    fs.writeFileSync(path.join(docsDir, 'git.md'), FIXTURE_GIT_MD, 'utf8');
    fs.writeFileSync(path.join(docsDir, 'vscode.md'), FIXTURE_VSCODE_MD, 'utf8');
    fs.writeFileSync(path.join(docsDir, 'docker-compose.md'), FIXTURE_COMPOSE_MD, 'utf8');
    fs.writeFileSync(path.join(docsDir, 'http-status-code.md'), FIXTURE_HTTP_MD, 'utf8');

    const config = loadConfig(
      ['--reference-root', referenceRoot, '--cache-dir', cacheDir, '--refresh-ttl-ms', '0'],
      {},
      process.cwd(),
    );

    db = new IndexDatabase(config.dbPath).open();
    manager = new LiveIndexManager(db, config);
    manager.initialSync(false);

    engine = new ReferenceEngine(db, manager, config.dataDir);
    server = createReferenceMcpServer(engine, { version: '1.0.0-test' });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);

    client = new Client({ name: 'reference-mcp-integration-test', version: '1.0.0' });
    await client.connect(clientTransport);
  });

  afterAll(async () => {
    await client.close();
    await server.close();
    manager.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('exposes dynamic server instructions with Context7 coexistence guidance', () => {
    const instructions = client.getInstructions() ?? '';
    expect(instructions).toContain('Context7');
    expect(instructions).toContain('resolve_cheatsheet');
    expect(instructions).toContain('query_cheatsheet');
    expect(instructions).toContain('4 local offline');
    expect(instructions).toContain('3 categories');
  });

  it('registers exactly 5 snake_case tools with strict input schemas', async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([
      'get_cheatsheet_outline',
      'get_cheatsheet_section',
      'query_cheatsheet',
      'resolve_cheatsheet',
      'search_all_cheatsheets',
    ]);

    for (const tool of tools) {
      expect(tool.inputSchema).toMatchObject({
        type: 'object',
        additionalProperties: false,
      });
    }
  });

  it('registers 7 total ref:// resources and resource templates', async () => {
    const { resources } = await client.listResources();
    const { resourceTemplates } = await client.listResourceTemplates();

    expect(resources.map((r) => r.uri).sort()).toEqual([
      'ref://catalog',
      'ref://categories',
      'ref://status',
    ]);

    expect(resourceTemplates.map((t) => t.uriTemplate).sort()).toEqual([
      'ref://categories/{category}',
      'ref://cheatsheets/{id}',
      'ref://cheatsheets/{id}/outline',
      'ref://cheatsheets/{id}/sections/{section}',
    ]);

    expect(resources.length + resourceTemplates.length).toBe(7);
  });

  it('registers 3 guided prompts and renders prompt messages', async () => {
    const { prompts } = await client.listPrompts();
    expect(prompts.map((p) => p.name).sort()).toEqual([
      'compare_tools',
      'quick_lookup',
      'shortcut_card',
    ]);

    const quick = await client.getPrompt({
      name: 'quick_lookup',
      arguments: { topic: 'stash pop', tool: 'git' },
    });
    expect(quick.messages.length).toBe(1);
    expect(quick.messages[0].content).toMatchObject({ type: 'text' });
    const quickText = (quick.messages[0].content as { text: string }).text;
    expect(quickText).toContain('resolve_cheatsheet');
    expect(quickText).toContain('query_cheatsheet');

    const shortcut = await client.getPrompt({
      name: 'shortcut_card',
      arguments: { app: 'VSCode', os: 'macOS', workflow: 'multi-cursor' },
    });
    const shortcutText = (shortcut.messages[0].content as { text: string }).text;
    expect(shortcutText).toContain('macOS');
    expect(shortcutText).toContain('content_type="shortcuts"');

    const compare = await client.getPrompt({
      name: 'compare_tools',
      arguments: { tools: 'git, docker-compose', task: 'status' },
    });
    const compareText = (compare.messages[0].content as { text: string }).text;
    expect(compareText).toContain('max_tokens=1200');
  });

  it('supports the resolve_cheatsheet -> query_cheatsheet two-step flow with OS section filtering', async () => {
    const resolved = await client.callTool({
      name: 'resolve_cheatsheet',
      arguments: { name: 'Git', query: 'stash' },
    });
    expect(resolved.isError).toBeFalsy();
    const resolvedText = getTextFromToolResult(resolved);
    expect(resolvedText).toContain('id: git');
    expect(resolvedText).toContain('Category: 命令');

    const queried = await client.callTool({
      name: 'query_cheatsheet',
      arguments: { id: 'git', query: 'stash --staged' },
    });
    expect(queried.isError).toBeFalsy();
    const queriedText = getTextFromToolResult(queried);
    expect(queriedText).toContain('(id: git)');
    expect(queriedText).toContain('git stash pop');
    expect(queriedText).toContain('git diff --staged');
    expect(queriedText).not.toContain('<!--rehype:');

    const winShortcuts = await client.callTool({
      name: 'query_cheatsheet',
      arguments: {
        id: 'vscode',
        query: '多光标',
        section: 'Windows',
        content_type: 'shortcuts',
      },
    });
    expect(winShortcuts.isError).toBeFalsy();
    const winText = getTextFromToolResult(winShortcuts);
    expect(winText).toContain('## Windows > ### 多光标与选择');
    expect(winText).toContain('Ctrl');
    expect(winText).not.toContain('## macOS');
  });

  it('supports get_cheatsheet_outline -> get_cheatsheet_section flow', async () => {
    const outlineRes = await client.callTool({
      name: 'get_cheatsheet_outline',
      arguments: { id: 'git' },
    });
    expect(outlineRes.isError).toBeFalsy();
    const outlineText = getTextFromToolResult(outlineRes);
    expect(outlineText).toContain('入门');
    expect(outlineText).toContain('暂存与储藏');
    expect(outlineText).toContain('使用分支');
    expect(outlineText).toContain('docker-compose');

    const sectionRes = await client.callTool({
      name: 'get_cheatsheet_section',
      arguments: { id: 'vscode', section: 'macOS' },
    });
    expect(sectionRes.isError).toBeFalsy();
    const sectionText = getTextFromToolResult(sectionRes);
    expect(sectionText).toContain('## macOS > ### 多光标与选择');
    expect(sectionText).toContain('Option');
    expect(sectionText).not.toContain('## Windows');
  });

  it('supports search_all_cheatsheets in both cards and cheatsheets modes', async () => {
    const cardsRes = await client.callTool({
      name: 'search_all_cheatsheets',
      arguments: { query: '429 Too Many Requests', mode: 'cards' },
    });
    expect(cardsRes.isError).toBeFalsy();
    const cardsText = getTextFromToolResult(cardsRes);
    expect(cardsText).toContain('id: http-status-code');
    expect(cardsText).toContain('429');

    const browseRes = await client.callTool({
      name: 'search_all_cheatsheets',
      arguments: { query: '', category: '命令', mode: 'cheatsheets' },
    });
    expect(browseRes.isError).toBeFalsy();
    const browseText = getTextFromToolResult(browseRes);
    expect(browseText).toContain('id: git');
    expect(browseText).toContain('id: docker-compose');
    expect(browseText).not.toContain('id: vscode');
  });

  it('returns actionable isError with top-3 fuzzy ID suggestions on unknown cheatsheet IDs', async () => {
    const queryErr = await client.callTool({
      name: 'query_cheatsheet',
      arguments: { id: 'gti', query: 'stash' },
    });
    expect(queryErr.isError).toBe(true);
    const errText = getTextFromToolResult(queryErr);
    expect(errText).toContain("Unknown cheatsheet 'gti'");
    expect(errText).toContain("'git'");

    const outlineErr = await client.callTool({
      name: 'get_cheatsheet_outline',
      arguments: { id: 'vs-cod' },
    });
    expect(outlineErr.isError).toBe(true);
    expect(getTextFromToolResult(outlineErr)).toContain("'vscode'");

    const strictErr = await client.callTool({
      name: 'get_cheatsheet_outline',
      arguments: { id: 'git', unexpected_param: true },
    });
    expect(strictErr.isError).toBe(true);
  });

  it('reads static and templated ref:// resources accurately', async () => {
    const catalogRes = await client.readResource({ uri: 'ref://catalog' });
    const catalog = JSON.parse(getTextFromResourceResult(catalogRes)) as {
      totalDocs: number;
      categories: Array<{ category: string; count: number }>;
    };
    expect(catalog.totalDocs).toBe(4);
    expect(catalog.categories.length).toBe(3);

    const statusRes = await client.readResource({ uri: 'ref://status' });
    const status = JSON.parse(getTextFromResourceResult(statusRes)) as {
      docCount: number;
      cardCount: number;
    };
    expect(status.docCount).toBe(4);
    expect(status.cardCount).toBeGreaterThan(0);

    const fullGitRes = await client.readResource({ uri: 'ref://cheatsheets/git' });
    const fullGitMd = getTextFromResourceResult(fullGitRes);
    expect(fullGitMd).toContain('git stash pop');
    expect(fullGitMd).not.toContain('<!--rehype:');

    const gitOutlineRes = await client.readResource({ uri: 'ref://cheatsheets/git/outline' });
    const gitOutline = JSON.parse(getTextFromResourceResult(gitOutlineRes)) as {
      id: string;
      sections: Array<{ sectionH2: string }>;
    };
    expect(gitOutline.id).toBe('git');
    expect(gitOutline.sections.some((s) => s.sectionH2 === '入门')).toBe(true);

    const winSecRes = await client.readResource({ uri: 'ref://cheatsheets/vscode/sections/Windows' });
    expect(getTextFromResourceResult(winSecRes)).toContain('Alt');

    const catRes = await client.readResource({
      uri: `ref://categories/${encodeURIComponent('命令')}`,
    });
    const catPayload = JSON.parse(getTextFromResourceResult(catRes)) as {
      category: string;
      count: number;
    };
    expect(catPayload.category).toBe('命令');
    expect(catPayload.count).toBe(2);
  });

  it('picks up live upstream file edits and new docs automatically without recreating the MCP server', async () => {
    const gitPath = path.join(referenceRoot, 'docs', 'git.md');
    const updatedGit = `${FIXTURE_GIT_MD}\n### 原子恢复\n\n\`\`\`bash\ngit restore --staged --worktree app.ts\n\`\`\`\n`;
    fs.writeFileSync(gitPath, updatedGit, 'utf8');
    const futureTime = new Date(Date.now() + 2_000);
    fs.utimesSync(gitPath, futureTime, futureTime);

    const newDocPath = path.join(referenceRoot, 'docs', 'ripgrep.md');
    fs.writeFileSync(
      newDocPath,
      `Ripgrep 备忘清单\n===\n\n超快递归文本搜索工具。\n\n## 搜索\n\n### 过滤文件类型\n\n\`\`\`bash\nrg --type ts "createReferenceMcpServer"\n\`\`\`\n`,
      'utf8',
    );
    fs.utimesSync(newDocPath, futureTime, futureTime);

    const queriedEdit = await client.callTool({
      name: 'query_cheatsheet',
      arguments: { id: 'git', query: 'restore --worktree' },
    });
    expect(queriedEdit.isError).toBeFalsy();
    expect(getTextFromToolResult(queriedEdit)).toContain('git restore --staged --worktree app.ts');

    const resolvedNew = await client.callTool({
      name: 'resolve_cheatsheet',
      arguments: { name: 'ripgrep', query: 'type ts' },
    });
    expect(resolvedNew.isError).toBeFalsy();
    expect(getTextFromToolResult(resolvedNew)).toContain('id: ripgrep');

    const statusRes = await client.readResource({ uri: 'ref://status' });
    const status = JSON.parse(getTextFromResourceResult(statusRes)) as { docCount: number };
    expect(status.docCount).toBe(5);
  });

  it('enforces localhost-only Origin/Host and loopback bind guards for HTTP mode', () => {
    expect(isAllowedLocalhostOrigin(undefined)).toBe(true);
    expect(isAllowedLocalhostOrigin('http://localhost:3000')).toBe(true);
    expect(isAllowedLocalhostOrigin('http://127.0.0.1:3845')).toBe(true);
    expect(isAllowedLocalhostOrigin('https://evil.example.com')).toBe(false);
    expect(isAllowedLocalhostOrigin('javascript:alert(1)')).toBe(false);

    expect(isAllowedLocalhostHost('127.0.0.1:3845')).toBe(true);
    expect(isAllowedLocalhostHost('localhost:3845')).toBe(true);
    expect(isAllowedLocalhostHost('[::1]:3845')).toBe(true);
    expect(isAllowedLocalhostHost('evil.example.com:3845')).toBe(false);

    expect(resolveLoopbackHost('127.0.0.1')).toBe('127.0.0.1');
    expect(resolveLoopbackHost('localhost')).toBe('127.0.0.1');
    expect(() => resolveLoopbackHost('0.0.0.0')).toThrow(/non-loopback/i);
  });

  it('serves Streamable HTTP on 127.0.0.1 with Origin enforcement and session lifecycle', async () => {
    const running = await startHttpServer(engine, {
      host: '127.0.0.1',
      port: 0,
      version: '1.0.0-test',
    });

    try {
      const baseUrl = `http://${running.host}:${running.port}`;

      // 1. /health works from loopback
      const healthRes = await fetch(`${baseUrl}/health`);
      expect(healthRes.status).toBe(200);
      const healthJson = (await healthRes.json()) as { ok: boolean; docCount: number };
      expect(healthJson.ok).toBe(true);
      expect(healthJson.docCount).toBe(5);

      // 2. Non-localhost Origin is rejected with 403
      const evilRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          origin: 'https://evil.example.com',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      });
      expect(evilRes.status).toBe(403);

      // 3. Valid MCP initialize + tools/list + DELETE session
      const initRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          origin: 'http://localhost:3000',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'http-test', version: '1.0.0' },
          },
        }),
      });
      expect(initRes.status).toBe(200);
      const sessionId = initRes.headers.get('mcp-session-id');
      expect(sessionId).toBeTruthy();

      const listRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-session-id': sessionId as string,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/list',
          params: {},
        }),
      });
      expect(listRes.status).toBe(200);
      const listBody = await listRes.text();
      expect(listBody).toContain('resolve_cheatsheet');
      expect(listBody).toContain('query_cheatsheet');

      const delRes = await fetch(`${baseUrl}/mcp`, {
        method: 'DELETE',
        headers: { 'mcp-session-id': sessionId as string },
      });
      expect(delRes.status).toBeLessThan(400);
    } finally {
      await running.close();
    }
  });
});
