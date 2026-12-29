import { expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { resolveImageCountBudget } from "@oh-my-pi/pi-catalog/compat/request-size";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { neuralwattModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";

const pricing = { input_per_million: 0.45, output_per_million: 3.2, cached_input_per_million: 0.25 };

function row(id: string, metadata: object, outputs = ["text"]) {
	return {
		id,
		max_model_len: 1000,
		architecture: { input_modalities: ["text", "image"], output_modalities: outputs },
		metadata: {
			display_name: id.toUpperCase(),
			pricing,
			limits: { max_context_length: 1000, max_output_tokens: 200 },
			capabilities: { tools: true, reasoning: true },
			...metadata,
		},
	};
}

async function discover(data: object[]) {
	const calls: [string, string | null][] = [];
	const fetch: FetchImpl = async (input, init) => {
		calls.push([String(input), new Headers(init?.headers).get("authorization")]);
		return Response.json({ data });
	};
	const specs = await neuralwattModelManagerOptions({ apiKey: "nw-key", fetch }).fetchDynamicModels?.();
	return { calls, models: new Map((specs ?? []).map(spec => [spec.id, buildModel(spec)])) };
}

test("discovers chat models with the key and drops decision models", async () => {
	const { calls, models } = await discover([
		row("chat", { reasoning: { supported_efforts: ["max", "low", "none"], default_effort: "max" } }),
		row("decision", {}, ["decisions"]),
	]);
	expect(calls).toEqual([["https://api.neuralwatt.com/v1/models", "Bearer nw-key"]]);
	expect([...models.keys()]).toEqual(["chat"]);
	expect(models.get("chat")).toMatchObject({
		name: "CHAT",
		input: ["text", "image"],
		contextWindow: 1000,
		maxTokens: 200,
		cost: { input: 0.45, output: 3.2, cacheRead: 0.25, cacheWrite: 0 },
		thinking: { efforts: [Effort.Low, Effort.Max], defaultLevel: Effort.Max, requiresEffort: false },
		compat: {
			reasoningDisableMode: "none-effort",
			maxTokensField: "max_tokens",
			supportsStore: false,
			supportsDeveloperRole: false,
		},
	});
});

test("keeps thinking on for models that do not accept effort none", async () => {
	const { models } = await discover([
		row("glm-5.3", { reasoning: { supported_efforts: ["max", "high", "low"], default_effort: "max" } }),
	]);
	expect(models.get("glm-5.3")).toMatchObject({
		thinking: { efforts: [Effort.Low, Effort.High, Effort.Max], requiresEffort: true },
		compat: { reasoningDisableMode: "lowest-effort" },
	});
});

test("sends no effort to a reasoning model that advertises no ladder", async () => {
	const { models } = await discover([row("switchless", { reasoning: null })]);
	expect(models.get("switchless")?.compat).toMatchObject({
		supportsReasoningEffort: false,
		reasoningDisableMode: "omit",
	});
});

test("budgets images by the stricter published limit, or not at all when none is published", async () => {
	const limits = { max_context_length: 1000, max_output_tokens: 200 };
	const { models } = await discover([
		row("per-turn", { limits: { ...limits, max_images: 20, max_images_total: 200 } }),
		row("per-conversation", { limits: { ...limits, max_images: 20, max_images_total: 4 } }),
		row("unpublished", { limits: { ...limits, max_images: null, max_images_total: null } }),
	]);
	const budget = (id: string) => resolveImageCountBudget(models.get(id)!, true);
	expect(budget("per-turn")).toBe(20);
	expect(budget("per-conversation")).toBe(4);
	expect(budget("unpublished")).toBeUndefined();
});

test("keeps a model without a cache price or output cap", async () => {
	const { models } = await discover([
		row("partial", {
			pricing: { input_per_million: 1, output_per_million: 2 },
			limits: { max_context_length: 1000, max_output_tokens: null },
		}),
		row("free-cache", { pricing: { ...pricing, cached_input_per_million: 0 } }),
	]);
	expect(models.get("partial")).toMatchObject({ maxTokens: 1000, cost: { cacheRead: 1 } });
	expect(models.get("free-cache")?.cost.cacheRead).toBe(0);
});
