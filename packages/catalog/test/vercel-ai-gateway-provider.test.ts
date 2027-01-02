import { describe, expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { vercelAiGatewayModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { discoverById, jsonFetch, listFetch } from "./helpers/ucatalog2";

describe("Vercel AI Gateway provider", () => {
	test("discovers public models after an expired stored bearer is rejected", async () => {
		const { fetch, calls } = jsonFetch((_url, init) =>
			new Headers(init?.headers).has("Authorization")
				? new Response("invalid key", { status: 401 })
				: { data: [{ id: "google/gemini-4-neon", tags: ["tool-use"] }] },
		);
		const models = await vercelAiGatewayModelManagerOptions({ apiKey: "revoked", fetch }).fetchDynamicModels?.();
		expect(models?.map(model => model.id)).toEqual(["google/gemini-4-neon"]);
		expect(calls.map(call => call.authorization)).toEqual(["Bearer revoked", null]);
	});

	test.each(["", "   "])("discovers from the default gateway when baseUrl is %p", async baseUrl => {
		const { fetch, calls } = listFetch([{ id: "google/gemini-4-neon", tags: ["tool-use"] }]);
		const models = await vercelAiGatewayModelManagerOptions({ baseUrl, fetch }).fetchDynamicModels?.();
		expect(models?.map(model => model.id)).toEqual(["google/gemini-4-neon"]);
		expect(calls.map(call => call.url)).toEqual(["https://ai-gateway.vercel.sh/v1/models"]);
	});

	test("caps meta/muse-spark-1.2-contributor output allowance to 131072 while preserving context window", async () => {
		// Vercel reports 1M for both context_window and max_tokens, which 400s Anthropic messages requests
		// once prompt + max_tokens exceeds the shared window.
		const { fetch } = listFetch([
			{
				id: "meta/muse-spark-1.2-contributor",
				tags: ["tool-use", "reasoning", "vision"],
				context_window: 1_048_576,
				max_tokens: 1_048_576,
				pricing: { input: 0.0000001, output: 0.0000002 },
			},
			{
				id: "anthropic/claude-sonnet-4-5-20250929",
				tags: ["tool-use", "reasoning"],
				context_window: 200_000,
				max_tokens: 8192,
				pricing: { input: 0.000003, output: 0.000015 },
			},
		]);
		const models = await discoverById(vercelAiGatewayModelManagerOptions({ fetch }));
		expect(buildModel(models.get("meta/muse-spark-1.2-contributor")!)).toMatchObject({
			contextWindow: 1_048_576,
			maxTokens: 131_072,
		});
		expect(models.get("anthropic/claude-sonnet-4-5-20250929")).toMatchObject({
			contextWindow: 200_000,
			maxTokens: 8192,
		});
	});
});
