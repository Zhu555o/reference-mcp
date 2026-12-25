import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { ReferenceEngine, SectionReadResult } from '../search/index.js';
import type {
  CardRecord,
  DocOutline,
  DocRecord,
  OmittedCardSummary,
  QueryResponse,
  ResolveCandidate,
  SearchAllResponse,
} from '../types.js';

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const ResolveCheatsheetInputSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1, 'name must not be empty')
      .describe(
        "Tool, language, framework, app, or reference topic name in English or Chinese (e.g. 'Git', 'VSCode', 'Kubernetes', '正则表达式', 'HTTP 状态码'). Common aliases like 'k8s', 'py', 'js', 'c#' are supported.",
      ),
    query: z
      .string()
      .default('')
      .describe(
        "Optional task or concept you plan to look up (e.g. 'interactive rebase', 'volumes compose', 'multi-cursor Windows'). Used to disambiguate related sheets (e.g. docker vs docker-compose vs dockerfile) and preview top matching sections.",
      ),
    category: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        "Optional homepage category filter (e.g. '命令', '编程', '前端', '数据库', '快捷键 - 开发工具 / IDE'). See ref://categories for exact names.",
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(15)
      .default(5)
      .describe('Maximum candidate cheatsheets to return (1-15, default 5).'),
  })
  .strict();

const QueryCheatsheetInputSchema = z
  .object({
    id: z
      .string()
      .trim()
      .min(1, 'id must not be empty')
      .describe(
        "Exact cheatsheet ID from resolve_cheatsheet (e.g. 'git', 'vscode', 'docker-compose', 'http-status-code').",
      ),
    query: z
      .string()
      .trim()
      .min(1, 'query must not be empty')
      .describe(
        "Single focused command, flag, shortcut, or concept in English or Chinese. Good: 'stash pop drop', '多光标 快捷键', '--staged'. Bad: 'everything about git'.",
      ),
    section: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        "Optional H2 section filter (e.g. 'Windows', 'macOS', '入门'). Strongly recommended on OS-split shortcut sheets.",
      ),
    content_type: z
      .enum(['all', 'code', 'shortcuts', 'tables'])
      .default('all')
      .describe("Filter or prioritize cards by content type: 'all' (default), 'code', 'shortcuts', or 'tables'."),
    max_tokens: z
      .number()
      .int()
      .min(400)
      .max(8000)
      .default(2500)
      .describe(
        'Approximate token budget (400-8000, default 2500). Packs complete atomic H3 cards without splitting code fences or tables.',
      ),
  })
  .strict();

const GetCheatsheetOutlineInputSchema = z
  .object({
    id: z
      .string()
      .trim()
      .min(1, 'id must not be empty')
      .describe("Exact cheatsheet ID (e.g. 'git', 'vscode', 'http-status-code')."),
  })
  .strict();

const GetCheatsheetSectionInputSchema = z
  .object({
    id: z
      .string()
      .trim()
      .min(1, 'id must not be empty')
      .describe('Exact cheatsheet ID from resolve_cheatsheet.'),
    section: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        "H2 section heading from get_cheatsheet_outline (e.g. 'Windows', 'macOS', '入门'). Omit both section and card to read the sheet from the start up to max_tokens.",
      ),
    card: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        "Specific H3 card heading (e.g. '基本编辑', '使用分支'). Pair with section when H3 names repeat across OS sections.",
      ),
    max_tokens: z
      .number()
      .int()
      .min(500)
      .max(12000)
      .default(4000)
      .describe(
        'Safety token cap (500-12000, default 4000). Truncates strictly at card boundaries and lists remaining card names.',
      ),
  })
  .strict();

const SearchAllCheatsheetsInputSchema = z
  .object({
    query: z
      .string()
      .default('')
      .describe(
        "Cross-cheatsheet search query when you do not know which sheet has the answer (e.g. 'port 5432', 'HTTP 429', 'tar.xz 解压'). Leave empty with category/tag to browse.",
      ),
    category: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe('Optional homepage category filter (see ref://categories).'),
    tag: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe("Optional tag filter (e.g. 'Python', 'SQL', 'macOS', '解压缩', 'AI')."),
    mode: z
      .enum(['cards', 'cheatsheets'])
      .default('cards')
      .describe("'cards' returns top matching cards across sheets; 'cheatsheets' lists matching cheatsheet summaries."),
    limit: z
      .number()
      .int()
      .min(1)
      .max(30)
      .default(10)
      .describe('Maximum results to return (1-30, default 10).'),
    max_tokens: z
      .number()
      .int()
      .min(400)
      .max(6000)
      .default(2500)
      .describe("Approximate token cap when mode='cards' (400-6000, default 2500)."),
  })
  .strict();

