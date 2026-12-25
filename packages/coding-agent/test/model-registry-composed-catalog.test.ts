import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import { writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import { composedCatalogWrites } from "@oh-my-pi/pi-coding-agent/config/composed-catalog";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { ModelsConfigFile } from "@oh-my-pi/pi-coding-agent/config/models-config";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgExtendedContext } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { modelHeader, testModel, useRegistryFixture } from "./helpers/t-model-3";

describe("composed startup catalog", () => {
	const fx = useRegistryFixture("composed-catalog-");
	afterEach(() => {
		vi.restoreAllMocks();
	});
	const config = () => fx.dir.join("models.yml");
	const open = (settings = Settings.isolated()) => new ModelRegistry(fx.auth, config(), { settings });
	const db = () => new Database(fx.dir.join("models-catalog.db"));
	/** Composes the whole catalog and waits until the worker stored it. */
	const compose = async (registry = open()) => {
		const composed = registry.getAll("all");
		await composedCatalogWrites();
		return composed;
	};
	const stamp = () => {
		using conn = db();
		return conn
			.query<{ inputs: string; created_at: number }, []>("SELECT inputs, created_at FROM composed_catalog")
			.get()!;
	};
	const cacheRow = (name: string, at: number) => {
		const model = testModel({ id: "snapshot-probe", name, provider: "zai", contextWindow: 32000, maxTokens: 2048 });
		writeModelCache(
			resolveModelCacheProviderId("zai"),
			at,
			[model],
			true,
			"unrelated-bundle",
			fx.dir.join("models.db"),
		);
	};

	test("a cache hit preserves order, tiers and current headers without persisting credentials", async () => {
		const secret = "snapshot-test-header-never-store-1734";
		await Bun.write(config(), `providers:\n  anthropic:\n    headers:\n      X-Gateway-Token: ${secret}\n`);
		cacheRow("first", Date.now() - 1000);
		const cold = open();
		const expected = await compose(cold);
		const tiers = expected.map(m => cold.contextWindowTiers(m));
		{
			using conn = db();
			const payload = Buffer.from(
				conn.query<{ payload: Uint8Array }, []>("SELECT payload FROM composed_catalog").get()!.payload,
			);
			expect(payload.includes(Buffer.from(secret))).toBe(false);
			expect(payload.includes(Buffer.from(secret, "utf16le"))).toBe(false);
			conn.run("UPDATE composed_catalog SET created_at=1");
		}
		// An unchanged payload refreshed between launches keeps the catalog reusable
		// but reports the new discovery time.
		const refreshed = Date.now();
		cacheRow("first", refreshed);
		const warm = open();
		const actual = warm.getAll("all");
		expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
		expect(actual.map(m => warm.contextWindowTiers(m))).toEqual(tiers);
		expect(stamp().created_at).toBe(1);
		expect(warm.getProviderDiscoveryState("zai")?.fetchedAt).toBe(refreshed);
		const anthropic = actual.find(m => m.provider === "anthropic")!;
		expect(await modelHeader(warm, "anthropic", anthropic.id, "X-Gateway-Token")).toBe(secret);
	});

	test("provider payloads, effective window settings and models.yml content invalidate the old composition", async () => {
		const settings = Settings.isolated();
		const catalog = () => compose(open(settings));
		cacheRow("first", Date.now() - 1000);
		cfgExtendedContext.set(settings, false);
		const windows = await catalog();
		const keys = [stamp().inputs];
		cfgExtendedContext.set(settings, true);
		expect((await catalog()).some((model, i) => model.contextWindow !== windows[i].contextWindow)).toBe(true);
		keys.push(stamp().inputs);
		cacheRow("second", Date.now());
		expect((await catalog()).find(m => m.id === "snapshot-probe")?.name).toBe("second");
		keys.push(stamp().inputs);
		await Bun.write(config(), "providers:\n  anthropic:\n    baseUrl: https://configured.invalid/v1\n");
		expect((await catalog()).find(m => m.provider === "anthropic")?.baseUrl).toBe("https://configured.invalid/v1");
		keys.push(stamp().inputs);
		for (let i = 1; i < keys.length; i++) expect(keys[i]).not.toBe(keys[i - 1]);
	});

	test("a registry that read models.yml before an edit does not replace the catalog composed after it", async () => {
		await Bun.write(config(), "providers:\n  anthropic:\n    baseUrl: https://old.invalid/v1\n");
		// An edit within one timestamp tick of the file system would look like no edit.
		await fs.utimes(config(), 1, 1);
		const before = open();
		await Bun.write(config(), "providers:\n  anthropic:\n    baseUrl: https://new.invalid/v1\n");
		await compose();
		const current = stamp();
		const stale = await compose(before);
		expect(stale.find(m => m.provider === "anthropic")?.baseUrl).toBe("https://old.invalid/v1");
		expect(stamp()).toEqual(current);
	});

	test("a registry built after an edit from the process's earlier parse of models.yml does not replace the catalog", async () => {
		await Bun.write(config(), "providers:\n  anthropic:\n    baseUrl: https://old.invalid/v1\n");
		await fs.utimes(config(), 1, 1);
		// Registries on the default path share one config file and its parse.
		const shared = ModelsConfigFile.relocate(config());
		shared.load();
		await Bun.write(config(), "providers:\n  anthropic:\n    baseUrl: https://new.invalid/v1\n");
		await compose();
		const current = stamp();
		vi.spyOn(ModelsConfigFile, "relocate").mockReturnValue(shared);
		const stale = await compose();
		expect(stale.find(m => m.provider === "anthropic")?.baseUrl).toBe("https://old.invalid/v1");
		expect(stamp()).toEqual(current);
	});

	test("snapshots produced by a foreign app, compiled rule set or bundled catalog are not loaded", async () => {
		await compose();
		const { inputs } = stamp();
		for (const [pattern, other] of [
			[/app-[^:]+/, "app-other"],
			[/rules-[^:]+/, "rules-other"],
			[/bundle-[^/]+/, "bundle-other"],
		] as const) {
			const old = inputs.replace(pattern, other);
			expect(old).not.toBe(inputs);
			{
				using conn = db();
				conn.run("UPDATE composed_catalog SET inputs=?,created_at=1", [old]);
			}
			await compose();
			expect(stamp()).toMatchObject({ inputs });
			expect(stamp().created_at).not.toBe(1);
		}
	});
});
