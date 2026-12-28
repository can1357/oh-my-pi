import { describe, expect, it } from "bun:test";

import { cosineSimilarity } from "@oh-my-pi/pi-mnemopi/core/binary-vectors";

describe("binary vector helpers", () => {
	it("computes cosine similarity with zero-vector fallback", () => {
		expect(cosineSimilarity([0, 0], [1, 2])).toBe(0);
		expect(cosineSimilarity([1, 1], [1, 1])).toBeCloseTo(1, 12);
		expect(cosineSimilarity([1], [1, 1])).toBeCloseTo(Math.SQRT1_2, 12);
		expect(cosineSimilarity([Number.NaN, 1], [1, 0])).toBe(0);
	});
});
