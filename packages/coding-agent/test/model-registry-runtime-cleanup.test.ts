import { afterEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import { type AssistantMessageEventStream, clearCustomApis, getCustomApi } from "@oh-my-pi/pi-ai";
import { getOAuthProvider } from "@oh-my-pi/pi-ai/oauth";
import { writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { resolveModelCacheProviderId, resolveOllamaModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import { ModelRegistry, type ProviderConfigInput } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { modelHeader, testModel, useRegistryFixture, writeProviders } from "./helpers/t-model-3";

const sourceId = "ext://runtime-cleanup";
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const runtimeProvider = (overrides: Partial<ProviderConfigInput> = {}): ProviderConfigInput => ({
	baseUrl: "https://runtime.example.com/v1",
	apiKey: "RUNTIME_KEY",
	api: "openai-completions",
	models: [
		{
			id: "runtime-model",
			name: "Runtime Model",
			input: ["text"],
			cost: ZERO_COST,
			contextWindow: 128000,
			maxTokens: 8192,
		},
	],
	...overrides,
});
/** A provider with a custom stream API and an OAuth login, so cleanup must also drop both registrations. */
const customApiProvider = runtimeProvider({
	api: "custom-runtime-cleanup-api",
	streamSimple: () => ({}) as unknown as AssistantMessageEventStream,
	oauth: { name: "Runtime Provider", login: async () => "runtime-token" },
});

describe("ModelRegistry runtime source cleanup", () => {
	const fx = useRegistryFixture("omp-model-registry-cleanup-");
	afterEach(() => {
		vi.restoreAllMocks();
		clearCustomApis();
	});
	const isolatedRegistry = () => new ModelRegistry(fx.auth, undefined, { ignoreLocalModelConfig: true });
	const registered = (registry: ModelRegistry, provider = "runtime-provider") => ({
		model: registry.find(provider, "runtime-model") !== undefined,
		key: registry.authStorage.keys.source(provider) !== undefined,
		api: getCustomApi("custom-runtime-cleanup-api") !== undefined,
		oauth: getOAuthProvider(provider) !== undefined,
	});

	test("clearSourceRegistrations removes runtime overlays, custom APIs and fallback auth for that source", () => {
		const registry = isolatedRegistry();
		registry.registerProvider("runtime-provider", customApiProvider, sourceId);
		expect(registered(registry)).toEqual({ model: true, key: true, api: true, oauth: true });

		registry.clearSourceRegistrations(sourceId);
		expect(registered(registry)).toEqual({ model: false, key: false, api: false, oauth: false });
	});

	test("unregisterProvider removes only the named provider and its login entry", () => {
		const registry = isolatedRegistry();
		registry.registerProvider("runtime-provider", customApiProvider, sourceId);
		registry.registerProvider("peer-provider", runtimeProvider(), sourceId);

		registry.unregisterProvider("runtime-provider");
		expect(registered(registry)).toMatchObject({ model: false, key: false, oauth: false });
		expect(registered(registry, "peer-provider").model).toBe(true);
	});

	test("clearing several sources removes each one's providers and rebuilds the catalog once", () => {
		const registry = isolatedRegistry();
		const sources = ["ext://batch-a", "ext://batch-b", "ext://batch-c"];
		for (const source of sources) registry.registerProvider(source, runtimeProvider(), source);
		registry.registerProvider("kept-provider", runtimeProvider(), "ext://kept");

		const clearConfig = vi.spyOn(registry.authStorage.keys, "clearConfig");
		registry.clearSourceRegistrations(sources);

		// Every catalog rebuild clears the config-sourced keys first.
		expect(clearConfig).toHaveBeenCalledTimes(1);
		for (const source of sources) expect(registered(registry, source).model).toBe(false);
		expect(registered(registry, "kept-provider").model).toBe(true);
	});

	test("clearing a provider that only installed a request handler drops the handler without rebuilding the catalog", () => {
		const registry = isolatedRegistry();
		const handler: ProviderConfigInput = { api: customApiProvider.api, streamSimple: customApiProvider.streamSimple };
		const rows = registry.getAll();
		const clearConfig = vi.spyOn(registry.authStorage.keys, "clearConfig");
		// Two rebind cycles, as two child sessions of one parent make them.
		for (let cycle = 0; cycle < 2; cycle++) {
			registry.registerProvider("anthropic", handler, sourceId);
			expect(registered(registry).api).toBe(true);
			registry.clearSourceRegistrations(sourceId);
			expect(registered(registry).api).toBe(false);
		}
		expect(clearConfig).not.toHaveBeenCalled();
		expect(registry.getAll()).toBe(rows);

		// A second registration that does shape rows brings the full cleanup back.
		registry.registerProvider("anthropic", handler, sourceId);
		registry.registerProvider("anthropic", { baseUrl: "https://gateway.example.com" }, sourceId);
		const baseUrls = () => new Set(registry.getAll().flatMap(m => (m.provider === "anthropic" ? [m.baseUrl] : [])));
		expect(baseUrls()).toEqual(new Set(["https://gateway.example.com"]));
		registry.clearSourceRegistrations(sourceId);
		expect(clearConfig).toHaveBeenCalledTimes(1);
		expect(baseUrls().has("https://gateway.example.com")).toBe(false);
	});

	test("rebinding or unloading override-only extensions preserves credential-scoped cached models", async () => {
		const provider = "opencode-go";
		const apiKey = "opencode-go-test-key";
		const cached = testModel({
			id: "cached-credential-model",
			provider,
			api: "openai-responses",
			baseUrl: "https://opencode.ai/zen/go/v1",
		});
		fx.auth.keys.setRuntime(provider, apiKey);
		const cacheId = resolveModelCacheProviderId(provider, { apiKey });
		writeModelCache(cacheId, Date.now(), [cached], true, "", fx.dir.join("models.db"));
		const registry = new ModelRegistry(fx.auth, fx.dir.join("models.yml"));
		await registry.hydrateCredentialScopedModelCaches();
		const hasCached = () => registry.getAvailable().some(m => m.provider === provider && m.id === cached.id);
		expect(hasCached()).toBe(true);

		// Two rebind cycles of an unrelated provider, then a transport-only override of
		// the built-in provider itself (no models, no fetchDynamicModels manager).
		for (const [name, config] of [
			["runtime-provider", runtimeProvider()],
			["runtime-provider", runtimeProvider()],
			[provider, { baseUrl: "https://gateway.example.com/v1" }],
		] as const) {
			registry.registerProvider(name, config, sourceId);
			registry.clearSourceRegistrations(sourceId);
			expect(hasCached()).toBe(true);
		}
	});

	test("extension rebinding re-reads the model config, discarding discoveries whose overrides changed or were removed", async () => {
		const provider = "configured-ollama";
		const baseUrl = "http://127.0.0.1:11435";
		const modelId = "configured-model";
		const modelsPath = fx.dir.join("models.json");
		const writeConfig = (modelOverrides?: Record<string, unknown>) =>
			writeProviders(modelsPath, {
				[provider]: {
					baseUrl,
					api: "openai-completions",
					auth: "none",
					discovery: { type: "ollama" },
					modelOverrides,
				},
			});
		await writeConfig({ [modelId]: { headers: { "X-Override": "stale" } } });
		const oldMtime = new Date("2020-01-01T00:00:00Z");
		await fs.utimes(modelsPath, oldMtime, oldMtime);
		const discovered = [testModel({ id: modelId, provider, baseUrl })];
		const cacheId = resolveOllamaModelCacheProviderId(provider, baseUrl);
		writeModelCache(cacheId, Date.now(), discovered, true, "", fx.dir.join("models.db"));
		const registry = new ModelRegistry(fx.auth, modelsPath);
		await registry.refresh("offline");
		const header = () => modelHeader(registry, provider, modelId, "X-Override");
		expect(await header()).toBe("stale");

		// Remove the per-model override, keeping the discovery config identical.
		registry.registerProvider("runtime-provider", runtimeProvider(), sourceId);
		await writeConfig();
		registry.clearSourceRegistrations(sourceId);
		expect(await header()).toBeUndefined();

		registry.registerProvider("runtime-provider", runtimeProvider(), sourceId);
		await writeProviders(modelsPath, {});
		registry.clearSourceRegistrations(sourceId);
		expect(registry.find(provider, modelId)).toBeUndefined();
	});
});
