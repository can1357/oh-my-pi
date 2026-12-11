import { expect, test } from "bun:test";
import * as path from "node:path";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { arkaneCloudModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { withTempDir } from "./helpers/ucatalog1";

const baseUrl = "https://console.arkanecloud.com/api/v2";
const flash = "deepseek-ai/DeepSeek-V4-Flash";
const kimi = "moonshotai/Kimi-K2.5";
const llama = "meta-llama/Llama-3.3-70B-Instruct";
const apiKey = "ak_test";
const flashEfforts = [Effort.High, Effort.XHigh];

function host(data: object[], key = apiKey, override?: string) {
	const calls: [string, string | null][] = [];
	const fetch: FetchImpl = async (input, init) => {
		calls.push([String(input), new Headers(init?.headers).get("authorization")]);
		return Response.json({ data });
	};
	return { calls, options: arkaneCloudModelManagerOptions({ apiKey: key, fetch, baseUrl: override }) };
}

test("authenticates discovery, maps API metadata, and excludes image generators from chat", async () => {
	const { calls, options } = host([
		{
			id: flash,
			type: "text",
			pricing: { input: 0.2, output: 0.4, cache_read: 0.05, unit: "per million tokens" },
			context_length: 1_048_576,
			max_input_tokens: 655_360,
			max_output_tokens: 393_216,
			input_modalities: ["text"],
			reasoning: { can_disable: true, supported_efforts: flashEfforts },
			capabilities: { tool_calling: true },
		},
		{
			id: kimi,
			type: "text",
			input_modalities: ["text", "image"],
			reasoning: { can_disable: true, enabled_by_default: true, supported_efforts: [] },
		},
		{ id: llama, type: "text", capabilities: { tool_calling: false } },
		{ id: "black-forest-labs/flux-dev", type: "image" },
	]);
	const models = await options.fetchDynamicModels?.();
	expect(calls).toEqual([[`${baseUrl}/models`, `Bearer ${apiKey}`]]);
	expect(models?.map(model => model.id)).toEqual([flash, llama, kimi]);
	const flashModel = models?.[0];
	expect(flashModel).toMatchObject({
		provider: "arkanecloud",
		api: "openai-completions",
		baseUrl,
		reasoning: true,
		input: ["text"],
		cost: { input: 0.2, output: 0.4, cacheRead: 0.05, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 393_216,
		thinking: { mode: "effort", efforts: flashEfforts, requiresEffort: false },
	});
	expect(flashModel?.supportsTools).toBeUndefined();
	expect(models?.[1]).toMatchObject({ reasoning: false, supportsTools: false });
	expect(models?.[1]?.thinking).toBeUndefined();
	expect(models?.[2]).toMatchObject({ reasoning: true, input: ["text", "image"] });
	expect(models?.[2]?.thinking).toBeUndefined();
});

test("honors an endpoint override and sorts a mandatory effort ladder without its off marker", async () => {
	const preprod = "https://preprod.arkanecloud.com/api/v2/";
	const { options, calls } = host(
		[
			{
				id: "arkane/mandatory-reasoner",
				type: "text",
				reasoning: { can_disable: false, supported_efforts: ["max", "none", "low"] },
			},
		],
		apiKey,
		preprod,
	);
	const models = await options.fetchDynamicModels?.();
	expect(calls).toEqual([[`${preprod}models`, `Bearer ${apiKey}`]]);
	expect(models?.[0]?.thinking).toEqual({ mode: "effort", efforts: [Effort.Low, Effort.Max], requiresEffort: true });
});

test("disables discovery without a key and returns null on an unauthorized key", async () => {
	expect(arkaneCloudModelManagerOptions().fetchDynamicModels).toBeUndefined();
	const fetch: FetchImpl = async () => new Response(null, { status: 401 });
	expect(await arkaneCloudModelManagerOptions({ apiKey, fetch }).fetchDynamicModels?.()).toBeNull();
});

test("switching credentials refreshes both model access and prices within the cache TTL", async () => {
	await withTempDir(async dir => {
		const cacheDbPath = path.join(dir, "catalog.db");
		const shared = { id: flash, type: "text", reasoning: { can_disable: true, supported_efforts: flashEfforts } };
		const team = host(
			[
				{ ...shared, pricing: { input: 0 } },
				{ id: "restricted", type: "text" },
			],
			"team",
		);
		const personal = host([{ ...shared, pricing: { input: 2 } }], "personal");
		const first = await resolveProviderModels({ ...team.options, cacheDbPath }, "online");
		expect(first.models.find(model => model.id === flash)?.cost.input).toBe(0);
		expect(first.models.map(model => model.id)).toContain("restricted");
		const options = { ...personal.options, cacheDbPath };
		const second = await resolveProviderModels(options, "online-if-uncached");
		expect(personal.calls).toEqual([[`${baseUrl}/models`, "Bearer personal"]]);
		expect(second.models.map(model => [model.id, model.cost.input])).toEqual([[flash, 2]]);
		const cached = await resolveProviderModels(options, "offline");
		expect(cached.models[0]?.thinking?.efforts).toEqual(flashEfforts);
	});
});
