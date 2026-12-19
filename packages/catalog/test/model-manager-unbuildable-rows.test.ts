/**
 * A remote row `buildModel` rejects (e.g. an equal-rank KDL overlap on an id newer than the running
 * build's rule tree) costs only that row, not the whole source.
 */
import { afterEach, expect, it, vi } from "bun:test";
import type { Api, Model, ModelSpec } from "@oh-my-pi/pi-ai/types";
import * as buildModule from "@oh-my-pi/pi-catalog/build";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { spec } from "./helpers/ucatalog2";
import { retainModelCacheConnection } from "@oh-my-pi/pi-catalog/model-cache";

const UNBUILDABLE = "unbuildable-model";
const row = (id: string) => spec("openai-completions", "synthetic", id);

afterEach(() => vi.restoreAllMocks());

it.each([
	[
		"keeps the source's other rows",
		{
			staticModels: [],
			modelsDev: { fetch: async () => null, map: () => [row("catalog-only-model"), row(UNBUILDABLE)] },
		},
		["catalog-only-model"],
	],
	[
		"fails the fetch when no row builds, so authoritative discovery keeps static models",
		{
			staticModels: [row("static-model")],
			dynamicModelsAuthoritative: true,
			fetchDynamicModels: async () => [row(UNBUILDABLE)],
		},
		["static-model"],
	],
])("%s", async (_label, source, ids) => {
	const build = buildModule.buildModel;
	vi.spyOn(buildModule, "buildModel").mockImplementation(
		<TApi extends Api>(candidate: ModelSpec<TApi>): Model<TApi> => {
			if (candidate.id === UNBUILDABLE) throw new Error("ambiguous overlap");
			return build(candidate);
		},
	);
	using _cache = retainModelCacheConnection(":memory:");
	const result = await resolveProviderModels(
		{ providerId: "synthetic", ...source, cacheDbPath: ":memory:" },
		"online",
	);
	expect(result.models.map(model => model.id)).toEqual(ids);
});
