import { describe, expect, it } from "bun:test";
import type { Usage } from "@oh-my-pi/pi-ai/types";
import { calculateCost, getBundledModel, getBundledModels } from "@oh-my-pi/pi-catalog/models";

const rates = { input: 1000, output: 2000, cacheRead: 500, cacheWrite: 800 };

function meter(fields: Partial<Usage>): Usage {
	const { input = 0, output = 0, cacheRead = 0, cacheWrite = 0 } = fields;
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens: input + output + cacheRead + cacheWrite,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		...fields,
	};
}

describe("calculateCost", () => {
	it("keeps token-based calculation for GitHub Copilot models", () => {
		const model = {
			...getBundledModel("github-copilot", "gpt-4o"),
			cost: rates,
		};
		const usage = meter({
			input: 1000,
			output: 500,
			cacheRead: 200,
			cacheWrite: 100,
			cost: {
				input: 123,
				output: 456,
				cacheRead: 789,
				cacheWrite: 321,
				total: 1689,
			},
		});

		calculateCost(model, usage);

		expect(usage.cost.input).toBeCloseTo(1, 8);
		expect(usage.cost.output).toBeCloseTo(1, 8);
		expect(usage.cost.cacheRead).toBeCloseTo(0.1, 8);
		expect(usage.cost.cacheWrite).toBeCloseTo(0.08, 8);
		expect(usage.cost.total).toBeCloseTo(2.18, 8);
	});

	it("prices provider orchestration tokens without changing visible usage buckets", () => {
		const model = {
			...getBundledModel("openai", "gpt-4o-mini"),
			cost: rates,
		};
		const usage = meter({
			input: 100,
			output: 20,
			cacheRead: 50,
			cacheWrite: 10,
			totalTokens: 250,
			orchestration: { input: 25, output: 40, cacheRead: 5 },
		});

		calculateCost(model, usage);

		expect(usage.input).toBe(100);
		expect(usage.output).toBe(20);
		expect(usage.cacheRead).toBe(50);
		expect(usage.cost.input).toBeCloseTo(0.125, 8);
		expect(usage.cost.output).toBeCloseTo(0.12, 8);
		expect(usage.cost.cacheRead).toBeCloseTo(0.0275, 8);
		expect(usage.cost.cacheWrite).toBeCloseTo(0.008, 8);
		expect(usage.cost.total).toBeCloseTo(0.2805, 8);
	});

	it.each([
		["1h rate (#6876)", 344139, { ephemeral1h: 344139 }, 3.44139],
		["mixed 5m and 1h", 300, { ephemeral5m: 100, ephemeral1h: 200 }, 0.002625],
		["unattributed writes at flat rate", 1000, { ephemeral1h: 400 }, 0.00775],
		["no breakdown at flat rate", 1000, undefined, 0.00625],
	] as const)("prices cache-write tokens: %s", (_case, cacheWrite, cttl, expected) => {
		const usage = meter({ cacheWrite, cttl });
		calculateCost(getBundledModel("anthropic", "claude-opus-5"), usage);
		expect(usage.cost.cacheWrite).toBeCloseTo(expected, 12);
		expect(usage.cost.total).toBeCloseTo(expected, 12);
	});

	it("prices OpenAI Codex GPT models from the matching OpenAI catalog entry", () => {
		const openAIModel = getBundledModels("openai")
			.sort((a, b) => a.id.localeCompare(b.id))
			.find(
				model =>
					model.id.startsWith("gpt-") &&
					model.cost.input > 0 &&
					model.cost.output > 0 &&
					getBundledModel("openai-codex", model.id) !== undefined,
			);
		if (!openAIModel) throw new Error("Expected a shared, priced OpenAI/Codex GPT model");
		const codexModel = getBundledModel("openai-codex", openAIModel.id);
		const usage = meter({
			input: 1000,
			output: 500,
			cacheRead: 200,
		});
		const referenceUsage = structuredClone(usage);
		calculateCost(openAIModel, referenceUsage);

		expect(codexModel.cost).toEqual(openAIModel.cost);

		calculateCost(codexModel, usage);

		expect(referenceUsage.cost.total).toBeGreaterThan(0);
		expect(usage.cost).toEqual(referenceUsage.cost);
	});

	it.each([
		[270_000, 1.35, 0.03, 0.0005, 0.00625],
		[270_001, 2.70001, 0.045, 0.001, 0.0125],
	])("prices Daybreak Blue around the 272K prompt threshold at %d input", (input, inputCost, output, read, write) => {
		const usage = meter({ input, output: 1_000, cacheRead: 1_000, cacheWrite: 1_000 });
		calculateCost(getBundledModel("openai", "daybreak-blue-latest"), usage);
		expect(usage.cost.input).toBeCloseTo(inputCost, 12);
		expect(usage.cost.output).toBeCloseTo(output, 12);
		expect(usage.cost.cacheRead).toBeCloseTo(read, 12);
		expect(usage.cost.cacheWrite).toBeCloseTo(write, 12);
	});
});
