# reference-mcp 项目交接文档（Project Handover）

> 本文档面向后续接手开发、运维或二次扩展的工程师，系统梳理 `reference-mcp` 的项目目标、架构设计、上游语料避坑清单、运维 SOP、二次开发扩展点与安全提交规范。

---

## 1. 项目概述与当前状态

### 1.1 项目目标
`reference-mcp` 是一个**本地离线 QuickRef 备忘清单 MCP（Model Context Protocol）服务器**，为 AI 编程助手（Antigravity、Claude Desktop、Cursor 等）提供类 Context7 的两步精准检索体验，专注于低延迟、离线可用的 CLI 参数、语言语法、IDE/应用快捷键与紧凑速查表查询。

### 1.2 仓库拓扑（只读上游 + 独立服务）
推荐采用同级目录拓扑，保持上游备忘清单仓库完全只读、零入侵，可随时 `git pull --ff-only` 追更：

```text
<workspace>/
├── reference/          # 只读上游备忘清单仓库（如 jaywcjlove/reference，永不直接改代码）
└── reference-mcp/      # 本项目独立仓库（解析、SQLite 索引、检索与 MCP 服务）
```

默认配置会自动定位同级目录 `../reference`，也可通过环境变量 `REFERENCE_ROOT` 或 CLI 参数 `--reference-root <path-to-reference>` 指向任意本地仓库。

### 1.3 已验收核心能力与最新实测指标
- **协议面完整**：5 个 `snake_case` 只读 Tools（严格 Schema `additionalProperties: false`）、7 个 `ref://` Resources & ResourceTemplates、3 个引导式 Prompts、动态 `initialize` Instructions。
- **零外部原生编译依赖**：基于 Node.js `>=24` 内置 `node:sqlite` (`DatabaseSync`) 与 `Intl.Segmenter`，无需 `node-gyp` / C++ 编译链。
- **全量语料实测（基于 `jaywcjlove/reference` 实时语料）**：
  - 语料规模：**216 篇文档 / 7,480 张原子卡片 / 19 个分类**；`0` 解析错误、`0` 空文档、`0` 泄露的 `<!--rehype:...-->` 注释、`0` 断裂代码块。
  - **温启动延迟**（SQLite 缓存命中，0 解析 / 0 SHA-256）：中位数 **~20.5 ms**（目标 `< 200 ms`）。
  - **Stage-1 `resolve_cheatsheet` Top-1 准确率**：**100.0%（33/33）**（目标 `>= 95%`）。
  - **Stage-2 `query_cheatsheet` & `search_all_cheatsheets` MRR@5**：**0.9552（29 条双语金标查询）**（目标 `>= 0.85`）。
  - **三层测试套件**：`npm test` **55/55 全绿**（`test/unit/parser.test.ts` 18/18、`test/unit/search.test.ts` 19/19、`test/integration/mcp.test.ts` 12/12、`test/eval/relevance.test.ts` 6/6）。
  - **传输与 CLI 实测**：真实 `stdio` 子进程 `0` 非 JSON 污染字节；本地 Streamable HTTP 回环绑定 + `Origin`/`Host` 防护验证通过；本地 bare remote 模拟 `--sync-upstream --doctor` 拉取新增文档并热检索通过。

---

## 2. 代码架构与模块地图

### 2.1 目录结构

