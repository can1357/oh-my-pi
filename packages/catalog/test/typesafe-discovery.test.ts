import { describe, expect, test } from "bun:test";
import { fetchTypeSafeModels } from "../src/discovery/typesafe";
import { resolveProviderModels } from "../src/model-manager";
import { typesafeModelManagerOptions } from "../src/provider-models/special";
import type { FetchImpl, ModelSpec } from "../src/types";
import { jsonFetch } from "./helpers/ucatalog2";

const judge = (id: string, name: string): ModelSpec<"typesafe"> => ({
	id,
	name,
	api: "typesafe",
	provider: "typesafe",
	baseUrl: "https://typesafe.test",
	kind: "judge",
	reasoning: false,
	input: ["text"],
	supportsTools: false,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: null,
	maxTokens: null,
});

describe("TypeSafe model discovery", () => {
	test("authenticates GET /v1/models and maps the official envelope", async () => {
		const { fetch, calls } = jsonFetch({
			models: [
				{ name: "jev-latest", description: "TypeSafe jev", release_date: "2026-09-01" },
				{ name: "jev-fast", description: "TypeSafe jev Fast", release_date: "2026-09-12" },
			],
		});
		const models = await fetchTypeSafeModels({ apiKey: "ts-secret", baseUrl: "https://typesafe.test/", fetch });
		expect(calls.map(call => [call.url, call.init?.method, call.init?.headers])).toEqual([
			["https://typesafe.test/v1/models", "GET", { Accept: "application/json", authorization: "Bearer ts-secret" }],
		]);
		expect(models).toEqual([judge("jev-latest", "TypeSafe jev"), judge("jev-fast", "TypeSafe jev Fast")]);
	});

	test.each<[string, FetchImpl]>([
		["unauthorized", async () => new Response("unauthorized", { status: 401 })],
		["malformed envelope", async () => Response.json({ data: [] })],
		["malformed JSON", async () => new Response("not json")],
		["malformed card", async () => Response.json({ models: [{ name: "jev-broken" }] })],
		["transport failure", async () => Promise.reject(new Error("offline"))],
	])("rejects a %s response without inventing models", async (_label, fetch) => {
		expect(await fetchTypeSafeModels({ apiKey: "k", fetch })).toBeNull();
	});

	test("manager keeps the offline seed and enables authoritative live discovery with credentials", async () => {
		const { fetch } = jsonFetch({
			models: [{ name: "jev-enterprise", description: "Jev Enterprise", release_date: "2026-09-10" }],
		});
		const options = typesafeModelManagerOptions({ apiKey: "ts-key", baseUrl: "https://typesafe.internal/", fetch });
		expect(options.providerId).toBe("typesafe");
		expect(options.dynamicModelsAuthoritative).toBe(true);
		const offline = await resolveProviderModels({ ...options, cacheDbPath: ":memory:" }, "offline");
		expect(offline.models.map(model => [model.id, model.baseUrl])).toEqual([
			["jev-1.14.0", "https://typesafe.internal"],
			["jev-1.16.0", "https://typesafe.internal"],
			["jev-latest", "https://typesafe.internal"],
		]);
		// The listing names aliases only; versioned seeds stay routable beside it.
		expect((await options.fetchDynamicModels?.())?.map(model => model.id)).toEqual([
			"jev-enterprise",
			"jev-1.14.0",
			"jev-1.16.0",
			"jev-latest",
		]);
	});
});
