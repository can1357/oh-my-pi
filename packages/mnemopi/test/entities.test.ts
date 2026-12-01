import { expect, it } from "bun:test";
import {
	extractEntitiesRegex,
	findSimilarEntities,
	levenshteinDistance,
	REGEX_EXTRACTION_MAX_INPUT_CHARS,
	similarity,
} from "@oh-my-pi/pi-mnemopi/core/entities";

it("computes insertion, deletion, and substitution distances over Unicode", () => {
	for (const [left, right, distance] of [
		["cats", "cat", 1],
		["café", "cafe", 1],
		["日本", "日本語", 1],
		["", "abc", 3],
		["cat", "cat", 0],
	] as const) {
		expect(levenshteinDistance(left, right)).toBe(distance);
	}
});

it("scores entity aliases, rewards prefixes, and ranks within the cutoff", () => {
	expect(similarity("ABDIAS", "abdias")).toBe(1);
	expect(similarity("Abdias", "Abdias J.")).toBeGreaterThan(0.8);
	expect(similarity("Abdias", "Abdul")).toBeLessThan(0.8);
	expect(similarity("", "abc")).toBe(0);
	const results = findSimilarEntities("Abdias", ["Maya", "Abdias Moya", "Abdias J.", "Zebra"], 0.7);
	expect(results.map(([name]) => name)).toEqual(["Abdias J.", "Abdias Moya"]);
	expect(findSimilarEntities("Zebra", ["Abdias", "Maya"], 0.8)).toEqual([]);
});

it("extracts names, phrases, mentions and hashtags without stop words or substring duplicates", () => {
	const result = extractEntitiesRegex(
		"Abdias said: 'The Mnemopi project is #Awesome. Contact @support or visit New York.' Maya agreed.",
	);
	expect(result).toEqual(expect.arrayContaining(["Abdias", "Maya", "New York", "Awesome", "support"]));
	expect(result).not.toContain("The Mnemopi");
	expect(extractEntitiesRegex("The Quick Brown Fox 123 1,234")).toEqual(["Brown", "Fox", "Quick"]);
	expect(extractEntitiesRegex("I visited New York with Abdias yesterday.")).toEqual(["Abdias", "New York"]);
});

it("skips regex extraction for oversized raw transcripts", () => {
	const phrase = "Project Alpha progress ";
	expect(
		extractEntitiesRegex(phrase.repeat(Math.ceil((REGEX_EXTRACTION_MAX_INPUT_CHARS + 1) / phrase.length))),
	).toEqual([]);
});
