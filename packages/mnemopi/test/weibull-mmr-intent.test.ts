import { describe, expect, it } from "bun:test";
import { mmrRerank } from "@oh-my-pi/pi-mnemopi/core/mmr";
import { adjustWeights, classifyIntent } from "@oh-my-pi/pi-mnemopi/core/query-intent";

describe("Query intent", () => {
	it("classifies temporal queries", () => {
		const intent = classifyIntent("what happened last Monday");

		expect(intent.category).toBe("temporal");
		expect(intent.confidence).toBeGreaterThan(0.3);
		expect(intent.fts_bias).toBeGreaterThan(intent.vec_bias);
		const [vec, fts, importance] = adjustWeights(0.5, 0.3, 0.2, intent);
		expect(fts).toBeGreaterThan(vec);
		expect(vec + fts + importance).toBeCloseTo(1, 5);
	});

	it("classifies factual queries", () => {
		expect(classifyIntent("what is the database password").category).toBe("factual");
	});

	it("classifies preference/entity overlap consistently with pattern order", () => {
		const intent = classifyIntent("what does Denis prefer for lunch");

		expect(["preference", "entity"]).toContain(intent.category);
		expect(intent.signals).toContain("entity");
		expect(intent.signals).toContain("preference");
	});

	it("classifies procedural queries", () => {
		const intent = classifyIntent("how do I deploy this project");

		expect(intent.category).toBe("procedural");
		expect(intent.vec_bias).toBeGreaterThan(intent.fts_bias);
	});

	it("falls back to general with zero confidence", () => {
		const intent = classifyIntent("hello world test");

		expect(intent.category).toBe("general");
		expect(intent.confidence).toBe(0.0);
		expect(intent.signals).toEqual([]);
	});
});

describe("MMR reranking", () => {
	it("keeps the highest-scoring result first but diversifies the rest within topK", () => {
		const results = [
			{ content: "the database password was changed", score: 0.94 },
			{ content: "the database password is changed", score: 0.95 },
			{ content: "the database password should be changed", score: 0.93 },
			{ content: "unrelated topic about gardening", score: 0.5 },
		];
		const reranked = mmrRerank(results, 0.5, 3);
		expect(reranked).toHaveLength(3);
		expect(reranked[0]).toEqual(results[1]);
		expect(reranked).toContainEqual(results[3]);
	});

	it("handles single and empty result sets", () => {
		expect(mmrRerank([{ content: "only one result", score: 0.5 }])).toHaveLength(1);
		expect(mmrRerank([])).toHaveLength(0);
	});

	it("accepts typed-array-backed custom similarity scoring", () => {
		const results = [
			{ content: "a", score: 0.9, vector: new Float32Array([1, 0]) },
			{ content: "b", score: 0.8, vector: new Float32Array([1, 0]) },
			{ content: "c", score: 0.7, vector: new Float32Array([0, 1]) },
		];
		const byContent = new Map(results.map(result => [result.content, result.vector] as const));
		const cosine = (left: string, right: string): number => {
			const leftVector = byContent.get(left);
			const rightVector = byContent.get(right);
			if (leftVector === undefined || rightVector === undefined) return 0;
			return (leftVector[0] ?? 0) * (rightVector[0] ?? 0) + (leftVector[1] ?? 0) * (rightVector[1] ?? 0);
		};

		const reranked = mmrRerank(results, 0.5, 2, cosine);

		expect(reranked.map(result => result.content)).toEqual(["a", "c"]);
	});
});
