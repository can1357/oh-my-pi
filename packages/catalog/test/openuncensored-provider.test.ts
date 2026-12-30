import { expect, test, vi } from "bun:test";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import {
	applyChatCompletionsCompatPolicy,
	type OpenAICompletionsParams,
	resolveOpenAICompatPolicy,
} from "@oh-my-pi/pi-ai/providers/openai-shared";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { collapseBuiltVariants } from "@oh-my-pi/pi-catalog/compat/collapse";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveWireModelId } from "@oh-my-pi/pi-catalog/model-thinking";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import { openUncensoredModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { discoverById, jsonFetch, listFetch } from "./helpers/ucatalog2";

const BASE_URL = "https://api.openuncensored.com/v1";

/** The wire id and reasoning fields omp sends for `model` at `effort`, or with thinking off. */
function request(model: Model<"openai-completions">, effort?: Effort): Record<string, unknown> {
	const params: OpenAICompletionsParams = {
		model: resolveWireModelId(model, effort),
		messages: [],
		stream: true,
	};
	applyChatCompletionsCompatPolicy(
		params,
		resolveOpenAICompatPolicy(model, {
			endpoint: "chat-completions",
			...(effort ? { reasoning: effort } : { disableReasoning: true }),
		}),
	);
	const { messages: _messages, stream: _stream, ...fields } = params;
	return fields;
}

/** Rows mirror public `GET https://api.openuncensored.com/v1/models` (2026-12-23). */
const row = (id: string, input: string[], prompt: string, completion: string) => ({
	id,
	input_modalities: input,
	context_length: 1000000,
	pricing: { prompt, completion },
});

test("OpenUncensored discovery maps rates and routes thinking to the `-thinking` twin", async () => {
	const { fetch } = listFetch([
		row("deepseek-v4.1-flash-1017-uncensored", ["text", "image"], "0.00000033", "0.00000132"),
		row("deepseek-v4.1-flash-1017-uncensored-thinking", ["text", "image"], "0.00000033", "0.00000132"),
		row("qwen3.8-27b-uncensored", ["text", "image"], "0.00000012", "0.0000006"),
		row("qwen3.8-27b-uncensored-thinking", ["text", "image"], "0.00000012", "0.0000006"),
		row("glm-5.3-uncensored", ["text"], "0.00000039", "0.00000132"),
	]);
	const specs = (await openUncensoredModelManagerOptions({ fetch }).fetchDynamicModels?.()) ?? [];
	const models = new Map(collapseBuiltVariants(specs.map(spec => buildModel(spec))).map(model => [model.id, model]));

	expect([...models.keys()].sort()).toEqual([
		"deepseek-v4.1-flash-1017-uncensored",
		"glm-5.3-uncensored",
		"qwen3.8-27b-uncensored",
	]);
	const deepseek = models.get("deepseek-v4.1-flash-1017-uncensored")!;
	expect(deepseek.input).toEqual(["text", "image"]);
	expect(deepseek.cost.input).toBeCloseTo(0.33);
	expect(deepseek.cost.output).toBeCloseTo(1.32);
	expect(deepseek.thinking).toMatchObject({
		efforts: [Effort.High],
		effortRouting: { off: deepseek.id, high: `${deepseek.id}-thinking` },
	});
	// The bare twin thinks by default, so off has to say so.
	expect(request(deepseek)).toEqual({ model: deepseek.id, reasoning_effort: "none" });
	// The router documents `reasoning_effort`, not Qwen's native `enable_thinking`.
	expect(models.get("qwen3.8-27b-uncensored")).toMatchObject({
		thinking: { effortRouting: { off: "qwen3.8-27b-uncensored", high: "qwen3.8-27b-uncensored-thinking" } },
		compat: { thinkingFormat: "openai" },
	});
	expect(models.get("glm-5.3-uncensored")?.input).toEqual(["text"]);
	const glm = models.get("glm-5.3-uncensored")!;
	expect(request(glm, Effort.Max)).toEqual({ model: glm.id, reasoning_effort: "max" });
	expect(request(glm)).toEqual({ model: glm.id, reasoning_effort: "none" });

	const qwen = models.get("qwen3.8-27b-uncensored")!;
	expect(request(qwen, Effort.High)).toEqual({ model: "qwen3.8-27b-uncensored-thinking", reasoning_effort: "high" });
	expect(request(qwen)).toEqual({ model: "qwen3.8-27b-uncensored", reasoning_effort: "none" });
});

test("OpenUncensored offers no off switch on models that always think, and no tiers on unverified ones", async () => {
	const { fetch } = listFetch([
		row("muse-glimmer-1.5-30b-uncensored", ["text"], "0.00000015", "0.0000006"),
		row("muse-glimmer-1.5-30b-uncensored-thinking", ["text"], "0.00000015", "0.0000006"),
		row("mythomax-l2-13b", ["text"], "0.0000001", "0.0000001"),
		row("kimi-k3.1-pro-uncensored", ["text", "image"], "0.00000225", "0.0000045"),
	]);
	const specs = (await openUncensoredModelManagerOptions({ fetch }).fetchDynamicModels?.()) ?? [];
	const models = new Map(collapseBuiltVariants(specs.map(spec => buildModel(spec))).map(model => [model.id, model]));
	expect(models.get("muse-glimmer-1.5-30b-uncensored")?.thinking).toMatchObject({
		efforts: [Effort.Low, Effort.Medium, Effort.High],
		requiresEffort: true,
	});
	expect(models.get("mythomax-l2-13b")?.reasoning).toBe(false);
	// Its lineage reasons mandatorily elsewhere; this router can turn it off.
	const kimi = models.get("kimi-k3.1-pro-uncensored")!;
	expect(kimi.thinking?.requiresEffort).toBeFalsy();
	expect(request(kimi)).toEqual({ model: kimi.id, reasoning_effort: "none" });
});

test("OpenUncensored bills the streamed usage.cost, not the list-price estimate", async () => {
	const { fetch: list } = listFetch([row("mythomax-l2-13b", ["text"], "0.000001", "0.000002")]);
	const spec = (await discoverById(openUncensoredModelManagerOptions({ fetch: list }))).get("mythomax-l2-13b")!;
	const chunks = [
		{ choices: [{ index: 0, delta: { content: "OK" }, finish_reason: "stop" }] },
		// The list price would make this $0.0012.
		{ choices: [], usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100, cost: 0.0005 } },
	];
	const body = [...chunks.map(chunk => JSON.stringify({ id: "1", model: spec.id, ...chunk })), "[DONE]"]
		.map(data => `data: ${data}\n\n`)
		.join("");
	const result = await streamOpenAICompletions(
		buildModel(spec),
		{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
		{
			apiKey: "ou-test",
			fetch: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
		},
	).result();
	expect(result.usage.input).toBe(1000);
	expect(result.usage.cost.total).toBeCloseTo(0.0005, 10);
});

test("OpenUncensored discovery drops unserved models and never estimates cached tokens as free", async () => {
	const { fetch } = listFetch([
		row("deepseek-v4.1-flash-1214-uncensored", ["text", "image"], "0.0000005", "0.0000015"),
		row("mimo-v2.6-flash-abliterated", ["text"], "0.0000005", "0.0000015"),
		{ ...row("ergo-uncensored", ["text"], "0.0000005", "0.0000015"), available: false },
	]);
	const specs = await discoverById(openUncensoredModelManagerOptions({ fetch }));
	expect([...specs.keys()].sort()).toEqual(["deepseek-v4.1-flash-1214-uncensored", "mimo-v2.6-flash-abliterated"]);
	expect(specs.get("deepseek-v4.1-flash-1214-uncensored")!.cost.cacheRead).toBeCloseTo(0.015);
	expect(specs.get("mimo-v2.6-flash-abliterated")!.cost.cacheRead).toBeCloseTo(0.5);
});

test("OpenUncensored scopes the model cache to the endpoint, never the key", () => {
	const canonical = resolveModelCacheProviderId("openuncensored");
	expect(openUncensoredModelManagerOptions({ apiKey: "ou-a" }).cacheProviderId).toBe(canonical);
	expect(openUncensoredModelManagerOptions({ baseUrl: "https://proxy.example/v1" }).cacheProviderId).not.toBe(
		canonical,
	);
});

test("OpenUncensored login proves the key against /credits, since /models accepts any key", async () => {
	const login = getProviderDefinition("openuncensored")?.login;
	if (!login) throw new Error("openuncensored login missing");
	const callbacks = { onAuth: vi.fn(), onPrompt: async () => " Bearer ou-test " };

	const accepted = jsonFetch({ remaining_usd: 5 });
	await expect(login({ ...callbacks, fetch: accepted.fetch })).resolves.toBe("ou-test");
	expect(accepted.calls).toMatchObject([{ url: `${BASE_URL}/credits`, authorization: "Bearer ou-test" }]);

	const rejected = jsonFetch(() => Response.json({ error: { code: "invalid_api_key" } }, { status: 401 }));
	await expect(login({ ...callbacks, fetch: rejected.fetch })).rejects.toThrow("401");
});