```text
reference-mcp/
├── data/
│   ├── aliases.json              # 外置人工策展别名表（slug -> alias[]）
│   └── synonyms.json             # 外置中英文双语检索同义词组
├── scripts/
│   └── sync-upstream.ps1         # Windows 一键同步脚本（自动构建 + --sync-upstream --doctor）
├── src/
│   ├── types.ts                  # 全局零运行时依赖的严格领域类型契约
│   ├── config.ts                 # 环境变量 + CLI 参数解析与 stderr-only 日志器
│   ├── index.ts                  # 可执行 CLI 与 MCP Server 主入口
│   ├── parser/
│   │   ├── readmeCatalog.ts      # README.md 动态目录解析、标签归一化与动态别名提取
│   │   ├── cleaner.ts            # 代码块安全的 Markdown 清洗（rehype/标签/表格/徽章）
│   │   ├── mdParser.ts           # mdast AST 解析、H2->H3 卡片切分、大表行分片与 Frontmatter 回退
│   │   ├── tokenizer.ts          # Intl.Segmenter 中文分词 + 技术符号/CLI 参数保留器
│   │   └── index.ts              # Parser 层统一导出契约
│   ├── index/
│   │   ├── db.ts                 # node:sqlite WAL 存储、SCHEMA_VERSION 自动重建与双 FTS5 索引
│   │   └── sync.ts               # 增量同步引擎 syncIndex 与 LiveIndexManager（fs.watch + TTL）
│   ├── search/
│   │   ├── aliases.ts            # 别名加载与归一化注册表
│   │   ├── synonyms.ts           # 双语同义词加载与查询扩展
│   │   ├── resolver.ts           # Stage-1 清单解析、防碰撞打分与 Stage-2 意图消歧
│   │   ├── query.ts              # Stage-2 FTS5 + 同义词 + trigram + 短参数拆分 + RRF(k=60) 融合
│   │   ├── packer.ts             # 去重、原子卡片 Token 预算打包与代码块安全截断
│   │   ├── reranker.ts           # 可插拔 CardReranker 默认空实现（NoopReranker）
│   │   ├── engine.ts             # ReferenceEngine 门面（编排解析/查询/大纲/章节/跨清单检索）
│   │   └── index.ts              # Search 层统一导出契约
│   ├── sync/
│   │   └── upstream.ts           # git 元数据读取、安全 --ff-only 拉取与 buildDriftReport 漂移诊断
│   └── mcp/
│       ├── instructions.ts       # 动态 Server Instructions（含与 Context7 共存边界）
│       ├── tools.ts              # 5 个 snake_case Tools 注册、严格 Zod 校验与错误恢复
│       ├── resources.ts          # 7 个 ref:// 静态资源与 URI 模板注册
│       ├── prompts.ts            # 3 个引导式 Prompts 注册
│       ├── server.ts             # createReferenceMcpServer、stdio 与回环 Streamable HTTP 服务
│       └── index.ts              # MCP 层统一导出
└── test/
    ├── unit/
    │   ├── parser.test.ts        # Parser 边界与全语料不变量单测
    │   └── search.test.ts        # 别名碰撞、同义词、RRF、打包与 LiveIndexManager 单测
    ├── integration/
    │   └── mcp.test.ts           # SDK Client + InMemoryTransport + HTTP 端到端协议集成测试
    └── eval/
        └── relevance.test.ts     # 全量 216 篇语料不变量、温启动耗时与 62 条双语金标评测
```

### 2.2 核心模块职责与关键接口

| 模块 | 职责说明 | 关键导出 / 契约 |
| --- | --- | --- |
| [src/types.ts](./src/types.ts) | 统一领域模型，防止模块间循环依赖 | `ParsedDoc`、`ParsedCard`、`DocRecord`、`QueryResponse`、`CardReranker`、`DriftReport` |
| [src/config.ts](./src/config.ts) | 合并 CLI 参数 > 环境变量 > 默认值；提供严格写 `stderr` 的日志器 | `loadConfig()`、`createLogger()`、`logger` |
| [src/parser/index.ts](./src/parser/index.ts) | 将上游 Markdown 与 `README.md` 转换为清洗后的原子卡片和 FTS 分词字段 | `parseReadmeCatalog()`、`cleanMarkdownBody()`、`parseMarkdownDoc()`、`segmentForFts()`、`tokenizeDocCards()` |
| [src/index/db.ts](./src/index/db.ts) | SQLite WAL 持久化、`BEGIN IMMEDIATE` 忙重试事务、主表 + `cards_fts` (`unicode61`) + `cards_trigram` | `SCHEMA_VERSION`、`IndexDatabase`、`escapeFtsToken()` |
| [src/index/sync.ts](./src/index/sync.ts) | 基于 `(mtimeMs, sizeBytes)` 快速跳过与 SHA-256 内容比对的增量同步与热更新 | `syncIndex()`、`LiveIndexManager` |
| [src/search/index.ts](./src/search/index.ts) | 两步检索核心门面、大纲与章节直读、跨清单检索与模糊 ID 纠错 | `ReferenceEngine`、`NoopReranker`、`SectionReadResult` |
| [src/sync/upstream.ts](./src/sync/upstream.ts) | 安全的上游 git 拉取（仅 `execFile`，禁止脏工作区覆盖）与语料漂移检测 | `getGitInfo()`、`syncUpstreamRepo()`、`buildDriftReport()`、`KNOWN_REHYPE_KEYS` |
| [src/mcp/index.ts](./src/mcp/index.ts) | MCP 协议原语注册与双传输层封装 | `createReferenceMcpServer()`、`startStdioServer()`、`startHttpServer()` |
| [src/index.ts](./src/index.ts) | 统一可执行入口，分流 `--sync-upstream` / `--doctor` / `--reindex` / MCP 服务模式 | `#!/usr/bin/env node` |

