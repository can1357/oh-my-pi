import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { modelHeader, offlineFetch, providerIds, useRegistryFixture, writeProviders } from "./helpers/t-model-3";

describe("startup model cache header restoration (#5780)", () => {
	const fx = useRegistryFixture("@pi-test-cache-headers-");
	const open = (modelsPath: string, fetch: FetchImpl = offlineFetch, cacheDbPath?: string) =>
		new ModelRegistry(fx.auth, modelsPath, { fetch, cacheDbPath });
	const bearer = (registry: ModelRegistry) => modelHeader(registry, "probe", "probe-model", "Authorization");

	/** Writes a discovering probe provider and primes its cache with one online refresh. */
	async function primeProbe(provider: Record<string, unknown>, cacheDbPath?: string) {
		const modelsPath = await writeProviders(fx.dir.join("config", "models.json"), {
			probe: {
				baseUrl: "https://example.invalid/v1/",
				api: "openai-completions",
				apiKey: "test-key",
				discovery: { type: "openai-models-list" },
				...provider,
			},
		});
		const primed = open(
			modelsPath,
			async (input, init) => {
				expect(String(input)).toBe("https://example.invalid/v1/models");
				expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer test-key");
				return Response.json({ data: [{ id: "probe-model" }] });
			},
			cacheDbPath,
		);
		await primed.refreshProvider("probe", "online");
		return { modelsPath, primed };
	}

	test("cached standard-provider models regain bundled static headers on registry startup", () => {
		const dbPath = fx.dir.join("models.db");
		const bundled = getBundledModels("github-copilot");
		const withHeaders = bundled.filter(model => model.headers && Object.keys(model.headers).length > 0);
		expect(withHeaders.length).toBeGreaterThan(0);

		// Prior process cached the live copilot catalog; the cache never persists headers.
		writeModelCache(resolveModelCacheProviderId("github-copilot"), Date.now(), bundled, true, "fp", dbPath, bundled);
		const raw = fs.readFileSync(dbPath).toString("latin1");
		for (const value of withHeaders.flatMap(model => Object.values(model.headers ?? {}))) {
			expect(raw.includes(value)).toBe(false);
		}

		const registry = open(fx.dir.join("models.json"));
		for (const model of withHeaders) {
			const live = registry.find("github-copilot", model.id);
			if (live) expect(live.headers).toEqual(model.headers);
		}
	});

	test("cached configured-discovery models regain derived auth headers on registry startup", async () => {
		const { modelsPath, primed } = await primeProbe({ authHeader: true });
		expect(await bearer(primed)).toBe("Bearer test-key");
		expect(await bearer(open(modelsPath))).toBe("Bearer test-key");

		// Caches written before the fix flagged these rows as unrestorable.
		using legacy = new Database(fx.dir.join("config", "models.db"));
		legacy.run("UPDATE model_cache SET unrestorable_header_model_ids = ?", [JSON.stringify(["probe-model"])]);
		const upgraded = open(modelsPath);
		expect(await bearer(upgraded)).toBe("Bearer test-key");
		upgraded.refreshInBackground();
		await upgraded.awaitBackgroundRefresh();
		expect(await bearer(upgraded)).toBe("Bearer test-key");
		expect(await bearer(open(modelsPath))).toBe("Bearer test-key");
	});

	test("cached apiKey discovery models without authHeader load from an explicit cache path on startup", async () => {
		const cacheDbPath = fx.dir.join("data", "models.db");
		fs.mkdirSync(fx.dir.join("data"));
		const { modelsPath } = await primeProbe({}, cacheDbPath);
		expect(await Bun.file(fx.dir.join("config", "models.db")).exists()).toBe(false);

		// The discovery bearer used to be copied into every model's headers, so
		// the cache flagged each row header-omitted and startup dropped them all.
		expect(providerIds(open(modelsPath, offlineFetch, cacheDbPath), "probe")).toEqual(["probe-model"]);
	});
});
