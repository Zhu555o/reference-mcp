import fs from 'node:fs';
import path from 'node:path';
import type { DocRecord } from '../types.js';

/** Normalizes an alias or query string for case- and whitespace-insensitive matching. */
export function normalizeAliasKey(input: string): string {
  return input.trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Produces a separator-collapsed form while preserving language symbols (`#`, `+`)
 * so `c#` and `c++` never collapse into `c`.
 */
export function compactAliasKey(input: string): string {
  return normalizeAliasKey(input).replace(/[\s\-_.]+/g, '');
}

export interface AliasRegistry {
  /** Curated aliases explicitly mapped to `docId` in `data/aliases.json`. */
  getCuratedAliases(docId: string): readonly string[];
  /** Doc IDs that have an exact curated alias matching `rawQuery`. */
  getDocIdsForExactAlias(rawQuery: string): readonly string[];
  /** True if `docId` has a curated alias matching `rawQuery` (normalized or compact). */
  hasCuratedAlias(docId: string, rawQuery: string): boolean;
  /** Returns deduplicated curated and dynamic aliases for a document. */
  getDocAliases(doc: Pick<DocRecord, 'id' | 'aliases'>): {
    curated: string[];
    dynamic: string[];
  };
}

function parseAliasesPayload(parsed: unknown): Record<string, string[]> {
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {};
  }

  const record = parsed as Record<string, unknown>;
  const source: Record<string, unknown> =
    typeof record.aliases === 'object' && record.aliases !== null && !Array.isArray(record.aliases)
      ? (record.aliases as Record<string, unknown>)
      : record;

  const result: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(source)) {
    if (key.startsWith('$') || !Array.isArray(value)) continue;
    const slug = key.trim().toLowerCase();
    if (slug.length === 0) continue;
    const cleaned = value
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    if (cleaned.length > 0) {
      result[slug] = cleaned;
    }
  }
  return result;
}

/**
 * Loads curated cheatsheet aliases from `<dataDir>/aliases.json`.
 * Falls back cleanly to an empty registry if the file is absent or unreadable.
 */
export function loadAliasRegistry(dataDir: string): AliasRegistry {
  const filePath = path.join(dataDir, 'aliases.json');
  let rawMap: Record<string, string[]> = {};

  if (fs.existsSync(filePath)) {
    try {
      const text = fs.readFileSync(filePath, 'utf8');
      rawMap = parseAliasesPayload(JSON.parse(text));
    } catch {
      rawMap = {};
    }
  }

  return createAliasRegistry(rawMap);
}

/** Builds an in-memory `AliasRegistry` from a plain `slug -> aliases[]` map (useful in tests). */
export function createAliasRegistry(aliasMap: Record<string, readonly string[]>): AliasRegistry {
  const docToAliases = new Map<string, string[]>();
  const docToNormSet = new Map<string, Set<string>>();
  const docToCompactSet = new Map<string, Set<string>>();
  const exactNormToDocs = new Map<string, Set<string>>();
  const exactCompactToDocs = new Map<string, Set<string>>();

  const addMapping = (map: Map<string, Set<string>>, key: string, docId: string): void => {
    if (key.length === 0) return;
    let bucket = map.get(key);
    if (!bucket) {
      bucket = new Set<string>();
      map.set(key, bucket);
    }
    bucket.add(docId);
  };

  for (const [rawSlug, rawAliases] of Object.entries(aliasMap)) {
    const docId = rawSlug.trim().toLowerCase();
    if (docId.length === 0) continue;

    const deduped: string[] = [];
    const seen = new Set<string>();
    const normSet = new Set<string>();
    const compactSet = new Set<string>();

    for (const rawAlias of rawAliases) {
      const trimmed = rawAlias.trim();
      const norm = normalizeAliasKey(trimmed);
      if (norm.length === 0 || seen.has(norm)) continue;
      seen.add(norm);
      deduped.push(trimmed);
      normSet.add(norm);
      addMapping(exactNormToDocs, norm, docId);

      const compact = compactAliasKey(trimmed);
      if (compact.length > 0) {
        compactSet.add(compact);
        addMapping(exactCompactToDocs, compact, docId);
      }
    }

    if (deduped.length > 0) {
      docToAliases.set(docId, deduped);
      docToNormSet.set(docId, normSet);
      docToCompactSet.set(docId, compactSet);
    }
  }

  return {
    getCuratedAliases(docId: string): readonly string[] {
      return docToAliases.get(docId.toLowerCase()) ?? [];
    },

    getDocIdsForExactAlias(rawQuery: string): readonly string[] {
      const norm = normalizeAliasKey(rawQuery);
      if (norm.length === 0) return [];
      const exact = exactNormToDocs.get(norm);
      if (exact && exact.size > 0) {
        return Array.from(exact);
      }
      const compact = compactAliasKey(rawQuery);
      if (compact.length >= 2) {
        const compactMatches = exactCompactToDocs.get(compact);
        if (compactMatches && compactMatches.size > 0) {
          return Array.from(compactMatches);
        }
      }
      return [];
    },

    hasCuratedAlias(docId: string, rawQuery: string): boolean {
      const key = docId.toLowerCase();
      const norm = normalizeAliasKey(rawQuery);
      if (norm.length === 0) return false;
      if (docToNormSet.get(key)?.has(norm)) return true;
      const compact = compactAliasKey(rawQuery);
      if (compact.length >= 2 && docToCompactSet.get(key)?.has(compact)) {
        return true;
      }
      return false;
    },

    getDocAliases(doc: Pick<DocRecord, 'id' | 'aliases'>): {
      curated: string[];
      dynamic: string[];
    } {
      const curated = [...(docToAliases.get(doc.id.toLowerCase()) ?? [])];
      const curatedNorm = new Set(curated.map(normalizeAliasKey));
      const dynamic: string[] = [];
      const seenDynamic = new Set<string>();

      for (const alias of doc.aliases) {
        const trimmed = alias.trim();
        const norm = normalizeAliasKey(trimmed);
        if (norm.length === 0 || curatedNorm.has(norm) || seenDynamic.has(norm)) continue;
        seenDynamic.add(norm);
        dynamic.push(trimmed);
      }

      return { curated, dynamic };
    },
  };
}
