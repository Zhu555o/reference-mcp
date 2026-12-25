# reference-mcp

> **本地离线 QuickRef 备忘清单 MCP 服务器** — 为 AI 编程助手提供类 Context7 的两步精准检索、结构化目录导航、快捷键按平台筛选与自动增量同步能力。
>
> **Local offline QuickRef cheatsheet MCP server** — Context7-style two-step retrieval, H2/H3 outline navigation, OS-scoped shortcut lookup, and automatic live incremental indexing for developer cheatsheets (`jaywcjlove/reference` and compatible Markdown repos).

> [!WARNING]
> **AI 创作声明 / AI-Assisted Authorship Notice**
>
> 本项目的架构设计、核心代码、自动化测试与文档主要由 **AI 辅助创作（Antigravity）** 并在人工需求引导与评审下完成。尽管已通过全量自动化测试与 216 篇真实语料相关性评测，仍建议在生产环境使用或对外暴露服务前进行必要的代码审查与安全复核；如发现边界缺陷，欢迎提交 Issue 或 PR 改进。
>
> This project's architecture, source code, tests, and documentation were primarily generated and co-authored with **AI assistance (Antigravity)** under human direction and review. While verified by automated unit, integration, and corpus relevance test suites, please review the code before production use or exposing it beyond localhost.

---

## 核心特性 / Features

- **与官方 Context7 清晰共存 / Clean Coexistence with Context7**：专注本地离线高频速查（CLI 参数、语言语法、IDE/应用快捷键、状态码/端口/正则速查表）；版本敏感的实时三方库/框架 API 文档继续交给官方 Context7。
- **5 个精简 `snake_case` 工具 / 5 Focused MCP Tools**：
  1. `resolve_cheatsheet` — 别名/中英文模糊解析到精确 slug ID（如 `k8s` → `kubernetes`、`c#` → `cs`、`docker` + `compose` → `docker-compose`），返回状态、统计与匹配章节预览。
  2. `query_cheatsheet` — 单清单内部检索（SQLite FTS5 `unicode61` + `Intl.Segmenter` 中文分词 + `trigram` 子串/CLI 参数回退 + RRF 融合），按原子 H3 卡片打包并严格控制 `max_tokens`（绝不截断代码块或表格）。
  3. `get_cheatsheet_outline` — 低成本获取完整 `H2 -> H3` 标题树、卡片类型（`code`/`shortcuts`/`table`/`text`）、估算 token 与关联清单。
  4. `get_cheatsheet_section` — 按章节（如 `Windows` / `macOS`）或具体卡片直接读取，按卡片边界截断并列出剩余卡片。
  5. `search_all_cheatsheets` — 未知工具时的跨清单检索，或按 `category` / `tag` 浏览目录。
- **7 个只读 `ref://` 资源与模板 / 7 Read-Only `ref://` Resources & Templates**：
  - 静态：`ref://catalog`、`ref://categories`、`ref://status`
  - 模板：`ref://cheatsheets/{id}`、`ref://cheatsheets/{id}/outline`、`ref://cheatsheets/{id}/sections/{section}`、`ref://categories/{category}`
- **3 个引导式 Prompts / 3 Guided Prompts**：`quick_lookup`、`shortcut_card`、`compare_tools`。
- **上游变更自动同步 / Automatic Upstream-to-Downstream Sync**：内置 `fs.watch` 防抖监听 + TTL 节流自检（默认 15s），本地 `git pull` 或直接编辑 `docs/*.md` 后无需重启 MCP 即可生效。
- **零外部编译依赖 / Zero Native Addon Build**：直接使用 Node.js `>=24` 内置 `node:sqlite` (`DatabaseSync`) 与 `Intl.Segmenter`。

---

## 快速开始 / Quick Start

要求 **Node.js >= 24.0.0**。默认将上游备忘清单仓库定位在同级目录 `../reference`（可通过 `REFERENCE_ROOT` 环境变量或 `--reference-root` 覆盖）。

