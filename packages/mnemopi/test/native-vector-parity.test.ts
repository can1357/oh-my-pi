import { describe, expect, test } from "bun:test";
import { cosineSimilarityPairs, mmrRerankIndices, vectorIndexTopK } from "@oh-my-pi/pi-natives";
import { jaccardSimilarity, mmrRerank } from "../src/core/mmr";
import { buildExactVectorIndex, searchExactVectorIndex } from "../src/core/vector-index";
import { cosineSimilarity } from "../src/core/vector-math";

/** Deterministic LCG so parity failures reproduce exactly. */
function makeRng(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state * 1664525 + 1013904223) >>> 0;
		return state / 4294967296;
	};
}

const tsJaccard = (a: string, b: string) => jaccardSimilarity(a, b);

describe("native vector kernel parity", () => {
	test("cosineSimilarityPairs matches the TS pairwise threshold loop", () => {
		const rng = makeRng(0x9a175);
		const dim = 64;
		const count = 40;
		const flat = new Float64Array(count * dim);
		for (let i = 0; i < flat.length; i += 1) flat[i] = rng() * 2 - 1;
		const threshold = 0.02;
		const expected: number[] = [];
		for (let i = 0; i < count; i += 1) {
			for (let j = i + 1; j < count; j += 1) {
				if (
					cosineSimilarity(flat.subarray(i * dim, (i + 1) * dim), flat.subarray(j * dim, (j + 1) * dim)) >=
					threshold
				) {
					expected.push(i, j);
				}
			}
		}
		expect(Array.from(cosineSimilarityPairs(flat, count, dim, threshold))).toEqual(expected);
	});

	test("vectorIndexTopK matches the TS scoring loop and stable sort", () => {
		const rng = makeRng(0x70b1);
		const dims = 384;
		const count = 300;
		const matrix = new Float32Array(count * dims);
		for (let i = 0; i < matrix.length; i += 1) matrix[i] = rng() * 2 - 1;
		const query = Float64Array.from({ length: dims }, () => rng() * 2 - 1);
		const norm = Math.hypot(...query);
		const normalized = query.map(value => value / norm);
		const hits = Array.from({ length: count }, (_, row) => ({
			row,
			score: matrix
				.subarray(row * dims, (row + 1) * dims)
				.reduce((sum, value, col) => sum + value * (normalized[col] ?? 0), 0),
		})).sort((a, b) => b.score - a.score);
		const limit = 25;
		const result = vectorIndexTopK(matrix, dims, query, limit);
		expect(Array.from(result.indices)).toEqual(hits.slice(0, limit).map(h => h.row));
		for (let i = 0; i < limit; i += 1) {
			expect(result.scores[i]).toBeCloseTo(hits[i]?.score ?? NaN, 12);
		}
	});

	test("mmrRerankIndices selects identical index sequences to the TS loop", () => {
		const rng = makeRng(0x33a11);
		const words = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "eta", "theta", "iota", "kappa"];
		const candidates = Array.from({ length: 60 }, (_, id) => ({
			id,
			content: Array.from({ length: 1 + Math.floor(rng() * 8) }, () => words[Math.floor(rng() * words.length)]).join(
				" ",
			),
			score: id === 5 || id === 6 ? 0.5 : rng(),
		})).sort((a, b) => b.score - a.score);
		const contents = candidates.map(candidate => candidate.content);
		const scores = Float64Array.from(candidates, candidate => candidate.score);
		for (const lambda of [0, 0.3, 0.7, 1]) {
			for (const topK of [1, 10, candidates.length, candidates.length + 5]) {
				const native = Array.from(mmrRerankIndices(contents, scores, lambda, topK), index => candidates[index]?.id);
				expect(native).toEqual(mmrRerank(candidates, lambda, topK, tsJaccard).map(result => result.id));
			}
		}
	});

	test("MMR treats repeated case-folded words as a set across Unicode whitespace", () => {
		const contents = [
			"ALPHA alpha\u00a0BETA beta\uFEFFİ i\u0307 ".repeat(16),
			"alpha beta i\u0307",
			"gamma delta gamma",
			"\t \uFEFF",
		];
		const scores = Float64Array.from([1, 0.9, 0.8, 0.7]);
		const expected = [0, 2, 3, 1];
		const results = contents.map((content, id) => ({ content, id, score: scores[id] }));
		expect(mmrRerank(results, 0.3, 4).map(result => result.id)).toEqual(expected);
	});

	test("mmrRerank wrapper preserves the pre-native limit contract at u32 boundaries", () => {
		const results = Array.from({ length: 8 }, (_v, i) => ({
			content: `item ${i} alpha beta`,
			score: (8 - i) / 10,
		}));
		const all = mmrRerank(results, 0.7, results.length);
		// Infinity and >= 2**32 previously walked every candidate; ToUint32
		// would have collapsed them to 0/1 without the TS-side clamp.
		expect(mmrRerank(results, 0.7, Number.POSITIVE_INFINITY)).toEqual(all);
		expect(mmrRerank(results, 0.7, 2 ** 32)).toEqual(all);
		// NaN: loop guard is false but the first result is already selected.
		expect(mmrRerank(results, 0.7, Number.NaN)).toEqual(results.slice(0, 1));
		expect(mmrRerank(results, 0.7, 0)).toEqual([]);
		expect(mmrRerank(results, 0.7, -3)).toEqual([]);
	});

	test("mmrRerank matches the TS path on contextual-lowercase and lone-surrogate content", () => {
		// Final_Sigma: JS lowercases "ΟΣ" to "ος"; a context-insensitive
		// lowercase would produce "οσ" and score these words as distinct.
		const sigma = [
			{ content: "ΟΣ", score: 0.9 },
			{ content: "ος", score: 0.8 },
			{ content: "other words entirely", score: 0.7 },
		];
		for (const lambda of [0, 0.3, 0.7]) {
			expect(mmrRerank(sigma, lambda, 2)).toEqual(mmrRerank(sigma, lambda, 2, tsJaccard));
		}
		// Lone surrogates route to the TS path: N-API would convert them to
		// U+FFFD and merge the first two tokens.
		const surrogate = [
			{ content: "\ud800", score: 0.9 },
			{ content: "\ufffd", score: 0.8 },
			{ content: "other", score: 0.7 },
		];
		expect(mmrRerank(surrogate, 0, 2)).toEqual(mmrRerank(surrogate, 0, 2, tsJaccard));
	});

	test("searchExactVectorIndex preserves the pre-native limit contract at u32 boundaries", () => {
		const rows = Array.from({ length: 6 }, (_v, i) => ({
			id: i,
			vector: Array.from({ length: 8 }, (_x, j) => Math.sin(i * 8 + j)),
		}));
		const index = buildExactVectorIndex(rows);
		const query = Array.from({ length: 8 }, (_x, j) => Math.cos(j));
		const all = searchExactVectorIndex(index, query, index.count);
		expect(all.length).toBe(index.count);
		expect(searchExactVectorIndex(index, query, Number.POSITIVE_INFINITY)).toEqual(all);
		expect(searchExactVectorIndex(index, query, 2 ** 32)).toEqual(all);
		expect(searchExactVectorIndex(index, query, Number.NaN)).toEqual([]);
		expect(searchExactVectorIndex(index, query, 0)).toEqual([]);
	});
});
