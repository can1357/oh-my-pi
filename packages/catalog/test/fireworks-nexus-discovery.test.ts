import { expect, it } from "bun:test";
import * as path from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { isExcludedModel } from "@oh-my-pi/pi-catalog/compat/behavior";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { fireworksNexusModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { withTempDir } from "./helpers/ucatalog1";

const route = "/v1/serverless/models";

// Shapes from the live `/v1/serverless/models` endpoint across Pro/Team (`auto`) and Ultra/Enterprise plans.
const autoRow = { id: "firerouter/auto", kind: "router", usage_identifier: "auto", display_name: "Nexus Auto" };
const page1 = [
	autoRow,
	{
		id: "accounts/fireworks/models/kimi-k3p1-pro",
		serverless_mode: "standard",
		display_name: "Kimi K3.1 Pro",
		context_length: 1_048_576,
		input_modalities: ["text", "image"],
		output_modalities: ["text"],
		pricing: [
			{ sku: "LLM input tokens (uncached)", amount: "2", unit: "1M tokens" },
			{ sku: "LLM input tokens (cached)", amount: "0.2", unit: "1M tokens" },
			{ sku: "LLM output tokens", amount: "10", unit: "1M tokens" },
		],
	},
	{
		id: "accounts/fireworks/models/kimi-k3p1-pro",
		serverless_mode: "priority",
		service_tier: "priority",
		display_name: "Kimi K3.1 Pro",
		context_length: 1_048_576,
		input_modalities: ["text", "image"],
		output_modalities: ["text"],
		pricing: [
			{ sku: "LLM input tokens (uncached)", amount: "3", unit: "1M tokens" },
			{ sku: "LLM input tokens (cached)", amount: "0.3", unit: "1M tokens" },
			{ sku: "LLM output tokens", amount: "15", unit: "1M tokens" },
		],
	},
	{
		id: "accounts/fireworks/models/kimi-k3p1-pro",
		serverless_mode: "ultrafast",
		usage_identifier: "accounts/fireworks/routers/kimi-k3p1-pro-ultrafast",
		display_name: "Kimi K3.1 Pro",
		context_length: 1_048_576,
		input_modalities: ["text", "image"],
		output_modalities: ["text"],
		pricing: [
			{ sku: "LLM input tokens (uncached)", amount: "5", unit: "1M tokens" },
			{ sku: "LLM input tokens (cached)", amount: "0.5", unit: "1M tokens" },
			{ sku: "LLM output tokens", amount: "25", unit: "1M tokens" },
		],
	},
	// Spot and flex-spot routers answer 403 on Nexus plans and must be omitted.
	{
		id: "accounts/fireworks/models/kimi-k3p1-pro",
		serverless_mode: "spot",
		usage_identifier: "accounts/fireworks/routers/kimi-k3p1-pro-spot",
		output_modalities: ["text"],
	},
	{
		id: "accounts/fireworks/models/deepseek-v4p1-flash-1214",
		serverless_mode: "flex-spot",
		usage_identifier: "accounts/fireworks/routers/deepseek-v4p1-flash-1214-flex-spot",
		output_modalities: ["text"],
	},
];
const page2 = [
	// Non-text output rows (embeddings, image generation) and KDL-excluded Rune must never enter the chat catalog.
	{
		id: "accounts/fireworks/models/qwen3-embedding-8b",
		serverless_mode: "standard",
		input_modalities: ["text"],
		output_modalities: ["embeddings"],
	},
	{
		id: "accounts/fireworks/models/flux-1-schnell-fp8",
		serverless_mode: "standard",
		input_modalities: ["text"],
		output_modalities: ["image"],
	},
	{
		id: "accounts/fireworks/models/rune",
		serverless_mode: "standard",
		usage_identifier: "accounts/fireworks/routers/rune",
		display_name: "Rune 26B-A4B",
		context_length: 262_144,
		input_modalities: ["text"],
		output_modalities: ["text"],
	},
	// Unknown non-reasoning model absent from bundled references must stay neutral (`reasoning: false`).
	{
		id: "accounts/fireworks/models/custom-plain-chat-7b",
		serverless_mode: "standard",
		display_name: "Custom Plain Chat 7B",
		context_length: 32_768,
		input_modalities: ["text"],
		output_modalities: ["text"],
		supports_tools: false,
	},
	// Known `fireworks` bundle row keeps its limits when discovered on Nexus.
	{
		id: "accounts/fireworks/models/kimi-k3",
		serverless_mode: "standard",
		display_name: "Kimi K3",
		context_length: 1_048_576,
		input_modalities: ["text", "image"],
		output_modalities: ["text"],
	},
];

/** A gateway that serves `rosters[apiKey]` (paged when it has two pages) and records each caller's key. */
function gateway(rosters: Record<string, unknown[][]>, status = 200) {
	const calls: string[] = [];
	const fetch: FetchImpl = async (input, init) => {
		const url = new URL(String(input));
		const key = new Headers(init?.headers).get("authorization")?.replace("Bearer ", "") ?? "";
		calls.push(`${key} ${url.pathname} ${url.searchParams.get("pageToken") ?? "-"}`);
		if (url.pathname !== route || status !== 200)
			return new Response(null, { status: status === 200 ? 404 : status });
		const [first = [], second] = rosters[key] ?? [];
		if (url.searchParams.get("pageToken") === "page-2") return Response.json({ data: second });
		return Response.json({ data: first, ...(second ? { nextPageToken: "page-2" } : {}) });
	};
	return { fetch, calls };
}

it("discovers Nexus plans with clean public ids, requestModelId, SKU pricing, priority tiers, and filters spot/media rows", async () => {
	const { fetch, calls } = gateway({ fw_ultra: [page1, page2] });
	const models = await fireworksNexusModelManagerOptions({ apiKey: "fw_ultra", fetch }).fetchDynamicModels?.();
	expect(calls).toEqual([`fw_ultra ${route} -`, `fw_ultra ${route} page-2`]);
	expect(models?.map(model => model.id)).toEqual([
		"auto",
		"kimi-k3.1-pro",
		"kimi-k3.1-pro-ultrafast",
		"custom-plain-chat-7b",
		"kimi-k3",
	]);

	// `auto` inherits the bundled seed and carries no requestModelId rewrite.
	expect(models?.[0]).toMatchObject({
		provider: "fireworks-nexus",
		name: "Nexus Auto",
		contextWindow: 1_048_575,
		reasoning: true,
	});
	expect(models?.[0]?.requestModelId).toBeUndefined();

	// Standard row pairs its priority sibling into serviceTiers + serviceTierCost and parses SKU pricing.
	expect(models?.[1]).toMatchObject({
		id: "kimi-k3.1-pro",
		requestModelId: "accounts/fireworks/models/kimi-k3p1-pro",
		name: "Kimi K3.1 Pro",
		reasoning: true,
		cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 0 },
		serviceTiers: ["priority"],
		serviceTierCost: { priority: 1.5 },
	});

	// Ultrafast lane carries its router wire id, distinct display label, own pricing, and base-model reasoning.
	expect(models?.[2]).toMatchObject({
		id: "kimi-k3.1-pro-ultrafast",
		requestModelId: "accounts/fireworks/routers/kimi-k3p1-pro-ultrafast",
		name: "Kimi K3.1 Pro (Ultrafast)",
		reasoning: true,
		cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 0 },
	});

	// Unknown model absent from references stays neutral (no fabricated reasoning ladder).
	const builtUnknown = buildModel(models![3]);
	expect(models?.[3]).toMatchObject({
		id: "custom-plain-chat-7b",
		requestModelId: "accounts/fireworks/models/custom-plain-chat-7b",
		reasoning: false,
		supportsTools: false,
	});
	expect(builtUnknown.reasoning).toBe(false);
	expect(builtUnknown.thinking).toBeUndefined();

	// Fireworks-bundled open model borrows maxTokens from the fireworks bundle.
	expect(models?.[4]?.maxTokens).toBe(getBundledModel("fireworks", "kimi-k3").maxTokens);
});