function okText(text: string): CallToolResult {
  return {
    content: [{ type: 'text', text }],
  };
}

function errorText(text: string): CallToolResult {
  return {
    content: [{ type: 'text', text }],
    isError: true,
  };
}

function singleLineIntro(intro: string, maxLen = 160): string {
  const collapsed = intro.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, maxLen - 1).trimEnd()}…`;
}

function formatCardBreadcrumb(card: CardRecord): string {
  const h2 = card.sectionH2.trim();
  const h3 = card.cardH3.trim();
  if (h2 && h3) return `## ${h2} > ### ${h3}`;
  if (h2) return `## ${h2}`;
  if (h3) return `### ${h3}`;
  return '## Overview';
}

function formatOmittedFooter(omittedCards: readonly OmittedCardSummary[], maxTokens: number, docId: string): string {
  if (omittedCards.length === 0) return '';
  const shown = omittedCards.slice(0, 12);
  const lines = [
    '---',
    `Omitted ${omittedCards.length} matching card(s) due to ~${maxTokens} token budget:`,
    ...shown.map((card) => {
      const label = [card.sectionH2, card.cardH3].filter(Boolean).join(' > ') || 'Overview';
      return `- ${label} (~${card.approxTokens} tokens)`;
    }),
  ];
  if (omittedCards.length > shown.length) {
    lines.push(`- ... and ${omittedCards.length - shown.length} more card(s)`);
  }
  lines.push(
    `Tip: narrow \`section\` / \`query\`, increase \`max_tokens\`, or call \`get_cheatsheet_section(id="${docId}", section="...", card="...")\`.`,
  );
  return lines.join('\n');
}

/** Builds an actionable recovery error message with top-3 fuzzy ID suggestions. */
export function formatUnknownDocError(engine: ReferenceEngine, rawId: string): string {
  const suggestions = engine.suggestDocIds(rawId, 3);
  if (suggestions.length > 0) {
    const formatted = suggestions.map((s) => `'${s}'`).join(', ');
    return `Unknown cheatsheet '${rawId}'. Did you mean: ${formatted}? Call resolve_cheatsheet(name="${rawId}") to inspect candidates.`;
  }
  return `Unknown cheatsheet '${rawId}'. Call resolve_cheatsheet(name="${rawId}") or search_all_cheatsheets(query="${rawId}") to find matching cheatsheets.`;
}

export function formatResolveResults(
  name: string,
  query: string,
  candidates: readonly ResolveCandidate[],
): string {
  if (candidates.length === 0) {
    const fallbackQuery = [name, query].filter(Boolean).join(' ');
    return [
      `No cheatsheet matched \`name="${name}"\`${query ? ` (query: "${query}")` : ''}.`,
      `Try \`search_all_cheatsheets(query="${fallbackQuery}")\` or inspect \`ref://categories\` to browse available cheatsheets.`,
    ].join('\n');
  }

  const lines: string[] = [
    `# Cheatsheet Candidates for "${name}"${query ? ` (query: "${query}")` : ''}`,
    '',
  ];

  candidates.forEach((c, idx) => {
    const title = c.displayTitle || c.title || c.id;
    const tags = c.tags.length > 0 ? c.tags.join(', ') : 'none';
    const shortcutsFlag = c.hasShortcuts ? ', has_shortcuts' : '';
    lines.push(`### ${idx + 1}. ${title} (\`id: ${c.id}\`)`);
    lines.push(
      `- Category: ${c.category} | Status: ${c.status} | Tags: ${tags} | Stats: ${c.sectionCount} sections, ${c.cardCount} cards, ~${c.totalTokens} tokens${shortcutsFlag}`,
    );
    const intro = singleLineIntro(c.intro);
    if (intro.length > 0) {
      lines.push(`- Intro: ${intro}`);
    }
    if (c.matchingSections.length > 0) {
      lines.push(`- Matching sections: ${c.matchingSections.join(' | ')}`);
    }
    lines.push('');
  });

  const top = candidates[0];
  lines.push(
    `Next: call \`query_cheatsheet(id="${top.id}", query="${query || '<focused concept>'}")\` or \`get_cheatsheet_outline(id="${top.id}")\`.`,
  );

  return lines.join('\n').trimEnd();
}