```bash
cd reference-mcp
npm install
npm run build

# 检查索引健康度与上游漂移 / Verify index health & corpus drift
npm run doctor

# 运行全部测试 / Run test suite
npm test
```

---

## 客户端配置 / MCP Client Configuration

### 1. stdio 模式（推荐，适用于 Antigravity / Claude Desktop / Cursor）

> 注意：`stdio` 模式下所有日志严格输出至 `stderr`，不会污染 JSON-RPC `stdout` 协议流。

```json
{
  "mcpServers": {
    "reference": {
      "command": "node",
      "args": ["<path-to-reference-mcp>/dist/index.js"],
      "env": {
        "REFERENCE_ROOT": "<path-to-reference>",
        "REFERENCE_REFRESH_TTL_MS": "15000"
      }
    }
  }
}
```

可选 CLI 参数 / Optional CLI Flags：

| 参数 / Flag | 环境变量 / Env Var | 默认值 / Default | 说明 / Description |
| --- | --- | --- | --- |
| `--reference-root <path>` | `REFERENCE_ROOT` | `../reference` | 上游备忘清单仓库路径 / Cheatsheet repo path |
| `--cache-dir <path>` | `REFERENCE_CACHE_DIR` | `./.cache` | SQLite 索引缓存目录 / SQLite cache directory |
| `--refresh-ttl-ms <ms>` | `REFERENCE_REFRESH_TTL_MS` | `15000` | 查询前节流检查间隔（毫秒）/ Freshness check TTL |
| `--http` | — | `stdio` | 启用本地 Streamable HTTP 模式 / Enable local HTTP mode |
| `--host <host>` | `REFERENCE_HTTP_HOST` | `127.0.0.1` | 仅允许回环地址 / Loopback bind host only |
| `--port <port>` | `REFERENCE_HTTP_PORT` | `3845` | HTTP 监听端口 / HTTP listen port |
| `--reindex` | — | `false` | 强制全量重建 SQLite 索引并退出 / Force rebuild index |
| `--sync-upstream` | — | `false` | 安全拉取上游 `git pull --ff-only` 并刷新索引 |
| `--doctor` | — | `false` | 运行语料漂移与索引健康诊断 / Run drift doctor |
| `--json` | — | `false` | 以 JSON 格式输出 CLI 报告 / JSON output for CLI modes |
| `--verbose` / `-v` | `REFERENCE_VERBOSE=1` | `false` | 输出详细诊断日志到 `stderr` |

### 2. 本地 Streamable HTTP 模式 / Local Streamable HTTP Mode

```bash
npm run start:http
# 或指定端口 / Or custom port:
node dist/index.js --http --port 3845
```

- 仅绑定 `127.0.0.1`（拒绝非回环地址），并对每个请求校验 `Origin` 与 `Host` 头（拒绝非 `localhost`/`127.0.0.1`/`::1` 来源，防范 DNS Rebinding 与跨站访问）。
- MCP 端点：`http://127.0.0.1:3845/mcp`
- 健康检查：`http://127.0.0.1:3845/health`

---

## 上游 → 下游自动更新工作流 / Upstream-to-Downstream Auto-Update Workflow

`reference-mcp` 将上游内容目录（默认 `../reference` 或 `<path-to-reference>`）视为只读数据面，通过三层机制保持索引始终最新：

### 1. 运行时实时感知（零重启）/ Live Watch + Throttled Freshness
- MCP 服务器启动后，会对 `docs/` 与 `README.md` 启动防抖 `fs.watch`，并在每次工具/资源调用前执行节流 `ensureFresh()` 检查（默认 `15s` TTL，未变动时 0 解析 / ~10ms 跳过）。
- 只要上游目录发生 `git pull`、新增 `docs/<slug>.md` 或编辑文档，下一次查询即可自动增量更新 SQLite 索引，无需重启 MCP 客户端。

### 2. 一键安全拉取上游 / Safe One-Command Upstream Pull

