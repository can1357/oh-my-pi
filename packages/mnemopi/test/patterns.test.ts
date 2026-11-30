import { expect, it } from "bun:test";
import { CompressionStats, MemoryCompressor, PatternDetector } from "@oh-my-pi/pi-mnemopi/core/patterns";

it.each([
	[100, 70, 30],
	[0, 0, 0],
])("reports savings for original size %i", (originalSize, compressedSize, savings) => {
	const stats = new CompressionStats({ originalSize, compressedSize, ratio: 1, method: "dict" });
	expect(stats.savingsPercent).toBeCloseTo(savings);
});

it.each([
	["dict", "api key secret"],
	["rle", "aaaaaaaabbbbbbbbcccccccc"],
] as const)("round-trips %s compression", (method, text) => {
	const compressor = new MemoryCompressor();
	const [compressed] = compressor.compress(text, method);
	expect(compressed.length).toBeLessThan(text.length);
	expect(compressor.decompress(compressed, method)).toBe(text);
});

it("truncates long semantic input and reports batch compression", () => {
	const compressor = new MemoryCompressor();
	const cutoff = "x".repeat(500);
	expect(compressor.compress(cutoff, "semantic")[0]).toBe(cutoff);
	expect(compressor.compress(`${cutoff}x`, "semantic")[0].length).toBeLessThan(cutoff.length);
	const [batch, stats] = compressor.compressBatch(
		[{ content: "api key secret" }, { content: "api key secret" }],
		"dict",
	);
	expect(stats.memoriesCompressed).toBe(2);
	expect(batch.map(memory => memory._compressed)).toEqual([true, true]);
});

it("sorts temporal, frequent keyword, co-occurrence and sequence patterns by confidence", () => {
	const detector = new PatternDetector(0.1);
	const memories = ["user", "agent", "user", "agent"].map((source, i) => ({
		content: i === 3 ? "unrelated" : "Python programming",
		source,
		timestamp: `2026-01-01T09:0${i}:00`,
	}));
	const all = detector.detectAll(memories);
	expect(all).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ patternType: "temporal", metadata: { hour: 9, count: 4, total: 4 } }),
			expect.objectContaining({ patternType: "temporal", metadata: { day: "Thu", count: 4, total: 4 } }),
			expect.objectContaining({ patternType: "content", metadata: { word: "python", count: 3 } }),
			expect.objectContaining({
				patternType: "content",
				metadata: { word1: "programming", word2: "python", count: 3 },
			}),
			expect.objectContaining({
				patternType: "sequence",
				metadata: { source1: "user", source2: "agent", count: 2 },
			}),
		]),
	);
	const scores = all.map(pattern => pattern.confidence);
	expect(scores).toEqual(scores.toSorted((a, b) => b - a));
	expect(detector.detectTemporal(memories.slice(0, 2))).toEqual([]);
});
