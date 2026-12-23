import { vectorIndexTopK } from "@oh-my-pi/pi-natives";

export interface ExactVectorSearchHit<TId> {
	id: TId;
	score: number;
}

export interface ExactVectorIndex<TId> {
	readonly ids: readonly TId[];
	readonly matrix: Float32Array;
	readonly dimensions: number;
	readonly count: number;
}

export function searchExactVectorIndex<TId>(
	index: ExactVectorIndex<TId>,
	query: readonly number[],
	limit: number,
): ExactVectorSearchHit<TId>[] {
	const k = Math.max(0, Math.trunc(limit));
	if (k === 0 || index.count === 0 || index.dimensions === 0 || query.length === 0) return [];

	let queryNormSq = 0;
	for (const value of query) {
		if (!Number.isFinite(value)) return [];
		queryNormSq += value * value;
	}
	if (queryNormSq <= 0) return [];
	// Native batch kernel: one N-API crossing scores every row and ranks the
	// top k with the same stable ordering as the TS sort. TS guards above
	// (finite query, positive norm, non-empty index) are preserved. Clamp k to
	// the row count before the u32 boundary: Infinity or >= 2**32 would
	// otherwise wrap (ToUint32) and return no hits.
	const topK = vectorIndexTopK(index.matrix, index.dimensions, Float64Array.from(query), Math.min(k, index.count));
	const hits: ExactVectorSearchHit<TId>[] = [];
	for (let i = 0; i < topK.indices.length; i += 1) {
		const row = topK.indices[i] ?? 0;
		hits.push({ id: index.ids[row] as TId, score: topK.scores[i] ?? 0 });
	}
	return hits;
}