export function formatQueryResponse(res: QueryResponse): string {
  const title = res.doc.displayTitle || res.doc.title || res.doc.id;
  const header = `# ${title} (id: ${res.doc.id}) | Returned ${res.hits.length}/${res.totalMatchingCards} matching cards (~${res.returnedTokens} tokens)`;

  const metaParts: string[] = [`Query: "${res.query}"`];
  if (res.sectionFilter) metaParts.push(`Section: "${res.sectionFilter}"`);
  if (res.contentType !== 'all') metaParts.push(`Type: ${res.contentType}`);

  const lines: string[] = [header, `> ${metaParts.join(' | ')}`, ''];

  if (res.hits.length === 0) {
    lines.push(`No cards matched query "${res.query}" in \`${res.doc.id}\`.`);
    if (res.availableSections.length > 0) {
      lines.push(`Available sections: ${res.availableSections.join(', ')}`);
    }
    lines.push(
      `Tip: try broader/English+Chinese keywords, omit \`section\`/\`content_type\`, or call \`get_cheatsheet_outline(id="${res.doc.id}")\`.`,
    );
    return lines.join('\n');
  }

  for (const hit of res.hits) {
    lines.push(formatCardBreadcrumb(hit.card));
    lines.push('');
    lines.push(hit.card.bodyMd.trim());
    lines.push('');
  }

  if (res.truncated && res.omittedCards.length > 0) {
    lines.push(formatOmittedFooter(res.omittedCards, res.maxTokens, res.doc.id));
  }

  return lines.join('\n').trimEnd();
}

export function formatOutline(outline: DocOutline): string {
  const title = outline.displayTitle || outline.title || outline.id;
  const tags = outline.tags.length > 0 ? outline.tags.join(', ') : 'none';
  const shortcutsFlag = outline.hasShortcuts ? ' | has_shortcuts' : '';

  const lines: string[] = [
    `# ${title} (id: ${outline.id}) — Outline`,
    `- Category: ${outline.category} | Status: ${outline.status} | Tags: ${tags}`,
    `- Stats: ${outline.sectionCount} sections, ${outline.cardCount} cards, ~${outline.totalTokens} tokens${shortcutsFlag}`,
  ];

  const intro = singleLineIntro(outline.intro, 200);
  if (intro.length > 0) {
    lines.push(`- Intro: ${intro}`);
  }
  lines.push('');

  if (outline.sections.length === 0) {
    lines.push('_This cheatsheet has no indexed sections._');
  } else {
    for (const sec of outline.sections) {
      const secHeading = sec.sectionH2 || '(Intro / Top-level)';
      lines.push(`- **${secHeading}** (~${sec.approxTokens} tokens, ${sec.cardCount} card(s))`);
      for (const card of sec.cards) {
        const cardLabel = card.cardH3 || '(Section intro)';
        const partSuffix = card.partIdx > 0 ? ` [part ${card.partIdx + 1}]` : '';
        lines.push(`  - ${cardLabel}${partSuffix} \`[${card.cardType}, ~${card.approxTokens} tokens]\``);
      }
    }
  }

  if (outline.relatedDocs.length > 0) {
    lines.push('');
    lines.push(`Related cheatsheets: ${outline.relatedDocs.map((d) => `\`${d}\``).join(', ')}`);
  }

  lines.push('');
  lines.push(
    `Next: call \`get_cheatsheet_section(id="${outline.id}", section="...")\` or \`query_cheatsheet(id="${outline.id}", query="...")\`.`,
  );

  return lines.join('\n');
}

export function formatSectionReadResult(res: SectionReadResult): string {
  const title = res.doc.displayTitle || res.doc.title || res.doc.id;
  const header = `# ${title} (id: ${res.doc.id}) | Returned ${res.cards.length}/${res.totalMatchingCards} card(s) (~${res.returnedTokens} tokens)`;

  const filters: string[] = [];
  if (res.sectionFilter) filters.push(`Section: "${res.sectionFilter}"`);
  if (res.cardFilter) filters.push(`Card: "${res.cardFilter}"`);

  const lines: string[] = [header];
  if (filters.length > 0) {
    lines.push(`> ${filters.join(' | ')}`);
  }
  lines.push('');

  if (res.cards.length === 0) {
    lines.push(`No cards found in \`${res.doc.id}\`.`);
    if (res.availableSections.length > 0) {
      lines.push(`Available sections: ${res.availableSections.join(', ')}`);
    }
    return lines.join('\n');
  }

  for (const card of res.cards) {
    lines.push(formatCardBreadcrumb(card));
    lines.push('');
    lines.push(card.bodyMd.trim());
    lines.push('');
  }

  if (res.truncated && res.omittedCards.length > 0) {
    lines.push(formatOmittedFooter(res.omittedCards, res.maxTokens, res.doc.id));
  }

  return lines.join('\n').trimEnd();
}

