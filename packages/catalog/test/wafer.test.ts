/**
 * Wafer Serverless exposes an OpenAI-compatible base URL (`https://pass.wafer.ai/v1`) over
 * `openai-completions`; the catalog id matches the wire id (no rewrite).
 */
import { describe, expect, it } from "bun:test";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { createModelManager } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { waferServerlessModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { jsonFetch, listFetch } from "./helpers/ucatalog2";

const wafer = (id: string) => getBundledModel<"openai-completions">("wafer-serverless", id);

describe("Wafer Serverless provider", () => {
	it("ships the documented Serverless catalog with per-upstream thinking formats", () => {
		expect(wafer("GLM-5.1")).toMatchObject({
			provider: "wafer-serverless",
			baseUrl: "https://pass.wafer.ai/v1",
			compatConfig: { thinkingFormat: "zai" },
		});
		expect(wafer("Qwen3.5-397B-A17B").provider).toBe("wafer-serverless");
		// Kimi-K2.6 routes to Moonshot upstream (zai-style binary `thinking`), pinned so a credentialed regen cannot
		// strip it (the Wafer host does not match the Moonshot URL patterns). Retail rate = API cents × 0.0125.
		expect(wafer("Kimi-K2.6")).toMatchObject({
			contextWindow: 262144,
			compatConfig: { thinkingFormat: "zai" },
			cost: { input: 1.425, output: 6, cacheRead: 0.2375, cacheWrite: 0 },
		});
		// Qwen3.6 advertises 256k context and vision per the live /v1/models response.
		expect(wafer("Qwen3.6-35B-A3B")).toMatchObject({ contextWindow: 256000, input: ["text", "image"] });
		// Lowercase canonical id round-trips verbatim; `thinkingFormat` stays unset so build-time detection picks
		// "qwen" (Alibaba `enable_thinking`). DeepSeek V4 likewise auto-picks `reasoning_effort`.
		expect(wafer("qwen3.7-max")).toMatchObject({ id: "qwen3.7-max", name: "Qwen3.7 Max", reasoning: true });
		for (const id of ["qwen3.7-max", "deepseek-v4-flash", "deepseek-v4-pro"]) {
			expect(wafer(id).compatConfig?.thinkingFormat).toBeUndefined();
		}
		expect(wafer("deepseek-v4-flash")).toMatchObject({
			contextWindow: 1000000,
			reasoning: true,
			compat: { reasoningContentField: "reasoning_content" },
		});
		expect(wafer("deepseek-v4-pro")).toMatchObject({ contextWindow: 1000000, reasoning: true });
	});

	it("preserves the catalog id verbatim on the wire (no rewrite, case-sensitive)", async () => {
		const { fetch, calls } = jsonFetch(
			() => new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } }),
		);
		const context = {
			systemPrompt: ["t"],
			messages: [{ role: "user" as const, content: "hi", timestamp: Date.now() }],
		};
		for await (const _ of streamOpenAICompletions(wafer("GLM-5.1"), context, { apiKey: "wfr_test", fetch })) {
			// drain
		}
		expect(calls[0]?.url).toBe("https://pass.wafer.ai/v1/chat/completions");
		// Input is case-insensitive upstream, but a lowercased id would file usage under `glm-5.1`.
		expect(JSON.parse(String(calls[0]?.init?.body)).model).toBe("GLM-5.1");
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
		const { models } = await createModelManager(
			waferServerlessModelManagerOptions({ apiKey: "wfr_test", fetch }),
		).refresh("online");
		const byId = new Map(models.map(model => [model.id, model as Model<"openai-completions">]));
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
		// 120/360/12 internal cents × 0.0125 matches the wafer.ai Serverless rate card for GLM-5.1.
		expect(byId.get("GLM-fake")?.cost).toEqual({ input: 1.5, output: 4.5, cacheRead: 0.15, cacheWrite: 0 });
	});
});
