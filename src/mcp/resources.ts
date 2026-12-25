import { ResourceTemplate, type McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import type { ReferenceEngine } from '../search/index.js';
import { formatUnknownDocError } from './tools.js';

function decodeTemplateVar(raw: string | string[] | undefined): string {
  const value = Array.isArray(raw) ? raw.join('/') : (raw ?? '');
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function completeDocIds(engine: ReferenceEngine, prefix: string): string[] {
  engine.ensureFresh();
  const needle = prefix.trim().toLowerCase();
  const seen = new Set<string>();
  const matches: string[] = [];
  for (const group of engine.listCategories()) {
    for (const doc of group.docs) {
      if (seen.has(doc.id)) continue;
      seen.add(doc.id);
      if (!needle || doc.id.toLowerCase().includes(needle)) {
        matches.push(doc.id);
      }
    }
  }
  return matches.sort().slice(0, 20);
}

/**
 * Registers all 7 `ref://` read-only Resources & ResourceTemplates:
 * - Static (3): `ref://catalog`, `ref://categories`, `ref://status`
 * - Templates (4): `ref://cheatsheets/{id}/sections/{section}`,
 *   `ref://cheatsheets/{id}/outline`, `ref://cheatsheets/{id}`,
 *   `ref://categories/{category}`
 */
export function registerResources(server: McpServer, engine: ReferenceEngine): void {
  // 1. Static: ref://catalog
  server.registerResource(
    'catalog',
    'ref://catalog',
    {
      title: 'QuickRef Cheatsheet Catalog',
      description: 'All indexed local cheatsheets grouped by category with tags, status, and token stats.',
      mimeType: 'application/json',
    },
    async (uri) => {
      engine.ensureFresh();
      const categories = engine.listCategories();
      const status = engine.getStatus();
      const payload = {
        totalDocs: status.docCount,
        totalCategories: categories.length,
        categories: categories.map((group) => ({
          category: group.category,
          count: group.count,
          cheatsheets: group.docs.map((doc) => ({
            id: doc.id,
            title: doc.title,
            displayTitle: doc.displayTitle,
            tags: doc.tags,
            status: doc.isWip ? 'contributing' : 'complete',
            sectionCount: doc.sectionCount,
            cardCount: doc.cardCount,
            approxTokens: doc.totalTokens,
            hasShortcuts: doc.hasShortcuts,
          })),
        })),
      };
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(payload, null, 2),
          },
        ],
      };
    },
  );

  // 2. Static: ref://categories
  server.registerResource(
    'categories',
    'ref://categories',
    {
      title: 'QuickRef Categories & Tags',
      description: 'Canonical homepage category names, tags, and document counts for filter parameters.',
      mimeType: 'application/json',
    },
    async (uri) => {
      engine.ensureFresh();
      const categories = engine.listCategories();
      const tags = engine.listTags();
      const payload = {
        categories: categories.map((c) => ({
          category: c.category,
          count: c.count,
        })),
        tags,
      };
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(payload, null, 2),
          },
        ],
      };
    },
  );

  // 3. Static: ref://status
  server.registerResource(
    'status',
    'ref://status',
    {
      title: 'QuickRef Index Status',
      description: 'Index health, git HEAD metadata, indexed doc/card counts, and freshness status.',
      mimeType: 'application/json',
    },
    async (uri) => {
      engine.ensureFresh();
      const status = engine.getStatus();
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(status, null, 2),
          },
        ],
      };
    },
  );

  // Register more specific templates before broader ones (`.../sections/{section}` & `.../outline` before `.../{id}`).

  // 4. Template: ref://cheatsheets/{id}/sections/{section}
  server.registerResource(
    'cheatsheet-section',
    new ResourceTemplate('ref://cheatsheets/{id}/sections/{section}', {
      list: undefined,
      complete: {
        id: (value) => completeDocIds(engine, value),
        section: (value, context) => {
          const docId = context?.arguments?.id;
          if (!docId) return [];
          engine.ensureFresh();
          const outline = engine.getOutline(docId);
          if (!outline) return [];
          const needle = value.trim().toLowerCase();
          return outline.sections
            .map((s) => s.sectionH2)
            .filter((name) => name.length > 0 && (!needle || name.toLowerCase().includes(needle)))
            .slice(0, 20);
        },
      },
    }),
    {
      title: 'Cheatsheet H2 Section',
      description: 'Cleaned Markdown for a single H2 section of a cheatsheet.',
      mimeType: 'text/markdown',
    },
    async (uri, variables) => {
      engine.ensureFresh();
      const rawId = decodeTemplateVar(variables.id);
      const rawSection = decodeTemplateVar(variables.section);
      const result = engine.getSection({
        id: rawId,
        section: rawSection,
        maxTokens: 12_000,
      });

      if (!result) {
        throw new McpError(ErrorCode.InvalidParams, formatUnknownDocError(engine, rawId));
      }
      if (result.cards.length === 0) {
        const available =
          result.availableSections.length > 0
            ? ` Available sections: ${result.availableSections.join(', ')}`
            : '';
        throw new McpError(
          ErrorCode.InvalidParams,
          `Section '${rawSection}' not found in cheatsheet '${result.doc.id}'.${available}`,
        );
      }

      const title = result.doc.displayTitle || result.doc.title || result.doc.id;
      const parts: string[] = [`# ${title} — ${rawSection}`, ''];
      for (const card of result.cards) {
        if (card.cardH3) {
          parts.push(`### ${card.cardH3}`, '');
        }
        parts.push(card.bodyMd.trim(), '');
      }

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'text/markdown',
            text: parts.join('\n').trimEnd(),
          },
        ],
      };
    },
  );

  // 5. Template: ref://cheatsheets/{id}/outline
  server.registerResource(
    'cheatsheet-outline',
    new ResourceTemplate('ref://cheatsheets/{id}/outline', {
      list: undefined,
      complete: {
        id: (value) => completeDocIds(engine, value),
      },
    }),
    {
      title: 'Cheatsheet Heading Outline',
      description: 'Structured JSON H2 -> H3 outline with card types, token estimates, and related docs.',
      mimeType: 'application/json',
    },
    async (uri, variables) => {
      engine.ensureFresh();
      const rawId = decodeTemplateVar(variables.id);
      const outline = engine.getOutline(rawId);
      if (!outline) {
        throw new McpError(ErrorCode.InvalidParams, formatUnknownDocError(engine, rawId));
      }
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(outline, null, 2),
          },
        ],
      };
    },
  );

  // 6. Template: ref://cheatsheets/{id}
  server.registerResource(
    'cheatsheet',
    new ResourceTemplate('ref://cheatsheets/{id}', {
      list: undefined,
      complete: {
        id: (value) => completeDocIds(engine, value),
      },
    }),
    {
      title: 'Full Cheatsheet Markdown',
      description: 'Full cleaned Markdown of a single local cheatsheet.',
      mimeType: 'text/markdown',
    },
    async (uri, variables) => {
      engine.ensureFresh();
      const rawId = decodeTemplateVar(variables.id);
      const doc = engine.getFullDocument(rawId);
      if (!doc) {
        throw new McpError(ErrorCode.InvalidParams, formatUnknownDocError(engine, rawId));
      }
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'text/markdown',
            text: doc.markdown,
          },
        ],
      };
    },
  );

  // 7. Template: ref://categories/{category}
  server.registerResource(
    'category-cheatsheets',
    new ResourceTemplate('ref://categories/{category}', {
      list: undefined,
      complete: {
        category: (value) => {
          engine.ensureFresh();
          const needle = value.trim().toLowerCase();
          return engine
            .listCategories()
            .map((c) => c.category)
            .filter((name) => !needle || name.toLowerCase().includes(needle))
            .slice(0, 20);
        },
      },
    }),
    {
      title: 'Cheatsheets by Category',
      description: 'JSON list of all cheatsheets belonging to a single homepage category.',
      mimeType: 'application/json',
    },
    async (uri, variables) => {
      engine.ensureFresh();
      const rawCategory = decodeTemplateVar(variables.category).trim();
      const categories = engine.listCategories();
      const targetLower = rawCategory.toLowerCase();
      const matched = categories.find((c) => c.category.toLowerCase() === targetLower);
      if (!matched) {
        const available = categories.map((c) => c.category).join(', ');
        throw new McpError(
          ErrorCode.InvalidParams,
          `Unknown category '${rawCategory}'. Available categories: ${available}`,
        );
      }
      const payload = {
        category: matched.category,
        count: matched.count,
        cheatsheets: matched.docs.map((doc) => ({
          id: doc.id,
          title: doc.title,
          displayTitle: doc.displayTitle,
          tags: doc.tags,
          status: doc.isWip ? 'contributing' : 'complete',
          sectionCount: doc.sectionCount,
          cardCount: doc.cardCount,
          approxTokens: doc.totalTokens,
          hasShortcuts: doc.hasShortcuts,
          intro: doc.intro,
        })),
      };
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(payload, null, 2),
          },
        ],
      };
    },
  );
}