---

## 3. 上游语料特性与避坑清单（Critical Gotchas）

接手维护时请务必了解以下经过真实语料踩坑验证的约束，切勿在重构中回退：

1. **零 YAML Frontmatter，元数据动态源自 `README.md`**
   - `jaywcjlove/reference` 的 `docs/*.md` 不包含 YAML Frontmatter，分类、标签（`data-lang`）与 WIP 状态（`class=contributing`）全部在 `README.md` 中声明。
   - **重复登记陷阱**：上游存在 17 个文档同时出现在 `正在建设中` 与真实业务分类下。[src/parser/readmeCatalog.ts](./src/parser/readmeCatalog.ts) 会忽略非业务分类标题（如 `正在建设中`、`感谢所有贡献者`、`赞助`），同时跨重复条目保留 `isWip = true`。
   - **禁止硬编码文档数/分类数**：所有计数均动态读取 SQLite，确保上游增删文档时零代码变更即可适配。
2. **Setext H1/H2 (`===`/`---`) 与水平分隔线 `<hr>` (`---`) 歧义**
   - 切勿用正则逐行切分标题！上游大量混用 Setext 标题与 `---` 分隔线，且代码块内存在 `#` 注释。[src/parser/mdParser.ts](./src/parser/mdParser.ts) 基于 `mdast-util-from-markdown` + `mdast-util-gfm` AST 精确解析。
3. **`<!--rehype:...-->` 指令剥离与快捷键卡片识别**
   - 语料含 5,000+ 条 `<!--rehype:...-->` 布局注释及 `<!--rehype:ignore:start-->...<!--rehype:ignore:end-->` 区块（例如 `chmod.md` 内嵌的 `<script>` 交互组件）。
   - [src/parser/cleaner.ts](./src/parser/cleaner.ts) 严格在代码块与行内代码之外剥离这些注释，同时在剥离前捕获 `shortcuts` / `shortcuts-last` 标记卡片类型；`--doctor` 会巡检上游是否新增了 `KNOWN_REHYPE_KEYS` 之外的未知键。
4. **白名单 HTML 解包：保护 CLI 占位符 `<file>`**
   - **严禁**使用泛化正则 `<[^>]+>` 清理 HTML！大量文档在反引号外直接写 `<file>`、`<package>`、`<commit>`、`<command>` 等 CLI 参数占位符。仅对白名单展示标签（`<pur>`、`<yel>`、`<red>`、`<kbd>`、`<sub>`、`<sup>`、`<br>`）做安全解包。
5. **686 张无表头表格与超大表格行分片**
   - 上游存在 686 张以 `:- | -` 占位的无表头表格及超长参考表（如 `time-zones.md`、`excel-fn.md`、`python.md`）。解析器会自动规范化无表头表格，并对超过 ~800 tokens 的大卡片先按 H4 切分、再按表格行分片且**在每个分片自动重复表头与分隔行**，绝不从代码块中间切断。
6. **单字母 Slug 碰撞与组合短参数（`-rn`）检索**
   - **防碰撞**：`c`、`r` 等单字母 slug 禁止参与模糊匹配；`ps` 需结合 `query` 消歧（`process` → `ps`，`photoshop` → `adobe-photoshop`，`powershell` → `powershell`）。
   - **组合短参数**：文档常写成 `grep -r -n`，而用户常搜 `grep -rn`。[src/search/query.ts](./src/search/query.ts) 在字面命中 `< 3` 时会将 `^-[a-zA-Z]{2,5}$` 拆分为 `-r AND -n`（以及 `OR` 兜底）进行低权重补充召回。
7. **`stdio` 传输层严禁写入 `stdout`**
   - MCP `stdio` 模式下 `process.stdout` 专供 JSON-RPC 帧通信。`src/` 中禁止出现 `console.log`，所有诊断日志统一走 [src/config.ts](./src/config.ts) 的 stderr-only `logger`。
