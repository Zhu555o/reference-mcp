import type { CardReranker, QueryCardHit } from '../types.js';

/**
 * Default pass-through reranker preserving the fused BM25/trigram RRF order.
 * Swap with a custom `CardReranker` implementation in Phase 2 for local embedding
 * or cross-encoder reranking without changing the retrieval pipeline contract.
 */
export class NoopReranker implements CardReranker {
  public readonly name = 'noop';

  public rerank(
    _query: string,
    candidates: readonly QueryCardHit[],
  ): QueryCardHit[] {
    return [...candidates];
  }
}
