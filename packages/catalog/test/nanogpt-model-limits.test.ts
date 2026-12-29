import { describe, expect, it } from "bun:test";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { nanoGptModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { discoverById, listFetch } from "./helpers/ucatalog2";

const PER_M = { currency: "USD", unit: "per_million_tokens" };

async function discover(data: unknown[]) {
	const { fetch, calls } = listFetch(data);
	const models = await discoverById(
		nanoGptModelManagerOptions({ apiKey: "nano-key", baseUrl: "https://nano-gpt.com/api/v1", fetch }),
	);
	expect(calls.map(call => [call.url, call.init?.method, call.init?.headers])).toEqual([
		[
			"https://nano-gpt.com/api/v1/models?detailed=true",
			"GET",
			{ Accept: "application/json", Authorization: "Bearer nano-key" },
		],
	]);
	return models;
}

describe("nanogpt model limits mapping", () => {
	it("prefers OpenAI bundled metadata over Copilot metadata for gpt-5.4-mini", async () => {
		const models = await discover([{ id: "gpt-5.4-mini", context_length: 400_000, max_completion_tokens: 128_000 }]);
		const model = models.get("gpt-5.4-mini");
		expect(model).toMatchObject({
			api: "openai-completions",
			provider: "nanogpt",
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 0.75, output: 4.5, cacheRead: 0.075, cacheWrite: 0 },
			thinking: { mode: "effort", efforts: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh] },
		});
		expect(model?.premiumMultiplier).toBeUndefined();
	});

	it("prices and sizes rows from the detailed roster over the bundled reference", async () => {
		const models = await discover([
			{
				id: "google/gemini-4-argon",
				pricing: {
					prompt: 2,
					completion: 10,
					cacheReadInputPer1kTokens: 0.0001,
					cacheWriteInputPer1kTokens: 0.0001875,
					...PER_M,
				},
			},
			// Bundled at $0.75/$4.50: the live card and limits win; the omitted cache-read leg keeps the reference rate.
			{
				id: "gpt-5.4-mini",
				context_length: 300_000,
				max_output_tokens: 64_000,
				capabilities: { vision: false },
				pricing: { prompt: 0.8, completion: 4.8, ...PER_M },
			},
			// Not bundled: the live name, limits and image support are all there is.
			{
				id: "nimbz/gemma-4-31b-v2",
				name: "Gemma 4 V2 31B",
				context_length: 65_536,
				max_output_tokens: 8_192,
				capabilities: { vision: true },
			},
		]);
		const argon = models.get("google/gemini-4-argon")!.cost;
		expect([argon.input, argon.output]).toEqual([2, 10]);
		expect(argon.cacheRead).toBeCloseTo(0.1, 10);
		expect(argon.cacheWrite).toBeCloseTo(0.1875, 10);
		expect(models.get("gpt-5.4-mini")).toMatchObject({
			input: ["text", "image"],
			cost: { input: 0.8, output: 4.8, cacheRead: 0.075, cacheWrite: 0 },
			contextWindow: 300_000,
			maxTokens: 64_000,
		});
		expect(models.get("nimbz/gemma-4-31b-v2")).toMatchObject({
			name: "Gemma 4 V2 31B",
			input: ["text", "image"],
			contextWindow: 65_536,
			maxTokens: 8_192,
		});
	});
});
