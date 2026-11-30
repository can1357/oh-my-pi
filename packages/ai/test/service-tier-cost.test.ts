import { describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { applyOpenAIResponsesServiceTierCost } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

function usage(): AssistantMessage["usage"] {
	return {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0.00001, output: 0.00005, cacheRead: 0, cacheWrite: 0, total: 0.00006 },
	};
}

function model(id: string, provider = "openai") {
	return buildModel({
		id,
		name: id,
		api: "openai-responses",
		provider,
		baseUrl: provider === "openai" ? "https://api.openai.com/v1" : "https://example.openai.azure.com/openai/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
		contextWindow: 400_000,
		maxTokens: 128_000,
	});
}

describe("standard OpenAI Responses service-tier cost", () => {
	it.each([
		["gpt-6-astra", "ultrafast", "ultrafast", 6, 1],
		["gpt-6.1-sol", "ultrafast", "ultrafast", 6, 1],
		["gpt-6-luna", "ultrafast", "ultrafast", 1, 1],
		["gpt-6-luna", "priority", "priority", 2, 1],
		["gpt-6-luna", "flex", "flex", 0.5, 0],
		["gpt-6-astra", "ultrafast", "default", 1, 0],
	] as const)("bills %s requested %s and served %s at %sx", (id, requested, served, factor, premium) => {
		const billed = usage();
		expect(applyOpenAIResponsesServiceTierCost(model(id), billed, served, requested)).toBe(served);
		expect(billed.premiumRequests).toBe(premium);
		expect(billed.cost.input).toBeCloseTo(0.00001 * factor, 10);
		expect(billed.cost.output).toBeCloseTo(0.00005 * factor, 10);
		expect(billed.cost.total).toBeCloseTo(0.00006 * factor, 10);
	});

	it("does not trust an Azure service tier echo", () => {
		const billed = usage();
		expect(
			applyOpenAIResponsesServiceTierCost(model("gpt-6-astra", "azure"), billed, "ultrafast", "ultrafast"),
		).toBeUndefined();
		expect(billed).toEqual(usage());
	});
});