```bash
# 方式 A：通过 npm script（先 git fetch --prune + git pull --ff-only，拒绝脏工作区，再刷新索引）
npm run sync:upstream

# 方式 B：Windows PowerShell 脚本（自动检测并构建 dist/，拉取后同时执行 --doctor）
.\scripts\sync-upstream.ps1
.\scripts\sync-upstream.ps1 -Json
```

> 安全保证：`--sync-upstream` 使用 `git pull --ff-only`，若上游仓库存在未提交的 tracked 修改会立即拒绝并退出非零状态码，绝不覆盖本地修改。

### 3. 定时自动同步（Windows 计划任务或 `/schedule`）/ Scheduled Auto-Sync

**Windows Task Scheduler（每天早上 09:00 自动同步示例）：**

```powershell
schtasks /Create /SC DAILY /ST 09:00 /TN "ReferenceMcpUpstreamSync" `
  /TR "powershell.exe -NoProfile -ExecutionPolicy Bypass -File <path-to-reference-mcp>\scripts\sync-upstream.ps1"
```

或在支持定时任务的 AI 客户端中使用 `/schedule` / `/automation` 定期执行 `.\scripts\sync-upstream.ps1 -Json`。

### 4. 漂移与健康诊断 / Drift Diagnostics (`--doctor`)

```bash
npm run doctor
# 机器可读 JSON 输出：
node dist/index.js --doctor --json
```

`--doctor` 会检查：过期未同步文件、已删除文档、未登记在 `README.md` 中的孤立文档、损坏的内部链接、解析警告，以及上游新引入的未知 `<!--rehype:...-->` 指令键。

---

## 自定义扩展 / Customization & Multi-Repo Support

### 1. 零代码维护别名与双语同义词 / Custom Aliases & Synonyms (`data/*.json`)
- **`data/aliases.json`**：将常用简称、中英文别称映射到精确 slug（如 `"k8s": "kubernetes"`、`"正则表达式": "regex"`）。同时解析器也会从 `README.md` 标题自动提取动态别名，新增上游文档无需改代码即可解析。
- **`data/synonyms.json`**：配置中英文检索同义词组（如 `["撤销", "撤回", "reset", "revert", "undo"]`），用于增强单清单与跨清单召回。

### 2. 指向其他备忘清单仓库 / Pointing `REFERENCE_ROOT` at Another Repo
只需设置 `REFERENCE_ROOT=/path/to/other-cheatsheets`（或 `--reference-root`）：
- 支持 `jaywcjlove/reference` 风格（`README.md` 目录 + `docs/*.md`）。
- 若目标仓库没有兼容的 `README.md` 目录，解析器会自动回退支持 YAML frontmatter（如 `Fechin/reference` 或自定义 Markdown 速查库，解析 `title`、`categories`、`tags`、`intro`、`aliases`）以及文件名/H1 兜底。

---

## 开发与调试 / Development & Debugging

```bash
npm run typecheck           # TypeScript 严格类型检查
npm run build               # 编译到 dist/
npm run test:unit           # 单元测试
npm run test:integration    # MCP 协议端到端集成测试
npm run reindex             # 强制重建本地 SQLite 缓存

# 使用 MCP Inspector 交互式调试 Tools / Resources / Prompts
npx @modelcontextprotocol/inspector node dist/index.js
```

---

## 贡献者 / Contributors

| 贡献者 / Contributor | 角色 / Role | 说明 / Contributions |
| --- | --- | --- |
| **Zhu555o** | Project Owner & Maintainer | 项目发起、需求与架构决策、验收与维护 |
| **Antigravity** *(Google DeepMind)* | AI Co-Author & Engineering Assistant | 语料审计、系统架构、TypeScript/SQLite 实现、测试评测与文档编写 |

> **上游致谢 / Upstream Credit**：默认速查表数据源自开源项目 [jaywcjlove/reference](https://github.com/jaywcjlove/reference)，本仓库仅作为只读索引与 MCP 协议适配层。

---

## 许可证 / License

[MIT License](./LICENSE) © 2026 Zhu555o
