import { describe, expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { inceptionModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { jsonFetch, listFetch } from "./helpers/ucatalog2";
import { retainModelCacheConnection } from "@oh-my-pi/pi-catalog/model-cache";

// /models publishes per-token decimal strings, but omits reasoning support.
const CHAT = { supported_features: ["tools"], supported_endpoints: ["chat.completions"], input_modalities: ["text"] };
const pricing = (prompt: string, completion: string, input_cache_reads: string) => ({
	prompt,
	completion,
	input_cache_reads,
	input_cache_writes: "0",
});

async function discover(data: unknown[]) {
	const options = inceptionModelManagerOptions({ apiKey: "inception-test-key", fetch: listFetch(data).fetch });
	return ((await options.fetchDynamicModels?.()) ?? []).map(spec => buildModel(spec));
}

describe("Inception model discovery", () => {
	test("removes unavailable models after discovery and preserves that roster during an outage", async () => {
		let unavailable = false;
		const { fetch } = jsonFetch(() =>
			unavailable
				? new Response(null, { status: 503 })
				: {
						data: [
							{ ...CHAT, id: "mercury-3" },
							{ id: "mercury-2", supported_endpoints: ["decisions"] },
						],
					},
		);
		using _cache = retainModelCacheConnection(":memory:");
		const options = {
			...inceptionModelManagerOptions({ apiKey: "k", fetch }),
			cacheDbPath: ":memory:",
		};
		for (const outage of [false, true]) {
			unavailable = outage;
			expect((await resolveProviderModels(options, "online")).models.map(model => model.id)).toEqual(["mercury-3"]);
		}
	});

	test("preserves live limits, converts per-token prices, and excludes non-chat endpoints", async () => {
		const models = await discover([
			{
				...CHAT,
				id: "mercury-2",
				context_length: 256_000,
				max_output_length: 40_000,
				pricing: pricing("0.00000025", "0.00000075", "0.000000025"),
			},
			{ ...CHAT, id: "mercury-chat-new", context_length: 750_000, max_output_length: 32_768 },
			{ id: "mercury-decide", supported_endpoints: ["decisions"] },
			{ id: "mercury-unadvertised" },
		]);
		expect(models.map(model => model.id)).toEqual(["mercury-2", "mercury-chat-new"]);
		expect(models[0]).toMatchObject({
			contextWindow: 256_000,
			maxTokens: 40_000,
			input: ["text"],
			supportsTools: true,
			cost: { input: 0.25, output: 0.75, cacheWrite: 0 },
			reasoning: true,
			thinking: {
				efforts: [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High],
				effortMap: { minimal: "instant" },
			},
		});
		expect(models[0]?.cost.cacheRead).toBeCloseTo(0.025);
		expect(models[1]).toMatchObject({ contextWindow: 750_000, maxTokens: 32_768 });
	});

	test("prices zero-priced Mercury 3 at the launch rate until /models publishes a tariff", async () => {
		const mercury3 = async (...price: [string, string, string]) =>
			(
				await discover([
					{
						...CHAT,
						id: "mercury-3",
						context_length: 1_000_000,
						max_output_length: 131_072,
						pricing: pricing(...price),
					},
				])
			)[0]!;

		expect(await mercury3("0", "0", "0")).toMatchObject({
			contextWindow: 1_000_000,
			maxTokens: 131_072,
			reasoning: true,
			cost: { input: 0.1, output: 0.35, cacheRead: 0.01, cacheWrite: 0 },
			thinking: { efforts: [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High] },
		});
		const { cost } = await mercury3("0.0000002", "0.0000007", "0.00000002");
		expect(cost.input).toBeCloseTo(0.2);
		expect(cost.output).toBeCloseTo(0.7);
		expect(cost.cacheRead).toBeCloseTo(0.02);
	});
});