8. **与官方 Context7 共存边界**
   - [src/mcp/instructions.ts](./src/mcp/instructions.ts) 明确约定：本地 QuickRef 负责离线命令/参数/语法/快捷键/速查表；版本敏感的三方库/框架实时 API 文档优先交给官方 Context7。且示例 slug 必须使用语料真实存在的 slug（如 `vscode`、`intelli-j-idea`、`webstorm`、`finder`）。

---

## 4. 部署、运维与上游同步 SOP

### 4.1 首次安装与构建
要求 **Node.js >= 24.0.0**：

```bash
cd <path-to-reference-mcp>
npm install
npm run build
npm run doctor
npm test
```

### 4.2 客户端接入方式

**方式 A：`stdio` 模式（推荐，Antigravity / Claude Desktop / Cursor）**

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

**方式 B：本地 Streamable HTTP 模式**

```bash
npm run start:http
# 或自定义端口：
node dist/index.js --http --port 3845
```
- 强制仅允许绑定回环地址（`127.0.0.1` / `localhost` / `::1`），拒绝 `0.0.0.0`。
- 每个请求校验 `Origin` 与 `Host` 头，非回环来源返回 `403 Forbidden`。
- 端点：`http://127.0.0.1:3845/mcp`（MCP 协议）、`http://127.0.0.1:3845/health`（健康检查）。

### 4.3 上游追更与日常运维命令

| 场景 | 命令 | 说明 |
| --- | --- | --- |
| 一键安全拉取上游并刷新索引 | `npm run sync:upstream` | 执行 `git fetch --prune` + `git pull --ff-only`（若上游有未提交 tracked 修改则安全中止并返回非零退出码），随后刷新索引 |
| Windows 自动化脚本（同步 + 诊断） | `.\scripts\sync-upstream.ps1` | 若 `dist/` 缺失自动先 `npm run build`，随后运行 `--sync-upstream --doctor`；支持 `-Json`、`-ReferenceRoot`、`-SkipBuild` |
| 语料健康与漂移巡检 | `npm run doctor`（或 `node dist/index.js --doctor --json`） | 检测过期文件、已删文档、孤立文档、断链、解析警告与未知 `<!--rehype:...-->` 键；健康退出码 `0`，异常退出码 `1` |
| 强制全量重建 SQLite 索引 | `npm run reindex` | 清空并重建 `.cache/index.sqlite` |

### 4.4 运行时热更新与 Schema 升级机制
- **零重启热更新**：服务启动后对 `docs/` 与 `README.md` 启动防抖 `fs.watch`（Windows 安全模式，`persistent: false`），同时在每次工具/资源调用前通过 `LiveIndexManager.ensureFresh()` 做 TTL 节流检查（默认 `15000 ms`）。只要上游完成 `git pull` 或文件修改，下一次请求自动增量刷新索引。
- **Schema 自动迁移**：当修改 SQLite 表结构或改变卡片切分/分词逻辑导致缓存格式不兼容时，只需递增 [src/index/db.ts](./src/index/db.ts) 中的 `SCHEMA_VERSION`。下次启动打开数据库时检测到 `PRAGMA user_version` 不一致会自动重建缓存，无需人工删库。

---

## 5. 二次开发与维护指南

### 5.1 零代码维护别名与双语同义词
- **[data/aliases.json](./data/aliases.json)**：按 `"<slug>": ["alias1", "alias2"]` 格式增删映射。解析器同时会从 `README.md` 标题自动提取中英文括号别名，常规上游新增文档通常无需手改此文件。
- **[data/synonyms.json](./data/synonyms.json)**：添加双向中英文技术同义词组（如 `["限流", "速率限制", "rate limit", "429"]`），即可直接提升 Stage-2 与跨清单召回。

### 5.2 指向自定义文档库 / YAML Frontmatter 回退
通过 `REFERENCE_ROOT` 指向非 `jaywcjlove/reference` 仓库时：
- 若目标目录不含兼容的 `README.md` 目录结构，[src/parser/mdParser.ts](./src/parser/mdParser.ts) 会自动解析文档顶部 YAML Frontmatter（支持 `title`、`categories`、`tags`、`intro`、`aliases`），并标记 `sourceType: 'frontmatter'`；
- 若既无 `README.md` 目录也无 Frontmatter，则自动回退到 H1 标题与文件名 slug（`sourceType: 'fallback'`）。

