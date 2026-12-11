import { describe, expect, it } from "bun:test";
import { type FrustrationModelRow } from "@oh-my-pi/omp-stats/db";
import { mergeFrustrationRows } from "@oh-my-pi/omp-stats/frustration";

const row = (model: string): FrustrationModelRow => ({
	provider: null,
	model,
	firstSeen: 1,
	messages: 1,
	judged: 1,
	annoyed: 0,
	atAssistant: 0,
	angry: 0,
});

describe("judge panel model grouping", () => {
	it("keeps GPT 5.6 Luna and Sol separate", () => {
		const merged = mergeFrustrationRows([row("gpt-5.6-luna"), row("gpt-5.6-sol")]);
		expect(merged.map(stats => stats.label).sort()).toEqual(["gpt luna 5.6", "gpt sol 5.6"]);
	});

	it("keeps a routing prefix from choosing the GPT tier", () => {
		const merged = mergeFrustrationRows([row("team-sol/gpt-5.6-luna"), row("team-sol/gpt-5.6-sol")]);
		expect(merged.map(stats => stats.label).sort()).toEqual(["gpt luna 5.6", "gpt sol 5.6"]);
	});

	it("keeps GPT 5.6 Cyber apart from plain GPT 5.6", () => {
		const merged = mergeFrustrationRows([row("gpt-5.6"), row("gpt-5.6-cyber")]);
		expect(merged.map(stats => stats.label).sort()).toEqual(["gpt 5.6", "gpt cyber 5.6"]);
	});

	it("keeps GPT 6 Astra, Luna and Sol separate and folds a provider-qualified Luna into Luna", () => {
		const merged = mergeFrustrationRows([
			row("gpt-6-astra"),
			row("gpt-6-luna"),
			row("openai/gpt-6-luna"),
			row("gpt-6-sol"),
		]);
		expect(merged.map(stats => stats.label).sort()).toEqual(["gpt astra 6", "gpt luna 6", "gpt sol 6"]);
		expect(Object.fromEntries(merged.map(stats => [stats.label, stats.messages]))).toEqual({
			"gpt astra 6": 1,
			"gpt luna 6": 2,
			"gpt sol 6": 1,
		});
	});

	it("keeps dot-delimited GPT tiers apart from plain GPT 5.6", () => {
		const merged = mergeFrustrationRows([row("gpt-5.6"), row("gpt-5.6.luna"), row("gpt-5.6.sol")]);
		expect(merged.map(stats => stats.label).sort()).toEqual(["gpt 5.6", "gpt luna 5.6", "gpt sol 5.6"]);
	});

	it("labels Gemini 4 Argon as 'argon 4'", () => {
		const merged = mergeFrustrationRows([row("gemini-4-argon")]);
		expect(merged[0]!.label).toBe("argon 4");
	});
});
