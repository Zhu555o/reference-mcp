import { estimateTokens } from '../parser/index.js';
import type { CardRecord, OmittedCardSummary, QueryCardHit } from '../types.js';

const TRUNCATION_NOTICE = '\n\n*(...truncated to fit token budget)*';
const TRUNCATION_RESERVE_TOKENS = 12;

export interface PackedHitsResult {
  hits: QueryCardHit[];
  returnedTokens: number;
  truncated: boolean;
  omittedCards: OmittedCardSummary[];
}

export interface PackedCardsResult {
  cards: CardRecord[];
  returnedTokens: number;
  truncated: boolean;
  omittedCards: OmittedCardSummary[];
}

function getCardTokens(card: CardRecord): number {
  if (card.approxTokens > 0) return card.approxTokens;
  const headingTokens = estimateTokens(`${card.sectionH2} ${card.cardH3}`);
  return Math.max(1, headingTokens + estimateTokens(card.bodyMd));
}

function toOmittedSummary(card: CardRecord): OmittedCardSummary {
  return {
    cardId: card.cardId,
    sectionH2: card.sectionH2,
    cardH3: card.cardH3,
    approxTokens: getCardTokens(card),
  };
}

/**
 * Truncates a single Markdown card body cleanly without leaving unclosed code fences.
 * Prefers cutting at the last non-fence line boundary inside the budget; if a single
 * fenced block itself exceeds the budget, closes the fence cleanly before the notice.
 */
export function truncateMarkdownFenceSafe(markdown: string, maxTokens: number): string {
  const budget = Math.max(24, maxTokens);
  if (estimateTokens(markdown) <= budget) {
    return markdown;
  }

  const targetTokens = Math.max(12, budget - TRUNCATION_RESERVE_TOKENS);
  const lines = markdown.split(/\r?\n/);

  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  let accTokens = 0;
  let lastSafeNonFenceEnd = -1;
  let lastAnyEnd = -1;
  let lastAnyInFence = false;
  let lastAnyFenceClose = '';

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineTokens = estimateTokens(line + '\n');

    if (accTokens + lineTokens > targetTokens && i > 0) {
      break;
    }

    const trimmed = line.trimStart();
    if (!inFence) {
      const openMatch = /^(`{3,}|~{3,})/.exec(trimmed);
      if (openMatch) {
        inFence = true;
        fenceChar = openMatch[1][0];
        fenceLen = openMatch[1].length;
      }
    } else {
      const closeMatch = new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`).exec(trimmed);
      if (closeMatch) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
    }

    accTokens += lineTokens;
    lastAnyEnd = i;
    lastAnyInFence = inFence;
    lastAnyFenceClose = inFence ? fenceChar.repeat(fenceLen) : '';
    if (!inFence) {
      lastSafeNonFenceEnd = i;
    }
  }

  if (lastSafeNonFenceEnd >= 0) {
    const prefix = lines.slice(0, lastSafeNonFenceEnd + 1).join('\n').trimEnd();
    if (prefix.length > 0) {
      return `${prefix}${TRUNCATION_NOTICE}`;
    }
  }

  if (lastAnyEnd >= 0) {
    const prefix = lines.slice(0, lastAnyEnd + 1).join('\n').trimEnd();
    if (lastAnyInFence && lastAnyFenceClose.length > 0) {
      return `${prefix}\n${lastAnyFenceClose}${TRUNCATION_NOTICE}`;
    }
    return `${prefix}${TRUNCATION_NOTICE}`;
  }

  // Fallback for a single ultra-long line with no line breaks.
  const maxChars = Math.max(32, targetTokens * 3);
  return `${markdown.slice(0, maxChars).trimEnd()}${TRUNCATION_NOTICE}`;
}

/**
 * Deduplicates ranked card hits by `cardId` and greedily packs atomic cards
 * within `maxTokens`. Always includes rank-1 (truncating fence-safely only if
 * rank-1 alone exceeds `maxTokens`).
 */
export function packCardHits(
  candidates: readonly QueryCardHit[],
  maxTokens: number,
): PackedHitsResult {
  const budget = Math.max(100, Math.floor(maxTokens));
  const seen = new Set<string>();
  const uniqueHits: QueryCardHit[] = [];

  for (const hit of candidates) {
    if (seen.has(hit.card.cardId)) continue;
    seen.add(hit.card.cardId);
    uniqueHits.push(hit);
  }

  const packed: QueryCardHit[] = [];
  const omittedCards: OmittedCardSummary[] = [];
  let returnedTokens = 0;
  let truncated = false;

  for (const hit of uniqueHits) {
    const cardTokens = getCardTokens(hit.card);

    if (packed.length === 0) {
      if (cardTokens <= budget) {
        packed.push(hit);
        returnedTokens += cardTokens;
      } else {
        const headingOverhead = estimateTokens(`${hit.card.sectionH2} ${hit.card.cardH3}`) + 4;
        const bodyBudget = Math.max(24, budget - headingOverhead);
        const truncatedBody = truncateMarkdownFenceSafe(hit.card.bodyMd, bodyBudget);
        const newTokens = Math.max(1, headingOverhead + estimateTokens(truncatedBody));
        packed.push({
          ...hit,
          card: {
            ...hit.card,
            bodyMd: truncatedBody,
            approxTokens: newTokens,
          },
        });
        returnedTokens += newTokens;
        truncated = true;
      }
      continue;
    }

    if (returnedTokens + cardTokens <= budget) {
      packed.push(hit);
      returnedTokens += cardTokens;
    } else {
      truncated = true;
      omittedCards.push(toOmittedSummary(hit.card));
    }
  }

  return {
    hits: packed,
    returnedTokens,
    truncated,
    omittedCards,
  };
}

/**
 * Packs ordered `CardRecord` items (e.g. for `getSection`) within `maxTokens`
 * while preserving document order and never splitting mid-fence.
 */
export function packCardRecords(
  cards: readonly CardRecord[],
  maxTokens: number,
): PackedCardsResult {
  const budget = Math.max(100, Math.floor(maxTokens));
  const packed: CardRecord[] = [];
  const omittedCards: OmittedCardSummary[] = [];
  let returnedTokens = 0;
  let truncated = false;
  let budgetExhausted = false;

  for (const card of cards) {
    const cardTokens = getCardTokens(card);

    if (packed.length === 0) {
      if (cardTokens <= budget) {
        packed.push(card);
        returnedTokens += cardTokens;
      } else {
        const headingOverhead = estimateTokens(`${card.sectionH2} ${card.cardH3}`) + 4;
        const bodyBudget = Math.max(24, budget - headingOverhead);
        const truncatedBody = truncateMarkdownFenceSafe(card.bodyMd, bodyBudget);
        const newTokens = Math.max(1, headingOverhead + estimateTokens(truncatedBody));
        packed.push({
          ...card,
          bodyMd: truncatedBody,
          approxTokens: newTokens,
        });
        returnedTokens += newTokens;
        truncated = true;
        budgetExhausted = true;
      }
      continue;
    }

    if (!budgetExhausted && returnedTokens + cardTokens <= budget) {
      packed.push(card);
      returnedTokens += cardTokens;
    } else {
      budgetExhausted = true;
      truncated = true;
      omittedCards.push(toOmittedSummary(card));
    }
  }

  return {
    cards: packed,
    returnedTokens,
    truncated,
    omittedCards,
  };
}