function formatCheatsheetSummaryItem(doc: DocRecord, idx: number): string[] {
  const title = doc.displayTitle || doc.title || doc.id;
  const status = doc.isWip ? 'contributing' : 'complete';
  const tags = doc.tags.length > 0 ? doc.tags.join(', ') : 'none';
  const shortcutsFlag = doc.hasShortcuts ? ', has_shortcuts' : '';
  const lines = [
    `${idx + 1}. **${title}** (\`id: ${doc.id}\`) — ${doc.category} | ${status} | Tags: ${tags} | ${doc.sectionCount} sections, ${doc.cardCount} cards, ~${doc.totalTokens} tokens${shortcutsFlag}`,
  ];
  const intro = singleLineIntro(doc.intro, 140);
  if (intro.length > 0) {
    lines.push(`   ${intro}`);
  }
  return lines;
}

export function formatSearchAllResponse(res: SearchAllResponse): string {
  const filters: string[] = [];
  if (res.query) filters.push(`Query: "${res.query}"`);
  if (res.category) filters.push(`Category: "${res.category}"`);
  if (res.tag) filters.push(`Tag: "${res.tag}"`);
  const filterSubtitle = filters.length > 0 ? `> ${filters.join(' | ')}` : '> All indexed cheatsheets';

  if (res.mode === 'cheatsheets' || (res.cards.length === 0 && res.cheatsheets.length > 0)) {
    const lines: string[] = [
      `# Cheatsheet Catalog Search | Returned ${res.cheatsheets.length}/${res.totalMatches} cheatsheet(s)`,
      filterSubtitle,
      '',
    ];
    if (res.cheatsheets.length === 0) {
      lines.push('No matching cheatsheets found. Check `ref://categories` for valid category and tag names.');
      return lines.join('\n');
    }
    res.cheatsheets.forEach((doc, idx) => {
      lines.push(...formatCheatsheetSummaryItem(doc, idx));
    });
    if (res.truncated && res.omittedCount > 0) {
      lines.push('');
      lines.push(`---`);
      lines.push(`Omitted ${res.omittedCount} additional matching cheatsheet(s). Increase \`limit\` or narrow filters.`);
    }
    return lines.join('\n').trimEnd();
  }

  const lines: string[] = [
    `# Cross-Cheatsheet Search | Returned ${res.cards.length}/${res.totalMatches} card(s) (~${res.returnedTokens} tokens)`,
    filterSubtitle,
    '',
  ];

  if (res.cards.length === 0) {
    lines.push('No matching cards found across local cheatsheets.');
    lines.push(
      'Tip: try shorter English/Chinese keywords, browse with `mode="cheatsheets"`, or read `ref://categories`.',
    );
    return lines.join('\n');
  }

  for (const hit of res.cards) {
    const docLabel = hit.docDisplayTitle || hit.docTitle || hit.card.docId;
    const pathParts = [hit.card.sectionH2, hit.card.cardH3].filter(Boolean).join(' > ');
    lines.push(`## [${docLabel} (\`id: ${hit.card.docId}\`)] ${pathParts || 'Overview'}`);
    lines.push('');
    lines.push(hit.card.bodyMd.trim());
    lines.push('');
  }

  if (res.truncated && res.omittedCount > 0) {
    lines.push('---');
    lines.push(
      `Omitted ${res.omittedCount} additional matching card(s) due to limit/~${res.maxTokens} token budget. Call \`query_cheatsheet(id="...", query="...")\` on the most relevant sheet for deeper results.`,
    );
  }

  return lines.join('\n').trimEnd();
}