it("excludes Rune during discovery and gives GLM 5.3 flex/ultrafast lanes the low/high/max effort ladder", async () => {
	expect(isExcludedModel("fireworks-nexus", "rune")).toBe(true);
	expect(isExcludedModel("fireworks-nexus", "accounts/fireworks/routers/rune")).toBe(true);
	const { fetch } = gateway({
		fw_glm: [
			[
				{
					id: "accounts/fireworks/models/rune",
					serverless_mode: "standard",
					usage_identifier: "accounts/fireworks/routers/rune",
					input_modalities: ["text"],
					output_modalities: ["text"],
				},
				{
					id: "accounts/fireworks/models/glm-5p3",
					serverless_mode: "flex",
					usage_identifier: "accounts/fireworks/routers/glm-5p3-flex",
					display_name: "GLM-5.3",
					input_modalities: ["text"],
					output_modalities: ["text"],
				},
				{
					id: "accounts/fireworks/models/glm-5p3-flash",
					serverless_mode: "ultrafast",
					usage_identifier: "accounts/fireworks/routers/glm-5p3-flash-ultrafast",
					display_name: "GLM-5.3-Flash",
					input_modalities: ["text", "image"],
					output_modalities: ["text"],
				},
			],
		],
	});
	const models = await fireworksNexusModelManagerOptions({ apiKey: "fw_glm", fetch }).fetchDynamicModels?.();
	expect(models?.map(model => model.id)).toEqual(["glm-5.3-flex", "glm-5.3-flash-ultrafast"]);
	for (const spec of models ?? []) {
		const built = buildModel(spec);
		expect(built.thinking).toMatchObject({
			efforts: ["low", "high", "max"],
			defaultLevel: "max",
			requiresEffort: true,
		});
	}
});

it("returns null when the key is refused, so the cached list survives", async () => {
	const { fetch } = gateway({}, 401);
	expect(await fireworksNexusModelManagerOptions({ apiKey: "fw_bad", fetch }).fetchDynamicModels?.()).toBeNull();
});

it("drops the bundled auto row when a successful roster omits it", async () => {
	const { fetch } = gateway({ fw_empty: [[]] });
	const options = fireworksNexusModelManagerOptions({ apiKey: "fw_empty", fetch });
	const { models } = await resolveProviderModels({ ...options, cacheDbPath: ":memory:" }, "online");
	expect(models.map(model => model.id)).toEqual([]);
});

it("re-fetches the roster when the key changes within the cache TTL", async () => {
	await withTempDir(async dir => {
		const cacheDbPath = path.join(dir, "catalog.db");
		const { fetch, calls } = gateway({ fw_ultra: [page1], fw_pro: [[autoRow]] });
		const ultra = fireworksNexusModelManagerOptions({ apiKey: "fw_ultra", fetch });
		await resolveProviderModels({ ...ultra, cacheDbPath }, "online");
		const pro = fireworksNexusModelManagerOptions({ apiKey: "fw_pro", fetch });
		const { models } = await resolveProviderModels({ ...pro, cacheDbPath }, "online-if-uncached");
		expect(calls).toEqual([`fw_ultra ${route} -`, `fw_pro ${route} -`]);
		expect(models.map(model => model.id)).toEqual(["auto"]);
	});
});