### 5.3 接入 Phase 2 语义重排器（`CardReranker`）
[src/types.ts](./src/types.ts) 已预留可插拔 `CardReranker` 接口，默认注入 [src/search/reranker.ts](./src/search/reranker.ts) 中的 `NoopReranker`。后续接入本地 Embedding / Cross-Encoder（如 ONNX / Ollama）只需实现：

```ts
export interface CardReranker {
  readonly name: string;
  rerank(
    query: string,
    candidates: readonly QueryCardHit[],
    context?: { docId?: string; section?: string },
  ): Promise<QueryCardHit[]> | QueryCardHit[];
}
```

在构造 `new ReferenceEngine(db, manager, config.dataDir, myReranker)` 或单次调用 `queryCheatsheet({ ..., reranker })` 时传入即可，无需改动上层 MCP 工具或底层 FTS5 管道。

### 5.4 测试分层与发版前检查清单

```bash
npm run typecheck           # TypeScript 严格模式类型检查（0 errors）
npm run build               # 编译输出到 dist/
npm run test:unit           # 单元层：解析器 + 检索/别名/同步逻辑
npm run test:integration    # 集成层：MCP 协议（InMemory + Streamable HTTP + 热更新）
npm run test:eval           # 评测层：全量语料不变量 + 62 条双语金标召回评测
npm run doctor              # 确认上游语料与索引健康无漂移
```

修改解析或检索逻辑后，请务必跑通全部 4 个测试文件，确保 **Stage-1 Top-1 >= 95%**、**Stage-2 MRR@5 >= 0.85** 且温启动 `< 200 ms`。

---

## 6. 脱敏与安全提交规范

1. **匿名提交身份**：本仓库已配置 repo-local 匿名提交邮箱（`users.noreply.github.com` 形式），后续维护者在克隆或跨机开发时请先检查 `git config user.name` 与 `git config user.email`，避免泄露个人真实邮箱。
2. **禁止硬编码本机路径与凭据**：文档、脚本、测试与源码中一律使用相对路径（如 `../reference`、`[src/types.ts](./src/types.ts)`）或可移植占位符（如 `<path-to-reference-mcp>`、`<path-to-reference>`），严禁提交包含盘符绝对路径、系统用户名、API Key 或本地缓存数据库（`.cache/`、`*.sqlite*`）。
3. **命令执行安全**：所有外部子进程（如 `git`）必须继续使用 `execFile` / `execFileSync` 参数数组形式，禁止使用字符串拼接调用 shell。
4. **提交前快速自检**：
   - 运行 `git status --short` 确认未误纳入 `dist/`、`.cache/`、`node_modules/` 或临时文件；
   - 确认所有测试与类型检查通过。

---

## 7. 已知边界与演进路线

- **当前已知边界**：
  - 仅提供纯词法 + 分词 + 同义词 + Trigram 混合检索，未内置向量语义模型（以换取 20ms 级冷/温启动与零大模型依赖）；
  - Streamable HTTP 模式设计为**纯本机回环使用**（`127.0.0.1` + `Origin`/`Host` 校验），不含远程 OAuth/Bearer 鉴权，切勿直接暴露到公网或局域网；
  - 上游快捷键清单的 OS 章节结构随上游内容而异（例如部分清单仅提供 `## Windows`），调用端应遵循 `get_cheatsheet_outline` 实际返回的章节名。
- **建议后续演进路线**：
  1. **Phase 2 可选本地语义 Reranker**：基于现有 `CardReranker` 接口按需接入轻量本地重排模型，进一步提升长自然语言意图查询的跨清单召回；
  2. **定时自动同步集成**：通过 Windows Task Scheduler / cron / 客户端定时任务定期执行 `scripts/sync-upstream.ps1 -Json` 并在 `--doctor` 出现未知 `rehype` 键或断链时自动告警；
  3. **HTTP 可选 Bearer Token 鉴权**：如未来需要团队内网共享部署，可在 [src/mcp/server.ts](./src/mcp/server.ts) 中增加显式 opt-in 鉴权中间件后再放宽绑定地址限制；
  4. **npm 包发布**：[package.json](./package.json) 已配置 `bin.reference-mcp`，后续可直接打包支持 `npx` 一键启动。
