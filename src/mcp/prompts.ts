import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

/**
 * Registers the 3 guided QuickRef workflow prompts:
 * - `quick_lookup(topic, tool?, platform?)`
 * - `shortcut_card(app, os?, workflow?)`
 * - `compare_tools(tools, task)`
 */
export function registerPrompts(server: McpServer): void {
  server.registerPrompt(
    'quick_lookup',
    {
      title: 'Quick Cheatsheet Lookup',
      description:
        'Look up a command, flag, syntax snippet, or reference value from local QuickRef cheatsheets in <= 3 tool calls.',
      argsSchema: {
        topic: z
          .string()
          .min(1)
          .describe("Focused command, flag, concept, or lookup value (e.g. 'interactive rebase', 'HTTP 429', '解压 tar.xz')."),
        tool: z
          .string()
          .optional()
          .describe("Optional tool/language/app name (e.g. 'git', 'docker', 'vscode'). Omit if unknown."),
        platform: z
          .string()
          .optional()
          .describe("Optional OS/platform section filter (e.g. 'Windows', 'macOS', 'Linux')."),
      },
    },
    async ({ topic, tool, platform }) => {
      const steps = tool
        ? [
            `1. Call \`resolve_cheatsheet(name="${tool}", query="${topic}")\` to confirm the exact cheatsheet ID.`,
            platform
              ? `2. Call \`query_cheatsheet(id="<resolved-id>", query="${topic}", section="${platform}")\` (if that section has no hits, retry once without \`section\`).`
              : `2. Call \`query_cheatsheet(id="<resolved-id>", query="${topic}")\`.`,
          ]
        : [
            `1. Call \`search_all_cheatsheets(query="${topic}")\` to identify the matching cheatsheet and top cards.`,
            `2. If more detail is needed from the top sheet, call \`query_cheatsheet(id="<top-id>", query="${topic}"${platform ? `, section="${platform}"` : ''})\`.`,
          ];

      const text = [
        `Use the local QuickRef cheatsheet MCP tools to answer: "${topic}"${tool ? ` (tool: ${tool})` : ''}${platform ? ` (platform: ${platform})` : ''}.`,
        '',
        'Follow this workflow (cap at <= 3 tool calls):',
        ...steps,
        '3. Reply concisely with the exact verbatim commands, flags, syntax, or shortcuts from the retrieved cards, plus a 1-line explanation per item.',
      ].join('\n');

      return {
        description: `QuickRef lookup workflow for "${topic}"`,
        messages: [
          {
            role: 'user',
            content: { type: 'text', text },
          },
        ],
      };
    },
  );

  server.registerPrompt(
    'shortcut_card',
    {
      title: 'Keyboard Shortcut Reference Card',
      description:
        'Fetch an OS-specific keyboard shortcut card for an IDE or desktop app as a clean scannable table.',
      argsSchema: {
        app: z
          .string()
          .min(1)
          .describe("Application or IDE name (e.g. 'VSCode', 'IntelliJ IDEA', 'Vim', 'Chrome')."),
        os: z
          .string()
          .optional()
          .describe("Target operating system section (default: 'Windows'; e.g. 'Windows', 'macOS')."),
        workflow: z
          .string()
          .optional()
          .describe("Optional specific workflow to focus on (e.g. 'multi-cursor', 'debugging', 'navigation')."),
      },
    },
    async ({ app, os, workflow }) => {
      const targetOs = os?.trim() || 'Windows';
      const retrievalStep = workflow
        ? `3. Call \`query_cheatsheet(id="<resolved-id>", query="${workflow}", section="${targetOs}", content_type="shortcuts")\` (adjust \`section\` to match the outline if the sheet uses a different OS heading).`
        : `3. Call \`get_cheatsheet_section(id="<resolved-id>", section="${targetOs}")\` (adjust \`section\` to match the outline if needed).`;

      const text = [
        `Build a scannable ${targetOs} keyboard shortcut card for "${app}"${workflow ? ` focused on "${workflow}"` : ''} using the local QuickRef MCP server.`,
        '',
        'Follow this workflow (cap at <= 3 tool calls):',
        `1. Call \`resolve_cheatsheet(name="${app}", query="${workflow ?? targetOs}")\` to get the exact cheatsheet ID.`,
        `2. Call \`get_cheatsheet_outline(id="<resolved-id>")\` to confirm the exact OS section heading (e.g. \`Windows\` vs \`macOS\`).`,
        retrievalStep,
        '4. Present the result as a clean Markdown table (`Action | Shortcut`) grouped logically by task, preserving exact key combinations from the cheatsheet.',
      ].join('\n');

      return {
        description: `${targetOs} shortcut reference card for ${app}`,
        messages: [
          {
            role: 'user',
            content: { type: 'text', text },
          },
        ],
      };
    },
  );

  server.registerPrompt(
    'compare_tools',
    {
      title: 'Compare Commands Across Tools',
      description:
        'Retrieve equivalent commands/syntax across multiple tools and render a side-by-side comparison table.',
      argsSchema: {
        tools: z
          .string()
          .min(1)
          .describe("Comma-separated list of tools or languages to compare (e.g. 'git, svn' or 'docker, podman')."),
        task: z
          .string()
          .min(1)
          .describe("Task or operation to compare (e.g. 'branching and merging', 'list running containers')."),
      },
    },
    async ({ tools, task }) => {
      const parsedTools = tools
        .split(/[,，、]+/)
        .map((t) => t.trim())
        .filter((t) => t.length > 0);
      const toolList = parsedTools.length > 0 ? parsedTools.join(', ') : tools.trim();

      const text = [
        `Compare how [${toolList}] accomplish "${task}" using the local QuickRef cheatsheet MCP server.`,
        '',
        'Follow this workflow:',
        `1. Resolve each tool (${toolList}) via \`resolve_cheatsheet(name="<tool>", query="${task}")\`.`,
        `2. For each resolved cheatsheet, call \`query_cheatsheet(id="<resolved-id>", query="${task}", max_tokens=1200)\` to keep context compact.`,
        '3. Present a concise side-by-side Markdown comparison table showing equivalent commands/syntax for each tool, followed by 2-3 bullet points highlighting notable differences or caveats.',
      ].join('\n');

      return {
        description: `Side-by-side comparison of ${toolList} for "${task}"`,
        messages: [
          {
            role: 'user',
            content: { type: 'text', text },
          },
        ],
      };
    },
  );
}
