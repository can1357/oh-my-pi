import { expect, test } from "bun:test";
import { seedModels } from "@oh-my-pi/pi-catalog/compat/providers";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { DEFAULT_MODEL_PER_PROVIDER, PROVIDER_DESCRIPTORS } from "@oh-my-pi/pi-catalog/provider-models/descriptors";
import { filterModelsDevCatalogRows } from "@oh-my-pi/pi-catalog/provider-models/models-dev-policies";
import { bedrockMantleModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { fixtureModel } from "./helpers/ucatalog1";

const mantle = "bedrock-mantle";
const bedrock = "amazon-bedrock";
const baseUrl = "https://bedrock-mantle.{region}.api.aws/openai/v1";
const luna = "openai.gpt-5.6-luna";
const preview = "openai.gpt-5.7-preview";

test("seeds a usable Responses roster but does not bundle account-scoped discovery", () => {
	const seeds = seedModels(mantle);
	const defaultId = DEFAULT_MODEL_PER_PROVIDER[mantle];
	expect(seeds.map(model => model.id)).toContain(defaultId);
	for (const model of seeds) expect(model).toMatchObject({ provider: mantle, api: "openai-responses", baseUrl });
	const descriptor = PROVIDER_DESCRIPTORS.find(descriptor => descriptor.providerId === mantle);
	expect(descriptor).toMatchObject({ dynamicModelsAuthoritative: true });
	expect(descriptor?.catalogDiscovery).toBeUndefined();
});

test("uses the regional account roster instead of keeping inaccessible bundled models", async () => {
	const requests: string[] = [];
	const fetch: FetchImpl = async input => {
		requests.push(String(input));
		return Response.json({ data: [{ id: luna }, { id: preview }] });
	};
	const options = bedrockMantleModelManagerOptions({
		authenticated: true,
		baseUrl: "https://bedrock-mantle.eu-west-2.api.aws/openai/v1",
		fetch,
	});
	const { models, stale } = await resolveProviderModels({ ...options, cacheDbPath: ":memory:" }, "online");
	expect(stale).toBe(false);
	expect(requests).toEqual(["https://bedrock-mantle.eu-west-2.api.aws/v1/models"]);
	const fetched = await options.fetchDynamicModels?.();
	expect(fetched).toHaveLength(2);
	expect(fetched?.find(model => model.id === luna)).toMatchObject({
		baseUrl,
		cost: { input: 0.22, output: 1.32, cacheRead: 0.022, cacheWrite: 0.275 },
	});
	expect(models.map(model => model.id).sort()).toEqual([luna, preview]);
	expect(models.find(model => model.id === luna)).toMatchObject({
		api: "openai-responses",
		baseUrl,
		cost: { input: 0.22, output: 1.32, cacheRead: 0.022, cacheWrite: 0.275 },
	});
});

test("routes each Mantle model to its wire and prices it from the Bedrock Runtime row", async () => {
	const claude = "anthropic.claude-opus-4-7";
	const glm = "zai.glm-5";
	const qwen = "qwen.qwen3-32b";
	const unlisted = "writer.palmyra-x9-preview";
	const grok = "xai.grok-4.3";
	const fetch: FetchImpl = async () =>
		Response.json({
			data: [
				{ id: claude, status: "available" },
				{ id: glm, status: "available" },
				{ id: qwen, status: "available" },
				{ id: unlisted, status: "available" },
				{ id: luna, status: "available" },
				{ id: grok, status: "available" },
				{ id: "anthropic.claude-fable-5", status: "unavailable" },
			],
		});
	const options = bedrockMantleModelManagerOptions({ authenticated: true, fetch });
	const { models } = await resolveProviderModels({ ...options, cacheDbPath: ":memory:" }, "online");
	const byId = new Map(models.map(model => [model.id, model]));
	expect([...byId.keys()].sort()).toEqual([claude, unlisted, luna, grok, qwen, glm].sort());

	const runtimeClaude = getBundledModel(bedrock, claude);
	expect(byId.get(claude)).toMatchObject({
		api: "anthropic-messages",
		baseUrl: "https://bedrock-mantle.{region}.api.aws/anthropic",
		name: runtimeClaude.name,
		cost: runtimeClaude.cost,
	});
	const runtimeGlm = getBundledModel(bedrock, glm);
	expect(byId.get(glm)).toMatchObject({
		api: "openai-completions",
		baseUrl: "https://bedrock-mantle.{region}.api.aws/v1",
		name: runtimeGlm.name,
		cost: runtimeGlm.cost,
		contextWindow: runtimeGlm.contextWindow,
	});
	// Mantle drops Bedrock's `-v1:0` revision suffix from the foundation id.
	expect(byId.get(qwen)?.cost).toEqual(getBundledModel(bedrock, `${qwen}-v1:0`).cost);
	// Grok is a non-OpenAI model Mantle serves only on its Responses endpoint.
	for (const id of [luna, grok]) expect(byId.get(id)).toMatchObject({ api: "openai-responses", baseUrl });
	// No Runtime row to price it from: unknown, never advertised as free.
	expect(byId.get(unlisted)).toMatchObject({ api: "openai-completions", name: unlisted, pricingStatus: "unknown" });
});

test("filters only the unusable Converse entries for Mantle models", () => {
	const mantleIds = seedModels(mantle).map(model => model.id);
	const toSpec = (id: string, provider = bedrock) => fixtureModel(id, "bedrock-converse-stream", provider);
	const native = toSpec("openai.gpt-oss-120b");
	const other = toSpec(luna, mantle);
	expect(filterModelsDevCatalogRows([...mantleIds.map(id => toSpec(id)), native, other])).toEqual([native, other]);
});
