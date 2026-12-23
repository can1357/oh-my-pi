import { afterEach, beforeEach, describe, expect, setSystemTime, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	type Api,
	type AssistantMessageEventStream,
	clearCustomApis,
	Effort,
	type FetchImpl,
	getCustomApi,
	type Model,
} from "@oh-my-pi/pi-ai";
import { getOAuthProviders, unregisterOAuthProviders } from "@oh-my-pi/pi-ai/oauth";
import { getProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { supportsOutputTokenLimit } from "@oh-my-pi/pi-catalog/compat/output-limits";
import { resolveSideTurnCache } from "@oh-my-pi/pi-catalog/compat/side-turn-cache";
import { ModelRegistry, type ProviderConfigInput } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resolveCliModel } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { cfgExtendedContext } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { logger, removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";

type ModelSpec = NonNullable<ProviderConfigInput["models"]>[number];
type ModifyModels = NonNullable<NonNullable<ProviderConfigInput["oauth"]>["modifyModels"]>;

describe("ModelRegistry runtime provider registration", () => {
	let tempDir: string;
	let modelsJsonPath: string;
	let authStorage: AuthStorage;
	let registry: ModelRegistry;
	let fetchRequests: string[];

	// Reject every request so refresh("online") drives the full online discovery path with instant,
	// swallowed failures, leaving the bundled catalog plus runtime overlays.
	const offlineFetch: FetchImpl = input => {
		fetchRequests.push(String(input));
		return Promise.reject(new Error("network disabled in model-registry runtime test"));
	};

	beforeEach(async () => {
		fetchRequests = [];
		tempDir = path.join(os.tmpdir(), `pi-test-model-registry-runtime-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		modelsJsonPath = path.join(tempDir, "models.json");
		authStorage = await AuthStorage.create(":memory:");
		registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: offlineFetch });
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		clearCustomApis();
		for (const sourceId of ["ext://atomic", "ext://runtime", "ext://oauth"]) unregisterOAuthProviders(sourceId);
		authStorage.close();
		if (tempDir && fs.existsSync(tempDir)) removeSyncWithRetries(tempDir);
	});

	const baseModel: ModelSpec = {
		id: "runtime-model",
		name: "Runtime Model",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 8192,
	};
	const runtimeUrl = "https://runtime.example.com/v1";
	const streamSimple: NonNullable<ProviderConfigInput["streamSimple"]> = () =>
		({}) as unknown as AssistantMessageEventStream;

	const spec = (id: string, extra: Partial<ModelSpec> = {}): ModelSpec => ({ ...baseModel, id, ...extra });
	const runtime = (config: ProviderConfigInput = {}): ProviderConfigInput => ({
		baseUrl: runtimeUrl,
		apiKey: "RUNTIME_KEY",
		api: "openai-completions",
		...config,
	});
	const register = (provider: string, config: ProviderConfigInput, source = "ext://runtime", target = registry) =>
		target.registerProvider(provider, config, source);
	const freshCreds = () => ({ access: "access-token", refresh: "refresh-token", expires: Date.now() + 60_000 });
	const login = (provider: string) => authStorage.credentials.set(provider, { type: "oauth", ...freshCreds() });
	const oauthConfig = (
		provider: string,
		modifyModels?: ModifyModels,
		extra: ProviderConfigInput = {},
	): ProviderConfigInput => ({
		api: `custom-${provider}-api`,
		baseUrl: "https://example.invalid/",
		streamSimple,
		models: [baseModel],
		oauth: {
			name: `${provider} OAuth`,
			login: async () => freshCreds(),
			refreshToken: async credentials => credentials,
			getApiKey: credentials => credentials.access,
			modifyModels,
		},
		...extra,
	});
	/** Log in, then register an OAuth provider whose catalog hook is `modifyModels`. */
	async function project(provider: string, modifyModels: ModifyModels, extra?: ProviderConfigInput): Promise<void> {
		await login(provider);
		register(provider, oauthConfig(provider, modifyModels, extra), "ext://oauth");
	}
	const withConfig = (providers: Record<string, unknown>, fetch = offlineFetch) => {
		fs.writeFileSync(modelsJsonPath, JSON.stringify({ providers }));
		return new ModelRegistry(authStorage, modelsJsonPath, { fetch });
	};
	const getProviderModels = (target: ModelRegistry, provider: string) =>
		target.getAll().filter(model => model.provider === provider);
	const ids = (provider: string) => getProviderModels(registry, provider).map(model => model.id);
	const firstAnthropic = () => {
		const model = registry.getAll().find(candidate => candidate.provider === "anthropic");
		if (!model) throw new Error("Expected bundled anthropic model");
		return model;
	};

	async function expectHeader(provider: string, header: string, value: string | undefined, target = registry) {
		for (const model of getProviderModels(target, provider)) {
			expect((await target.resolveModelHeaders(model))?.[header]).toBe(value);
		}
	}

	/** Runs `check` before and after a full offline refresh and a provider-scoped offline refresh. */
	async function acrossRefresh(provider: string, check: () => unknown, target = registry): Promise<void> {
		await check();
		await target.refresh("offline");
		await check();
		await target.refreshProvider(provider, "offline");
		await check();
	}

	const expectTransport = (provider: string, id: string, baseUrl: string, header: string, value?: string) =>
		acrossRefresh(provider, async () => {
			const model = registry.find(provider, id);
			expect(model?.baseUrl).toBe(baseUrl);
			expect(model && (await registry.resolveModelHeaders(model))?.[header]).toBe(value);
		});

	async function drainMicrotasksUntil(predicate: () => boolean, errorMessage: string): Promise<void> {
		for (let i = 0; i < 1000; i++) {
			if (predicate()) return;
			await Promise.resolve();
		}
		throw new Error(errorMessage);
	}

	test("does not discover ClinePass without credentials", async () => {
		vi.spyOn(authStorage.keys, "peek").mockResolvedValue(undefined);
		await registry.refresh("online");
		expect(fetchRequests).not.toContain("https://api.cline.bot/api/v1/ai/cline/recommended-models");
		expect(registry.find("cline-pass", "kimi-k3")).toBeDefined();
	});

	test("validates provider config before mutating custom API state", () => {
		const anthropicCount = getProviderModels(registry, "anthropic").length;
		const invalid: ProviderConfigInput = {
			api: "custom-atomic-api",
			apiKey: "RUNTIME_KEY",
			streamSimple,
			models: [spec("broken")],
		};
		expect(() => register("atomic-provider", invalid, "ext://atomic")).toThrow(
			'Provider atomic-provider: "baseUrl" is required when defining custom models.',
		);
		expect(getCustomApi("custom-atomic-api")).toBeUndefined();
		expect(getProviderModels(registry, "anthropic")).toHaveLength(anthropicCount);
	});

	test("runtime models, their fields, API keys and custom APIs survive offline and online refresh", async () => {
		process.env.TEST_RUNTIME_KEY = "test-value";
		const gatewayUrl = "https://gateway.example.com/v1";
		const shape = { variant: "11on16-bw", frameSize: 1932 };
		const isImage = (model: Model<Api>) => model.provider === "my-gateway" && model.id === "gpt-image-2";
		register(
			"my-gateway",
			runtime({
				baseUrl: gatewayUrl,
				models: [
					spec("gpt-image-2", { api: "openai-images", kind: "image" }),
					spec("gemini-3.5-flash", { snapcompactShape: shape }),
				],
			}),
		);
		register(
			"custom-provider",
			runtime({ apiKey: "TEST_RUNTIME_KEY", api: "custom-runtime-api", streamSimple, models: [baseModel] }),
			"ext://b",
		);
		const check = () => {
			expect(registry.getAvailable("image").some(isImage)).toBe(true);
			expect(registry.getAll().some(isImage)).toBe(false);
			expect(registry.find("my-gateway", "gemini-3.5-flash")).toMatchObject({
				snapcompactShape: shape,
				baseUrl: gatewayUrl,
				api: "openai-completions",
			});
			expect(registry.find("custom-provider", "runtime-model")?.api).toBe("custom-runtime-api");
			expect(registry.authStorage.keys.source("custom-provider")).toBeDefined();
			expect(getCustomApi("custom-runtime-api")).toBeDefined();
		};
		try {
			check();
			await registry.refresh("offline");
			check();
			await registry.refresh("online");
			check();
		} finally {
			delete process.env.TEST_RUNTIME_KEY;
		}
	});

	test("fetchDynamicModels drops a row whose api cannot serve its kind", async () => {
		register(
			"my-gateway",
			runtime({
				fetchDynamicModels: async () => [
					spec("mismatched", { api: "openai-images", kind: "chat" }),
					spec("gpt-image-2", { api: "openai-images" }),
				],
			}),
		);
		await registry.refreshRuntimeProviders("online");
		expect(registry.find("my-gateway", "mismatched")).toBeUndefined();
		expect(registry.find("my-gateway", "gpt-image-2")).toMatchObject({ kind: "image" });
	});

	test("refreshRuntimeProviders refetches an extension catalog once it is past the TTL", async () => {
		const served = ["old-model"];
		register("ttl-gateway", runtime({ fetchDynamicModels: async () => served.map(id => spec(id)) }));
		const startedAt = Date.now();
		try {
			setSystemTime(new Date(startedAt));
			await registry.refreshRuntimeProviders();
			served.push("new-model");
			await registry.refreshRuntimeProviders();
			expect(registry.find("ttl-gateway", "new-model")).toBeUndefined();

			setSystemTime(new Date(startedAt + 3 * 60 * 60 * 1000));
			await registry.refreshRuntimeProviders();
			expect(registry.find("ttl-gateway", "new-model")).toBeDefined();
		} finally {
			setSystemTime();
		}
	});

	test("runtime reroutes and saved transport overrides rebuild OpenAI's inferred computer capability", async () => {
		const proxyBaseUrl = "https://runtime-proxy.example.com/v1";
		const computerUse = () => registry.find("openai", "gpt-5.4")?.supportsComputerUse;
		expect(computerUse()).toBe(true);
		register("openai", { baseUrl: proxyBaseUrl });
		await acrossRefresh("openai", () => expect(computerUse()).toBe(false));
		registry.clearSourceRegistrations("ext://runtime");
		expect(computerUse()).toBe(true);

		// config.models re-registration after a saved transport override keeps the proxy URL.
		register("openai", { baseUrl: proxyBaseUrl });
		register(
			"openai",
			runtime({ baseUrl: "https://api.openai.com/v1", api: "openai-responses", models: [spec("gpt-5.4")] }),
		);
		expect(registry.find("openai", "gpt-5.4")).toMatchObject({ baseUrl: proxyBaseUrl, supportsComputerUse: false });
		expect(registry.find("openai", "gpt-5.4")?.supportsComputerUseConfig).toBeUndefined();
	});

	test("fixed runtime models use provider transport across refresh until an ordinary registration restores per-model URLs", async () => {
		const gatewayUrl = "https://gateway.example.com/v1";
		const modelUrl = "https://model.example/v1";
		register("runtime-gateway", runtime({ baseUrl: gatewayUrl, transport: "pi-native", models: [baseModel] }));
		expect(registry.find("runtime-gateway", baseModel.id)).toMatchObject({
			baseUrl: gatewayUrl,
			transport: "pi-native",
		});
		await registry.refresh("offline");
		expect(registry.find("runtime-gateway", baseModel.id)?.transport).toBe("pi-native");

		register("runtime-gateway", runtime({ models: [baseModel, spec("special", { baseUrl: modelUrl })] }));
		expect(registry.find("runtime-gateway", baseModel.id)?.baseUrl).toBe(runtimeUrl);
		expect(registry.find("runtime-gateway", "special")?.baseUrl).toBe(modelUrl);
		expect(registry.find("runtime-gateway", "special")?.transport).toBeUndefined();
	});

	test("fixed gateway re-registration keeps the URL, bearer and roster from the same registration", async () => {
		const provider = "runtime-gateway";
		const requests: Array<[string, string | null]> = [];
		const fetch: FetchImpl = async (input, init) => {
			const request = new Request(input instanceof Request ? input.url : String(input), init);
			requests.push([request.url, request.headers.get("Authorization")]);
			return Response.json({ models: [{ ...spec("account-only"), provider, api: "openai-completions" }] });
		};
		const registerGateway = (target: ModelRegistry, baseUrl: string, apiKey: string) =>
			register(
				provider,
				runtime({ baseUrl, apiKey, transport: "pi-native", models: [baseModel] }),
				undefined,
				target,
			);
		const secondUrl = "https://second-gateway.example";

		const first = new ModelRegistry(authStorage, modelsJsonPath, { fetch });
		registerGateway(first, "https://first-gateway.example", "first-key");
		registerGateway(first, secondUrl, "second-key");
		const fixed = first.find(provider, baseModel.id);
		if (!fixed) throw new Error("Expected fixed gateway model");
		expect(fixed.baseUrl).toBe(secondUrl);
		expect(await first.getApiKey(fixed)).toBe("second-key");
		await first.refreshProvider(provider, "online");
		expect(requests).toEqual([[`${secondUrl}/v1/pi/models`, "Bearer second-key"]]);
		expect(first.find(provider, "account-only")).toBeDefined();

		const reopened = new ModelRegistry(authStorage, modelsJsonPath, { fetch });
		registerGateway(reopened, secondUrl, "second-key");
		await reopened.refreshProvider(provider, "offline");
		expect(reopened.find(provider, "account-only")).toBeDefined();
		registerGateway(reopened, secondUrl, "another-key");
		await reopened.refreshProvider(provider, "offline");
		expect(reopened.find(provider, "account-only")).toBeUndefined();
		expect(requests).toHaveLength(1);
	});

	test.each<[string, ProviderConfigInput, string, string]>([
		[
			"headers",
			{ headers: { "X-Runtime-Provider-Header": "runtime-header" } },
			"X-Runtime-Provider-Header",
			"runtime-header",
		],
		["authHeader", { apiKey: "RUNTIME_AUTH_KEY", authHeader: true }, "Authorization", "Bearer RUNTIME_AUTH_KEY"],
	])("%s-only overrides apply to existing provider models across refresh", async (_, config, header, value) => {
		expect(getProviderModels(registry, "anthropic").length).toBeGreaterThan(1);
		register("anthropic", config);
		await acrossRefresh("anthropic", () => expectHeader("anthropic", header, value));
		registry.clearSourceRegistrations("ext://runtime");
		await expectHeader("anthropic", header, undefined);
	});

	test("registerProvider keeps runtime header objects live for request-time reads", async () => {
		const providerHeaders: Record<string, string> = { "X-Request-ID": "request-1" };
		const modelHeaders: Record<string, string> = { "X-Message-ID": "message-1" };
		register(
			"runtime-provider",
			runtime({ headers: providerHeaders, models: [{ ...baseModel, headers: modelHeaders }] }),
		);
		Object.assign(providerHeaders, { "X-Request-ID": "request-2", "X-Turn-ID": "turn-2" });
		Object.assign(modelHeaders, { "X-Message-ID": "message-2", "X-Model-Turn-ID": "model-turn-2" });

		const model = registry.find("runtime-provider", "runtime-model");
		if (!model) throw new Error("Expected runtime model");
		expect(await registry.resolveModelHeaders(model)).toEqual({ ...providerHeaders, ...modelHeaders });
	});

	test("registerProvider applies remoteCompaction-only overrides to existing provider models across refresh", async () => {
		const endpoint = "https://runtime.example.com/v1/compact";
		expect(getProviderModels(registry, "anthropic").length).toBeGreaterThan(1);
		register("anthropic", { remoteCompaction: { enabled: false, endpoint } });
		await acrossRefresh("anthropic", () => {
			for (const model of getProviderModels(registry, "anthropic")) {
				expect(model.remoteCompaction).toMatchObject({ enabled: false, endpoint });
			}
		});
		registry.clearSourceRegistrations("ext://runtime");
		for (const model of getProviderModels(registry, "anthropic")) {
			expect(model.remoteCompaction?.endpoint).not.toBe(endpoint);
		}
	});

	test("refreshRuntimeProviders preserves model-level remoteCompaction over provider defaults", async () => {
		const modelEndpoint = "https://runtime.example.com/v1/responses/model-compact";
		register(
			"dynamic-compact-provider",
			runtime({
				api: "openai-responses",
				remoteCompaction: {
					enabled: true,
					api: "openai-responses",
					endpoint: "https://runtime.example.com/v1/responses/provider-compact",
					model: "provider-compact",
				},
				fetchDynamicModels: async () => [
					spec("dynamic-compact-model", { remoteCompaction: { endpoint: modelEndpoint, model: "model-compact" } }),
				],
			}),
		);
		await registry.refreshRuntimeProviders("online");
		expect(registry.find("dynamic-compact-provider", "dynamic-compact-model")?.remoteCompaction).toEqual({
			enabled: true,
			api: "openai-responses",
			endpoint: modelEndpoint,
			model: "model-compact",
		});
	});

	test("mirrors reordered, replaced and removed discovery rows across source cleanup", async () => {
		let firstIds = ["first-runtime-provider-model", "first-retained"];
		register(
			"first-runtime-provider",
			runtime({ models: [], fetchDynamicModels: async () => firstIds.map(id => spec(id)) }),
			"ext://first",
		);
		register(
			"second-runtime-provider",
			runtime({ models: [], fetchDynamicModels: async () => [spec("second-runtime-provider-model")] }),
			"ext://second",
		);
		await registry.refreshRuntimeProviders("online");
		const runtimeIds = (catalog: ModelRegistry) =>
			catalog
				.getAll()
				.filter(model => model.provider.endsWith("-runtime-provider"))
				.map(model => model.id);
		const mirror = new ModelRegistry(authStorage, modelsJsonPath, { owner: registry });
		const { snapshot, unsubscribe } = registry.subscribeMirror(batch => mirror.applyMirrorBatch(batch));
		try {
			mirror.applyMirrorBatch(snapshot);
			expect(runtimeIds(mirror)).toEqual([...firstIds, "second-runtime-provider-model"]);
			await registry.refreshDiscoverableProviders(["first-runtime-provider"], "online");
			expect(runtimeIds(mirror)).toEqual(runtimeIds(registry));

			firstIds = ["first-new", "first-retained"];
			await registry.refreshDiscoverableProviders(["first-runtime-provider"], "online");
			expect(runtimeIds(mirror)).toEqual(["second-runtime-provider-model", ...firstIds]);

			registry.clearSourceRegistrations("ext://second");
			await Promise.resolve(); // coalesced delivery
			expect(runtimeIds(mirror)).toEqual(firstIds);
		} finally {
			unsubscribe();
		}
	});

	test("a mirror resolves the same catalog metrics when one id names two models", async () => {
		// Live discovery classifies DeepSeek's own `deepseek-v4-flash` as V4.1 and Aimlapi's as V4; both carry V4's baked speed.
		for (const provider of ["deepseek", "aimlapi"])
			authStorage.credentials.set(provider, { type: "api_key", key: "k" });
		const owner = new ModelRegistry(authStorage, modelsJsonPath, {
			fetch: async input => {
				const url = String(input);
				if (url === "https://api.deepseek.com/models" || url === "https://api.aimlapi.com/v1/models") {
					return Response.json({ data: [{ id: "deepseek-v4-flash", tool_call: true }] });
				}
				throw new Error("network disabled in model-registry runtime test");
			},
		});
		await owner.refresh("online");
		const mirror = new ModelRegistry(authStorage, modelsJsonPath, { owner });
		const { snapshot, unsubscribe } = owner.subscribeMirror(batch => mirror.applyMirrorBatch(batch));
		mirror.applyMirrorBatch(snapshot);
		unsubscribe();
		const metrics = (target: ModelRegistry) => {
			const model = target.find("deepseek", "deepseek-v4-flash");
			return [model?.identity.revision, model?.int, model?.tps];
		};
		const [revision, int, tps] = metrics(owner);
		expect(revision).toBe("4.1.0");
		expect(int).toBeDefined();
		expect(tps).toBeDefined();
		expect(metrics(mirror)).toEqual([revision, int, tps]);
	});

	test("awaitBackgroundRefresh waits for in-flight runtime provider discovery", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		registry.registerProvider(
			"pending-runtime-provider",
			{
				baseUrl: "https://runtime.example.com/v1",
				apiKey: "RUNTIME_KEY",
				api: "openai-completions",
				fetchDynamicModels: async () => {
					started.resolve();
					await release.promise;
					return [baseModel];
				},
			},
			"ext://runtime",
		);
		const refresh = registry.refreshRuntimeProviders("online");
		await started.promise;
		let settled = false;
		const waiting = registry.awaitBackgroundRefresh().then(() => {
			settled = true;
		});
		try {
			await Promise.resolve();
			expect(settled).toBe(false);
			release.resolve();
			await waiting;
			expect(registry.find("pending-runtime-provider", baseModel.id)).toBeDefined();
		} finally {
			release.resolve();
			await refresh;
		}
	});

	test("awaitBackgroundRefresh snapshots discovery without waiting for later work", async () => {
		const firstStarted = Promise.withResolvers<void>();
		const secondStarted = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		const releaseSecond = Promise.withResolvers<void>();
		for (const [name, started, release] of [
			["first-runtime-provider", firstStarted, releaseFirst],
			["second-runtime-provider", secondStarted, releaseSecond],
		] as const) {
			registry.registerProvider(
				name,
				{
					baseUrl: "https://runtime.example.com/v1",
					apiKey: "RUNTIME_KEY",
					api: "openai-completions",
					fetchDynamicModels: async () => {
						started.resolve();
						await release.promise;
						return [baseModel];
					},
				},
				"ext://runtime",
			);
		}
		const first = registry.refreshDiscoverableProviders(["first-runtime-provider"], "online");
		await firstStarted.promise;
		const waiting = registry.awaitBackgroundRefresh();
		let secondSettled = false;
		const second = registry.refreshDiscoverableProviders(["second-runtime-provider"], "online").then(() => {
			secondSettled = true;
		});
		try {
			await secondStarted.promise;
			releaseFirst.resolve();
			await waiting;
			expect(secondSettled).toBe(false);
			expect(registry.find("first-runtime-provider", baseModel.id)).toBeDefined();
			expect(registry.find("second-runtime-provider", baseModel.id)).toBeUndefined();
		} finally {
			releaseFirst.resolve();
			releaseSecond.resolve();
			await Promise.all([first, second]);
		}
	});

	test("awaitBackgroundRefresh includes offline runtime cache hydration from its entry", async () => {
		const config: ProviderConfigInput = {
			baseUrl: "https://runtime.example.com/v1",
			apiKey: "RUNTIME_KEY",
			api: "openai-completions",
			fetchDynamicModels: vi.fn(async () => [baseModel]),
		};
		registry.registerProvider("cached-runtime-provider", config, "ext://runtime");
		await registry.refreshRuntimeProviders("online");
		registry.clearSourceRegistrations("ext://runtime");
		registry.registerProvider("cached-runtime-provider", config, "ext://runtime");
		expect(registry.find("cached-runtime-provider", baseModel.id)).toBeUndefined();
		const hydration = registry.refreshRuntimeProviders("offline");
		try {
			await registry.awaitBackgroundRefresh();
			expect(registry.find("cached-runtime-provider", baseModel.id)).toBeDefined();
			expect(config.fetchDynamicModels).toHaveBeenCalledTimes(1);
		} finally {
			await hydration;
		}
	});

	test("source replacement preserves rebound catalogs but removes omitted providers and inactive sources", async () => {
		const config: ProviderConfigInput = {
			baseUrl: "https://runtime.example.com/v1",
			apiKey: "RUNTIME_KEY",
			api: "openai-completions",
			fetchDynamicModels: vi.fn(async () => [baseModel]),
		};
		registry.registerProvider("kept-runtime-provider", config, "ext://runtime");
		registry.registerProvider("removed-runtime-provider", config, "ext://runtime");
		await registry.refreshRuntimeProviders("online");
		const replacement = registry.replaceSourceRegistrations(
			["ext://runtime"],
			[{ name: "kept-runtime-provider", config, sourceId: "ext://runtime" }],
		);
		expect(registry.find("kept-runtime-provider", baseModel.id)).toBeDefined();
		try {
			await registry.awaitBackgroundRefresh();
			expect(registry.find("kept-runtime-provider", baseModel.id)).toBeDefined();
			expect(registry.find("removed-runtime-provider", baseModel.id)).toBeUndefined();
			expect(config.fetchDynamicModels).toHaveBeenCalledTimes(2);
		} finally {
			await replacement;
		}
		await registry.replaceSourceRegistrations([], []);
		expect(registry.find("kept-runtime-provider", baseModel.id)).toBeUndefined();
	});

	test("a removed source cannot be restored by its old in-flight discovery", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		registry.registerProvider(
			"removed-pending-provider",
			{
				baseUrl: "https://runtime.example.com/v1",
				apiKey: "RUNTIME_KEY",
				api: "openai-completions",
				fetchDynamicModels: async () => {
					started.resolve();
					await release.promise;
					return [baseModel];
				},
			},
			"ext://runtime",
		);
		const refresh = registry.refreshRuntimeProviders("online");
		await started.promise;
		try {
			await registry.replaceSourceRegistrations([], []);
		} finally {
			release.resolve();
			await refresh;
		}
		expect(registry.find("removed-pending-provider", baseModel.id)).toBeUndefined();
		expect(registry.getProviderDiscoveryState("removed-pending-provider")).toBeUndefined();
	});

	test("a rebound source keeps the rows its in-flight discovery returns", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const config: ProviderConfigInput = {
			baseUrl: "https://runtime.example.com/v1",
			apiKey: "RUNTIME_KEY",
			api: "openai-completions",
			fetchDynamicModels: async () => {
				started.resolve();
				await release.promise;
				return [baseModel];
			},
		};
		registry.registerProvider("rebound-pending-provider", config, "ext://runtime");
		const refresh = registry.refreshRuntimeProviders("online");
		await started.promise;
		try {
			await registry.replaceSourceRegistrations(
				["ext://runtime"],
				[{ name: "rebound-pending-provider", config, sourceId: "ext://runtime" }],
			);
		} finally {
			release.resolve();
			await refresh;
		}
		expect(registry.find("rebound-pending-provider", baseModel.id)).toBeDefined();
	});

	test("a provider handed to another source drops its old owner's in-flight discovery", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const runtime = {
			baseUrl: "https://runtime.example.com/v1",
			apiKey: "RUNTIME_KEY",
			api: "openai-completions",
		} satisfies ProviderConfigInput;
		registry.registerProvider(
			"handoff-pending-provider",
			{
				...runtime,
				fetchDynamicModels: async () => {
					started.resolve();
					await release.promise;
					return [baseModel];
				},
			},
			"ext://old-owner",
		);
		const refresh = registry.refreshRuntimeProviders("online");
		await started.promise;
		try {
			registry.registerProvider(
				"handoff-pending-provider",
				{ ...runtime, fetchDynamicModels: async () => [] },
				"ext://new-owner",
			);
		} finally {
			release.resolve();
			await refresh;
		}
		expect(registry.find("handoff-pending-provider", baseModel.id)).toBeUndefined();
	});

	test("a provider handed to another source while its fetched discovery waits to land drops its old owner's rows", async () => {
		const providerName = "handoff-landing-provider";
		const runtime = {
			baseUrl: "https://runtime.example.com/v1",
			apiKey: "RUNTIME_KEY",
			api: "openai-completions",
		} satisfies ProviderConfigInput;
		registry.registerProvider(
			providerName,
			{ ...runtime, fetchDynamicModels: async () => [baseModel] },
			"ext://old-owner",
		);
		// Every clock reading spends a whole merge slice, so the fetched pass lands behind macrotasks.
		let clock = 0;
		const clockSpy = vi.spyOn(performance, "now").mockImplementation(() => {
			clock += 10;
			return clock;
		});
		try {
			let settled = false;
			const refresh = registry.refreshRuntimeProviders("online").finally(() => {
				settled = true;
			});
			while (!settled && registry.getProviderDiscoveryState(providerName)?.status !== "ok") {
				const { promise, resolve } = Promise.withResolvers<void>();
				setImmediate(resolve);
				await promise;
			}
			// Fetched but not landed: the handoff falls between the fetch and the land.
			expect(settled).toBe(false);
			expect(registry.find(providerName, baseModel.id)).toBeUndefined();
			registry.registerProvider(providerName, { ...runtime, fetchDynamicModels: async () => [] }, "ext://new-owner");
			await refresh;
		} finally {
			clockSpy.mockRestore();
		}
		expect(registry.find(providerName, baseModel.id)).toBeUndefined();
	});

	/** A config whose fetch reports when it starts, then holds until released. */
	const heldFetch = (rows: ModelSpec[]) => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const fetchDynamicModels = async () => {
			started.resolve();
			await release.promise;
			return rows;
		};
		return { started: started.promise, release: release.resolve, fetchDynamicModels };
	};

	test("a provider handed to another source does not hydrate the discovery its old owner had in flight", async () => {
		const provider = "handoff-cached-provider";
		const old = heldFetch([spec("old-owner-model")]);
		register(provider, runtime({ fetchDynamicModels: old.fetchDynamicModels }), "ext://old-owner");
		const refresh = registry.refreshRuntimeProviders("online");
		await old.started;
		const fetchNew = vi.fn(async () => [spec("new-owner-model")]);
		register(provider, runtime({ fetchDynamicModels: fetchNew }), "ext://new-owner");
		old.release();
		await refresh;

		await registry.refreshRuntimeProviders("offline");
		expect(ids(provider)).toEqual([]);
		await registry.refreshRuntimeProviders();
		expect(fetchNew).toHaveBeenCalledTimes(1);
		expect(ids(provider)).toEqual(["new-owner-model"]);
	});

	for (const change of ["removed", "handed to another source", "registered again with another baseUrl"] as const) {
		test(`an extension's discoverModels result is dropped once its provider is ${change}`, async () => {
			const provider = "groq";
			await authStorage.credentials.set(provider, { type: "api_key", key: "groq-key" });
			const started = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const discoverModels = async () => {
				started.resolve();
				await release.promise;
				return [
					{
						...spec("old-hook-model"),
						provider,
						api: "openai-completions" as const,
						baseUrl: runtimeUrl,
					},
				];
			};
			register(provider, { discoverModels }, "ext://old-owner");
			const refresh = registry.refreshProvider(provider, "online");
			await started.promise;
			if (change === "removed") registry.clearSourceRegistrations("ext://old-owner");
			else if (change === "handed to another source")
				register(provider, { discoverModels: async () => null }, "ext://new-owner");
			else register(provider, { baseUrl: runtimeUrl, discoverModels: async () => null }, "ext://old-owner");
			release.resolve();
			await refresh;
			expect(registry.find(provider, "old-hook-model")).toBeUndefined();
			await registry.refreshProvider(provider, "offline");
			expect(registry.find(provider, "old-hook-model")).toBeUndefined();
		});
	}

	const scored = (provider: string, id: string, int: number) => ({
		...spec(id),
		int,
		provider,
		api: "openai-completions" as const,
		baseUrl: runtimeUrl,
	});

	test("a score from a handed-over discoverModels hook does not override the new owner's", async () => {
		const provider = "groq";
		await authStorage.credentials.set(provider, { type: "api_key", key: "groq-key" });
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const discoverOld = async () => {
			started.resolve();
			await release.promise;
			return [scored(provider, "scored-model", 90)];
		};
		register(provider, { discoverModels: discoverOld }, "ext://old-owner");
		const refresh = registry.refreshProvider(provider, "online");
		await started.promise;
		register(provider, { discoverModels: async () => [scored(provider, "scored-model", 50)] }, "ext://new-owner");
		release.resolve();
		await refresh;
		await registry.refreshProvider(provider, "online");
		expect(registry.find(provider, "scored-model")?.int).toBe(50);
	});

	test("a full pass drops the score of a hook handed over after its rows landed early", async () => {
		for (const provider of ["groq", "cerebras"])
			await authStorage.credentials.set(provider, { type: "api_key", key: "provider-key" });
		const release = Promise.withResolvers<void>();
		const discoverSlow = async () => {
			await release.promise;
			return [scored("cerebras", "slow-model", 70)];
		};
		register("groq", { discoverModels: async () => [scored("groq", "scored-model", 90)] }, "ext://old-owner");
		register("cerebras", { discoverModels: discoverSlow }, "ext://slow");
		const landedEarly = Promise.withResolvers<void>();
		const unsubscribe = registry.onCatalogLanded(() => {
			if (registry.find("groq", "scored-model")) landedEarly.resolve();
		});
		const refresh = registry.refresh("online");
		await landedEarly.promise;
		unsubscribe();
		register("groq", { discoverModels: async () => [scored("groq", "scored-model", 50)] }, "ext://new-owner");
		release.resolve();
		await refresh;
		expect(registry.find("cerebras", "slow-model")?.int).toBe(70);
		await registry.refreshProvider("groq", "online");
		expect(registry.find("groq", "scored-model")?.int).toBe(50);
	});

	for (const provider of ["openai-codex", "kiro"]) {
		test(`${provider} lands both hooks one source registers with different settings`, async () => {
			await authStorage.credentials.set(provider, { type: "api_key", key: "provider-key" });
			const roster = { ...spec("roster-model"), provider, api: "openai-completions" as const, baseUrl: runtimeUrl };
			register(provider, { discoverModels: async () => [roster] }, "ext://runtime");
			register(provider, runtime({ fetchDynamicModels: async () => [spec("dynamic-model")] }), "ext://runtime");
			await registry.refreshProvider(provider, "online");
			expect(ids(provider)).toEqual(expect.arrayContaining(["roster-model", "dynamic-model"]));
			expect(registry.getProviderDiscoveryState(provider)?.status).toBe("ok");
		});
	}

	test("source replacement does not keep live rows of a discoverModels hook it leaves out", async () => {
		const provider = "openai-codex";
		await authStorage.credentials.set(provider, { type: "api_key", key: "provider-key" });
		// The cache cannot restore per-model headers, so only kept live rows could still list this model.
		const roster = {
			...spec("roster-model", { headers: { "X-Roster": "old" } }),
			provider,
			api: "openai-completions" as const,
			baseUrl: runtimeUrl,
		};
		const config = runtime({ fetchDynamicModels: async () => [spec("dynamic-model")] });
		register(provider, { ...runtime(), discoverModels: async () => [roster] }, "ext://runtime");
		register(provider, config, "ext://runtime");
		await registry.refreshProvider(provider, "online");
		expect(ids(provider)).toContain("roster-model");
		await registry.replaceSourceRegistrations(
			["ext://runtime"],
			[{ name: provider, config, sourceId: "ext://runtime" }],
		);
		expect(ids(provider)).not.toContain("roster-model");
	});

	test("overlapping source replacements apply in call order", async () => {
		const provider = "overlapping-provider";
		const config = runtime({ fetchDynamicModels: async () => [baseModel] });
		const older = registry.replaceSourceRegistrations(
			["ext://runtime"],
			[{ name: provider, config, sourceId: "ext://runtime" }],
		);
		const newer = registry.replaceSourceRegistrations([], []);
		await Promise.all([older, newer]);
		expect(registry.getDiscoveryProviderId(provider)).toBeUndefined();
	});

	test("a provider unregistered while a source replacement hydrates stays removed", async () => {
		const provider = "unregistered-provider";
		const config = runtime({ fetchDynamicModels: async () => [baseModel] });
		const replacement = registry.replaceSourceRegistrations(
			["ext://runtime"],
			[{ name: provider, config, sourceId: "ext://runtime" }],
		);
		registry.unregisterProvider(provider);
		await replacement;
		expect(registry.getDiscoveryProviderId(provider)).toBeUndefined();
	});

	test("source replacement keeps live rows whose headers the cache cannot restore", async () => {
		const provider = "header-bearing-provider";
		// A child session runs the extension factory again: equal config, new closures.
		const config = () =>
			runtime({
				fetchDynamicModels: async () => [spec("plain"), spec("with-headers", { headers: { "x-model": "secret" } })],
			});
		register(provider, config());
		await registry.refreshRuntimeProviders("online");
		const requestHeaders = async () => {
			const model = registry.find(provider, "with-headers");
			return model && (await registry.resolveModelHeaders(model));
		};
		expect(await requestHeaders()).toMatchObject({ "x-model": "secret" });
		const replacement = registry.replaceSourceRegistrations(
			["ext://runtime"],
			[{ name: provider, config: config(), sourceId: "ext://runtime" }],
		);
		expect(ids(provider)).toEqual(["plain", "with-headers"]);
		await replacement;
		expect(ids(provider)).toEqual(["plain", "with-headers"]);
		expect(await requestHeaders()).toMatchObject({ "x-model": "secret" });
		expect(registry.getProviderDiscoveryState(provider)?.status).toBe("ok");
	});

	for (const reload of ["the replacement itself", "an unrelated provider's removal before it"]) {
		test(`source replacement applies a models.yml override edited since the rows landed, reloaded by ${reload}`, async () => {
			const provider = "tenant-provider";
			const withTenant = (tenant: string) => ({ [provider]: { headers: { "x-tenant": tenant } } });
			const target = withConfig(withTenant("old"));
			const config = () => runtime({ fetchDynamicModels: async () => [spec("tenant-model")] });
			register(provider, config(), "ext://runtime", target);
			register("unrelated-provider", runtime({ models: [baseModel] }), "ext://atomic", target);
			await target.refreshRuntimeProviders("online");
			const tenant = async () => {
				const model = target.find(provider, "tenant-model");
				return model && (await target.resolveModelHeaders(model))?.["x-tenant"];
			};
			expect(await tenant()).toBe("old");

			fs.writeFileSync(modelsJsonPath, JSON.stringify({ providers: withTenant("new") }));
			if (reload !== "the replacement itself") target.unregisterProvider("unrelated-provider");
			await target.replaceSourceRegistrations(
				["ext://runtime"],
				[{ name: provider, config: config(), sourceId: "ext://runtime" }],
			);
			expect(await tenant()).toBe("new");
		});
	}

	for (const { setting, extra, header, value } of [
		{ setting: "provider header", extra: { headers: { "x-project": "a" } }, header: "x-project", value: "a" },
		{ setting: "authHeader", extra: { authHeader: true }, header: "Authorization", value: "Bearer RUNTIME_KEY" },
	]) {
		for (const calls of ["one call", "separate calls"]) {
			test(`source replacement drops a removed ${setting} from a live row built on a static one, registered in ${calls}`, async () => {
				const provider = "static-reference-provider";
				// The live id finds the static row by case-folded lookup and inherits its headers,
				// but the static row does not replace it in the catalog.
				const registrations = (settings: ProviderConfigInput) => {
					const fixed = { models: [spec("Acme-Large")], ...settings };
					const dynamic = { fetchDynamicModels: async () => [spec("acme-large")] };
					const configs = calls === "one call" ? [{ ...fixed, ...dynamic }] : [fixed, dynamic];
					return configs.map(config => ({ name: provider, config: runtime(config), sourceId: "ext://runtime" }));
				};
				for (const { config } of registrations(extra)) register(provider, config);
				await registry.refreshRuntimeProviders("online");
				expect(ids(provider)).toContain("acme-large");
				await expectHeader(provider, header, value);

				await registry.replaceSourceRegistrations(["ext://runtime"], registrations({}));
				expect(ids(provider)).toContain("acme-large");
				await expectHeader(provider, header, undefined);
			});
		}
	}

	test("source replacement drops live rows built from a different endpoint", async () => {
		const provider = "moved-provider";
		const fetchDynamicModels = async () => [spec("with-headers", { headers: { "x-model": "secret" } })];
		register(provider, runtime({ fetchDynamicModels }));
		await registry.refreshRuntimeProviders("online");
		await registry.replaceSourceRegistrations(
			["ext://runtime"],
			[
				{
					name: provider,
					config: runtime({ baseUrl: "https://moved.example.com/v1", fetchDynamicModels }),
					sourceId: "ext://runtime",
				},
			],
		);
		expect(ids(provider)).toEqual([]);
	});

	test("source replacement drops live rows built under different optional rules", async () => {
		const provider = "optional-rules-provider";
		const fetchDynamicModels = async () => [spec("with-headers", { headers: { "x-model": "secret" } })];
		const replaceWith = (sideTurnCache: string) =>
			registry.replaceSourceRegistrations(
				["ext://runtime"],
				[
					{
						name: provider,
						config: runtime({ fetchDynamicModels, optionalRules: { "side-turn-cache": sideTurnCache } }),
						sourceId: "ext://runtime",
					},
				],
			);
		register(provider, runtime({ fetchDynamicModels, optionalRules: { "side-turn-cache": "never" } }));
		await registry.refreshRuntimeProviders("online");
		await replaceWith("never");
		expect(ids(provider)).toEqual(["with-headers"]);
		await replaceWith("turn-end");
		expect(ids(provider)).toEqual([]);
	});

	test("a source registered again with another api drops the discovery its old registration had in flight", async () => {
		const provider = "changed-api-provider";
		const old = heldFetch([spec("old-api-model", { headers: { "x-model": "secret" } }), spec("old-api-plain")]);
		register(provider, runtime({ fetchDynamicModels: old.fetchDynamicModels }));
		const refresh = registry.refreshRuntimeProviders("online");
		await old.started;
		const fetchNew = vi.fn(async () => [spec("new-api-model")]);
		const registrations = [
			{
				name: provider,
				config: runtime({
					baseUrl: "https://moved.example.com/v1",
					api: "anthropic-messages",
					fetchDynamicModels: fetchNew,
				}),
				sourceId: "ext://runtime",
			},
		];
		await registry.replaceSourceRegistrations(["ext://runtime"], registrations);
		old.release();
		await refresh;
		expect(ids(provider)).toEqual([]);
		expect(registry.getProviderDiscoveryState(provider)?.status).not.toBe("ok");

		// Neither the live rows nor the cache hand the old registration's models to a later session.
		await registry.replaceSourceRegistrations(["ext://runtime"], registrations);
		expect(ids(provider)).toEqual([]);
		await registry.refreshRuntimeProviders();
		expect(fetchNew).toHaveBeenCalledTimes(1);
		expect(getProviderModels(registry, provider).map(({ id, api }) => ({ id, api }))).toEqual([
			{ id: "new-api-model", api: "anthropic-messages" },
		]);
	});

	test("failed source preparation rejects its caller without rejecting catalog waiters", async () => {
		registry.registerProvider(
			"valid-runtime-provider",
			{
				baseUrl: "https://runtime.example.com/v1",
				apiKey: "RUNTIME_KEY",
				api: "openai-completions",
				models: [baseModel],
			},
			"ext://runtime",
		);
		const replacement = registry.replaceSourceRegistrations(
			["ext://runtime"],
			[{ name: "invalid-runtime-provider", config: { streamSimple }, sourceId: "ext://runtime" }],
		);
		await expect(registry.awaitBackgroundRefresh()).resolves.toBeUndefined();
		await expect(replacement).rejects.toThrow('"api" is required when registering streamSimple');
		expect(registry.find("valid-runtime-provider", baseModel.id)).toBeDefined();
	});

	test("static fallback models combine with dynamic discovery, which retryUnavailableDiscovery recovers", async () => {
		const provider = "flaky-runtime-provider";
		let failing = true;
		register(
			provider,
			runtime({
				models: [spec("fallback-model")],
				fetchDynamicModels: async () => {
					if (failing) throw new Error("transient discovery failure");
					return [spec("dynamic-model")];
				},
			}),
		);
		await registry.refreshRuntimeProviders("online");
		expect(ids(provider)).toEqual(["fallback-model"]);

		failing = false;
		await registry.retryUnavailableDiscovery();
		expect(registry.find(provider, "dynamic-model")).toBeDefined();
		expect(registry.find(provider, "fallback-model")).toBeDefined();
	});

	test("configured discovery suppresses extension fetchDynamicModels for the same provider", async () => {
		const provider = "runtime-configured-provider";
		const configured = withConfig(
			{
				[provider]: {
					baseUrl: "http://127.0.0.1:4893",
					api: "openai-completions",
					auth: "none",
					discovery: { type: "openai-models-list" },
				},
			},
			async input => {
				if (String(input) !== "http://127.0.0.1:4893/v1/models") throw new Error(`Unexpected URL: ${input}`);
				return Response.json({ data: [{ id: "shared-runtime-model", context_length: 32_768 }] });
			},
		);
		const runtimeFetch = vi.fn(async () => [spec("shared-runtime-model", { contextWindow: 999_999 })]);
		register(provider, runtime({ fetchDynamicModels: runtimeFetch }), undefined, configured);

		await configured.refreshProvider(provider, "online");
		expect(runtimeFetch).not.toHaveBeenCalled();
		expect(configured.find(provider, "shared-runtime-model")?.contextWindow).toBe(32_768);
	});

	test("runtime-discovered models retain their extended context window across offline policy reload", async () => {
		const provider = "runtime-extended-context";
		const settings = Settings.isolated();
		cfgExtendedContext.set(settings, false);
		const policyRegistry = new ModelRegistry(authStorage, modelsJsonPath, {
			settings,
			cacheDbPath: path.join(tempDir, "models.db"),
			fetch: offlineFetch,
		});
		const discover = vi.fn(async () => [{ ...baseModel, contextWindow: 272_000, maxContextWindow: 872_000 }]);
		register(
			provider,
			{ api: "openai-responses", baseUrl: "https://example.invalid/v1", fetchDynamicModels: discover },
			undefined,
			policyRegistry,
		);
		await policyRegistry.refreshProvider(provider, "online");
		const window = () => policyRegistry.find(provider, baseModel.id)?.contextWindow;
		expect(window()).toBe(272_000);

		for (const [extended, expected] of [
			[true, 872_000],
			[false, 272_000],
		] as const) {
			cfgExtendedContext.set(settings, extended);
			await policyRegistry.reapplyModelPolicies();
			expect(window()).toBe(expected);
		}
		expect(discover).toHaveBeenCalledTimes(1);
	});

	test("runtime provider manager supersedes the built-in shared catalog manager", async () => {
		const catalogFetch = vi.fn<FetchImpl>(async input => {
			throw new Error(`Unexpected built-in catalog fetch: ${String(input)}`);
		});
		const overrideRegistry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: catalogFetch });
		const runtimeFetch = vi.fn(async () => [spec("runtime-anthropic-model")]);
		register(
			"anthropic",
			{ baseUrl: runtimeUrl, api: "anthropic-messages", fetchDynamicModels: runtimeFetch },
			undefined,
			overrideRegistry,
		);

		await overrideRegistry.refreshProvider("anthropic", "online");
		expect(runtimeFetch).toHaveBeenCalledTimes(1);
		expect(catalogFetch).not.toHaveBeenCalled();
		expect(getProviderModels(overrideRegistry, "anthropic").map(model => model.id)).toEqual([
			"runtime-anthropic-model",
		]);
	});

	test("refreshProvider aborts and retries inherited shared-catalog fetches", async () => {
		vi.useFakeTimers();
		// Pin the keyless premise: a host ANTHROPIC_API_KEY adds an endpoint fetch whose deadline timer
		// arms after the last advanceTimersByTime, hanging the refresh.
		vi.spyOn(authStorage.keys, "peek").mockResolvedValue(undefined);
		let catalogFetches = 0;
		let abortedFetches = 0;
		const stalledFetch: FetchImpl = (_input, init) => {
			catalogFetches++;
			const { promise, reject } = Promise.withResolvers<Response>();
			const signal = init?.signal;
			if (!signal) {
				reject(new Error("catalog fetch did not receive an abort signal"));
				return promise;
			}
			const onAbort = () => {
				abortedFetches++;
				reject(signal.reason);
			};
			if (signal.aborted) onAbort();
			else signal.addEventListener("abort", onAbort, { once: true });
			return promise;
		};
		const stalledRegistry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: stalledFetch });

		const firstRefresh = stalledRegistry.refreshProvider("anthropic", "online");
		await drainMicrotasksUntil(() => catalogFetches === 1, "first shared-catalog fetch did not start");
		vi.advanceTimersByTime(9_999);
		await Promise.resolve();
		expect(abortedFetches).toBe(0);
		vi.advanceTimersByTime(1);
		await firstRefresh;
		expect(abortedFetches).toBe(1);

		const secondRefresh = stalledRegistry.refreshProvider("anthropic", "online");
		await drainMicrotasksUntil(() => catalogFetches === 2, "second shared-catalog fetch did not start");
		vi.advanceTimersByTime(10_000);
		await secondRefresh;
		expect([abortedFetches, catalogFetches]).toEqual([2, 2]);
	});

	test("refreshRuntimeProviders times out extension fetchDynamicModels that never resolves", async () => {
		vi.useFakeTimers();
		const hanging = Promise.withResolvers<readonly ModelSpec[]>();
		register("hanging-runtime-provider", runtime({ fetchDynamicModels: () => hanging.promise }));

		const baselineTimers = vi.getTimerCount();
		let settled = false;
		const refresh = registry.refreshRuntimeProviders("online").finally(() => {
			settled = true;
		});
		await drainMicrotasksUntil(
			() => vi.getTimerCount() > baselineTimers,
			"dynamic fetch timeout timer was not armed",
		);
		vi.advanceTimersByTime(14_999);
		await Promise.resolve();
		expect(settled).toBe(false);
		vi.advanceTimersByTime(1);
		await refresh;
		expect(ids("hanging-runtime-provider")).toEqual([]);
	});

	test("registerProvider preserves explicit thinking and backfills wire facts", () => {
		const efforts = [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High];
		register(
			"runtime-provider",
			runtime({
				api: "anthropic-messages",
				models: [
					spec("runtime-thinking-model", { reasoning: true, thinking: { mode: "anthropic-adaptive", efforts } }),
				],
			}),
		);
		// Adaptive ladders are wire-exact (no backfilled effortMap); only requiresEffort is backfilled.
		expect(registry.find("runtime-provider", "runtime-thinking-model")?.thinking).toEqual({
			mode: "anthropic-adaptive",
			efforts,
			requiresEffort: true,
		});
	});

	test.each([
		["runtime-codex", "gpt-5.6-sol"],
		["openai-codex", "gpt-5.4"],
	])("%s/%s keeps an extension WebSocket opt-out across refresh", async (provider, id) => {
		register(
			provider,
			runtime({
				baseUrl: "https://chatgpt.com/backend-api/codex",
				api: "openai-codex-responses",
				models: [spec(id, { preferWebsockets: false })],
			}),
		);
		expect(registry.find(provider, id)?.preferWebsockets).toBe(false);
		await registry.refresh("offline");
		expect(registry.find(provider, id)?.preferWebsockets).toBe(false);
	});

	test("headers-only runtime override preserves existing baseUrl across refresh", async () => {
		const overrideBaseUrl = "https://runtime-baseurl.example.com/v1";
		register("runtime-provider", runtime({ models: [baseModel] }));
		register("runtime-provider", { baseUrl: overrideBaseUrl });
		register("runtime-provider", { headers: { "X-Runtime-Headers-Only": "runtime-header" } });

		await expectTransport(
			"runtime-provider",
			baseModel.id,
			overrideBaseUrl,
			"X-Runtime-Headers-Only",
			"runtime-header",
		);
		registry.clearSourceRegistrations("ext://runtime");
		expect(registry.find("runtime-provider", baseModel.id)).toBeUndefined();
	});

	test("runtime headers override modelOverrides headers across refresh cycles", async () => {
		const modelId = firstAnthropic().id;
		const header = "X-Shared-Provider-Model-Header";
		const configured = withConfig({
			anthropic: { modelOverrides: { [modelId]: { headers: { [header]: "config-header" } } } },
		});
		const expectConfigHeader = async () => {
			const model = configured.find("anthropic", modelId);
			expect(model && (await configured.resolveModelHeaders(model))?.[header]).toBe("config-header");
		};
		await expectConfigHeader();

		register("anthropic", { headers: { [header]: "runtime-header" } }, undefined, configured);
		await acrossRefresh(
			"anthropic",
			() => expectHeader("anthropic", header, "runtime-header", configured),
			configured,
		);

		configured.clearSourceRegistrations("ext://runtime");
		await expectConfigHeader();
	});

	test("runtime-registered models inherit configured provider guardrails", () => {
		const guardrails = {
			guardrailIdentifier: "arn:aws:bedrock:eu-west-2:123456789012:guardrail/abcd1234",
			guardrailVersion: "1",
			guardrailTrace: "enabled",
		};
		const configured = withConfig({ "amazon-bedrock": guardrails });
		register(
			"amazon-bedrock",
			runtime({
				baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
				api: "bedrock-converse-stream",
				models: [spec("runtime-bedrock-model")],
			}),
			undefined,
			configured,
		);
		expect(configured.find("amazon-bedrock", "runtime-bedrock-model")).toMatchObject(guardrails);
	});

	test("re-registering a provider replaces overlays and keeps transport overrides stable", async () => {
		const header = "X-ReRegister-Provider-Header";
		const overrideBaseUrl = "https://runtime-override.example.com/v1";
		register("runtime-provider", runtime({ models: [spec("model-v1")] }));
		register("runtime-provider", { baseUrl: overrideBaseUrl, headers: { [header]: "runtime-header" } });
		register("runtime-provider", runtime({ baseUrl: "https://runtime.example.com/v2", models: [spec("model-v2")] }));

		expect(registry.find("runtime-provider", "model-v1")).toBeUndefined();
		await expectTransport("runtime-provider", "model-v2", overrideBaseUrl, header, "runtime-header");
	});

	test("provider source handoff does not retain previous source transport overrides or headers", async () => {
		const provider = "shared-runtime-provider";
		const header = "X-Old-Source-Header";
		const sourceBUrl = "https://source-b.example.com/v1";
		register(provider, runtime({ baseUrl: "https://source-a.example.com/v1", models: [spec("model-a")] }), "ext://a");
		register(
			provider,
			{ baseUrl: "https://override-a.example.com/v1", headers: { [header]: "from-source-a" } },
			"ext://a",
		);
		register(provider, runtime({ baseUrl: sourceBUrl, models: [spec("model-b")] }), "ext://b");

		expect(registry.find(provider, "model-a")).toBeUndefined();
		await expectTransport(provider, "model-b", sourceBUrl, header, undefined);

		// A transport-only handoff clears the previous source's headers immediately.
		register("anthropic", { headers: { "X-Source-A-Header": "from-source-a" } }, "ext://a");
		await expectHeader("anthropic", "X-Source-A-Header", "from-source-a");
		register("anthropic", { headers: { "X-Source-B-Header": "from-source-b" } }, "ext://b");
		await acrossRefresh("anthropic", () => expectHeader("anthropic", "X-Source-A-Header", undefined));
		await expectHeader("anthropic", "X-Source-B-Header", "from-source-b");
	});

	test("a provider takeover installs the new source's hooks and rules and drops the old source's", () => {
		const provider = "taken-over-provider";
		const generateImage: NonNullable<ProviderConfigInput["generateImage"]> = async () => {
			throw new Error("unused");
		};
		const webSearch: NonNullable<ProviderConfigInput["webSearch"]> = async () => {
			throw new Error("unused");
		};
		const config = (extra: ProviderConfigInput) => runtime({ models: [spec("m")], ...extra });
		const cacheOf = () => resolveSideTurnCache(registry.find(provider, "m")!);
		register(provider, config({ generateImage, rules: { "side-turn-cache": "turn-end" } }), "ext://a");

		// A rejected takeover leaves the current owner in place.
		expect(() =>
			register(provider, config({ stream: streamSimple, rules: { "no-such-directive": 1 } }), "ext://b"),
		).toThrow("no-such-directive");
		expect(getProviderHooks(provider)).toEqual({ generateImage });
		expect(cacheOf()).toBe("turn-end");

		register(provider, config({ stream: streamSimple, webSearch, rules: { "side-turn-cache": "never" } }), "ext://b");
		expect(getProviderHooks(provider)).toEqual({ stream: streamSimple });
		expect(registry.getProviderWebSearch(provider)).toBe(webSearch);
		expect(cacheOf()).toBe("never");

		registry.clearSourceRegistrations("ext://b");
		expect(getProviderHooks(provider)).toBeUndefined();
	});

	test("clearSourceRegistrations and syncExtensionSources remove source-scoped API and OAuth providers", () => {
		const config = oauthConfig("oauth-provider", undefined, { baseUrl: undefined, models: undefined });
		const expectRegistered = (registered: boolean) => {
			expect(getCustomApi("custom-oauth-provider-api") !== undefined).toBe(registered);
			expect(getOAuthProviders().some(provider => provider.id === "oauth-provider")).toBe(registered);
		};
		register("oauth-provider", config, "ext://oauth");
		expectRegistered(true);
		registry.clearSourceRegistrations("ext://oauth");
		expectRegistered(false);

		register("oauth-provider", config, "ext://oauth");
		expectRegistered(true);
		registry.syncExtensionSources([]);
		expectRegistered(false);
	});

	test("oauth.modifyModels projection survives refresh and refreshProvider", async () => {
		const provider = "projecting-provider";
		// The registered `models` array is a pre-discovery bootstrap; modifyModels swaps in the account's catalog.
		const headers = { "X-Parent": "parent", "X-Mode": "base" };
		await project(
			provider,
			models => [
				...models.filter(model => model.provider !== provider),
				{
					...(models.find(model => model.provider === provider) as Model<Api>),
					id: "projected-model",
					headers: { "X-Mode": "projected" },
				},
			],
			{ headers },
		);
		const check = async (parent: string) => {
			expect(ids(provider)).toEqual(["projected-model"]);
			await expectHeader(provider, "X-Parent", parent);
			await expectHeader(provider, "X-Mode", "projected");
		};
		await check("parent");
		headers["X-Parent"] = "rotated";

		// The model selector reloads offline on every open; the projection must not fall back to the bootstrap.
		await registry.refresh("offline");
		await check("rotated");
		await registry.refreshProvider(provider, "offline");
		await check("rotated");

		registry.clearSourceRegistrations("ext://oauth");
		expect(ids(provider)).toEqual([]);
	});

	test("a provider lookup reflects another provider's catalog modifier once its OAuth login lands", async () => {
		const gated: ModifyModels = models =>
			models.map(model => (model.provider === "anthropic" ? { ...model, name: `${model.name} (gated)` } : model));
		register("gated-provider", oauthConfig("gated-provider", gated), "ext://oauth");
		const mirror = new ModelRegistry(authStorage, modelsJsonPath, { owner: registry });
		const { snapshot, unsubscribe } = registry.subscribeMirror(batch => mirror.applyMirrorBatch(batch));
		mirror.applyMirrorBatch(snapshot);
		const names = (catalog: ModelRegistry) => catalog.getProviderModels("anthropic").map(model => model.name);

		// Without credentials the hook cannot run.
		const before = names(registry);
		expect(before.length).toBeGreaterThan(0);
		expect(before.some(name => name.endsWith(" (gated)"))).toBe(false);
		expect(names(mirror)).toEqual(before);

		await login("gated-provider");
		// Login refreshes only the authenticated provider; anthropic's lookup must still see the hook.
		await registry.refreshProvider("gated-provider", "offline");
		const expected = before.map(name => `${name} (gated)`);
		expect(names(registry)).toEqual(expected);
		expect(names(mirror)).toEqual(expected);
		unsubscribe();
	});

	test("spec-shaped modifyModels output is built, keeping its sparse compat override", async () => {
		const provider = "materializing-provider";
		// Hooks may synthesize spec-shaped rows; consumers still read built facts like `identity`. On a spec the
		// sparse override lives in `compat`, not `compatConfig`; projecting back to spec stage would drop it.
		const synthesized = (id: string, extra: object = {}) =>
			({
				...spec(id),
				provider,
				api: "openai-completions",
				baseUrl: "https://example.invalid/",
				...extra,
			}) as unknown as Model<Api>;
		await project(
			provider,
			models => [
				...models.filter(model => model.provider !== provider),
				synthesized("claude-sonnet-4-5"),
				synthesized("synthesized-model", { compat: { promptCacheSessionHeader: "x-grok-conv-id" } }),
			],
			{ api: "openai-completions", streamSimple: undefined },
		);
		const [claude, compat, ...rest] = getProviderModels(registry, provider) as Model<"openai-completions">[];
		expect(rest).toEqual([]);
		expect(claude).toMatchObject({
			id: "claude-sonnet-4-5",
			identity: { class: "anthropic", family: "sonnet", revision: "4.5.0" },
			tokenizer: "claude-v3",
		});
		expect(compat?.id).toBe("synthesized-model");
		expect(compat?.compat?.promptCacheSessionHeader).toBe("x-grok-conv-id");
		expect(compat?.compatConfig).toEqual({ promptCacheSessionHeader: "x-grok-conv-id" });
	});

	test("a non-idempotent modifyModels does not compound across registrations or refreshes", async () => {
		// Append-only hook: feeding it already-projected output would duplicate on every rebuild. Loaders
		// drain registrations one at a time, so earlier projections are live when the next provider arrives.
		const appending = (provider: string): ModifyModels => {
			let count = 0;
			return models => {
				count += 1;
				const seed = models.find(model => model.provider === provider) as Model<Api>;
				return [...models, { ...seed, id: `extra-${count}` }];
			};
		};
		await project("appending-first", appending("appending-first"));
		expect(ids("appending-first")).toEqual(["runtime-model", "extra-1"]);

		await project("appending-second", appending("appending-second"));
		expect(ids("appending-first")).toHaveLength(2);
		expect(ids("appending-second")).toEqual(["runtime-model", "extra-1"]);

		for (const mode of ["offline", "online"] as const) {
			await registry.refresh(mode);
			expect(ids("appending-first")).toHaveLength(2);
			expect(ids("appending-second")).toHaveLength(2);
		}
	});

	test("an authenticated projected literal @smol wins over the configured role before a full catalog read", async () => {
		const provider = "projecting-provider";
		await project(provider, models =>
			models.map(model => (model.provider === provider ? { ...model, id: "@smol" } : model)),
		);
		const settings = Settings.isolated({ modelRoles: { smol: "openai/gpt-4o" } });
		const all = vi.spyOn(registry, "getAll");
		const result = resolveCliModel({ cliModel: "@smol", settings, modelRegistry: registry });
		expect(result.selector).toBe(`${provider}/@smol`);
		expect(result.configuredRole).toBeUndefined();
		expect(all).not.toHaveBeenCalled();
	});

	test("provider-scoped lookups preserve whole-catalog modifyModels projections", async () => {
		const hidden = firstAnthropic();
		const isHidden = (model: Model<Api>) => model.provider === hidden.provider && model.id === hidden.id;
		await project("filtering-provider", models => models.filter(model => !isHidden(model)));

		expect(registry.find(hidden.provider, hidden.id)).toBeUndefined();
		const refreshPromise = registry.refresh("offline");
		// While refresh awaits discovery, lookup takes the provider-scoped composition path.
		expect(registry.find(hidden.provider, hidden.id)).toBeUndefined();
		await refreshPromise;
		expect(registry.getAll().some(isHidden)).toBe(false);
	});

	test("provider-scoped lookups do not intern other providers' transient projections", async () => {
		const anthropicId = firstAnthropic().id;
		let projectedName = "registration";
		await project("changing-provider", models =>
			models.map(model =>
				model.provider === "changing-provider" || (model.provider === "anthropic" && model.id === anthropicId)
					? { ...model, name: projectedName }
					: model,
			),
		);

		const refreshPromise = registry.refresh("offline");
		projectedName = "anthropic lookup";
		expect(registry.find("anthropic", anthropicId)?.name).toBe("anthropic lookup");
		// The first lookup ran the hook on both providers, but only its anthropic row was requested.
		projectedName = "changing-provider lookup";
		expect(registry.find("changing-provider", "runtime-model")?.name).toBe("changing-provider lookup");
		await refreshPromise;
	});

	test("registering another provider or a runtime transport override reapplies whole-catalog projections", async () => {
		const proxyBaseUrl = "https://proxy.example.invalid/v1";
		await project("filtering-provider", models =>
			models.filter(
				model =>
					model.provider !== "later-provider" &&
					(model.provider !== "anthropic" || model.baseUrl !== proxyBaseUrl),
			),
		);
		register(
			"later-provider",
			runtime({ api: "custom-later-api", baseUrl: "https://example.invalid/", streamSimple, models: [baseModel] }),
		);
		expect(ids("later-provider")).toEqual([]);
		expect(ids("anthropic").length).toBeGreaterThan(0);
		register("anthropic", { baseUrl: proxyBaseUrl });
		expect(ids("anthropic")).toEqual([]);
	});

	test("online discovery reapplies modifiers to an unprojected full catalog", async () => {
		const target = firstAnthropic();
		await project("renaming-provider", models =>
			models.map(model =>
				model.provider === target.provider && model.id === target.id
					? { ...model, name: `${model.name} projected` }
					: model,
			),
		);
		register(
			"dynamic-provider",
			runtime({
				api: "custom-dynamic-api",
				baseUrl: "https://example.invalid/",
				streamSimple,
				fetchDynamicModels: async () => [spec("dynamic-model")],
			}),
		);
		expect(registry.find(target.provider, target.id)?.name).toBe(`${target.name} projected`);
		await registry.refreshRuntimeProviders("online");
		expect(registry.find(target.provider, target.id)?.name).toBe(`${target.name} projected`);
	});

	test("a modifyModels that mutates in place then throws logs once and cannot corrupt the catalog", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const warnings = () =>
			warn.mock.calls.filter(([message]) => String(message).includes("extension model projection failed"));
		const target = registry.getAll()[0]!;
		const snapshot = structuredClone(target);
		const anthropicCount = ids("anthropic").length;
		expect(anthropicCount).toBeGreaterThan(0);

		// Corrupts a record and its nested cost, wipes the array, then fails; none of it may reach
		// the canonical unprojected catalog used for fallback or later refreshes.
		await project("mutating-provider", models => {
			models[0]!.name = "Corrupted by failing hook";
			models[0]!.cost.input = -1;
			models.length = 0;
			throw new Error("mutated then failed");
		});
		for (let pass = 0; pass < 2; pass++) {
			expect(registry.find(target.provider, target.id)).toEqual(snapshot);
			expect(ids("anthropic")).toHaveLength(anthropicCount);
			expect(ids("mutating-provider")).toEqual(["runtime-model"]);
			expect(warnings()).toHaveLength(1);
			expect(warnings()[0]?.[1]).toMatchObject({ provider: "mutating-provider", error: "mutated then failed" });
			await registry.refresh("offline");
		}
	});

	// `omp usage` probes credentials before discovery, so a discovery-only provider has no model to read
	// a URL from; and a provider-scoped accessor must not answer with some model's own baseUrl.
	test.each<[string, Record<string, unknown>, string | undefined]>([
		["before any model is discovered", {}, undefined],
		[
			"over a model-level one",
			{
				api: "openai-completions",
				auth: "none",
				models: [spec("glm-5.3", { baseUrl: "https://model-level.example/v1" })],
			},
			"https://model-level.example/v1",
		],
	])("resolves a configured provider base URL %s", (_, extra, modelUrl) => {
		const configured = withConfig({ "charm-hyper": { baseUrl: "https://gateway.internal", ...extra } });
		if (modelUrl) expect(configured.find("charm-hyper", "glm-5.3")?.baseUrl).toBe(modelUrl);
		else expect(configured.getAll().some(model => model.provider === "charm-hyper")).toBe(false);
		expect(configured.getProviderBaseUrl("charm-hyper")).toBe("https://gateway.internal");
	});

	test("optionalRules skip unknown directives but still reject invalid values", () => {
		const provider = "optional-rules-provider";
		const config = (rules: ProviderConfigInput) => runtime({ models: [spec("m")], ...rules });
		const cacheOf = () => resolveSideTurnCache(registry.find(provider, "m")!);

		register(provider, config({ optionalRules: { "from-a-newer-omp": 1, "side-turn-cache": "never" } }));
		expect(cacheOf()).toBe("never");
		register(
			provider,
			config({ rules: { "side-turn-cache": "turn-end" }, optionalRules: { "side-turn-cache": "never" } }),
		);
		expect(cacheOf()).toBe("turn-end");

		expect(() => register(provider, config({ rules: { "from-a-newer-omp": 1 } }))).toThrow("from-a-newer-omp");
		expect(() => register(provider, config({ optionalRules: { "side-turn-cache": "sometimes" } }))).toThrow(
			"sometimes",
		);
		registry.unregisterProvider(provider);
	});

	test("a model's own sideTurnCache and omitMaxOutputTokens beat the provider's rules", () => {
		const provider = "model-policy-provider";
		const policies = (target: ModelRegistry) =>
			getProviderModels(target, provider).map(model => [
				model.id,
				resolveSideTurnCache(model),
				supportsOutputTokenLimit(model),
			]);
		const models = [spec("a"), spec("b", { sideTurnCache: "always", omitMaxOutputTokens: false })];
		const rules = { "side-turn-cache": "never", "omit-max-output-tokens": true };
		register(provider, runtime({ models, rules }));
		expect(policies(registry)).toEqual([
			["a", "never", false],
			["b", "always", true],
		]);
		registry.unregisterProvider(provider);

		const configured = withConfig({
			[provider]: {
				...runtime(),
				models: [spec("a"), spec("b", { sideTurnCache: "turn-end" })],
				modelOverrides: { a: { sideTurnCache: "never" } },
			},
		});
		expect(policies(configured)).toEqual([
			["a", "never", true],
			["b", "turn-end", true],
		]);
	});

	describe("auth-gated discovery and the model cache", () => {
		const provider = "gated-runtime-provider";
		const fakeKey = "gated-fake-credential-abc123";
		const gatedModel = spec("gated-model");

		test("provider-scoped online refresh after login re-runs discovery past a fresh empty cache", async () => {
			register(provider, {
				baseUrl: runtimeUrl,
				api: "openai-completions",
				authHeader: true,
				fetchDynamicModels: async (apiKey?: string) => (apiKey ? [gatedModel] : []),
			});
			// Unauthenticated refresh stores a fresh, authoritative empty cache entry.
			await registry.refreshRuntimeProviders();
			expect(registry.find(provider, "gated-model")).toBeUndefined();

			await authStorage.credentials.set(provider, { type: "api_key", key: fakeKey });
			// Login flows run a provider-scoped online refresh that must bypass the fresh empty row.
			await registry.refreshProvider(provider, "online");
			expect(registry.find(provider, "gated-model")).toBeDefined();
		});

		test("model cache does not serialize provider credentials", async () => {
			register(
				provider,
				runtime({ apiKey: fakeKey, authHeader: true, fetchDynamicModels: async () => [gatedModel] }),
			);
			await registry.refreshProvider(provider, "online");
			expect(fs.readFileSync(path.join(tempDir, "models.db")).includes(fakeKey)).toBe(false);
		});
	});
});
