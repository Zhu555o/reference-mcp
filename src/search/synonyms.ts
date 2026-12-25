import fs from 'node:fs';
import path from 'node:path';

export interface SynonymRegistry {
  /** Expands segmented tokens and optional raw query text into related bilingual synonyms. */
  expand(tokens: readonly string[], rawQuery?: string, maxExpansions?: number): string[];
  /** Returns direct synonyms for a single term (excluding the term itself). */
  getSynonyms(term: string): readonly string[];
  /** Total number of indexed synonym terms. */
  readonly size: number;
}

function normalizeTerm(term: string): string {
  return term.trim().toLowerCase();
}

function parseSynonymGroups(parsed: unknown): string[][] {
  if (Array.isArray(parsed)) {
    return parsed
      .filter((group): group is unknown[] => Array.isArray(group))
      .map((group) => group.filter((item): item is string => typeof item === 'string'));
  }
  if (typeof parsed === 'object' && parsed !== null) {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.groups)) {
      return obj.groups
        .filter((group): group is unknown[] => Array.isArray(group))
        .map((group) => group.filter((item): item is string => typeof item === 'string'));
    }
  }
  return [];
}

/**
 * Loads bilingual synonym groups from `<dataDir>/synonyms.json`.
 * Falls back cleanly to an empty registry if missing or invalid.
 */
export function loadSynonymRegistry(dataDir: string): SynonymRegistry {
  const filePath = path.join(dataDir, 'synonyms.json');
  let groups: string[][] = [];

  if (fs.existsSync(filePath)) {
    try {
      const text = fs.readFileSync(filePath, 'utf8');
      groups = parseSynonymGroups(JSON.parse(text));
    } catch {
      groups = [];
    }
  }

  return createSynonymRegistry(groups);
}

/** Builds an in-memory `SynonymRegistry` from synonym groups (useful in tests). */
export function createSynonymRegistry(groups: readonly (readonly string[])[]): SynonymRegistry {
  const termToPeers = new Map<string, Set<string>>();
  const multiCharCjkKeys: string[] = [];
  const seenCjkKeys = new Set<string>();
  const cjkRe = /[\u4e00-\u9fff]/;

  for (const group of groups) {
    const cleaned = Array.from(
      new Set(
        group
          .map(normalizeTerm)
          .filter((term) => term.length > 0),
      ),
    );
    if (cleaned.length < 2) continue;

    for (const term of cleaned) {
      let peers = termToPeers.get(term);
      if (!peers) {
        peers = new Set<string>();
        termToPeers.set(term, peers);
      }
      for (const peer of cleaned) {
        if (peer !== term) {
          peers.add(peer);
        }
      }

      if (cjkRe.test(term) && term.length >= 2 && !seenCjkKeys.has(term)) {
        seenCjkKeys.add(term);
        multiCharCjkKeys.push(term);
      }
    }
  }

  // Prefer longer CJK phrases first when scanning raw query text.
  multiCharCjkKeys.sort((a, b) => b.length - a.length);

  return {
    get size(): number {
      return termToPeers.size;
    },

    getSynonyms(term: string): readonly string[] {
      const peers = termToPeers.get(normalizeTerm(term));
      return peers ? Array.from(peers) : [];
    },

    expand(tokens: readonly string[], rawQuery = '', maxExpansions = 16): string[] {
      const inputSet = new Set<string>();
      for (const token of tokens) {
        const norm = normalizeTerm(token);
        if (norm.length > 0) inputSet.add(norm);
      }

      const matchedKeys: string[] = [];
      const seenKeys = new Set<string>();

      for (const token of inputSet) {
        if (termToPeers.has(token) && !seenKeys.has(token)) {
          seenKeys.add(token);
          matchedKeys.push(token);
        }
      }

      // Also detect multi-char CJK phrases in rawQuery even when Intl.Segmenter split them.
      const normRaw = normalizeTerm(rawQuery);
      if (normRaw.length > 0) {
        for (const cjkKey of multiCharCjkKeys) {
          if (normRaw.includes(cjkKey) && !seenKeys.has(cjkKey)) {
            seenKeys.add(cjkKey);
            matchedKeys.push(cjkKey);
          }
        }
      }

      const expanded: string[] = [];
      const seenExpanded = new Set<string>(inputSet);

      for (const key of matchedKeys) {
        const peers = termToPeers.get(key);
        if (!peers) continue;
        for (const peer of peers) {
          if (seenExpanded.has(peer)) continue;
          seenExpanded.add(peer);
          expanded.push(peer);
          if (expanded.length >= maxExpansions) {
            return expanded;
          }
        }
      }

      return expanded;
    },
  };
}
