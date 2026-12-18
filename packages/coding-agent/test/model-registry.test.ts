import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effort, type FetchImpl, type Model, type OpenAICompat, type ThinkingConfig } from "@oh-my-pi/pi-ai";
import { resolveOpenAIRequestSetup } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import { __resetProxyCache } from "@oh-my-pi/pi-ai/utils/proxy";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { resolveMaxContextWindow } from "@oh-my-pi/pi-catalog/compat/context-window";
import { factoryDroidRegistry, resolveFactoryDroidPolicy } from "@oh-my-pi/pi-catalog/compat/factory-droid";
import { toPiNativeModelSpec } from "@oh-my-pi/pi-catalog/discovery/pi-native";
import { getBundledModelReferenceIndex, resolveModelReference } from "@oh-my-pi/pi-catalog/identity";
import { writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { fingerprintStaticModels } from "@oh-my-pi/pi-catalog/model-manager";
import { resolveWireModelId } from "@oh-my-pi/pi-catalog/model-thinking";
import * as catalogModels from "@oh-my-pi/pi-catalog/models";
import { calculateUsageCost, getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { writeThinkingCapability } from "@oh-my-pi/pi-catalog/thinking-capability";
import { type Api, type ModelSpec, modelKind } from "@oh-my-pi/pi-catalog/types";
import { finalizeCustomModel } from "@oh-my-pi/pi-coding-agent/config/custom-models";
import { applyModelPatch, mergeDiscoveredModel } from "@oh-my-pi/pi-coding-agent/config/model-patch";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resolveRoleChain, resolveSessionModelSelector } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { roleCandidatePool } from "@oh-my-pi/pi-coding-agent/config/model-roles";
import * as resolveConfigValue from "@oh-my-pi/pi-coding-agent/config/resolve-config-value";
import { resetSettingsForTest, Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { cfgCompactionModelThresholds, cfgExtendedContext } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";

const PROXY = "https://my-proxy.example.com/v1";
const GATEWAY = "http://localhost:4000";
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const SONNET = "anthropic/claude-sonnet-4.6";
const OPUS = "anthropic/claude-opus-4.6";
const PROFILE_ARN = "arn:aws:bedrock:us-east-2:123456789012:application-inference-profile/company-opus-48";

type Providers = Record<string, unknown>;
type RegistryOptions = { fetch?: FetchImpl; settings?: Settings; cacheDbPath?: string };

/** Clears `keys` from the environment and returns a function restoring their previous values. */
function clearEnv(keys: readonly string[]): () => void {
	const saved = keys.map(key => [key, Bun.env[key]] as const);
	for (const key of keys) delete Bun.env[key];
	return () => {
		for (const [key, value] of saved) {
			if (value === undefined) delete Bun.env[key];
			else Bun.env[key] = value;
		}
	};
}

/** Built catalog row with neutral defaults for the fields a test does not care about. */
function row<TApi extends Api>(
	provider: string,
	id: string,
	api: TApi,
	baseUrl: string,
	extra: Partial<ModelSpec<TApi>> = {},
): Model<TApi> {
	return buildModel<TApi>({
		id,
		name: id,
		provider,
		api,
		baseUrl,
		input: ["text"],
		cost: ZERO_COST,
		contextWindow: 128_000,
		maxTokens: 16_384,
		...extra,
	});
}

/** models.yml provider block; string models are bare ids. */
function customProvider(api: string | undefined, baseUrl: string, ...models: Array<string | Record<string, unknown>>) {
	const ids = models.map(model => (typeof model === "string" ? { id: model } : model));
	return { baseUrl, apiKey: "TEST_KEY", ...(api && { api }), models: ids };
}

/** Provider that lists its models through `type` discovery. */
function discoveryProvider(type: string, baseUrl: string, api = "openai-completions") {
	return { ...customProvider(api, baseUrl), discovery: { type } };
}

/** OpenAI-compatible `/models` listing body. */
function listing(...ids: string[]) {
	return { data: ids.map(id => ({ id })) };
}

/** Fetch mock answering `table[url]` as JSON and 404 otherwise; records every request. */
function routes(table: Record<string, unknown>) {
	const requests: Request[] = [];
	const fetch: FetchImpl = async (input, init) => {
		const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
		requests.push(request);
		const body = table[request.url];
		return body === undefined ? new Response("Not Found", { status: 404 }) : Response.json(body);
	};
	return { fetch, requests, urls: () => requests.map(request => request.url) };
}

function oauth(access: string, extra: { enterpriseUrl?: string; apiEndpoint?: string; region?: string } = {}) {
	return { type: "oauth" as const, access, refresh: access, expires: Date.now() + 60_000, ...extra };
}

function providerModels(registry: ModelRegistry, provider: string) {
	return registry.getAll().filter(model => model.provider === provider);
}

/** Sparse configured compat; every custom-model override flows through the OpenAI compat schema. */
function compatConfig(model: Model | undefined): OpenAICompat | undefined {
	return model?.compatConfig as OpenAICompat | undefined;
}

function resolvedCompat(model: Model | undefined): OpenAICompat | undefined {
	return model?.compat as OpenAICompat | undefined;
}

describe("ModelRegistry", () => {
	let tempDir: string;
	let modelsJsonPath: string;
	let cacheDb: string;
	let authStorage: AuthStorage;
	let restoreEnv: () => void;
	const spies: Array<{ mockRestore: () => void }> = [];

	beforeEach(async () => {
		resetSettingsForTest();
		restoreEnv = clearEnv(["OLLAMA_BASE_URL", "OLLAMA_HOST", "OLLAMA_CONTEXT_LENGTH"]);
		tempDir = path.join(os.tmpdir(), `pi-test-model-registry-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		modelsJsonPath = path.join(tempDir, "models.json");
		cacheDb = path.join(tempDir, "models.db");
		// Fake Copilot tokens must not reach github.com through the background billing probe.
		authStorage = await AuthStorage.create(":memory:", { copilotBillingProbe: false });
	});

	afterEach(() => {
		resetSettingsForTest();
		for (const spy of spies.splice(0)) spy.mockRestore();
		restoreEnv();
		authStorage.close();
		removeSyncWithRetries(tempDir);
	});

	function writeConfig(providers: Providers) {
		fs.writeFileSync(modelsJsonPath, JSON.stringify({ providers }));
	}

	/** Registry over the per-test auth; `providers`, when given, becomes models.json first. */
	function create(providers?: Providers, options?: RegistryOptions): ModelRegistry {
		if (providers) writeConfig(providers);
		return new ModelRegistry(authStorage, modelsJsonPath, options);
	}

	async function createFromYaml(providers: Providers): Promise<ModelRegistry> {
		const modelsPath = path.join(tempDir, "models.yml");
		await Bun.write(modelsPath, Bun.YAML.stringify({ providers }));
		return new ModelRegistry(authStorage, modelsPath);
	}

	/** Checks `provider/id`'s window, then flips extended context before each further expected window. */
	async function expectWindows(
		registry: ModelRegistry,
		testSettings: Settings,
		provider: string,
		id: string,
		windows: number[],
	) {
		for (const [index, window] of windows.entries()) {
			if (index > 0) {
				cfgExtendedContext.set(testSettings, !cfgExtendedContext.get(testSettings));
				await registry.reapplyModelPolicies();
			}
			expect(registry.find(provider, id)?.contextWindow).toBe(window);
		}
	}

	function extendedSettings(enabled: boolean): Settings {
		const testSettings = Settings.isolated();
		cfgExtendedContext.set(testSettings, enabled);
		return testSettings;
	}

	describe("model kind pools", () => {
		const isRunner = (model: Model) => ["local", "web", "typesafe"].includes(model.provider);
		const typesafeJudge = expect.objectContaining({ provider: "typesafe", id: "jev-latest" });

		test("zero-argument pools remain chat-only while find remains kind-agnostic", () => {
			const registry = create();
			for (const pool of [registry.getAll(), registry.getAvailable()]) {
				expect(pool.every(model => modelKind(model) === "chat")).toBe(true);
				expect(pool.some(isRunner)).toBe(false);
			}
			expect(registry.find("local", "falcon-h1-90m")).toMatchObject({ kind: "tiny" });
			expect(registry.find("web", "duckduckgo")).toMatchObject({ kind: "search" });
			expect(registry.find("typesafe", "jev-latest")).toMatchObject({ kind: "judge" });
		});

		test("all and kind pools expose keyless runners and authenticated TypeSafe models", () => {
			let allowTypeSafeAuth = false;
			const source = authStorage.keys.source.bind(authStorage.keys);
			spies.push(
				spyOn(authStorage.keys, "source").mockImplementation((provider, options) =>
					provider === "typesafe" && !allowTypeSafeAuth ? undefined : source(provider, options),
				),
			);
			const registry = create();
			const runners = [
				["local", "falcon-h1-90m", "tiny"],
				["local", "phonon-31m", "tts"],
				["local", "whisper-base", "stt"],
				["web", "duckduckgo", "search"],
			] as const;
			const judge = expect.objectContaining({ provider: "typesafe", id: "jev-latest", kind: "judge" });

			expect(registry.getAll("all")).toEqual(
				expect.arrayContaining([
					...runners.map(([provider, id, kind]) => expect.objectContaining({ provider, id, kind })),
					judge,
				]),
			);
			for (const [provider, id, kind] of runners) {
				expect(registry.getAvailable(kind)).toContainEqual(expect.objectContaining({ provider, id }));
			}
			for (const kind of ["judge", "all"] as const) {
				expect(registry.getAvailable(kind)).not.toContainEqual(expect.objectContaining({ provider: "typesafe" }));
			}

			authStorage.keys.setRuntime("typesafe", "typesafe-test-key");
			allowTypeSafeAuth = true;
			expect(registry.getAvailable("judge")).toContainEqual(typesafeJudge);
			expect(registry.getAvailable("all")).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ provider: "local", id: "falcon-h1-90m" }),
					expect.objectContaining({ provider: "web", id: "duckduckgo" }),
					typesafeJudge,
				]),
			);
		});

		test("keeps image and speech fallback runners across authoritative chat cache and refresh", async () => {
			authStorage.keys.setRuntime("deepinfra", "deepinfra-test-key");
			const image = "deepinfra/black-forest-labs/FLUX-2-pro";
			const speech = "deepinfra/hexgrad/Kokoro-82M";
			const roleSettings = Settings.isolated({
				modelRoles: { image: "deepinfra/missing-image", speech: "deepinfra/missing-speech" },
				"retry.fallbackChains": { image: [image], speech: [speech] },
			});
			const cachedChat = row(
				"deepinfra",
				"cached-chat",
				"openai-completions",
				"https://api.deepinfra.com/v1/openai",
			);
			const fingerprint = fingerprintStaticModels(getBundledModels("deepinfra"), { authoritative: true });
			writeModelCache("deepinfra", Date.now(), [cachedChat], true, fingerprint, cacheDb);
			const registry = create(undefined, { settings: roleSettings, fetch: async () => Response.json({ data: [] }) });
			const runnerRoutes = () =>
				["image", "speech"].flatMap(role =>
					resolveRoleChain(role, roleSettings, roleCandidatePool(role, roleSettings, registry)).map(
						({ model }) => `${model.provider}/${model.id}`,
					),
				);
			const deepinfraIds = () => providerModels(registry, "deepinfra").map(model => model.id);

			expect(runnerRoutes()).toEqual([image, speech]);
			expect(deepinfraIds()).toEqual([cachedChat.id]);
			expect(runnerRoutes()).toEqual([image, speech]);

			await registry.refreshProvider("deepinfra", "online");

			expect(runnerRoutes()).toEqual([image, speech]);
			expect(deepinfraIds()).toEqual([]);
		});

		test("disabled runner providers remain excluded from available kind and all pools", () => {
			authStorage.keys.setRuntime("typesafe", "typesafe-test-key");
			const disabledProviders = ["local", "web", "typesafe"];
			const registry = create(undefined, { settings: Settings.isolated({ disabledProviders }) });
			for (const kind of ["tiny", "tts", "stt", "search", "judge", "all"] as const) {
				expect(registry.getAvailable(kind).some(isRunner)).toBe(false);
			}
		});
	});

	describe("provider overrides without custom models", () => {
		test.each([
			[
				"baseUrl + headers",
				{ baseUrl: PROXY, headers: { "X-Custom-Header": "custom-value" } },
				{ "X-Custom-Header": "custom-value" },
			],
			["headers-only", { headers: { "X-Custom-Header": "custom-only" } }, { "X-Custom-Header": "custom-only" }],
			[
				"authHeader (#929)",
				{ baseUrl: PROXY, apiKey: "issue-929-key", authHeader: true },
				{ Authorization: "Bearer issue-929-key" },
			],
		] as const)(
			"%s override applies to every built-in model of that provider only",
			async (_name, override, expected) => {
				const registry = create({ anthropic: override });
				const models = providerModels(registry, "anthropic");
				expect(models.length).toBeGreaterThan(1);
				for (const model of models) {
					expect(await registry.resolveModelHeaders(model)).toMatchObject(expected);
					if ("baseUrl" in override) expect(model.baseUrl).toBe(override.baseUrl);
				}
				expect(providerModels(registry, "google").some(model => model.baseUrl !== PROXY)).toBe(true);
			},
		);

		test("rerouted bundled OpenAI models recompute inferred computer capability", () => {
			const registry = create({ openai: { baseUrl: PROXY } });
			expect(registry.find("openai", "gpt-5.4")).toMatchObject({ baseUrl: PROXY, supportsComputerUse: false });
		});

		test("provider header lookup excludes unrelated model overrides", async () => {
			const otherId = getBundledModels("xai").find(
				model => model.id !== "grok-4.3" && modelKind(model) === "chat",
			)?.id;
			if (!otherId) throw new Error("Expected another bundled xAI model");
			const registry = create({
				xai: {
					headers: { "X-Provider-Tenant": "search-tenant" },
					modelOverrides: { [otherId]: { headers: { "X-Model-Tenant": "other-model-tenant" } } },
				},
			});
			const model = registry.find("xai", otherId);
			expect(model && (await registry.resolveModelHeaders(model))?.["X-Model-Tenant"]).toBe("other-model-tenant");
			expect({ ...(await registry.getProviderHeaders("xai")) }).toEqual({ "X-Provider-Tenant": "search-tenant" });
		});

		test("apiKey-only override supplies fallback auth for built-in models", async () => {
			const restoreOpenAiKey = clearEnv(["OPENAI_API_KEY"]);
			try {
				const registry = create({ openai: { apiKey: "issue-typed-key" } });
				const [model] = providerModels(registry, "openai");
				if (!model) throw new Error("Expected bundled OpenAI models");
				await expect(registry.getApiKey(model)).resolves.toBe("issue-typed-key");
			} finally {
				restoreOpenAiKey();
			}
		});

		test("zhipu-coding-plan glm-5.2 chat resolves the zhipu credential with model-scoped hints", async () => {
			const registry = create();
			const model = registry.find("zhipu-coding-plan", "glm-5.2");
			if (!model) throw new Error("expected bundled zhipu-coding-plan/glm-5.2 model");
			await authStorage.credentials.set("zhipu-coding-plan", { type: "api_key", key: "zhipu-domestic-key" });
			await authStorage.credentials.set("zai", { type: "api_key", key: "zai-international-key" });
			const get = spyOn(authStorage.keys, "get");
			const getWithCredential = spyOn(authStorage.keys, "getWithCredential");
			spies.push(get, getWithCredential);
			const sessionId = "session-zhipu-auth-path";
			const hints = { baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4", modelId: "glm-5.2" };

			await expect(registry.getApiKey(model, sessionId)).resolves.toBe("zhipu-domestic-key");
			expect(get.mock.calls.at(-1)).toEqual(["zhipu-coding-plan", sessionId, hints]);

			const resolve = registry.resolver(model, sessionId);
			const resolved = await resolve({ lastChance: false, error: undefined, signal: undefined });
			expect(resolved).toMatchObject({ apiKey: "zhipu-domestic-key", credentialId: expect.any(Number) });
			expect(getWithCredential.mock.calls.at(-1)).toEqual(["zhipu-coding-plan", sessionId, hints]);
		});

		test("pi-native providers take their roster from the gateway and keep the bundled one without it (#2555)", async () => {
			// Background discovery once re-fetched openrouter's own catalog and dropped
			// `transport: pi-native`, so `/model` switches 404'd on `${baseUrl}/chat/completions`.
			const [kept, pruned] = getBundledModels("openai-codex").filter(model => modelKind(model) === "chat");
			const gatewayOnly = row(
				"openai-codex",
				"gpt-gateway-only",
				"openai-codex-responses",
				"https://chatgpt.com/backend-api",
				{
					reasoning: true,
					input: ["text", "image"],
					contextWindow: 500_000,
					maxTokens: 128_000,
				},
			);
			const otherProvider = getBundledModels("anthropic")[0];
			const rosterGateway = "http://localhost:4001";
			const { fetch, requests } = routes({
				[`${rosterGateway}/v1/pi/models`]: { models: [kept, gatewayOnly, otherProvider].map(toPiNativeModelSpec) },
			});
			const registry = create(
				{
					openrouter: { baseUrl: GATEWAY, apiKey: "gateway-token", transport: "pi-native" },
					"openai-codex": { baseUrl: rosterGateway, apiKey: "gateway-token", transport: "pi-native" },
				},
				{ fetch },
			);
			const expectOpenRouterOnGateway = () => {
				const models = providerModels(registry, "openrouter");
				expect(models.length).toBeGreaterThan(0);
				for (const model of models) expect(model).toMatchObject({ transport: "pi-native", baseUrl: GATEWAY });
			};

			expectOpenRouterOnGateway();
			await registry.refreshProvider("openrouter", "online");
			await registry.refreshProvider("openai-codex", "online");

			expect(requests.map(request => request.url)).toEqual([
				`${GATEWAY}/v1/pi/models`,
				`${rosterGateway}/v1/pi/models`,
			]);
			expect(requests[1].headers.get("Authorization")).toBe("Bearer gateway-token");
			expectOpenRouterOnGateway();
			expect(registry.find("openai-codex", "gpt-gateway-only")).toMatchObject({
				transport: "pi-native",
				baseUrl: rosterGateway,
				contextWindow: 500_000,
				thinking: { efforts: gatewayOnly.thinking?.efforts },
			});
			expect(registry.find("openai-codex", kept.id)?.transport).toBe("pi-native");
			expect(registry.find("openai-codex", pruned.id)).toBeUndefined();
			expect(registry.find("openai-codex", otherProvider.id)).toBeUndefined();
		});

		test("provider base URL ignores a judge row's own endpoint after discovery (#20581)", async () => {
			// OpenCode Go lists its Jev judge (on the Console System One endpoint) ahead of
			// chat rows; the usage probe must still read the chat base URL.
			authStorage.keys.setRuntime("opencode-go", "go-key");
			const { fetch } = routes({
				"https://opencode.ai/inference/go/v1/models": {
					object: "list",
					data: [{ id: "kimi-k2.7-code", object: "model" }],
				},
			});
			const registry = create(undefined, { fetch });

			await registry.refreshProvider("opencode-go", "online");

			expect(registry.find("opencode-go", "jev-1.13-free")?.baseUrl).toBe("https://opencode.ai/inference/systemone");
			expect(registry.getProviderBaseUrl("opencode-go")).toBe("https://opencode.ai/inference/go/v1");
		});
	});

	describe("provider compat overrides", () => {
		const wsIds = ["default", "explicit-http", "explicit-ws"];
		const wsPrefs = (registry: ModelRegistry, provider: string) =>
			wsIds.map(id => registry.find(provider, id)?.preferWebsockets);

		test("discovered model WebSocket overrides survive refresh and cache restoration", async () => {
			const { fetch } = routes({ "https://discovery.example.com/v1/models": listing(...wsIds) });
			const registry = create(
				{
					"discovery-provider": {
						...discoveryProvider("openai-models-list", "https://discovery.example.com/v1", "openai-responses"),
						authHeader: true,
						modelOverrides: {
							"explicit-http": { preferWebsockets: false },
							"explicit-ws": { preferWebsockets: true },
						},
					},
				},
				{ fetch },
			);
			await registry.refresh("offline");
			await registry.refreshProvider("discovery-provider", "online");
			for (const current of [registry, create(undefined, { fetch })]) {
				expect(current.find("discovery-provider", "default")).toMatchObject({ api: "openai-responses" });
				expect(wsPrefs(current, "discovery-provider")).toEqual([undefined, false, true]);
			}
		});

		test("runtime models preserve explicit WebSocket preferences before and after materialization", () => {
			for (const materialized of [false, true]) {
				const registry = create();
				const base = registry.find("openai", "gpt-5-mini");
				if (!base) throw new Error("Expected bundled Responses model");
				if (materialized) registry.getAll();
				const preferences = [undefined, false, true];
				registry.registerProvider("runtime-ws", {
					api: "openai-responses",
					baseUrl: "https://runtime.example.com/v1",
					apiKey: "test-key",
					models: wsIds.map((id, index) => ({
						...base,
						id,
						contextWindow: 32000,
						maxTokens: 1024,
						preferWebsockets: preferences[index],
					})),
				});
				expect(wsPrefs(registry, "runtime-ws")).toEqual(preferences);
				registry.unregisterProvider("runtime-ws");
				expect(registry.find("runtime-ws", "default")).toBeUndefined();
			}
		});

		test("models.yml model-level WebSocket and stateful-chaining settings beat provider defaults", async () => {
			const registry = await createFromYaml({
				"responses-proxy": {
					...customProvider(
						"openai-responses",
						"https://proxy.example.com/v1",
						"websocket-model",
						{ id: "http-model", preferWebsockets: true, compat: { statefulResponses: false } },
						"default-model",
					),
					compat: { statefulResponses: true },
					modelOverrides: {
						"websocket-model": { preferWebsockets: true },
						"http-model": { preferWebsockets: false },
					},
				},
			});
			expect(registry.find("responses-proxy", "websocket-model")).toMatchObject({
				api: "openai-responses",
				preferWebsockets: true,
				compat: { statefulResponses: true, officialEndpoint: false },
			});
			expect(registry.find("responses-proxy", "http-model")).toMatchObject({
				preferWebsockets: false,
				compat: { statefulResponses: false, officialEndpoint: false },
			});
			expect(registry.find("responses-proxy", "default-model")?.preferWebsockets).toBeUndefined();
		});

		test("provider-level compat applies to built-in models", () => {
			const compat = {
				supportsUsageInStreaming: false,
				supportsStrictMode: false,
				supportsMultipleSystemMessages: false,
				disableReasoningOnToolChoice: true,
				allowsSyntheticReasoningContentForToolCalls: false,
			};
			const models = providerModels(create({ openrouter: { compat } }), "openrouter");
			expect(models.length).toBeGreaterThan(0);
			for (const model of models) expect(compatConfig(model)).toMatchObject(compat);
		});

		test("custom models inherit provider-level compat unless model-level compat overrides it", () => {
			const providerCompat = {
				supportsUsageInStreaming: false,
				maxTokensField: "max_tokens",
				cacheControlFormat: "anthropic",
			};
			const modelCompat = { supportsUsageInStreaming: true, maxTokensField: "max_completion_tokens" };
			const registry = create({
				demo: {
					...customProvider("openai-completions", "https://example.com/v1", "inherits", {
						id: "overrides",
						compat: modelCompat,
					}),
					compat: providerCompat,
				},
			});
			expect(compatConfig(registry.find("demo", "inherits"))).toMatchObject(providerCompat);
			expect(compatConfig(registry.find("demo", "overrides"))).toMatchObject(modelCompat);
		});

		test("provider-level Anthropic compat survives dynamic discovery refresh", async () => {
			const { fetch } = routes({
				"https://proxy.example/v1/models": { data: [{ id: "claude-sonnet-5", display_name: "Claude Sonnet 5" }] },
			});
			const anthropic = {
				baseUrl: "https://proxy.example/v1",
				apiKey: "TEST_KEY",
				compat: { replayUnsignedThinking: false },
			};
			const registry = create({ anthropic }, { fetch });
			const replayUnsignedThinking = () => {
				const compat = registry.find("anthropic", "claude-sonnet-5")?.compat;
				return compat && "replayUnsignedThinking" in compat ? compat.replayUnsignedThinking : undefined;
			};
			expect(replayUnsignedThinking()).toBe(false);

			await registry.refreshProvider("anthropic", "online");

			expect(replayUnsignedThinking()).toBe(false);
		});

		test("catalog metrics enrich models discovered through a custom provider", async () => {
			// Metrics only fill unscored models, so the id must be absent from the
			// bundled catalog — otherwise a regen that scores it silently wins here.
			const sol = { id: "gpt-5.7-sol", name: "GPT-5.7 Sol", tool_call: true, int: 60.9, tps: 70.4 };
			const { fetch } = routes({
				"https://catalog.stencil.so/models.json.zstd": {
					openai: { id: "openai", name: "OpenAI", models: { [sol.id]: sol } },
				},
				"https://proxy.example/v1/models": listing(sol.id),
			});
			const cliproxy = discoveryProvider("openai-models-list", "https://proxy.example/v1", "openai-responses");
			const registry = create({ cliproxy }, { fetch });

			await registry.refresh("online");

			expect(registry.find("cliproxy", sol.id)).toMatchObject({ int: 60.9, tps: 70.4 });
		});

		test("custom Codex Responses providers keep compat and merge remote compaction config", () => {
			const base = "http://127.0.0.1:8080/v1";
			const providerCompaction = {
				enabled: true,
				api: "openai-responses",
				endpoint: `${base}/responses/provider-compact`,
				v2StreamingEnabled: true,
				streamingEndpoint: `${base}/responses`,
				model: "provider-compact",
			};
			const modelCompaction = {
				endpoint: `${base}/responses/model-compact`,
				v2Endpoint: `${base}/responses/model-stream`,
				model: "gpt-5.5-compact",
			};
			const model = { id: "gpt-5.5", compactionModel: "cc-switch/gpt-5.4", remoteCompaction: modelCompaction };
			const registry = create({
				"cc-switch": {
					...customProvider("openai-codex-responses", base, model),
					compat: { supportsImageDetailOriginal: false },
					remoteCompaction: providerCompaction,
				},
			});
			const resolved = registry.find("cc-switch", "gpt-5.5");
			expect(compatConfig(resolved)?.supportsImageDetailOriginal).toBe(false);
			expect(resolved?.compactionModel).toBe("cc-switch/gpt-5.4");
			// Model-level fields win; the rest come from the provider block.
			expect(resolved?.remoteCompaction).toEqual({ ...providerCompaction, ...modelCompaction });
		});

		test("custom Responses providers can disable configuration_update and declare prompt-cache breakpoints", () => {
			const compat = { supportsConfigurationUpdate: false, supportsPromptCacheBreakpoints: true };
			const registry = create({
				"astra-proxy": {
					...customProvider("openai-responses", "https://proxy.example.com/v1", {
						id: "gpt-6-astra",
						reasoning: true,
					}),
					compat,
				},
			});
			const model = registry.find("astra-proxy", "gpt-6-astra");
			// The sparse override survives validation and beats the gpt-6-astra class
			// rule on the resolved view the driver reads.
			expect(compatConfig(model)).toMatchObject(compat);
			expect(resolvedCompat(model)?.supportsConfigurationUpdate).toBe(false);
		});
	});

	describe("mixed provider routes", () => {
		const ZAI_ANTHROPIC = "https://api.z.ai/api/anthropic";
		const ZAI_CODING = "https://api.z.ai/api/coding/paas/v4";

		test("keeps a discovered model route when the provider override uses another API", () => {
			const model = row("zai", "glm-5.3-flash", "openai-completions", ZAI_CODING);
			const merged = mergeDiscoveredModel(model, model, {
				baseUrlApis: ["anthropic-messages"],
				baseUrl: ZAI_ANTHROPIC,
			});
			expect(merged).toMatchObject({ api: "openai-completions", baseUrl: ZAI_CODING });
		});

		const direct = "https://direct.example.com";
		test.each<[string, Providers, Record<string, string>, string]>([
			[
				"one custom API scopes the provider baseUrl to that API",
				{ models: [{ id: "glm-5.3", api: "anthropic-messages" }] },
				{ "glm-5.3": ZAI_ANTHROPIC },
				ZAI_CODING,
			],
			[
				"several custom APIs share the provider baseUrl",
				{
					models: [
						{ id: "glm-anthropic", api: "anthropic-messages" },
						{ id: "glm-openai", api: "openai-completions" },
					],
				},
				{ "glm-anthropic": ZAI_ANTHROPIC, "glm-openai": ZAI_ANTHROPIC },
				ZAI_ANTHROPIC,
			],
			[
				"a custom model baseUrl keeps its own host and does not scope the provider",
				{ models: [{ id: "glm-direct", api: "anthropic-messages", baseUrl: direct }] },
				{ "glm-direct": direct },
				ZAI_ANTHROPIC,
			],
			[
				"an override-only provider api keeps bundled models on their catalog route",
				{ api: "anthropic-messages" },
				{},
				ZAI_CODING,
			],
		])("%s", (_name, config, customBaseUrls, flashUrl) => {
			const registry = create({ zai: { baseUrl: ZAI_ANTHROPIC, apiKey: "TEST_KEY", ...config } });
			expect(registry.find("zai", "glm-5.3-flash")).toMatchObject({ api: "openai-completions", baseUrl: flashUrl });
			for (const id in customBaseUrls) expect(registry.find("zai", id)?.baseUrl).toBe(customBaseUrls[id]);
		});

		test("unscoped OpenRouter relay override keeps Decisions judges on the relay /api/alpha root", () => {
			const relay = "http://127.0.0.1:7700/agents/openrouter/api";
			const registry = create({ openrouter: { baseUrl: `${relay}/v1`, auth: "none" } });
			expect(registry.find("openrouter", "~typesafe/jev-latest")).toMatchObject({
				api: "openrouter-decisions",
				baseUrl: `${relay}/alpha`,
			});
			expect(registry.find("openrouter", "openai/gpt-5.5")).toMatchObject({
				api: "openrouter",
				baseUrl: `${relay}/v1`,
			});
		});

		test("refresh keeps pi-native gateway baseUrl across APIs", async () => {
			const zai = customProvider("anthropic-messages", GATEWAY, { id: "glm-anthropic", api: "anthropic-messages" });
			const registry = create({ zai: { ...zai, transport: "pi-native" } });
			await registry.refreshProvider("zai", "offline");

			expect(registry.find("zai", "glm-5.3-flash")).toMatchObject({
				api: "openai-completions",
				baseUrl: GATEWAY,
				transport: "pi-native",
			});
			expect(registry.find("zai", "glm-anthropic")).toMatchObject({ api: "anthropic-messages", baseUrl: GATEWAY });
		});
	});

	describe("custom models merge behavior", () => {
		describe("provider transport on custom models", () => {
			const id = "transport-fixture";
			const customModel = { id, api: "openai-completions", headers: { "X-Route": "model" } };
			const usage = {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { ...ZERO_COST, total: 0 },
			};
			const message = {
				role: "assistant",
				api: "openai-completions",
				provider: "openai",
				model: id,
				usage,
				timestamp: 0,
			};
			const nativeEvents = [
				{
					type: "done",
					reason: "stop",
					message: { ...message, content: [{ type: "text", text: "OK" }], stopReason: "stop" },
				},
			];
			const completionEvents = [
				{ id: "chatcmpl-transport-fixture", choices: [{ index: 0, delta: { role: "assistant", content: "OK" } }] },
				{
					id: "chatcmpl-transport-fixture",
					choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
					usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
				},
			];
			const gatewayStream = "https://gateway.example/v1/pi/stream";
			const modelBase = "https://model.example/v1";

			test.each([
				["a new custom model on lazy find", "pi-native", undefined, false, gatewayStream],
				["a same-ID replacement with its own model baseUrl", "pi-native", modelBase, true, gatewayStream],
				["a custom model without provider transport", undefined, modelBase, false, `${modelBase}/chat/completions`],
			] as const)(
				"%s streams through the expected route",
				async (_name, transport, modelBaseUrl, replacesBundled, url) => {
					if (replacesBundled) {
						const bundledModel = row("openai", id, "openai-completions", "https://bundled.example/v1", {
							headers: customModel.headers,
						});
						const getBundledModels = catalogModels.getBundledModels;
						spies.push(
							spyOn(catalogModels, "getBundledModels").mockImplementation(provider =>
								provider === "openai" ? [bundledModel] : getBundledModels(provider),
							),
						);
					}
					const registry = await createFromYaml({
						openai: {
							...customProvider("openai-completions", "https://gateway.example", {
								...customModel,
								...(modelBaseUrl && { baseUrl: modelBaseUrl }),
							}),
							apiKey: "gateway-bearer",
							headers: { "X-Route": "provider" },
							...(transport && { transport }),
						},
					});
					// A fresh full snapshot must not reuse a model already composed by find().
					const model = replacesBundled
						? providerModels(registry, "openai").find(model => model.id === id)
						: registry.find("openai", id);
					if (!model) throw new Error("custom transport fixture was not loaded");
					let request: Request | undefined;
					const fetch: FetchImpl = async (input, init) => {
						request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
						const events = transport ? nativeEvents : completionEvents;
						const payload = `${events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`;
						return new Response(payload, { headers: { "Content-Type": "text/event-stream" } });
					};
					const context = { messages: [{ role: "user" as const, content: "Reply OK.", timestamp: 0 }] };
					const result = await streamSimple(model, context, {
						apiKey: await registry.getApiKey(model),
						fetch,
					}).result();
					if (!request) throw new Error("custom transport fixture did not make a request");

					expect(result.content).toEqual(expect.arrayContaining([{ type: "text", text: "OK" }]));
					expect(result.stopReason).toBe("stop");
					expect(request.url).toBe(url);
					expect(request.headers.get("X-Route")).toBe("model");
					const body = (await request.json()) as Record<string, unknown>;
					if (transport) {
						expect(request.method).toBe("POST");
						expect(body).toMatchObject({ modelId: `openai/${id}`, stream: true });
						expect(request.headers.get("Authorization")).toBe("Bearer gateway-bearer");
					} else {
						expect(body.model).toBe(id);
						expect(body.modelId).toBeUndefined();
					}
				},
			);
		});

		test("same-name custom provider merges its models into the built-ins and reroutes them all", () => {
			const registry = create({ anthropic: customProvider("anthropic-messages", PROXY, "claude-custom") });
			const anthropic = providerModels(registry, "anthropic");
			expect(anthropic.length).toBeGreaterThan(1);
			expect(anthropic.map(model => model.id)).toContain("claude-custom");
			expect(anthropic.every(model => model.baseUrl === PROXY)).toBe(true);
			expect(providerModels(registry, "google").some(model => model.baseUrl !== PROXY)).toBe(true);
			expect(providerModels(registry, "openai").length).toBeGreaterThan(0);
		});

		test("same-id custom definitions replace bundled rows without leaking bundled headers or compat", async () => {
			const proxy = "https://proxy.example.com/v1";
			const registry = create({
				openrouter: customProvider("openai-completions", PROXY, SONNET),
				openai: customProvider("openai-responses", PROXY, "gpt-5.4"),
				"github-copilot": {
					...customProvider("openai-completions", proxy, "gpt-4o"),
					headers: { "X-Proxy": "proxy" },
				},
				"minimax-code": {
					...customProvider("openai-completions", proxy, "MiniMax-M2.5"),
					compat: { extraBody: { source: "proxy" } },
				},
			});
			const sonnets = providerModels(registry, "openrouter").filter(model => model.id === SONNET);
			expect(sonnets.map(model => model.baseUrl)).toEqual([PROXY]);
			// An omitted contextWindow keeps gpt-5.4's hardcoded window.
			expect(registry.find("openai", "gpt-5.4")).toMatchObject({ contextWindow: 1_000_000, baseUrl: PROXY });
			const copilot = registry.find("github-copilot", "gpt-4o");
			expect(copilot && (await registry.resolveModelHeaders(copilot))).toEqual({ "X-Proxy": "proxy" });
			const compat = compatConfig(registry.find("minimax-code", "MiniMax-M2.5"));
			expect(compat?.extraBody).toEqual({ source: "proxy" });
			expect(compat?.thinkingFormat).toBeUndefined();
			expect(compat?.reasoningContentField).toBeUndefined();
		});

		test("refresh() reloads baseUrl overrides, custom models, model overrides and their removal", async () => {
			const proxyUrl = (name: string) => `https://${name}-proxy.example.com/v1`;
			const registry = create({
				anthropic: customProvider("anthropic-messages", proxyUrl("first"), "claude-custom"),
				openrouter: { modelOverrides: { [SONNET]: { name: "First Name" } } },
			});
			const expectAnthropic = (baseUrl: string | undefined, customIds: string[]) => {
				const models = providerModels(registry, "anthropic");
				const ids = models.map(model => model.id);
				expect(ids.filter(id => id.startsWith("claude-custom"))).toEqual(customIds);
				// Built-in Claude models stay throughout.
				expect(models.length).toBeGreaterThan(customIds.length + 1);
				const proxied = models.filter(model => model.baseUrl.includes("proxy.example.com"));
				expect(proxied.map(model => model.baseUrl)).toEqual(baseUrl ? models.map(() => baseUrl) : []);
			};
			const sonnetName = () => registry.find("openrouter", SONNET)?.name;
			const reload = async (providers: Providers) => {
				writeConfig(providers);
				await registry.refresh("offline");
			};

			expectAnthropic(proxyUrl("first"), ["claude-custom"]);
			expect(sonnetName()).toBe("First Name");

			await reload({
				anthropic: { baseUrl: proxyUrl("second") },
				openrouter: { modelOverrides: { [SONNET]: { name: "Second Name" } } },
			});
			expectAnthropic(proxyUrl("second"), []);
			expect(sonnetName()).toBe("Second Name");

			await reload({ anthropic: customProvider("anthropic-messages", proxyUrl("third"), "claude-custom-2") });
			expectAnthropic(proxyUrl("third"), ["claude-custom-2"]);

			await reload({});
			expectAnthropic(undefined, []);
			expect(sonnetName()).not.toBe("Second Name");
		});

		test("discovery refresh keeps custom replacements and overrides; new ids inherit only provider fields", async () => {
			const special = "https://special.example.com/v1";
			const { fetch } = routes({ "https://provider.example.com/v1/models": listing("gpt-5.4", "gpt-5.5") });
			const replacement = {
				id: "gpt-5.4",
				name: "Proxy GPT-5.4",
				contextWindow: 256000,
				baseUrl: special,
				headers: { "X-Model": "special" },
				compat: { extraBody: { source: "proxy" } },
			};
			const openai = {
				...customProvider("openai-responses", "https://provider.example.com/v1", replacement),
				headers: { "X-Provider": "provider" },
				modelOverrides: {
					"gpt-5.4": { contextWindow: 512000, preferWebsockets: true },
					"gpt-5.5": { preferWebsockets: false },
				},
			};
			const registry = create({ openai }, { fetch });
			const expectReplacement = () => {
				const model = registry.find("openai", "gpt-5.4");
				expect(model).toMatchObject({
					name: "Proxy GPT-5.4",
					contextWindow: 512000,
					preferWebsockets: true,
					baseUrl: special,
				});
				expect(compatConfig(model)?.extraBody).toEqual({ source: "proxy" });
			};

			expectReplacement();
			await registry.refreshProvider("openai", "online");
			expectReplacement();

			const discovered = registry.find("openai", "gpt-5.5");
			expect(discovered).toMatchObject({ baseUrl: "https://provider.example.com/v1", preferWebsockets: false });
			const headers = discovered ? await registry.resolveModelHeaders(discovered) : undefined;
			expect(headers?.["X-Provider"]).toBe("provider");
			expect(headers?.["X-Model"]).toBeUndefined();
		});

		test("discoverable custom-only gpt-5.4 survives refresh", async () => {
			const { fetch } = routes({ "http://127.0.0.1:8080/models": listing("gpt-5.4") });
			const local = customProvider("openai-responses", "http://127.0.0.1:8080", "gpt-5.4");
			const registry = create({ "custom-local": { ...local, discovery: { type: "llama.cpp" } } }, { fetch });
			expect(registry.find("custom-local", "gpt-5.4")?.contextWindow).toBe(1_000_000);

			await registry.refreshProvider("custom-local", "online");

			// llama.cpp discovery probes the bare root (`/models`, `/props`); chat
			// traffic must go to the OpenAI-compatible `/v1` prefix.
			expect(registry.find("custom-local", "gpt-5.4")).toMatchObject({
				contextWindow: 1_000_000,
				baseUrl: "http://127.0.0.1:8080/v1",
			});
		});

		const headerScenarios = [
			["provider", { "X-Shared": "provider" }],
			["modelOverride", { "X-Shared": "model", "X-Model": "model" }],
			["runtimeProvider", { "X-Shared": "runtime", "X-Runtime": "runtime" }],
		] as const;
		test.each(
			headerScenarios.flatMap(([scenario, expected]) =>
				[true, false].map(eager => [scenario, eager, expected] as const),
			),
		)(
			"refreshes keep discovered %s headers one resolver deep (materialized=%p)",
			async (scenario, materialized, expected) => {
				const { fetch } = routes({ "https://proxy.example/v1/models": listing("gpt-5") });
				const proxy = {
					...discoveryProvider("openai-models-list", "https://proxy.example/v1"),
					headers: { "X-Shared": "provider", "X-Provider": "provider" },
					...(scenario === "modelOverride" && { modelOverrides: { "gpt-5": { headers: expected } } }),
				};
				const registry = create({ proxy }, { fetch });
				if (materialized) registry.getAll();
				if (scenario === "runtimeProvider") registry.registerProvider("proxy", { headers: expected });
				// Every nested resolver layer re-resolves its sources, each behind one
				// abort listener; the count is the resolver's depth.
				const resolveCountingListeners = async () => {
					const controller = new AbortController();
					const addEventListener = spyOn(controller.signal, "addEventListener");
					const headers = await registry.find("proxy", "gpt-5")?.resolveHeaders?.(controller.signal);
					return { headers, listeners: addEventListener.mock.calls.length };
				};

				await registry.refreshProvider("proxy", "online");
				const first = await resolveCountingListeners();
				for (let refresh = 0; refresh < 5; refresh++) await registry.refreshProvider("proxy", "online");
				const sixth = await resolveCountingListeners();

				expect(first.headers).toMatchObject({ ...expected, "X-Provider": "provider" });
				expect(sixth.headers).toEqual(first.headers);
				expect(sixth.listeners).toBe(first.listeners);
			},
		);

		test("refresh() keeps the last-good custom layer when models.json becomes malformed", async () => {
			writeConfig({
				prov: customProvider("anthropic-messages", "https://example.com/v1", "m1"),
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const model = registry.find("prov", "m1");
			expect(model).toBeDefined();
			expect(registry.hasConfiguredAuth(model!)).toBe(true);

			// A malformed edit must surface the error but preserve the live catalog
			// and its config-sourced API key instead of dropping them until repair.
			await Bun.write(modelsJsonPath, "{ definitely not valid json or yaml[");
			await registry.refresh("offline");

			expect(registry.getError()).toBeDefined();
			expect(registry.find("prov", "m1")).toBeDefined();
			expect(registry.hasConfiguredAuth(registry.find("prov", "m1")!)).toBe(true);
		});

		test("refresh() keeps the last-good overrides when models.json becomes malformed", async () => {
			writeConfig({
				openrouter: {
					baseUrl: "https://last-good-gateway.example.com/v1",
					modelOverrides: {
						"anthropic/claude-sonnet-4.6": { name: "Last-Good Sonnet" },
					},
				},
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			const before = registry.find("openrouter", "anthropic/claude-sonnet-4.6");
			expect(before?.baseUrl).toBe("https://last-good-gateway.example.com/v1");
			expect(before?.name).toBe("Last-Good Sonnet");

			// A malformed edit must restore the provider- and model-level overrides
			// snapshotted before the reload cleared them — not the emptied maps the
			// late lastGood reference snapshot would capture.
			await Bun.write(modelsJsonPath, "{ definitely not valid json or yaml[");
			await registry.refresh("offline");

			expect(registry.getError()).toBeDefined();
			const after = registry.find("openrouter", "anthropic/claude-sonnet-4.6");
			expect(after?.baseUrl).toBe("https://last-good-gateway.example.com/v1");
			expect(after?.name).toBe("Last-Good Sonnet");
		});

		test("refresh() keeps header command invalidation working when models.json becomes malformed", async () => {
			writeConfig({
				"cmd-prov": {
					baseUrl: "https://cmd.example.com/v1",
					api: "openai-completions",
					apiKey: "!echo key-1",
					headers: { "X-Cmd": "!echo hdr-1" },
					models: [
						{
							id: "m1",
							name: "m1",
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 128_000,
							maxTokens: 4_096,
						},
					],
				},
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await Bun.write(modelsJsonPath, "{ definitely not valid json or yaml[");
			await registry.refresh("offline");
			expect(registry.getError()).toBeDefined();

			// A 401 force-refresh must still drop the cached header credential of the
			// restored last-good provider; otherwise retries keep sending the stale
			// header until the file is repaired.
			const invalidate = spyOn(resolveConfigValue, "invalidateCommandConfig");
			await registry.getApiKeyWithCredentialForProvider("cmd-prov", undefined, { forceRefresh: true });
			expect(invalidate).toHaveBeenCalledWith("!echo hdr-1");
			invalidate.mockRestore();
		});

		test("refresh() keeps the last-good discoverable provider and its discovered models when models.json becomes malformed", async () => {
			writeConfig({
				"custom-local": {
					auth: "none",
					baseUrl: "http://127.0.0.1:8080",
					api: "openai-responses",
					discovery: { type: "llama.cpp" },
				},
			});
			const { fetch } = routes({ "http://127.0.0.1:8080/models": listing("gpt-5.4") });
			const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch });
			// Materialize discovery results (and their models.db cache rows) while
			// the config is still valid.
			await registry.refreshProvider("custom-local", "online");
			expect(registry.find("custom-local", "gpt-5.4")).toBeDefined();

			// A malformed edit must restore the discoverable providers snapshotted
			// before the reload cleared them — not the empty list the late
			// #loadModels snapshot would capture — so the discovery-backed
			// provider and its discovered models stay available until repair.
			await Bun.write(modelsJsonPath, "{ definitely not valid json or yaml[");
			await registry.refresh("offline");

			expect(registry.getError()).toBeDefined();
			expect(registry.find("custom-local", "gpt-5.4")).toBeDefined();
			expect(registry.hasProvider("custom-local")).toBe(true);
		});

		test("malformed edit does not shadow a restored explicit discovery provider with its implicit twin", async () => {
			writeConfig({
				ollama: {
					auth: "none",
					baseUrl: "http://127.0.0.1:9999/v1",
					api: "openai-responses",
					discovery: { type: "proxy" },
				},
			});
			const { fetch } = routes({ "http://127.0.0.1:9999/v1/models": listing("shadow-probe") });
			const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch });
			await registry.refreshProvider("ollama", "online");
			expect(registry.find("ollama", "shadow-probe")).toBeDefined();

			// The restored explicit ollama entry must win over the implicit one:
			// no second implicit entry may be appended, or it would clobber the
			// restored provider's discovery state (and point discovery at the
			// default endpoint) until the file is repaired.
			await Bun.write(modelsJsonPath, "{ definitely not valid json or yaml[");
			await registry.refresh("offline");

			expect(registry.getError()).toBeDefined();
			expect(registry.find("ollama", "shadow-probe")).toBeDefined();
			const state = registry.getProviderDiscoveryState("ollama");
			expect(state?.status).toBe("cached");
			expect(state?.models).toContain("shadow-probe");
		});

		test("malformed edit preserves fallback status of runtime OAuth provider keys", async () => {
			writeConfig({});
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			registry.registerProvider("ext-oauth", {
				baseUrl: "https://ext-oauth.invalid/v1",
				api: "openai-completions",
				apiKey: "UNSET_EXT_OAUTH_KEY",
				oauth: {
					name: "Ext OAuth",
					login: async () => ({ refresh: "r", access: "oauth-token", expires: Date.now() + 60_000 }),
					refreshToken: async c => c,
					getApiKey: c => c.access,
				},
				models: [
					{
						id: "m1",
						name: "m1",
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 128_000,
						maxTokens: 4_096,
					},
				],
			});
			await authStorage.credentials.set("ext-oauth", [
				{ type: "oauth", refresh: "r", access: "oauth-token", expires: Date.now() + 60_000 },
			]);
			expect(await registry.getApiKeyForProvider("ext-oauth")).toBe("oauth-token");

			await Bun.write(modelsJsonPath, "{ definitely not valid json or yaml[");
			await registry.refresh("offline");

			expect(registry.getError()).toBeDefined();
			expect(await registry.getApiKeyForProvider("ext-oauth")).toBe("oauth-token");
		});

		test("malformed edit keeps a static-only llama.cpp provider from gaining an implicit discovery twin", async () => {
			writeConfig({
				"llama.cpp": {
					auth: "none",
					baseUrl: "http://127.0.0.1:9998/v1",
					api: "openai-completions",
					models: [{ id: "static-only-model" }],
				},
			});
			const requested: string[] = [];
			const registry = new ModelRegistry(authStorage, modelsJsonPath, {
				fetch: async input => {
					requested.push(String(input));
					return new Response(JSON.stringify({ data: [{ id: "implicit-leaked" }] }), { status: 200 });
				},
			});
			expect(registry.find("llama.cpp", "static-only-model")).toBeDefined();

			await Bun.write(modelsJsonPath, "{ definitely not valid json or yaml[");
			await registry.refresh("offline");
			await registry.refreshProvider("llama.cpp", "online");

			expect(registry.getError()).toBeDefined();
			expect(registry.find("llama.cpp", "static-only-model")).toBeDefined();
			expect(registry.find("llama.cpp", "implicit-leaked")).toBeUndefined();
			expect(requested).toEqual([]);
		});
	});

	describe("thinking metadata", () => {
		test.each([false, true])(
			"loads learned capabilities from the registry's scoped database (override=%s)",
			override => {
				const ladder = {
					id: "authored-ladder",
					reasoning: true,
					thinking: { mode: "effort", efforts: [Effort.Low, Effort.High] },
				};
				const ids = ["unknown-local", "authored-plain", "authored-ladder", "gpt-5"];
				writeConfig({
					"custom-thinking": customProvider(
						"openai-completions",
						"https://custom.example/v1",
						"unknown-local",
						{ id: "authored-plain", reasoning: false },
						ladder,
						"gpt-5",
					),
				});
				const dbPath = override ? path.join(tempDir, "capabilities.db") : cacheDb;
				const options = override ? { cacheDbPath: dbPath } : undefined;
				const initial = create(undefined, options);
				expect(initial.find("custom-thinking", "unknown-local")?.thinking?.unverified).toBe(true);
				const attempts = [{ format: "openai" as const, effort: Effort.Medium, accepted: true, observed: false }];
				for (const id of ids) {
					const model = initial.find("custom-thinking", id);
					if (!model) throw new Error(`Expected custom-thinking/${id}`);
					const enable = {
						checkedAt: Date.now(),
						format: "openai" as const,
						efforts: [Effort.Medium],
						observed: false,
						attempts,
					};
					writeThinkingCapability(model, { enable }, dbPath);
				}

				const restored = create(undefined, options);
				const learned = restored.find("custom-thinking", "unknown-local");
				expect(learned?.reasoning).toBe(true);
				expect(learned?.thinking?.unverified).not.toBe(true);
				expect(learned?.thinking?.efforts).toEqual([Effort.Medium]);
				const plain = restored.find("custom-thinking", "authored-plain");
				expect(plain?.reasoning).toBe(false);
				expect(plain?.thinking).toBeUndefined();
				// Known ladders on this unknown host keep their tiers, narrowed to the ones the host accepted.
				expect(restored.find("custom-thinking", "authored-ladder")?.thinking?.efforts).toEqual(
					ladder.thinking.efforts,
				);
				const gpt5 = initial.find("custom-thinking", "gpt-5")?.thinking;
				if (!gpt5) throw new Error("Expected the catalog gpt-5 ladder");
				expect(restored.find("custom-thinking", "gpt-5")?.thinking).toEqual({ ...gpt5, efforts: [Effort.Medium] });
			},
		);

		test("probes thinking controls only for untyped custom hosts and projects a learned off switch", () => {
			const deepseek = "deepseek-ai/DeepSeek-V4.1-Flash";
			writeConfig({
				"hosted-deepseek": customProvider("openai-completions", "https://hosted-app.example/v1", deepseek),
				"hosted-typed": {
					...customProvider("openai-completions", "https://hosted-app.example/v1", deepseek),
					type: "sglang",
				},
				"hosted-configured": customProvider("openai-completions", "https://hosted-app.example/v1", {
					id: deepseek,
					compat: { reasoningDisableMode: "none-effort" },
				}),
			});
			const initial = create();
			const unknown = initial.find("hosted-deepseek", deepseek);
			if (!unknown) throw new Error(`Expected hosted-deepseek/${deepseek}`);
			expect(unknown.thinking).toMatchObject({
				efforts: [Effort.Low, Effort.High, Effort.Max],
				dialectUnverified: true,
			});
			expect(resolvedCompat(unknown)?.reasoningDisableMode).toBe("lowest-effort");
			expect(initial.find("hosted-typed", deepseek)?.thinking?.dialectUnverified).toBeUndefined();
			expect(initial.find("hosted-configured", deepseek)?.thinking?.dialectUnverified).toBeUndefined();

			writeThinkingCapability(
				unknown,
				{
					disable: {
						checkedAt: Date.now(),
						mode: "chat-template-thinking-false",
						attempts: [{ mode: "chat-template-thinking-false", accepted: true, observed: false }],
					},
				},
				cacheDb,
			);
			const learned = create().find("hosted-deepseek", deepseek);
			expect(resolvedCompat(learned)?.reasoningDisableMode).toBe("chat-template-thinking-false");
			expect(learned?.thinking).toEqual(unknown.thinking);
		});

		test("thinking overrides keep persistent's Codex mapping but cannot enable it on another transport", () => {
			const thinking = { mode: "effort", efforts: [Effort.Low, Effort.Persistent] };
			const registry = create({
				"openai-codex": { modelOverrides: { "gpt-6.3-astra": { thinking } } },
				anthropic: { modelOverrides: { "claude-opus-5-5": { thinking } } },
			});
			expect(registry.find("openai-codex", "gpt-6.3-astra")?.thinking).toMatchObject({
				efforts: [Effort.Low, Effort.Persistent],
				effortMap: { persistent: "disabled" },
			});
			expect(registry.find("anthropic", "claude-opus-5-5")?.thinking?.efforts).toEqual([Effort.Low]);
		});

		test("custom rows keep explicit thinking verbatim; overrides replace it but keep catalog prefix binding", () => {
			const customThinking: ThinkingConfig = { mode: "anthropic-adaptive", efforts: [Effort.Minimal, Effort.High] };
			const budget: ThinkingConfig = { mode: "budget", efforts: [Effort.Low, Effort.Medium] };
			const deepseek: ThinkingConfig = {
				mode: "effort",
				efforts: [Effort.Max, Effort.High, Effort.Low],
				defaultLevel: Effort.High,
			};
			const opus: ThinkingConfig = {
				mode: "anthropic-adaptive",
				supportsDisplay: true,
				efforts: [Effort.Low, Effort.High],
			};
			const registry = create({
				anthropic: {
					...customProvider("anthropic-messages", PROXY, {
						id: "claude-custom",
						reasoning: true,
						thinking: customThinking,
					}),
					modelOverrides: { "claude-opus-5-5": { thinking: opus } },
				},
				openrouter: {
					modelOverrides: {
						[SONNET]: { thinking: budget },
						"deepseek/deepseek-v4-flash-0731": { thinking: deepseek },
					},
				},
			});
			const thinkingOf = (provider: string, id: string) =>
				providerModels(registry, provider).find(model => model.id === id)?.thinking;

			// Adaptive effort ladders are wire-exact: no backfilled effortMap.
			expect(thinkingOf("anthropic", "claude-custom")).toEqual(customThinking);
			expect(thinkingOf("openrouter", SONNET)).toEqual(budget);
			expect(thinkingOf("openrouter", "deepseek/deepseek-v4-flash-0731")).toEqual(deepseek);
			// Without prefixBinding, pruning/compaction stop preserving the bound prefix
			// and prefix-mismatch 400s are not retried (#17276).
			expect(thinkingOf("anthropic", "claude-opus-5-5")).toEqual({ ...opus, prefixBinding: true });
		});

		test("collapses X/X-thinking twins from custom providers", () => {
			const base = "[Kiro] claude-opus-4-7";
			const registry = create({
				newapi: customProvider(
					"anthropic-messages",
					"https://newapi.example.com/v1",
					{ id: base, reasoning: false },
					{ id: `${base}-thinking`, reasoning: false },
				),
			});
			const models = providerModels(registry, "newapi");
			expect(models.map(model => model.id)).toEqual([base]);
			// Effort routing to the consumed twin forces reasoning even though the config never marked it.
			expect(models[0]?.reasoning).toBe(true);
			expect(models[0]?.thinking?.effortRouting?.[Effort.High]).toBe(`${base}-thinking`);
			expect(models[0]?.thinking?.effortRouting?.off).toBe(base);
			// Saved selectors for the consumed twin resolve via the grammar alias.
			expect(registry.find("newapi", `${base}-thinking`)?.id).toBe(base);
		});

		test("a gateway model id with an @upstream prefix keeps its full wire id at every effort", async () => {
			const id = "@modal/GLM-5-2-FP8";
			const reasoningEffortMap = { minimal: "none", low: "low", medium: "medium", high: "high", xhigh: "max" };
			const registry = await createFromYaml({
				gateway: {
					...customProvider("openai-completions", "https://gateway.example.com/v1", {
						id,
						name: "glm-5p2 (modal)",
						reasoning: true,
						contextWindow: 1048576,
						maxTokens: 131072,
						compat: { thinkingFormat: "openai", supportsReasoningEffort: true, reasoningEffortMap },
					}),
					authHeader: true,
					headers: { "x-portkey-api-key": "test" },
				},
			});
			const model = registry.find("gateway", id);
			if (!model) throw new Error("Expected the gateway model");
			expect(resolveWireModelId(model, Effort.High)).toBe(id);
			expect(resolveWireModelId(model, undefined)).toBe(id);
		});
	});

	describe("modelOverrides (per-model customization)", () => {
		test("overrides merge compat, headers and names onto the targeted built-ins and ignore unknown ids", async () => {
			const registry = create({
				openrouter: {
					baseUrl: PROXY,
					compat: { extraBody: { gateway: "default", controller: "provider" } },
					modelOverrides: {
						[SONNET]: {
							name: "Proxied Sonnet",
							headers: { "X-Custom-Model-Header": "value" },
							compat: {
								openRouterRouting: { order: ["anthropic", "together"] },
								extraBody: { controller: "model" },
							},
						},
						[OPUS]: { compat: { openRouterRouting: { only: ["anthropic"] } } },
						"nonexistent/model-id": { name: "This should not appear" },
					},
				},
			});
			expect(registry.getError()).toBeUndefined();
			const models = providerModels(registry, "openrouter");
			const sonnet = models.find(model => model.id === SONNET);
			const opus = models.find(model => model.id === OPUS);
			expect(models.find(model => model.id === "nonexistent/model-id")).toBeUndefined();

			expect(sonnet).toMatchObject({ name: "Proxied Sonnet", baseUrl: PROXY });
			expect(resolvedCompat(sonnet)?.openRouterRouting).toEqual({ order: ["anthropic", "together"] });
			expect(resolvedCompat(sonnet)?.extraBody).toEqual({ gateway: "default", controller: "model" });
			expect(sonnet && (await registry.resolveModelHeaders(sonnet))?.["X-Custom-Model-Header"]).toBe("value");

			expect(opus?.baseUrl).toBe(PROXY);
			expect(opus?.name).not.toBe("Proxied Sonnet");
			expect(resolvedCompat(opus)?.openRouterRouting).toEqual({ only: ["anthropic"] });
		});

		test("invalid models config exposes schema errors instead of silently dropping providers", () => {
			const myprovider = { ...customProvider("openai-completions", "http://localhost:8000/v1", "my-model") };
			const invalid = create({
				myprovider: { ...myprovider, auth: "none", compat: { thinkingFormat: "deepseek" } },
			});
			const message = invalid.getError()?.message;

			expect(message).toContain("Failed to load config file models, Schema error");
			expect(message).toContain("providers.myprovider.compat.thinkingFormat");
			expect(message).toContain("deepseek");
			expect(invalid.find("myprovider", "my-model")).toBeUndefined();
		});

		test("model override can change cost fields partially without dropping long-context pricing", () => {
			const registry = create({ openai: { modelOverrides: { "gpt-5.6": { cost: { input: 99 } } } } });
			const gpt56 = providerModels(registry, "openai").find(model => model.id === "gpt-5.6");
			expect(gpt56?.cost.input).toBe(99);
			expect(gpt56?.cost.output).toBeGreaterThan(0);
			expect(gpt56?.cost.longContext).toMatchObject({ inputThreshold: 272_000, input: 8, output: 30 });
		});

		test("non-price overrides keep scheduled rates while user prices stay fixed across tariff changes", () => {
			const registry = create({
				deepseek: {
					api: "openai-completions",
					baseUrl: "https://api.deepseek.com",
					auth: "none",
					modelOverrides: {
						"deepseek-v4-flash": { name: "Renamed Flash" },
						"deepseek-v4-pro": { cost: { input: 8, output: 16, cacheRead: 2, cacheWrite: 0 } },
					},
					models: [
						{ id: "deepseek-v4-flash-vision-exp", cost: { input: 4, output: 8, cacheRead: 1, cacheWrite: 0 } },
					],
				},
			});
			expect(registry.getError()).toBeUndefined();
			const renamed = registry.find("deepseek", "deepseek-v4-flash");
			const overridden = registry.find("deepseek", "deepseek-v4-pro");
			const custom = registry.find("deepseek", "deepseek-v4-flash-vision-exp");
			if (!renamed || !overridden || !custom) throw new Error("Expected configured DeepSeek models");
			const { api, baseUrl } = overridden;
			const cost = { input: 3, output: 6, cacheRead: 1, cacheWrite: 0 };
			const standalone = finalizeCustomModel(
				{ id: "deepseek-v4-pro", provider: "deepseek", api, baseUrl, cost },
				{ useDefaults: true },
			);
			const repatched = applyModelPatch(overridden, { contextWindow: 250_000 }, "merge");
			const tokens = { input: 1_000_000, output: 1_000_000, cacheRead: 0, cacheWrite: 0, totalTokens: 2_000_000 };
			const usage = { ...tokens, cost: { ...ZERO_COST, total: 0 } };
			const peak = Date.parse("2026-09-10T03:00:00Z");
			const offPeak = Date.parse("2026-09-10T04:00:00Z");
			const afterRateChange = Date.parse("2026-09-14T04:00:00Z");
			expect(calculateUsageCost(renamed.cost, usage, peak).total).toBeCloseTo(1.5, 8);
			expect(calculateUsageCost(renamed.cost, usage, offPeak).total).toBeCloseTo(0.75, 8);
			for (const timestamp of [peak, offPeak, afterRateChange]) {
				expect(calculateUsageCost(overridden.cost, usage, timestamp).total).toBe(24);
				expect(calculateUsageCost(custom.cost, usage, timestamp).total).toBe(12);
				expect(calculateUsageCost(standalone.cost, usage, timestamp).total).toBe(9);
				expect(calculateUsageCost(repatched.cost, usage, timestamp).total).toBe(24);
			}
		});

		test("omitMaxOutputTokens applies via modelOverrides and custom definitions without clearing maxTokens", () => {
			const glm = { id: "glm-5.1:cloud", contextWindow: 202752, maxTokens: 202752, omitMaxOutputTokens: true };
			const registry = create({
				openai: { modelOverrides: { "gpt-5.4": { omitMaxOutputTokens: true } } },
				ollama: { ...customProvider("openai-responses", "http://localhost:11434/v1", glm), auth: "none" },
			});
			// maxTokens stays populated locally — only the wire emission is suppressed.
			const builtin = registry.find("openai", "gpt-5.4");
			expect(builtin?.omitMaxOutputTokens).toBe(true);
			expect(builtin?.maxTokens).toBeGreaterThan(0);
			expect(registry.find("ollama", glm.id)).toMatchObject({ omitMaxOutputTokens: true, maxTokens: 202752 });
		});

		test("an authored maxTokens, not the 64k OpenAI-compatible clamp, caps the request", async () => {
			const groqId = "llama-3.1-8b-instant";
			const registry = create({
				radiance: customProvider("openai-completions", PROXY, { id: "qwen-next", maxTokens: 131_072 }),
				groq: { modelOverrides: { [groqId]: { maxTokens: 100_000 } } },
			});
			const catalogRow = getBundledModels("groq").find(model => model.id === groqId);
			const sentMaxTokens = async (model: Model | undefined) => {
				if (!model) throw new Error("expected model");
				let body: Record<string, unknown> = {};
				const fetch: FetchImpl = async (_input, init) => {
					body = JSON.parse(String(init?.body));
					const chunk = { id: "c", object: "chat.completion.chunk", created: 0, model: "m" };
					const events = [
						{ ...chunk, choices: [{ index: 0, delta: { content: "OK" } }] },
						{ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
					];
					const payload = `${events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`;
					return new Response(payload, { headers: { "Content-Type": "text/event-stream" } });
				};
				const context = { messages: [{ role: "user" as const, content: "Reply OK.", timestamp: 0 }] };
				await streamSimple(model, context, { apiKey: "k", fetch }).result();
				return body.max_completion_tokens ?? body.max_tokens;
			};
			expect(await sentMaxTokens(registry.find("radiance", "qwen-next"))).toBe(131_072);
			expect(await sentMaxTokens(registry.find("groq", groqId))).toBe(100_000);
			// The catalog's own 131072 stays clamped: only config-authored limits are trusted.
			expect(catalogRow?.maxTokens).toBe(131_072);
			expect(await sentMaxTokens(catalogRow)).toBe(64_000);
		});

		test("custom models borrow reasoning-effort pins only from a same-provider reference", () => {
			const id = "kimi-k2.7-code";
			const reference = resolveModelReference(id, getBundledModelReferenceIndex());
			expect(reference?.provider).toBe("fireworks");
			expect(reference?.compatConfig).toMatchObject({ supportsReasoningEffort: false });
			const custom = (provider: string) =>
				finalizeCustomModel(
					{
						id,
						provider,
						api: "openai-completions",
						baseUrl: "https://gw.example/v1",
						reasoning: true,
						compat: { thinkingFormat: "openai" },
					},
					{ useDefaults: true },
				).compatConfig;
			// A gateway serving the same id decides for itself whether it accepts `reasoning_effort`.
			expect(custom("my-gateway")).not.toHaveProperty("supportsReasoningEffort");
			expect(custom("fireworks")).toMatchObject({ supportsReasoningEffort: false });
		});

		test("custom-model cost fallback never borrows a price across a TEE or MaaS route", () => {
			const cost = (id: string) =>
				finalizeCustomModel(
					{ id, provider: "my-gateway", api: "openai-completions", baseUrl: "https://gateway.example/v1" },
					{ useDefaults: true },
				).cost;
			// Only the base model's row matches: its price is not the route's.
			expect(cost("kimi-k3.1-pro:tee").input).toBe(0);
			expect(cost("deepseek-v4-flash-maas").input).toBe(0);
			// A bundled row on the same route still prices it.
			expect(cost("glm-5.1:tee").input).toBeGreaterThan(0);
		});

		test("an api change moves a custom model to a kind the new api serves and keeps one it still serves", () => {
			const registry = create({
				gateway: {
					...customProvider(
						"openai-responses",
						"https://gateway.example.com/v1",
						"gpt-image-9",
						"gpt-chat-9",
						{ id: "embed-9", api: "openai-embeddings" },
						{ id: "small-9", api: "openai-completions", kind: "tiny" },
						{ id: "img-9", kind: "image" },
						{ id: "flux-9", api: "openai-images" },
					),
					modelOverrides: {
						"gpt-image-9": { api: "openai-images" },
						"small-9": { api: "openai-responses" },
						"img-9": { api: "openai-codex-responses" },
						"flux-9": { api: "openai-completions" },
					},
				},
			});
			const expected: Record<string, { kind: string; api: string }> = {
				"gpt-image-9": { kind: "image", api: "openai-images" },
				"embed-9": { kind: "embedding", api: "openai-embeddings" },
				"small-9": { kind: "tiny", api: "openai-responses" },
				"img-9": { kind: "image", api: "openai-codex-responses" },
			};
			for (const id in expected) expect(registry.find("gateway", id)).toMatchObject(expected[id]);
			// Chat apis do not serve image, so a runner model moved onto one becomes chat.
			const chatApis: Record<string, string> = { "gpt-chat-9": "openai-responses", "flux-9": "openai-completions" };
			for (const id in chatApis) {
				const model = registry.find("gateway", id);
				expect(model?.kind ?? "chat").toBe("chat");
				expect(model?.api).toBe(chatApis[id]);
			}
		});

		test("a configured kind outranks the catalog's classification across override rebuilds", () => {
			// The bundled catalog classifies `local/falcon-h1-90m` as `tiny`.
			const local = customProvider(undefined, "https://gateway.example.com/v1", {
				id: "falcon-h1-90m",
				api: "openai-images",
			});
			const registry = create({ local: { ...local, modelOverrides: { "falcon-h1-90m": { name: "Renamed" } } } });
			expect(registry.find("local", "falcon-h1-90m")).toMatchObject({ kind: "image", name: "Renamed" });
		});

		test("a same-id definition on a chat api drops a built-in runner kind that api cannot serve", () => {
			const registry = create({
				openrouter: customProvider(
					undefined,
					"https://openrouter.ai/api/v1",
					{ id: "black-forest-labs/flux.2-flex", api: "openai-completions" },
					{ id: "openai/text-embedding-3-small", api: "openai-completions" },
					{ id: "google/gemini-3-pro-image-preview", api: "openai-responses" },
				),
			});
			const flux = registry.find("openrouter", "black-forest-labs/flux.2-flex");
			expect(flux).toMatchObject({ api: "openai-completions" });
			expect(modelKind(flux!)).toBe("chat");
			expect(registry.getAll().some(model => model.id === "black-forest-labs/flux.2-flex")).toBe(true);
			expect(modelKind(registry.find("openrouter", "openai/text-embedding-3-small")!)).toBe("chat");
			// `openai-responses` serves image through the hosted tool, so an image row keeps its kind.
			expect(registry.find("openrouter", "google/gemini-3-pro-image-preview")).toMatchObject({ kind: "image" });
		});

		test("an override kind on a built-in model is checked against the model's own api", () => {
			// openrouter names no api in models.yml; each row resolves its own.
			const registry = create({
				openrouter: {
					modelOverrides: {
						"qwen/qwen3-14b": { kind: "tiny" },
						"black-forest-labs/flux.2-flex": { kind: "chat" },
						"openai/text-embedding-3-small": { kind: "embedding", name: "Small embeddings" },
					},
				},
			});
			expect(registry.getError()).toBeUndefined();
			const expected: Record<string, Record<string, string>> = {
				"qwen/qwen3-14b": { kind: "tiny", api: "openrouter" },
				// `openrouter-images` serves only image, so the chat kind is ignored.
				"black-forest-labs/flux.2-flex": { kind: "image", api: "openrouter-images" },
				"openai/text-embedding-3-small": { kind: "embedding", name: "Small embeddings" },
			};
			for (const id in expected) expect(registry.find("openrouter", id)).toMatchObject(expected[id]);
		});
	});

	describe("account-scoped providers", () => {
		const BUSINESS_MODELS = "https://api.business.githubcopilot.com/models";
		const businessAccount = () =>
			oauth("ghu_business_token", { apiEndpoint: "https://api.business.githubcopilot.com" });

		test("getApiKey rotates Copilot accounts without mutating the bundled github-copilot baseUrl", async () => {
			await authStorage.credentials.set("github-copilot", [
				oauth("ghu_individual_token_123"),
				oauth("ghu_enterprise_token_456", { enterpriseUrl: "ghe.example.com" }),
			]);
			const registry = create();
			const model = registry.find("github-copilot", "gpt-4o");
			if (!model) throw new Error("Expected github-copilot/gpt-4o model");
			const initialBaseUrl = model.baseUrl;
			const nextKey = async () =>
				JSON.parse((await registry.getApiKey(model)) ?? "{}") as { token?: string; enterpriseUrl?: string };

			const first = await nextKey();
			expect(first.token).toBe("ghu_individual_token_123");
			expect(first.enterpriseUrl).toBeUndefined();
			expect(await nextKey()).toMatchObject({ token: "ghu_enterprise_token_456", enterpriseUrl: "ghe.example.com" });
			expect(model.baseUrl).toBe(initialBaseUrl);
		});

		test("refreshProvider uses enterprise Copilot discovery host for peeked credentials", async () => {
			await authStorage.credentials.set("github-copilot", [
				oauth("ghu_enterprise_token_456", { enterpriseUrl: "ghe.example.com" }),
			]);
			const enterpriseModels = "https://copilot-api.ghe.example.com/models";
			const { fetch, requests, urls } = routes({
				[enterpriseModels]: { data: [{ id: "gpt-5-mini", name: "GPT-5 mini" }] },
			});

			await create(undefined, { fetch }).refreshProvider("github-copilot", "online");

			expect(urls()).toContain(enterpriseModels);
			expect(urls()).not.toContain("https://api.githubcopilot.com/models");
			expect(requests.find(request => request.url === enterpriseModels)?.headers.get("Authorization")).toBe(
				"Bearer ghu_enterprise_token_456",
			);
		});

		test("lists only the Copilot models the account can select, before and after a restart", async () => {
			await authStorage.credentials.set("github-copilot", [businessAccount()]);
			const chat = { type: "chat" };
			const { fetch } = routes({
				[BUSINESS_MODELS]: {
					data: [
						{ id: "gpt-4o", capabilities: chat, policy: { state: "enabled" } },
						{ id: "claude-haiku-5.5", capabilities: chat, policy: { state: "disabled" } },
						{ id: "claude-sonnet-4.5", capabilities: chat, policy: { state: "unconfigured" } },
						{ id: "gpt-4o-mini", capabilities: chat, model_picker_enabled: false },
					],
				},
			});
			const cacheDbPath = path.join(tempDir, "copilot-models.db");
			const copilotIds = (registry: ModelRegistry) =>
				providerModels(registry, "github-copilot").map(model => model.id);
			const registry = create(undefined, { fetch, cacheDbPath });
			await registry.refreshProvider("github-copilot", "online");
			expect(copilotIds(registry)).toEqual(["claude-sonnet-4.5", "gpt-4o", "gpt-4o-mini"]);

			const restarted = create(undefined, { cacheDbPath });
			await restarted.refreshProvider("github-copilot", "online-if-uncached");
			expect(copilotIds(restarted)).toEqual(["claude-sonnet-4.5", "gpt-4o", "gpt-4o-mini"]);
		});

		test("keeps a discovered Copilot 1M model restorable during background refresh without models.yml", async () => {
			const provider = "github-copilot";
			const baseId = "claude-opus-5.5";
			const variantId = `${baseId}-1m`;
			await authStorage.credentials.set(provider, businessAccount());
			const limits = { max_context_window_tokens: 1_000_000, max_output_tokens: 64_000 };
			const tokenPrices = { default: { context_max: 200_000 }, long_context: { context_max: 936_000 } };
			const { fetch } = routes({
				[BUSINESS_MODELS]: {
					data: [{ id: baseId, capabilities: { type: "chat", limits }, billing: { token_prices: tokenPrices } }],
				},
			});
			const registry = create(undefined, { fetch });
			await registry.refreshDiscoverableProviders([provider], "online");
			expect(registry.getAvailableForProviders(new Set([provider])).some(model => model.id === variantId)).toBe(
				true,
			);

			registry.refreshInBackground();
			try {
				// The refresh has started, but its async discovery cannot have published a new catalog yet.
				await Promise.resolve();
				expect(resolveSessionModelSelector(registry, `${provider}/${variantId}`)?.model).toMatchObject({
					id: variantId,
					requestModelId: baseId,
					contextWindow: 1_000_000,
				});
			} finally {
				await registry.awaitBackgroundRefresh();
			}
		});

		test("Factory Droid uses the selected token's region instead of a sibling account's region", async () => {
			await authStorage.credentials.set("factory-droid", [
				oauth("factory-global-token", { region: "global" }),
				oauth("factory-eu-token", { region: "eu" }),
			]);
			authStorage.keys.setRuntime("factory-droid", "factory-eu-token");
			const eu = "https://api.eu.factory.ai/api";
			const { fetch, requests, urls } = routes({
				[`${eu}/feature-flags`]: { flags: {} },
				[`${eu}/organization/managed-settings`]: { settings: { modelPolicy: { allowAllFactoryModels: true } } },
			});
			const registry = create(undefined, { fetch });
			await registry.refreshProvider("factory-droid", "online");

			expect(urls()).toEqual(expect.arrayContaining([`${eu}/feature-flags`, `${eu}/organization/managed-settings`]));
			for (const request of requests) expect(request.headers.get("Authorization")).toBe("Bearer factory-eu-token");
			expect(registry.find("factory-droid", "gpt-5.4")?.baseUrl).toBe(`${eu}/llm/o/v1`);
			expect(registry.find("factory-droid", "kimi-k3")).toBeUndefined();
		});

		test("Factory Droid preserves native capacity despite reference-price and direct-host heuristics", async () => {
			authStorage.keys.setRuntime("factory-droid", "factory-token");
			const flags = Object.fromEntries(
				factoryDroidRegistry().flatMap(({ policy }) =>
					policy.entitlement.featureFlag ? [[policy.entitlement.featureFlag, true]] : [],
				),
			);
			const managed = { settings: { modelPolicy: { allowAllFactoryModels: true } } };
			const registry = create(undefined, {
				settings: extendedSettings(false),
				fetch: async input => Response.json(String(input).endsWith("/api/feature-flags") ? { flags } : managed),
			});
			await registry.refreshProvider("factory-droid", "online");
			// Reference-price tiers cannot shrink subscription capacity, and
			// direct-host capacity heuristics cannot inflate the native input limit.
			for (const id of ["gpt-6-astra", "grok-4.7", "gpt-5.4"]) {
				expect(registry.find("factory-droid", id)?.contextWindow).toBe(
					resolveFactoryDroidPolicy({ id })?.limits.contextWindow,
				);
			}
		});
	});

	describe("discovery proxy routing", () => {
		const PROVIDER_PROXY = "http://provider-proxy.example.com:8080";
		let restoreProxyEnv: () => void;

		beforeEach(() => {
			restoreProxyEnv = clearEnv([
				"PI_PROXY",
				"PI_PROXY_ANTHROPIC",
				"PI_PROXY_DEEPINFRA",
				"PI_PROXY_DISCOVERY_PROVIDER",
			]);
			__resetProxyCache();
		});

		afterEach(() => {
			restoreProxyEnv();
			__resetProxyCache();
		});

		/** Records each request's URL with the `proxy` its init carried, answering `/models` listings. */
		function recordProxies() {
			const calls: Array<{ url: string; proxy: unknown }> = [];
			const fetch: FetchImpl = async (input, init) => {
				const url = input instanceof Request ? input.url : String(input);
				calls.push({ url, proxy: (init as { proxy?: unknown } | undefined)?.proxy });
				return Response.json(listing("discovered-model"));
			};
			return { fetch, calls };
		}

		function deepinfraProxies(calls: Array<{ url: string; proxy: unknown }>): unknown[] {
			return calls.filter(call => new URL(call.url).hostname === "api.deepinfra.com").map(call => call.proxy);
		}

		test("routes built-in provider discovery through PI_PROXY_<PROVIDER>", async () => {
			Bun.env.PI_PROXY_DEEPINFRA = PROVIDER_PROXY;
			authStorage.keys.setRuntime("deepinfra", "deepinfra-test-key");
			const { fetch, calls } = recordProxies();
			await create(undefined, { fetch }).refreshProvider("deepinfra", "online");
			const proxies = deepinfraProxies(calls);
			expect(proxies.length).toBeGreaterThan(0);
			expect(proxies).toEqual(proxies.map(() => PROVIDER_PROXY));
		});

		test("routes configured provider discovery through PI_PROXY_<PROVIDER>", async () => {
			Bun.env.PI_PROXY_DISCOVERY_PROVIDER = PROVIDER_PROXY;
			const { fetch, calls } = recordProxies();
			const registry = create(
				{ "discovery-provider": discoveryProvider("openai-models-list", "https://discovery.example.com/v1") },
				{ fetch },
			);
			await registry.refreshProvider("discovery-provider", "online");
			expect(calls).toContainEqual({ url: "https://discovery.example.com/v1/models", proxy: PROVIDER_PROXY });
		});

		test("keeps shared catalog requests off PI_PROXY_<PROVIDER>", async () => {
			Bun.env.PI_PROXY_ANTHROPIC = PROVIDER_PROXY;
			authStorage.keys.setRuntime("anthropic", "sk-ant-test-key");
			const { fetch, calls } = recordProxies();
			await create(undefined, { fetch }).refreshProvider("anthropic", "online");
			const catalog = calls.filter(call => new URL(call.url).hostname === "catalog.stencil.so");
			const listing = calls.filter(call => new URL(call.url).hostname === "api.anthropic.com");
			expect(catalog.length).toBeGreaterThan(0);
			expect(catalog.map(call => call.proxy)).toEqual(catalog.map(() => undefined));
			expect(listing.length).toBeGreaterThan(0);
			expect(listing.map(call => call.proxy)).toEqual(listing.map(() => PROVIDER_PROXY));
		});

		test("leaves discovery unproxied when no proxy is set for the provider", async () => {
			authStorage.keys.setRuntime("deepinfra", "deepinfra-test-key");
			const { fetch, calls } = recordProxies();
			await create(undefined, { fetch }).refreshProvider("deepinfra", "online");
			const proxies = deepinfraProxies(calls);
			expect(proxies.length).toBeGreaterThan(0);
			expect(proxies.every(proxy => proxy === undefined)).toBe(true);
		});
	});

	describe("disabled provider filtering", () => {
		test("a disabled provider is hidden from pools, discovery, find and key lookup", async () => {
			// Every `resolved.model ?? find(...)` fallback (retry fallback candidates, advisors,
			// restored and CLI models) and every request path goes through find() and getApiKey():
			// a disabled provider reached through either would answer despite disabledProviders.
			writeConfig({ ollama: { ...discoveryProvider("ollama", "http://127.0.0.1:11434/v1"), auth: "none" } });
			await authStorage.credentials.set("github-copilot", [oauth("ghu_test_token_for_disabled")]);
			const registry = create(undefined, {
				settings: Settings.isolated({ disabledProviders: ["github-copilot", "ollama"] }),
			});
			const bundled = getBundledModels("github-copilot")[0];
			if (!bundled) throw new Error("the bundled catalog has no github-copilot model");

			expect(registry.getAvailable().some(model => model.provider === "github-copilot")).toBe(false);
			expect(registry.getDiscoverableProviders()).not.toContain("ollama");
			expect(registry.find("github-copilot", bundled.id)).toBeUndefined();
			expect(await registry.getApiKey(bundled)).toBeUndefined();
			expect(await registry.getApiKeyForProvider("github-copilot")).toBeUndefined();

			const enabled = create(undefined, { settings: Settings.isolated({}) });
			expect(enabled.find("github-copilot", bundled.id)?.id).toBe(bundled.id);
			expect(await enabled.getApiKey(bundled)).toBeDefined();
			expect(await enabled.getApiKeyForProvider("github-copilot")).toBeDefined();
			expect(enabled.getDiscoverableProviders()).toContain("ollama");
		});

		test("refresh skips discovery probes for disabled local providers", async () => {
			await Settings.init({
				inMemory: true,
				overrides: { disabledProviders: ["llama.cpp", "lm-studio", "ollama"] },
			});
			const { fetch, urls } = routes({});

			await create(undefined, { fetch }).refresh("online");

			const localPorts = ["11434", "8080", "9931", "1234"];
			expect(urls().filter(url => localPorts.some(port => url.includes(`127.0.0.1:${port}`)))).toEqual([]);
		});
	});

	describe("extended context", () => {
		const thinking: ThinkingConfig = {
			mode: "effort",
			efforts: [Effort.Low, Effort.Medium],
			defaultLevel: Effort.Low,
		};
		const ASTRA = ["openai-codex", "gpt-6-astra"] as const;
		const astraOverride = (override: Record<string, unknown>) => ({
			"openai-codex": { modelOverrides: { "gpt-6-astra": override } },
		});

		const bedrockOpus = ["", "au.", "eu.", "global.", "us-gov.", "us."].map(
			prefix => `${prefix}anthropic.claude-opus-5`,
		);
		test.each(
			[
				["openai-codex", "gpt-6-astra"],
				["openai-codex", "gpt-5.6-luna"],
				["anthropic", "claude-opus-5"],
				["anthropic", "claude-mythos-5"],
				...bedrockOpus.map(id => ["amazon-bedrock", id]),
				["amazon-bedrock", "global.openai.gpt-5.6-luna"],
				["bedrock-mantle", "openai.gpt-5.6-luna"],
			].flatMap(([provider, id]) => [false, true].map(extendedContext => [provider, id, extendedContext] as const)),
		)("%s/%s extendedContext=%j preserves capacity across effort restrictions", (provider, id, extendedContext) => {
			const testSettings = Settings.isolated({ extendedContext });
			const baseline = create(undefined, { settings: testSettings }).find(provider, id);
			if (!baseline?.thinking) throw new Error(`Missing thinking-capable model: ${provider}/${id}`);
			const overrideThinking = {
				...baseline.thinking,
				efforts: [Effort.Low, Effort.Medium],
				defaultLevel: Effort.Low,
			};
			const registry = create(
				{ [provider]: { modelOverrides: { [id]: { thinking: overrideThinking } } } },
				{ settings: testSettings },
			);
			const actual = registry.find(provider, id);
			expect(actual?.thinking).toEqual(overrideThinking);
			expect(actual).toMatchObject({ contextWindow: baseline.contextWindow, maxTokens: baseline.maxTokens });
		});

		test("preserves Astra capacity with a thinking-only override across policy toggles", async () => {
			const testSettings = extendedSettings(true);
			const registry = create(astraOverride({ thinking }), { settings: testSettings });
			expect(registry.find(...ASTRA)?.thinking).toEqual(thinking);
			await expectWindows(registry, testSettings, ...ASTRA, [922_000, 272_000, 922_000]);
			expect(registry.find(...ASTRA)?.thinking).toEqual(thinking);
		});

		const sonnetWindows = {
			openrouter: { modelOverrides: { [SONNET]: { contextWindow: 128_000, maxContextWindow: 512_000 } } },
		};
		test.each<[string, string, boolean, number[], Providers | undefined]>([
			// Copilot's long tier is the opt-in `-1m` sibling; the base rows carry its
			// 1.05M ceiling and no `cost.longContext`, so nothing else caps them.
			["github-copilot", "gpt-5.6-sol", false, [272_000, 1_050_000], undefined],
			// modelOverrides supply standard and extended windows to a non-Codex provider.
			["openrouter", SONNET, false, [128_000, 512_000, 128_000], sonnetWindows],
			["openai-codex", "gpt-6-astra", false, [272_000, 922_000, 272_000], undefined],
			// An explicit context override wins over the toggle…
			[
				"openai-codex",
				"gpt-6-astra",
				false,
				[400_000, 400_000, 400_000],
				astraOverride({ contextWindow: 400_000, thinking }),
			],
			// …but never past the curated 922K input cap.
			["openai-codex", "gpt-6-astra", true, [922_000], astraOverride({ contextWindow: 2_000_000, thinking })],
		])("%s/%s starting extended=%p walks windows %j", async (provider, id, extended, windows, providers) => {
			const testSettings = extendedSettings(extended);
			await expectWindows(create(providers, { settings: testSettings }), testSettings, provider, id, windows);
		});

		test("Astra's curated 922K stays Astra's: a sibling widens only to its reported maximum", () => {
			const registry = create(undefined, { settings: extendedSettings(true) });
			expect(registry.find("openai-codex", "gpt-6-sol")?.contextWindow).toBe(872_000);
		});

		test("keeps bundled Astra at its default window without a settings source", () => {
			// `beforeEach` leaves global settings uninitialized: the no-settings
			// fallback must match the schema default (off).
			expect(create().find(...ASTRA)?.contextWindow).toBe(272_000);
		});

		test("keeps Cursor's explicit 500K Grok 4.7 lane at its served window with extended context off", () => {
			// The KDL `long-context-window-uncapped` rule matches by provider and id,
			// so the served window survives the registry's premium-tier cap.
			const longContext = { inputThreshold: 256_000, input: 4, output: 12, cacheRead: 1, cacheWrite: 0 };
			const cost = { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 0, longContext };
			const lane = { id: "grok-4.7-500k", reasoning: true, contextWindow: 500_000, maxTokens: 64_000, cost };
			const cursor = { ...customProvider("openai-completions", "https://example.com/v1", lane), auth: "none" };
			const registry = create({ cursor }, { settings: extendedSettings(false) });
			expect(registry.find("cursor", lane.id)?.contextWindow).toBe(500_000);
		});

		test("custom provider models follow the extended-context toggle without retaining an earlier window", async () => {
			const astra = { id: "gpt-6-astra", contextWindow: 272_000, maxContextWindow: 922_000, maxTokens: 128_000 };
			const proxyWindow = { ...customProvider("openai-responses", "https://example.com/v1", astra), auth: "none" };
			const testSettings = extendedSettings(false);
			const registry = create({ "proxy-window": proxyWindow }, { settings: testSettings });
			await expectWindows(registry, testSettings, "proxy-window", astra.id, [272_000, 922_000, 272_000]);

			writeConfig({
				"proxy-window": { ...proxyWindow, modelOverrides: { [astra.id]: { maxContextWindow: 512_000 } } },
			});
			cfgExtendedContext.set(testSettings, true);
			await registry.reapplyModelPolicies();
			expect(registry.find("proxy-window", astra.id)?.contextWindow).toBe(512_000);
		});

		test("a custom maximum replacing a bundled row reports and runs the window an opt-in actually gets", async () => {
			const terra = { id: "gpt-5.6-terra", contextWindow: 128_000, maxContextWindow: 512_000, maxTokens: 64_000 };
			const testSettings = extendedSettings(false);
			const openai = { ...customProvider("openai-responses", "https://example.com/v1", terra), auth: "none" };
			const registry = create({ openai }, { settings: testSettings });
			// The overlay's own pair, not the bundled 272K/1.05M tiers it replaced.
			const tiers = registry.contextWindowTiers({ provider: "openai", id: terra.id });
			expect(tiers).toEqual({ standard: 128_000, extended: 512_000 });

			cfgCompactionModelThresholds.set(testSettings, { "openai/gpt-5.6-terra": 200_000 });
			await registry.reapplyModelPolicies();
			const row = registry.find("openai", terra.id);
			if (!row) throw new Error("Expected the custom gpt-5.6-terra row");
			expect(row.contextWindow).toBe(512_000);
			// A scope with model entries off (an overridden subagent) refits the row to the standard tier.
			const subagentScope = Settings.isolated({
				extendedContext: false,
				"compaction.modelThresholdsEnabled": false,
			});
			expect(registry.fitContextWindow(row, subagentScope).contextWindow).toBe(128_000);
		});

		test("an overlay that authors no window keeps the bundled row's tiers", () => {
			const testSettings = Settings.isolated();
			cfgCompactionModelThresholds.set(testSettings, { "openai/gpt-5.6-terra": 400_000 });
			const openai = {
				...customProvider("openai-responses", "https://example.com/v1", "gpt-5.6-terra"),
				auth: "none",
			};
			const registry = create({ openai }, { settings: testSettings });
			const terra = registry.find("openai", "gpt-5.6-terra");
			if (!terra) throw new Error("Expected the overlaid gpt-5.6-terra row");
			expect(terra).toMatchObject({ baseUrl: "https://example.com/v1", contextWindow: 1_050_000 });
			const subagentScope = Settings.isolated({ "compaction.modelThresholdsEnabled": false });
			expect(registry.fitContextWindow(terra, subagentScope).contextWindow).toBe(272_000);
		});

		test.each([
			["maximum-only override", "modelOverrides", undefined, 272_000],
			["paired override", "modelOverrides", 400_000, 400_000],
			["maximum-only custom model", "models", undefined, 272_000],
			["paired custom model", "models", 400_000, 400_000],
		] as const)(
			"clamps Astra %s across repeated toggles and offline refresh",
			async (_name, source, contextWindow, standard) => {
				const configured = { ...(contextWindow && { contextWindow }), maxContextWindow: 2_000_000 };
				const codexModel = {
					...customProvider("openai-codex-responses", "https://chatgpt.com/backend-api", {
						id: "gpt-6-astra",
						...configured,
					}),
					auth: "none",
				};
				const testSettings = extendedSettings(true);
				const providers = source === "modelOverrides" ? astraOverride(configured) : { "openai-codex": codexModel };
				const registry = create(providers, { settings: testSettings });
				const expectWindow = (window: number) => {
					expect(registry.getError()).toBeUndefined();
					const model = registry.find(...ASTRA);
					expect(model?.contextWindow).toBe(window);
					expect(model && resolveMaxContextWindow(model)).toBe(922_000);
				};
				expectWindow(922_000);

				for (const extendedContext of [false, true, false, true]) {
					cfgExtendedContext.set(testSettings, extendedContext);
					await registry.reapplyModelPolicies();
					expectWindow(extendedContext ? 922_000 : standard);
					await registry.refresh("offline");
					expectWindow(extendedContext ? 922_000 : standard);
				}
			},
		);

		test("clamps a cached Astra row already carrying the applied override", async () => {
			const registry = create(astraOverride({ contextWindow: 2_000_000 }), { settings: extendedSettings(true) });
			const astra = registry.find(...ASTRA);
			if (!astra) throw new Error("Expected bundled Astra model");
			// Wire-value row, as discovery persists it; the cache loader applies the
			// override before composition, so the clamp must hold on every pass.
			writeModelCache(
				"openai-codex",
				Date.now(),
				[{ ...astra, contextWindow: 272_000, maxContextWindow: 872_000 }],
				true,
				"",
				cacheDb,
			);
			await registry.reapplyModelPolicies();
			expect(registry.find(...ASTRA)?.contextWindow).toBe(922_000);
		});

		test("off caps billable premium models without shrinking subscription estimates", async () => {
			await Settings.init({ inMemory: true, overrides: { extendedContext: false } });
			const registry = create();

			// GPT-5.6 bills 2x input above 272K on both the API and Codex.
			expect(registry.find("openai", "gpt-5.6-sol")?.contextWindow).toBe(272_000);
			expect(registry.find("openai-codex", "gpt-5.6-sol")?.contextWindow).toBe(272_000);
			// Standard-priced 1M models (no long-context tier) keep their window.
			expect(registry.find("anthropic", "claude-opus-4-8")?.contextWindow).toBe(1_000_000);
			// SuperGrok carries public xAI tiers for stats estimates, not billing.
			expect(registry.find("xai-oauth", "grok-4.20-0309-reasoning")?.contextWindow).toBe(1_000_000);
		});

		test("reapplyModelPolicies re-clamps and restores premium windows on toggle", async () => {
			await Settings.init({ inMemory: true });
			cfgExtendedContext.set(settings, true);
			const registry = create();
			await expectWindows(registry, settings, "openai", "gpt-5.6-terra", [1_050_000, 272_000, 1_050_000]);
			expect(registry.find("openai-codex", "gpt-5.6-terra")?.contextWindow).toBe(1_000_000);
		});

		test("a compaction point past the standard window opts only that model into its extended window", async () => {
			await Settings.init({ inMemory: true, overrides: { extendedContext: false } });
			const registry = create();
			const windowOf = (provider: string, id: string) => registry.find(provider, id)?.contextWindow;
			expect(windowOf("openai", "gpt-5.6-terra")).toBe(272_000);
			const tiers = registry.contextWindowTiers({ provider: "openai", id: "gpt-5.6-terra" });
			expect(tiers).toEqual({ standard: 272_000, extended: 1_050_000 });

			cfgCompactionModelThresholds.set(settings, { "openai/gpt-5.6-terra": 400_000 });
			await registry.reapplyModelPolicies();
			expect(windowOf("openai", "gpt-5.6-terra")).toBe(1_050_000);
			expect(windowOf("openai", "gpt-5.6-sol")).toBe(272_000);
			expect(windowOf("openai-codex", "gpt-5.6-terra")).toBe(272_000);

			// A point inside the standard window, or a percentage, leaves the cap in place.
			cfgCompactionModelThresholds.set(settings, { "openai/gpt-5.6-terra": "90%" });
			await registry.reapplyModelPolicies();
			expect(windowOf("openai", "gpt-5.6-terra")).toBe(272_000);
		});
	});

	describe("provider-wide request settings", () => {
		const GUARDRAIL = {
			guardrailIdentifier: "arn:aws:bedrock:eu-west-2:123456789012:guardrail/abcd1234",
			guardrailVersion: "1",
			guardrailTrace: "enabled",
			requestMetadata: { team: "growth", environment: "prod" },
		};
		const BEDROCK = "https://bedrock-runtime.us-east-1.amazonaws.com";
		const strictToolsOff = (compat: unknown) =>
			(compat as { disableStrictTools?: boolean } | undefined)?.disableStrictTools;

		test("disableStrictTools merges into compat for custom and override-only providers", () => {
			const custom = customProvider("anthropic-messages", `${BEDROCK}/anthropic`, "claude-sonnet-4-20250514");
			const registry = create({
				"bedrock-anthropic": { ...custom, disableStrictTools: true },
				anthropic: { disableStrictTools: true },
			});
			expect(strictToolsOff(registry.find("bedrock-anthropic", "claude-sonnet-4-20250514")?.compat)).toBe(true);
			const builtins = providerModels(registry, "anthropic");
			expect(builtins.length).toBeGreaterThan(0);
			for (const model of builtins) expect(strictToolsOff(model.compat)).toBe(true);
		});

		test("guardrails, transport and headers apply to built-in, custom and synthesized ARN Bedrock models", async () => {
			const registry = create({
				"amazon-bedrock": { ...GUARDRAIL, transport: "pi-native", headers: { "X-Custom-Header": "custom-value" } },
				"custom-bedrock": {
					...customProvider("bedrock-converse-stream", BEDROCK, "custom-bedrock-model"),
					...GUARDRAIL,
				},
			});
			const builtins = providerModels(registry, "amazon-bedrock");
			expect(builtins.length).toBeGreaterThan(0);
			for (const model of builtins) expect(model).toMatchObject(GUARDRAIL);
			expect(registry.find("custom-bedrock", "custom-bedrock-model")).toMatchObject(GUARDRAIL);

			const { requestMetadata: _, ...arnGuardrail } = GUARDRAIL;
			const arnModel = registry.find("amazon-bedrock", PROFILE_ARN);
			expect(arnModel).toMatchObject({
				id: PROFILE_ARN,
				api: "bedrock-converse-stream",
				transport: "pi-native",
				...arnGuardrail,
			});
			const arnHeaders = arnModel && (await registry.resolveModelHeaders(arnModel));
			expect(arnHeaders).toEqual({ "X-Custom-Header": "custom-value" });
		});

		test("without overrides, built-in and synthesized ARN models carry no strict-tool or guardrail settings", () => {
			const registry = create();
			const anthropic = providerModels(registry, "anthropic");
			expect(anthropic.length).toBeGreaterThan(0);
			for (const model of anthropic) expect(strictToolsOff(model.compatConfig)).toBeUndefined();
			const arnModel = registry.find("amazon-bedrock", PROFILE_ARN);
			expect(arnModel).toMatchObject({
				provider: "amazon-bedrock",
				id: PROFILE_ARN,
				api: "bedrock-converse-stream",
				reasoning: false,
			});
			expect(arnModel?.thinking).toBeUndefined();
			const bedrock = providerModels(registry, "amazon-bedrock");
			expect(bedrock.length).toBeGreaterThan(0);
			for (const model of [...bedrock, arnModel]) {
				for (const field in GUARDRAIL) expect(model?.[field as keyof typeof GUARDRAIL]).toBeUndefined();
			}
		});

		test("anthropic-messages providers default to OAuth unless auth: apiKey opts out", async () => {
			const proxy = (api: string, auth?: string) => ({
				...customProvider(api, "https://proxy.example.com", "claude-sonnet-4-5"),
				...(auth && { auth }),
			});
			const registry = create({
				explicit: proxy("anthropic-messages", "oauth"),
				implicit: proxy("anthropic-messages"),
				"api-key": proxy("anthropic-messages", "apiKey"),
				openai: proxy("openai-completions"),
			});
			await registry.refresh("offline");
			const isOAuth = (provider: string) => {
				const model = registry.find(provider, "claude-sonnet-4-5");
				if (!model) throw new Error(`Expected ${provider} model`);
				return model.isOAuth;
			};
			expect(["explicit", "implicit", "api-key", "openai"].map(isOAuth)).toEqual([true, true, undefined, undefined]);
		});
	});

	describe("cached discovery on startup", () => {
		const vertexProjectModel = () =>
			row(
				"google-vertex",
				"zai-org/glm-4.7-maas",
				"openai-completions",
				"https://aiplatform.googleapis.com/v1/projects/vertex-project/locations/global/endpoints/openapi",
				{ reasoning: true, contextWindow: 222_222, maxTokens: 8_888 },
			);

		test("legacy cached discovery sentinels are ignored after nullable limit cutover", () => {
			// Legacy v5 row with retired sentinel limits; the schema bump must ignore
			// it rather than treat 222222/8888 as real limits.
			const legacy = row("openai", "gpt-4o", "openai-completions", PROXY, {
				contextWindow: 222_222,
				maxTokens: 8_888,
			});
			writeModelCache("openai", Date.now(), [legacy], true, "", cacheDb);
			const db = new Database(cacheDb);
			try {
				db.run("UPDATE model_cache SET version = 5 WHERE provider_id = ?", ["openai"]);
			} finally {
				db.close();
			}
			const model = create({ openai: discoveryProvider("openai-models-list", PROXY) }).find("openai", "gpt-4o");
			expect(model?.contextWindow).not.toBe(222_222);
			expect(model?.contextWindow).toBeGreaterThan(100_000);
			expect(model?.maxTokens).not.toBe(8_888);
			expect(model?.maxTokens).toBeGreaterThan(10_000);
		});

		test("loads cached standard provider discovery models on startup", () => {
			const ollamaRow = (id: string, contextWindow: number, maxTokens: number) =>
				row("ollama-cloud", id, "ollama-chat", "https://ollama.com", { reasoning: true, contextWindow, maxTokens });
			const rows = [
				ollamaRow("deepseek-v4-pro", 1_000_000, 384_000),
				ollamaRow("future-cloud-only:999b", 128_000, 64_000),
			];
			const fingerprint = fingerprintStaticModels(getBundledModels("ollama-cloud"), { additive: true });
			writeModelCache("ollama-cloud", Date.now(), rows, true, fingerprint, cacheDb);
			const registry = create();
			const expected = { omitMaxOutputTokens: true };
			expect(registry.find("ollama-cloud", "deepseek-v4-pro")).toMatchObject({ ...expected, maxTokens: 384_000 });
			expect(registry.find("ollama-cloud", "future-cloud-only:999b")).toMatchObject({
				...expected,
				maxTokens: 64_000,
			});
		});

		test("applies provider remoteCompaction to cached configured discovery models", () => {
			const base = "https://compact-proxy.example.com/v1";
			const remoteCompaction = {
				enabled: true,
				api: "openai-responses",
				endpoint: `${base}/responses/provider-compact`,
				model: "provider-compact",
			};
			const cached = row("cached-compact-proxy", "cached-compact-model", "openai-responses", base);
			writeModelCache(
				"cached-compact-proxy:openai-models-list-context-v10",
				Date.now(),
				[cached],
				true,
				"",
				cacheDb,
			);
			const provider = { ...discoveryProvider("openai-models-list", base, "openai-responses"), remoteCompaction };
			const registry = create({ "cached-compact-proxy": provider });
			expect(registry.find("cached-compact-proxy", cached.id)?.remoteCompaction).toEqual(remoteCompaction);
		});

		test.each([
			// rich-v6 rows may hold only the first /v2/model/info page.
			["litellm rich-v6", "litellm-proxy", "litellm", "litellm-rich-v6", "minimax/minimax-m3"],
			// PR #15652 reads `top_provider.max_completion_tokens`; v3 rows kept a larger output limit.
			[
				"openai-models-list context-v3",
				"stale-openai-proxy",
				"openai-models-list",
				"openai-models-list-context-v3",
				"stale-vlm",
			],
		])("ignores discovery rows cached under the retired %s namespace", (_name, provider, type, namespace, id) => {
			const baseUrl = "https://stale-proxy.example.com/v1";
			writeModelCache(
				`${provider}:${namespace}`,
				Date.now(),
				[row(provider, id, "openai-completions", baseUrl)],
				true,
				"",
				cacheDb,
			);
			const registry = create({ [provider]: discoveryProvider(type, baseUrl) });
			expect(registry.find(provider, id)).toBeUndefined();
			expect(providerModels(registry, provider)).toHaveLength(0);
		});

		test("restores LiteLLM backend session policy from rich-v11 alias rows without changing their API", () => {
			const baseUrl = "http://litellm-proxy.example:4000/v1";
			const cached = row("litellm-proxy", "minimax/minimax-m3", "openai-responses", baseUrl, { name: "MiniMax-M3" });
			writeModelCache("litellm-proxy:litellm-rich-v11", Date.now(), [cached], true, "", cacheDb);
			const registry = create({ "litellm-proxy": discoveryProvider("litellm", baseUrl) });
			const model = registry.find("litellm-proxy", cached.id);
			expect(model).toMatchObject({ name: "MiniMax-M3", api: "openai-responses", providerType: "litellm" });
			if (model?.api !== "openai-responses") throw new Error("Expected cached Responses API");
			const request = { apiKey: "test", messages: [], sessionId: "cached-alias-session" };
			const setup = resolveOpenAIRequestSetup(model as Model<"openai-responses">, request);
			expect(setup.requestHeaders["x-litellm-session-id"]).toBe("cached-alias-session");
		});

		test.each([
			["google-vertex", vertexProjectModel, "", "gemini-1.5-pro"],
			[
				"synthetic",
				() => row("synthetic", "hf:zai-org/GLM-5.1", "openai-completions", "https://api.synthetic.new/openai/v1"),
				"authoritative:test",
				"hf:moonshotai/Kimi-K2.5",
			],
		] as const)(
			"an authoritative %s cache replaces the bundled models",
			(provider, cachedRow, fingerprint, bundledId) => {
				const cached = cachedRow();
				writeModelCache(provider, Date.now(), [cached], true, fingerprint, cacheDb);
				const registry = create();
				expect(providerModels(registry, provider).map(model => model.id)).toEqual([cached.id]);
				expect(registry.find(provider, bundledId)).toBeUndefined();
			},
		);

		test.each([
			["synthetic", "https://api.synthetic.new/openai/v1/models", "hf:zai-org/GLM-5.1", "hf:moonshotai/Kimi-K2.5"],
			["zhipu-coding-plan", "https://open.bigmodel.cn/api/coding/paas/v4/models", "glm-5.1", "glm-5.2"],
		])(
			"does not re-add bundled %s models after authoritative discovery",
			async (provider, url, discoveredId, bundledId) => {
				authStorage.keys.setRuntime(provider, `${provider}-test-key`);
				const registry = create(undefined, { fetch: routes({ [url]: listing(discoveredId) }).fetch });

				await registry.refreshProvider(provider, "online");

				expect(providerModels(registry, provider).map(model => model.id)).toEqual([discoveredId]);
				expect(registry.find(provider, bundledId)).toBeUndefined();
			},
		);

		test.each([
			["non-authoritative", 0, false],
			// 25h old > 24h TTL → stale even though authoritative.
			["stale", 25 * 60 * 60 * 1000, true],
		])("keeps bundled google-vertex fallback when the cached project catalog is %s", (_name, age, authoritative) => {
			writeModelCache("google-vertex", Date.now() - age, [vertexProjectModel()], authoritative, "", cacheDb);
			const ids = providerModels(create(), "google-vertex").map(model => model.id);
			expect(ids).toContain("zai-org/glm-4.7-maas");
			expect(ids.some(id => id.startsWith("gemini-"))).toBe(true);
		});

		test("hydrates only shared-catalog additions from cache", () => {
			const [bundled, ...rest] = getBundledModels("zai");
			if (!bundled) throw new Error("ZAI bundled catalog is empty");
			const staleBundled = {
				...bundled,
				name: "Stale cached name",
				contextWindow: bundled.contextWindow === 1 ? 2 : 1,
				maxTokens: bundled.maxTokens === 1 ? 2 : 1,
			};
			const probe = row("zai", "glm-experimental-probe", "anthropic-messages", "https://api.z.ai/api/anthropic", {
				reasoning: true,
				input: ["text", "image"],
				contextWindow: 1_000_000,
				maxTokens: 131_072,
			});
			writeModelCache("zai", Date.now(), [staleBundled, ...rest, probe], true, "merge-v3:stale-bundle", cacheDb);
			const registry = create();
			const { name, contextWindow, maxTokens } = bundled;
			expect(registry.find("zai", bundled.id)).toMatchObject({ name, contextWindow, maxTokens });
			expect(registry.find("zai", probe.id)).toMatchObject({ contextWindow: 1_000_000, maxTokens: 131_072 });
			const state = registry.getProviderDiscoveryState("zai");
			expect(state).toMatchObject({ status: "cached", optional: false, stale: false, source: "cache" });
		});

		test("reports static-only shared-catalog startup caches as bundled", () => {
			const policies = [
				["zai", { additive: true }],
				["anthropic", { authoritative: true, additive: true }],
			] as const;
			for (const [providerId, policy] of policies) {
				const bundledModels = getBundledModels(providerId);
				writeModelCache(
					providerId,
					Date.now(),
					bundledModels,
					false,
					fingerprintStaticModels(bundledModels, policy),
					cacheDb,
				);
			}
			const registry = create();
			for (const [providerId] of policies) {
				const bundledModel = getBundledModels(providerId)[0];
				if (!bundledModel) throw new Error(`${providerId} bundled catalog is empty`);
				expect(registry.find(providerId, bundledModel.id)).toBeDefined();
				const discovery = registry.getProviderDiscoveryState(providerId);
				expect(discovery).toMatchObject({ status: "unavailable", optional: false, stale: true, source: "bundled" });
				expect(discovery?.fetchedAt).toBeUndefined();
			}
		});
	});

	describe("a models.yml entry that fails validation", () => {
		const gateway = "https://gateway.example/v1";
		const onVendorHost = (model: Model<Api>) => new URL(model.baseUrl).host !== new URL(gateway).host;
		const listing: FetchImpl = async input => {
			const url = new URL(String(input));
			if (url.host === "catalog.stencil.so") return Response.json({});
			return Response.json({ data: [{ id: "claude-opus-5-5" }, { id: "claude-sonnet-4-5" }] });
		};
		// Neither the provider nor these declared models name an api, so each model fails validation.
		const withInvalidModels = () =>
			customProvider(undefined, gateway, "claude-opus-5-5", { id: "claude-gateway-only", name: "Gateway Only" });

		test("skips the invalid declared models alone; the provider keeps its gateway and key for every row", async () => {
			// The reference roster comes from its own auth store and directory, so no key it
			// installs can stand in for the key the registry under test must load.
			const referenceDir = path.join(tempDir, "reference");
			fs.mkdirSync(referenceDir);
			const referencePath = path.join(referenceDir, "models.json");
			const reference = { providers: { anthropic: customProvider(undefined, gateway) } };
			fs.writeFileSync(referencePath, JSON.stringify(reference));
			const referenceAuth = await AuthStorage.create(":memory:", { copilotBillingProbe: false });
			const expectedIds = providerModels(new ModelRegistry(referenceAuth, referencePath), "anthropic")
				.map(model => model.id)
				.sort();
			referenceAuth.close();
			expect(expectedIds.length).toBeGreaterThan(1);

			const registry = create({ anthropic: withInvalidModels() }, { fetch: listing });
			const expectRoster = async () => {
				const rows = providerModels(registry, "anthropic");
				expect(rows.map(model => model.id).sort()).toEqual(expectedIds);
				for (const row of rows) {
					expect(row.baseUrl).toBe(gateway);
					expect(await registry.getApiKey(row)).toBe("TEST_KEY");
				}
				expect(registry.find("anthropic", "claude-gateway-only")).toBeUndefined();
			};

			await expectRoster();
			await registry.refreshProvider("anthropic", "online");
			await expectRoster();
			const message = registry.getError()?.message;
			expect(message).toContain('Provider anthropic, model claude-opus-5-5: no "api" specified.');
			expect(message).toContain('Provider anthropic, model claude-gateway-only: no "api" specified.');
		});

		test("keeps a valid declared model next to an invalid one", () => {
			const valid = { id: "claude-gateway-extra", name: "Gateway Extra", api: "anthropic-messages" };
			const registry = create({ anthropic: customProvider(undefined, gateway, valid, "claude-gateway-only") });
			expect(registry.find("anthropic", "claude-gateway-extra")?.baseUrl).toBe(gateway);
			expect(registry.find("anthropic", "claude-gateway-only")).toBeUndefined();
			for (const row of providerModels(registry, "anthropic")) expect(row.baseUrl).toBe(gateway);
			expect(registry.getError()?.message).toContain("model claude-gateway-only");
		});

		test("skips a provider whose own fields are invalid; another provider keeps its redirect", () => {
			const registry = create({
				anthropic: customProvider(undefined, gateway),
				"broken-gateway": {
					...customProvider(undefined, "https://broken.example/v1"),
					discovery: { type: "openai-models-list" },
				},
			});
			const rows = providerModels(registry, "anthropic");
			expect(rows.length).toBeGreaterThan(1);
			for (const row of rows) expect(row.baseUrl).toBe(gateway);
			expect(registry.getError()?.message).toContain(
				'Provider broken-gateway: "api" or "type" is required when discovery is enabled at provider level.',
			);
			expect(registry.getDiscoverableProviders()).not.toContain("broken-gateway");
		});

		test("never puts a key an extension registers after a file error on a vendor-host row", async () => {
			const extensionKey = "EXTENSION_KEY";
			const registry = create({ anthropic: withInvalidModels() });
			registry.registerProvider("anthropic", {
				api: "anthropic-messages",
				baseUrl: gateway,
				apiKey: extensionKey,
				models: [
					{
						id: "claude-extension-1",
						name: "Claude Extension 1",
						input: ["text"],
						cost: ZERO_COST,
						contextWindow: 200_000,
						maxTokens: 8_192,
					},
				],
			});
			const rows = providerModels(registry, "anthropic");
			expect(rows.some(row => !onVendorHost(row))).toBe(true);
			for (const row of rows) {
				if (onVendorHost(row)) expect(await registry.getApiKey(row)).not.toBe(extensionKey);
			}
		});

		test("control: a provider at its own endpoint keeps it when a declared model is invalid", () => {
			const registry = create({
				anthropic: customProvider(undefined, "https://api.anthropic.com", "claude-gateway-only"),
			});
			const rows = providerModels(registry, "anthropic");
			expect(rows.length).toBeGreaterThan(1);
			for (const row of rows) expect(new URL(row.baseUrl).host).toBe("api.anthropic.com");
			expect(registry.getError()?.message).toContain("model claude-gateway-only");
		});
	});
});
