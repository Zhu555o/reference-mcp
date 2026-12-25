export interface InstructionsStats {
  docCount?: number;
  categoryCount?: number;
}

/**
 * Builds the dynamic MCP server instructions delivered during `initialize`.
 *
 * Clearly delineates local QuickRef cheatsheets from official Context7 so both
 * servers can coexist in the same client without tool-routing collisions.
 */
export function buildServerInstructions(stats?: InstructionsStats): string {
  const hasCounts =
    typeof stats?.docCount === 'number' &&
    stats.docCount > 0 &&
    typeof stats?.categoryCount === 'number' &&
    stats.categoryCount > 0;

  const corpusScope = hasCounts
    ? `${stats.docCount} local offline Chinese/bilingual developer cheatsheets across ${stats.categoryCount} categories`
    : 'local offline Chinese/bilingual developer cheatsheets';

  return [
    `Local offline QuickRef cheatsheet server (${corpusScope}: CLI flags, command syntax, IDE/app keyboard shortcuts, regex/language syntax, and compact reference tables).`,
    '',
    '## When to Use vs. Context7',
    '- Use this server for fast, offline lookup of CLI commands/flags, language syntax, IDE/app keyboard shortcuts, config snippets, and lookup tables (HTTP status codes, ports, cron, regex, time zones, etc.).',
    '- Prefer official Context7 for live, version-specific library/framework APIs, recent SDK breaking changes, or deep prose tutorials.',
    '',
    '## Recommended Workflow (Cap at <= 3 Calls per Question)',
    '1. Known tool or topic: Call `resolve_cheatsheet(name, query?)` first to obtain the exact bare slug ID (e.g. `git`, `vscode`, `docker-compose`), then call `query_cheatsheet(id, query)` for focused atomic cards. Skip `resolve_cheatsheet` only if you already know the exact slug ID.',
    '2. Browsing, shortcut lists, or full lookup tables: Call `get_cheatsheet_outline(id)` to inspect the H2 -> H3 heading tree and token counts, then call `get_cheatsheet_section(id, section?, card?)` to fetch the exact section or card.',
    '3. Unknown tool or sheet: Call `search_all_cheatsheets(query)` to search across all cheatsheets, or leave `query` empty with `category`/`tag` and `mode="cheatsheets"` to browse the catalog.',
    '',
    '## Efficiency & Accuracy Rules',
    '- Keep queries focused on a single command, flag, shortcut, or concept (English or Chinese).',
    '- On OS-split shortcut sheets (e.g. `vscode`, `intelli-j-idea`, `webstorm`, `finder`), pass `section="Windows"` or `section="macOS"` when those sections exist (check `get_cheatsheet_outline` if unsure, and use `content_type="shortcuts"` when looking for keybindings).',
    '- Prefer `query_cheatsheet` (default 2500 tokens) or `get_cheatsheet_outline` -> `get_cheatsheet_section` over reading full cheatsheets.',
    '- Cap tool calls at <= 3 per user question.',
  ].join('\n');
}
