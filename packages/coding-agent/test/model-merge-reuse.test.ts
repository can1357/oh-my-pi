import { afterEach, describe, expect, spyOn, test, vi } from "bun:test";
import { setRuntimeProviderRule } from "@oh-my-pi/pi-catalog/compat/cascade";
import { readModelCache, retainModelCacheConnection, writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { fingerprintStaticModels } from "@oh-my-pi/pi-catalog/model-manager";
import * as catalogModels from "@oh-my-pi/pi-catalog/models";
import { EARLIEST_EFFECTIVE_FROM, NO_RECURRING_TARIFF } from "@oh-my-pi/pi-catalog/pricing";
import type { Api } from "@oh-my-pi/pi-catalog/types";
import { mergeDiscoveredModel } from "@oh-my-pi/pi-coding-agent/config/model-patch";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { testModel, useRegistryFixture } from "./helpers/t-model-3";

const OPENAI_URL = "https://api.openai.com/v1";
const fixtureModel = (id = "merge-fixture") =>
	testModel({ id, provider: "openai", baseUrl: OPENAI_URL, contextWindow: 8192, maxTokens: 1024 });

describe("model merge reuse", () => {
	const fx = useRegistryFixture("model-merge-reuse-");
	afterEach(() => {
		vi.restoreAllMocks();
	});

	test("shares the discovery snapshot when bundled fallbacks contribute no values, until a fallback changes", () => {
		const discovered = { ...fixtureModel(), supportsTools: false };
		const existing = {
			...fixtureModel(),
			baseUrl: "https://stale.example/v1",
			contextWindow: 4096,
			supportsTools: true,
		};

		const merged = mergeDiscoveredModel(discovered, existing);
		expect(merged).toBe(discovered);
		expect(merged).toMatchObject({ baseUrl: OPENAI_URL, contextWindow: 8192, supportsTools: false });

		existing.transport = "pi-native";
		expect(mergeDiscoveredModel(discovered, existing).transport).toBe("pi-native");
	});

	test("shares discovery with an out-of-scope endpoint override but applies matching overrides", () => {
		const discovered = fixtureModel();
		const baseUrl = "https://proxy.example/v1";
		const scoped = (api: Api) => mergeDiscoveredModel(discovered, undefined, { baseUrl, baseUrlApis: [api] });

		expect(scoped("anthropic-messages")).toBe(discovered);
		expect(scoped("openai-completions").baseUrl).toBe(baseUrl);
		expect(discovered.baseUrl).toBe(OPENAI_URL);
	});

	test("normalizes stale resolved compatibility before deciding a discovery merge is unchanged", () => {
		const current = fixtureModel();
		const expected = current.compat.supportsDeveloperRole;
		const stale = { ...current, compat: { ...current.compat, supportsDeveloperRole: !expected } };

		expect(mergeDiscoveredModel(stale, current).compat.supportsDeveloperRole).toBe(expected);
		expect(mergeDiscoveredModel(stale, undefined, {}).compat.supportsDeveloperRole).toBe(expected);
		expect(stale.compat.supportsDeveloperRole).toBe(!expected);
	});

	test("an equivalent merge rechecks effective prices and the current runtime rules", () => {
		const clock = spyOn(Date, "now").mockReturnValue(999);
		const model = fixtureModel();
		model.provider = "merge-fixture-provider";
		model.cost.timeBased = {
			...NO_RECURRING_TARIFF,
			effectiveRates: [
				{ effectiveFrom: EARLIEST_EFFECTIVE_FROM, ...model.cost },
				{ effectiveFrom: 1_000, ...model.cost, input: 7 },
			],
		};
		const before = mergeDiscoveredModel(model, model);
		const supportsDeveloperRole = !before.compat.supportsDeveloperRole;
		setRuntimeProviderRule(model.provider, { "supports-developer-role": supportsDeveloperRole });
		try {
			clock.mockReturnValue(1_000);
			const after = mergeDiscoveredModel(model, model);
			expect([before.cost.input, after.cost.input, model.cost.input]).toEqual([0, 7, 0]);
			expect(after.compat.supportsDeveloperRole).toBe(supportsDeveloperRole);
		} finally {
			setRuntimeProviderRule(model.provider, undefined);
		}
	});

	test("cached replacements inherit missing limits and flags without overwriting explicit false values", () => {
		fx.auth.keys.setRuntime("openai", "fixture-key");
		const flags = { omitMaxOutputTokens: true, supportsTools: true };
		const existing = ["fallback", "explicit"].map(id => ({ ...fixtureModel(id), ...flags }));
		spyOn(catalogModels, "getBundledModels").mockImplementation(provider => (provider === "openai" ? existing : []));
		const cachePath = ":memory:";
		using _cache = retainModelCacheConnection(cachePath);
		const explicit = { contextWindow: 4096, maxTokens: 512, omitMaxOutputTokens: false, supportsTools: false };
		writeModelCache(
			"openai",
			Date.now(),
			[
				{ ...fixtureModel("fallback"), contextWindow: null, maxTokens: null },
				{ ...fixtureModel("explicit"), ...explicit },
			],
			false,
			fingerprintStaticModels(existing, { additive: true }),
			cachePath,
		);
		const cached = readModelCache("openai", 60_000, Date.now, cachePath);
		const registry = new ModelRegistry(fx.auth, fx.dir.join("models.yml"), { cacheDbPath: cachePath });

		const available = registry.getAvailableForProviders(new Set(["openai"]));
		expect(available.map(model => model.id)).toEqual(["fallback", "explicit"]);
		expect(registry.getAll().filter(model => model.provider === "openai")).toEqual(available);
		expect(registry.find("openai", "fallback")).toMatchObject({ contextWindow: 8192, maxTokens: 1024, ...flags });
		expect(registry.find("openai", "explicit")).toMatchObject(explicit);
		expect(registry.find("openai", "explicit")).toBe(cached?.models[1]);
		expect(cached?.models[0]).toMatchObject({ contextWindow: null, maxTokens: null });
	});
});
