import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgExtendedContext } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { modelHeader, testModel, useRegistryFixture } from "./helpers/t-model-3";

describe("composed startup catalog", () => {
	const fx = useRegistryFixture("composed-catalog-");
	const config = () => fx.dir.join("models.yml");
	const open = (settings = Settings.isolated()) => new ModelRegistry(fx.auth, config(), { settings });
	const db = () => new Database(fx.dir.join("models.db"));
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
		const expected = cold.getAll("all");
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
		const catalog = () => open(settings).getAll("all");
		cacheRow("first", Date.now() - 1000);
		cfgExtendedContext.set(settings, false);
		const windows = catalog();
		const keys = [stamp().inputs];
		cfgExtendedContext.set(settings, true);
		expect(catalog().some((model, i) => model.contextWindow !== windows[i].contextWindow)).toBe(true);
		keys.push(stamp().inputs);
		cacheRow("second", Date.now());
		expect(catalog().find(m => m.id === "snapshot-probe")?.name).toBe("second");
		keys.push(stamp().inputs);
		await Bun.write(config(), "providers:\n  anthropic:\n    baseUrl: https://configured.invalid/v1\n");
		expect(catalog().find(m => m.provider === "anthropic")?.baseUrl).toBe("https://configured.invalid/v1");
		keys.push(stamp().inputs);
		for (let i = 1; i < keys.length; i++) expect(keys[i]).not.toBe(keys[i - 1]);
	});

	test("a cache hit keeps the cap a narrower window lowered, so a wider window gives it back", () => {
		const narrow = Settings.isolated();
		cfgExtendedContext.set(narrow, false);
		const wide = Settings.isolated();
		cfgExtendedContext.set(wide, true);
		const haiku = (registry: ModelRegistry) =>
			registry.getAll("all").find(m => m.provider === "anthropic" && m.id === "claude-haiku-5-5")!;
		cacheRow("first", Date.now() - 1000);
		const cold = open(narrow);
		const expected = cold.fitContextWindow(haiku(cold), wide).maxTokens;
		{
			using conn = db();
			conn.run("UPDATE composed_catalog SET created_at=1");
		}
		const warm = open(narrow);
		const restored = haiku(warm);
		expect(stamp().created_at).toBe(1);
		// Extended context off lowers Haiku 5.5's 128k cap to its 100k standard window.
		expect(restored.maxTokens).toBeLessThan(expected!);
		expect(warm.fitContextWindow(restored, wide).maxTokens).toBe(expected);
	});

	test("snapshots produced by a foreign app, compiled rule set or bundled catalog are not loaded", () => {
		open().getAll();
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
			open().getAll();
			expect(stamp()).toMatchObject({ inputs });
			expect(stamp().created_at).not.toBe(1);
		}
	});
});