/** Registers the 5 snake_case QuickRef MCP tools on `server`. */
export function registerTools(server: McpServer, engine: ReferenceEngine): void {
  server.registerTool(
    'resolve_cheatsheet',
    {
      title: 'Resolve Cheatsheet ID',
      description:
        "Resolve a tool, language, framework, CLI, app, or topic name (English, Chinese, or alias like 'k8s', 'py', 'js', 'c#') to ranked local QuickRef cheatsheet IDs with category, tags, completion status, token stats, and matching section previews. Call this FIRST before query_cheatsheet unless you already know the exact bare slug ID. Pass `query` to disambiguate related sheets (e.g. docker vs docker-compose vs dockerfile). Good: name='docker', query='volumes compose'. Bad: name='how to configure docker compose volumes'.",
      inputSchema: ResolveCheatsheetInputSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ name, query, category, limit }) => {
      try {
        engine.ensureFresh();
        const candidates = engine.resolveCheatsheet({
          name,
          query: query || undefined,
          category,
          limit,
        });
        return okText(formatResolveResults(name, query, candidates));
      } catch (err) {
        return errorText(
          `Failed to resolve cheatsheet '${name}': ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
  );

  server.registerTool(
    'query_cheatsheet',
    {
      title: 'Query Cheatsheet Cards',
      description:
        "Search inside a single local cheatsheet and return cleaned atomic Markdown cards packed within `max_tokens` (never splitting code fences or tables). Call `resolve_cheatsheet` first unless you already know the exact slug ID (e.g. 'git', 'vscode', 'docker-compose'). For OS-split shortcut sheets, pass `section='Windows'` or `section='macOS'`. Use one focused command, flag, shortcut, or concept in English or Chinese. Good: query='stash pop drop', query='多光标 快捷键', query='--staged'. Bad: query='everything about git'.",
      inputSchema: QueryCheatsheetInputSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ id, query, section, content_type, max_tokens }) => {
      try {
        engine.ensureFresh();
        const normalizedId = engine.normalizeDocId(id);
        const response = await engine.queryCheatsheet({
          id: normalizedId,
          query,
          section,
          contentType: content_type,
          maxTokens: max_tokens,
        });
        return okText(formatQueryResponse(response));
      } catch (err) {
        if (engine.getOutline(id) === null) {
          return errorText(formatUnknownDocError(engine, id));
        }
        return errorText(
          `Failed to query cheatsheet '${id}': ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
  );

  server.registerTool(
    'get_cheatsheet_outline',
    {
      title: 'Get Cheatsheet Outline',
      description:
        "Return a compact H2 -> H3 heading tree with card types (`code`, `shortcuts`, `table`, `text`), approximate token counts, and related cheatsheet IDs (~150-300 tokens). Use this before `get_cheatsheet_section` when browsing a sheet, picking an OS section (`Windows`/`macOS`), or locating a full reference table.",
      inputSchema: GetCheatsheetOutlineInputSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ id }) => {
      try {
        engine.ensureFresh();
        const outline = engine.getOutline(id);
        if (!outline) {
          return errorText(formatUnknownDocError(engine, id));
        }
        return okText(formatOutline(outline));
      } catch (err) {
        return errorText(
          `Failed to read outline for '${id}': ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
  );

  server.registerTool(
    'get_cheatsheet_section',
    {
      title: 'Get Cheatsheet Section or Card',
      description:
        "Directly read a specific H2 section or H3 card from a cheatsheet at atomic card boundaries (or read from the start of the sheet when both `section` and `card` are omitted, capped at `max_tokens`). Call `get_cheatsheet_outline` first to see exact section/card names. Pair `section` with `card` when H3 names repeat across OS sections (e.g. section='Windows', card='基本编辑').",
      inputSchema: GetCheatsheetSectionInputSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ id, section, card, max_tokens }) => {
      try {
        engine.ensureFresh();
        const result = engine.getSection({
          id,
          section,
          card,
          maxTokens: max_tokens,
        });
        if (!result) {
          return errorText(formatUnknownDocError(engine, id));
        }
        if (result.cards.length === 0 && (section || card)) {
          const available =
            result.availableSections.length > 0
              ? ` Available H2 sections: ${result.availableSections.join(', ')}.`
              : '';
          return errorText(
            `No matching cards in '${result.doc.id}' for ${[section ? `section='${section}'` : '', card ? `card='${card}'` : ''].filter(Boolean).join(', ')}.${available} Call get_cheatsheet_outline(id="${result.doc.id}") to inspect exact headings.`,
          );
        }
        return okText(formatSectionReadResult(result));
      } catch (err) {
        return errorText(
          `Failed to read section from '${id}': ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
  );

  server.registerTool(
    'search_all_cheatsheets',
    {
      title: 'Search All Cheatsheets',
      description:
        "Search across ALL local cheatsheets when you do not know which tool or sheet contains the answer, OR browse the catalog by `category` / `tag` (leave `query` empty with `mode='cheatsheets'`). Good: query='HTTP 429', query='port 5432', query='tar.xz 解压', or category='命令', mode='cheatsheets'. Bad: query='git stash' (when the tool is known, prefer resolve_cheatsheet + query_cheatsheet).",
      inputSchema: SearchAllCheatsheetsInputSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ query, category, tag, mode, limit, max_tokens }) => {
      try {
        engine.ensureFresh();
        const response = await engine.searchAll({
          query,
          category,
          tag,
          mode,
          limit,
          maxTokens: max_tokens,
        });
        return okText(formatSearchAllResponse(response));
      } catch (err) {
        return errorText(
          `Cross-cheatsheet search failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
  );
}
