/**
 * Wafer Serverless exposes an OpenAI-compatible base URL (`https://pass.wafer.ai/v1`) over
 * `openai-completions`; the catalog id matches the wire id (no rewrite).
 */
import { describe, expect, it } from "bun:test";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { DEFAULT_MODEL_PER_PROVIDER } from "@oh-my-pi/pi-catalog/provider-models/descriptors";
import { waferServerlessModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { jsonFetch, listFetch } from "./helpers/ucatalog2";

describe("Wafer Serverless provider", () => {
	it("sends the bundled default to the chat endpoint with its canonical id", async () => {
		const model = getBundledModel<"openai-completions">(
			"wafer-serverless",
			DEFAULT_MODEL_PER_PROVIDER["wafer-serverless"],
		);
		const { fetch, calls } = jsonFetch(
			() => new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } }),
		);
		const context = {
			systemPrompt: ["t"],
			messages: [{ role: "user" as const, content: "hi", timestamp: Date.now() }],
		};
		for await (const _ of streamOpenAICompletions(model, context, { apiKey: "wfr_test", fetch })) {
			// drain
		}
		expect(calls[0]?.url).toBe("https://pass.wafer.ai/v1/chat/completions");
		expect(JSON.parse(String(calls[0]?.init?.body)).model).toBe("GLM-5.2");
	});

	it("drops bundled rows missing from the public roster", async () => {
		const { fetch, calls } = listFetch([{ id: "GLM-5.3" }]);
		const options = { ...waferServerlessModelManagerOptions({ fetch }), cacheDbPath: ":memory:" };
		const { models } = await resolveProviderModels(options, "online");

		expect(calls).toMatchObject([{ url: "https://pass.wafer.ai/v1/models", authorization: null }]);
		expect(models.map(model => model.id)).toEqual(["GLM-5.3"]);
	});

	it("keeps the bundled default when the roster endpoint fails", async () => {
		const { fetch } = jsonFetch(() => new Response(null, { status: 503 }));
		const options = { ...waferServerlessModelManagerOptions({ fetch }), cacheDbPath: ":memory:" };
		const { models, stale } = await resolveProviderModels(options, "online");

		expect(stale).toBe(true);
		expect(models.some(model => model.id === DEFAULT_MODEL_PER_PROVIDER["wafer-serverless"])).toBe(true);
	});
});

describe("Wafer dynamic discovery mapper", () => {
	const entry = (id: string, provider: string, reasoning: boolean, cents = [100, 300, 10]) => ({
		id,
		max_model_len: 100000,
		wafer: {
			display_name: id,
			tier: "serverless_only",
			provider,
			context_length: 100000,
			capabilities: { vision: false, tools: true, reasoning },
			pricing: {
				currency: "usd",
				input_cents_per_million: cents[0],
				output_cents_per_million: cents[1],
				cache_read_cents_per_million: cents[2],
			},
		},
	});

	it("picks thinkingFormat from wafer.provider and applies retail × 0.0125 Serverless pricing", async () => {
		const { fetch } = listFetch([
			entry("GLM-fake", "zai", true, [120, 360, 12]),
			entry("Kimi-fake", "moonshotai", true),
			entry("qwen-fake", "qwen", true),
			entry("deepseek-fake", "deepseek", true),
			entry("mystery-fake", "future-provider", true),
			entry("nothink-fake", "zai", false),
		]);
		const options = { ...waferServerlessModelManagerOptions({ apiKey: "wfr_test", fetch }), cacheDbPath: ":memory:" };
		const { models } = await resolveProviderModels(options, "online");
		const byId = new Map(models.map(model => [model.id, model]));
		const format = (id: string) => byId.get(id)?.compatConfig?.thinkingFormat;

		// zai-style binary thinking for zai/moonshotai, qwen for Alibaba; deepseek and unknown upstreams stay unset
		// (picked from the id pattern at build time), and non-reasoning entries never get a hint.
		expect(
			["GLM-fake", "Kimi-fake", "qwen-fake", "deepseek-fake", "mystery-fake", "nothink-fake"].map(format),
		).toEqual(["zai", "zai", "qwen", undefined, undefined, undefined]);
		expect(byId.get("nothink-fake")?.reasoning).toBe(false);
		for (const id of ["GLM-fake", "Kimi-fake", "qwen-fake", "deepseek-fake", "mystery-fake"]) {
			expect(byId.get(id)?.compatConfig?.reasoningContentField).toBe("reasoning_content");
		}
		// Wafer's internal cents convert to the Serverless retail rate by a factor of 0.0125.
		expect(byId.get("GLM-fake")?.cost).toEqual({ input: 1.5, output: 4.5, cacheRead: 0.15, cacheWrite: 0 });
	});
});
