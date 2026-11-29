import { expect, test } from "bun:test";
import { seedModels } from "@oh-my-pi/pi-catalog/compat/providers";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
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
	expect(PROVIDER_DESCRIPTORS.find(descriptor => descriptor.providerId === mantle)?.catalogDiscovery).toBeUndefined();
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
	expect(models.map(model => model.id).sort()).toEqual([luna, preview]);
	expect(models.find(model => model.id === luna)).toMatchObject({
		api: "openai-responses",
		baseUrl,
		cost: { input: 0.22, output: 1.32, cacheRead: 0.022, cacheWrite: 0.275 },
	});
});

test("filters only the unusable Converse entries for Mantle models", () => {
	const mantleIds = seedModels(mantle).map(model => model.id);
	const toSpec = (id: string, provider = bedrock) => fixtureModel(id, "bedrock-converse-stream", provider);
	const native = toSpec("openai.gpt-oss-120b");
	const other = toSpec(luna, mantle);
	expect(filterModelsDevCatalogRows([...mantleIds.map(id => toSpec(id)), native, other])).toEqual([native, other]);
});
