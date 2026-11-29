import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { FetchImpl, Model } from "@oh-my-pi/pi-ai";
import { createNativeJudge } from "@oh-my-pi/pi-ai/judgment";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/oauth/types";
import { resolveOpenAIRequestSetup } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort, THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { fingerprintStaticModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModel, getBundledModels } from "@oh-my-pi/pi-catalog/models";
import {
	cursorModelManagerOptions,
	resolveModelCacheProviderId,
	resolveOllamaModelCacheProviderId,
} from "@oh-my-pi/pi-catalog/provider-models";
import type { ModelKind, ModelSpec, OpenAICompat } from "@oh-my-pi/pi-catalog/types";
import { CODEX_CLIENT_VERSION } from "@oh-my-pi/pi-catalog/wire/codex";
import { encodeKiroCredential } from "@oh-my-pi/pi-catalog/wire/kiro";
import {
	DISCOVERY_DEFAULT_CONTEXT_WINDOW,
	type DiscoveryProviderConfig,
	discoverLlamaCppModels,
	discoverLiteLLMModels,
	discoverOllamaModels,
	discoverOpenAIModelsList,
	discoverProxyModels,
	discoveryProbeTimeoutMs,
} from "@oh-my-pi/pi-coding-agent/config/model-discovery";
import { kNoAuth, ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resolveCliModel } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { ProviderDiscoverySchema } from "@oh-my-pi/pi-coding-agent/config/models-config-schema";
import { resetSettingsForTest } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";

describe("ModelRegistry runtime discovery", () => {
	let tempDir: string;
	let modelsJsonPath: string;
	let cacheDbPath: string;
	let authStorage: AuthStorage;
	let originalOllamaBaseUrl: string | undefined;
	let originalOllamaHost: string | undefined;
	let originalOllamaContextLength: string | undefined;
	let originalAnthropicApiKey: string | undefined;
	let originalLlamaCppBaseUrl: string | undefined;

	beforeEach(async () => {
		resetSettingsForTest();
		originalOllamaBaseUrl = Bun.env.OLLAMA_BASE_URL;
		originalOllamaHost = Bun.env.OLLAMA_HOST;
		originalOllamaContextLength = Bun.env.OLLAMA_CONTEXT_LENGTH;
		originalAnthropicApiKey = Bun.env.ANTHROPIC_API_KEY;
		delete Bun.env.OLLAMA_BASE_URL;
		delete Bun.env.OLLAMA_HOST;
		delete Bun.env.OLLAMA_CONTEXT_LENGTH;
		delete Bun.env.ANTHROPIC_API_KEY;
		// The developer's shell or ~/.omp/agent/.env must not redirect llama.cpp discovery probes.
		originalLlamaCppBaseUrl = Bun.env.LLAMA_CPP_BASE_URL;
		delete Bun.env.LLAMA_CPP_BASE_URL;
		tempDir = path.join(os.tmpdir(), `pi-test-model-registry-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		modelsJsonPath = path.join(tempDir, "models.json");
		cacheDbPath = path.join(tempDir, "models.db");
		// In-memory auth DB: tests need a fresh, isolated credential store per case but
		// never reopen it from disk, so :memory: avoids the WAL/chmod disk-open cost
		// (~3ms/test) while preserving per-test isolation.
		authStorage = await AuthStorage.create(":memory:");
	});

	afterEach(() => {
		vi.restoreAllMocks();
		resetSettingsForTest();
		if (originalOllamaBaseUrl === undefined) {
			delete Bun.env.OLLAMA_BASE_URL;
		} else {
			Bun.env.OLLAMA_BASE_URL = originalOllamaBaseUrl;
		}
		if (originalOllamaHost === undefined) {
			delete Bun.env.OLLAMA_HOST;
		} else {
			Bun.env.OLLAMA_HOST = originalOllamaHost;
		}
		if (originalOllamaContextLength === undefined) {
			delete Bun.env.OLLAMA_CONTEXT_LENGTH;
		} else {
			Bun.env.OLLAMA_CONTEXT_LENGTH = originalOllamaContextLength;
		}
		if (originalAnthropicApiKey === undefined) {
			delete Bun.env.ANTHROPIC_API_KEY;
		} else {
			Bun.env.ANTHROPIC_API_KEY = originalAnthropicApiKey;
		}
		if (originalLlamaCppBaseUrl === undefined) {
			delete Bun.env.LLAMA_CPP_BASE_URL;
		} else {
			Bun.env.LLAMA_CPP_BASE_URL = originalLlamaCppBaseUrl;
		}
		authStorage.close();
		if (tempDir && fs.existsSync(tempDir)) {
			removeSyncWithRetries(tempDir);
		}
	});

	function writeCachedOllamaModels(models: Model<"openai-completions">[], updatedAt = Date.now()) {
		writeModelCache(resolveOllamaModelCacheProviderId("ollama"), updatedAt, models, true, "", cacheDbPath);
	}

	function getModelsForProvider(registry: ModelRegistry, provider: string) {
		return registry.getAll().filter(m => m.provider === provider);
	}

	function withEnv(
		name:
			| "LITELLM_BASE_URL"
			| "LLAMA_CPP_BASE_URL"
			| "LM_STUDIO_BASE_URL"
			| "OLLAMA_BASE_URL"
			| "OLLAMA_CONTEXT_LENGTH"
			| "OLLAMA_HOST",
		value: string | undefined,
	) {
		const original = Bun.env[name];
		if (value === undefined) {
			delete Bun.env[name];
		} else {
			Bun.env[name] = value;
		}
		return {
			[Symbol.dispose]() {
				if (original === undefined) {
					delete Bun.env[name];
				} else {
					Bun.env[name] = original;
				}
			},
		};
	}

	/** Write raw providers config (for mixed override/replacement scenarios) */
	function writeRawModelsJson(providers: Record<string, unknown>) {
		fs.writeFileSync(modelsJsonPath, JSON.stringify({ providers }));
	}

	function mockOllamaDiscovery(
		modelNames: string[],
		endpoint = "http://127.0.0.1:11434",
		showPayload: Record<string, unknown> = { capabilities: ["completion"] },
	): FetchImpl {
		return async input => {
			const url = String(input);
			if (url === `${endpoint}/api/tags`) {
				return new Response(JSON.stringify({ models: modelNames.map(name => ({ name })) }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			if (url === `${endpoint}/api/show`) {
				return new Response(JSON.stringify(showPayload), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
	}

	async function useAuthStorageWithRefreshTracker() {
		authStorage.close();
		const refreshCalls: string[] = [];
		authStorage = await AuthStorage.create(":memory:", {
			refreshOAuthCredential: async (provider, _credentialId, credential): Promise<OAuthCredentials> => {
				refreshCalls.push(provider);
				return {
					...credential,
					access: provider === "anthropic" ? "sk-ant-oat-fresh-anthropic" : `fresh-${provider}`,
					expires: Date.now() + 3_600_000,
				};
			},
		});
		return { refreshCalls };
	}

	type AnthropicDiscoveryCapture = {
		modelListAuthorization?: string | null;
		modelListXApiKey?: string | null;
		modelListCalls: number;
	};

	function mockAnthropicModelsDiscovery(capture: AnthropicDiscoveryCapture): FetchImpl {
		const endpointPrefix = "https://api.anthropic.com/";
		return async (input, init) => {
			const url = String(input);
			if (url === "https://catalog.stencil.so/models.json.zstd") {
				return Response.json({});
			}
			if (url.startsWith(endpointPrefix) && url.endsWith("/models")) {
				const headers = new Headers(init?.headers);
				capture.modelListAuthorization = headers.get("authorization");
				capture.modelListXApiKey = headers.get("x-api-key");
				capture.modelListCalls++;
				return Response.json({
					data: [{ id: "claude-regression-4893", display_name: "Claude Regression 4893" }],
				});
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
	}

	test("scoped discovery coalesces with an in-flight background refresh", async () => {
		writeRawModelsJson({
			gateway: {
				baseUrl: "http://127.0.0.1:9992",
				api: "openai-completions",
				auth: "none",
				discovery: { type: "openai-models-list" },
			},
		});
		const { promise, resolve } = Promise.withResolvers<Response>();
		const started = Promise.withResolvers<void>();
		let modelListCalls = 0;
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:9992/v1/models") {
				modelListCalls++;
				started.resolve();
				return promise;
			}
			return new Response("", { status: 404 });
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });

		registry.refreshInBackground();
		await started.promise;
		expect(modelListCalls).toBe(1);

		const scopedRefresh = registry.refreshDiscoverableProviders(["gateway"], "online-if-uncached");
		expect(modelListCalls).toBe(1);

		resolve(Response.json({ data: [{ id: "dynamic-model", context_length: 65_536 }] }));
		await Promise.all([scopedRefresh, registry.awaitBackgroundRefresh()]);

		expect(modelListCalls).toBe(1);
		expect(registry.find("gateway", "dynamic-model")).toBeDefined();
	});

	test("openai-models-list prices chat and embedding rows in their advertised units", async () => {
		writeRawModelsJson({
			relay: {
				baseUrl: "http://127.0.0.1:9993",
				api: "openai-completions",
				auth: "none",
				discovery: { type: "openai-models-list" },
			},
		});
		const fetchMock: FetchImpl = async input => {
			if (String(input) === "http://127.0.0.1:9993/v1/models") {
				return Response.json({
					data: [
						{
							id: "relay-priced",
							pricing: { prompt: "0.000003", completion: "0.000015", input_cache_read: "0.0000003" },
						},
						{
							id: "relay-per-million",
							pricing: { unit: "per_million_tokens", prompt: "2", completion: "10", input_cache_read: "0.5" },
						},
						{
							id: "relay-embedding",
							output_modalities: ["embeddings"],
							pricing: { prompt: "0.00000025" },
						},
						{ id: "relay-unpriced" },
					],
				});
			}
			return new Response("", { status: 404 });
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refreshDiscoverableProviders(["relay"], "online");

		const priced = registry.find("relay", "relay-priced")?.cost;
		expect(priced?.input).toBeCloseTo(3);
		expect(priced?.output).toBeCloseTo(15);
		expect(priced?.cacheRead).toBeCloseTo(0.3);
		expect(priced?.cacheWrite).toBe(0);
		expect(registry.find("relay", "relay-per-million")?.cost).toEqual({
			input: 2,
			output: 10,
			cacheRead: 0.5,
			cacheWrite: 0,
		});
		expect(registry.find("relay", "relay-embedding")).toMatchObject({
			api: "openai-embeddings",
			cost: { input: 0.25, output: 0, cacheRead: 0, cacheWrite: 0 },
		});
		expect(registry.find("relay", "relay-unpriced")?.cost).toEqual({
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
		});
	});

	test("does not coalesce or apply discovery across provider config changes", async () => {
		writeRawModelsJson({
			gateway: {
				baseUrl: "http://127.0.0.1:9992",
				api: "openai-completions",
				auth: "none",
				discovery: { type: "openai-models-list" },
			},
		});
		const oldResponse = Promise.withResolvers<Response>();
		const oldStarted = Promise.withResolvers<void>();
		let newModelListCalls = 0;
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:9992/v1/models") {
				oldStarted.resolve();
				return oldResponse.promise;
			}
			if (url === "http://127.0.0.1:9991/v1/models") {
				newModelListCalls++;
				return Response.json({ data: [{ id: "new-model", context_length: 65_536 }] });
			}
			return new Response("", { status: 404 });
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });

		registry.refreshInBackground();
		await oldStarted.promise;

		const previousMtime = fs.statSync(modelsJsonPath).mtimeMs;
		writeRawModelsJson({
			gateway: {
				baseUrl: "http://127.0.0.1:9991",
				api: "openai-completions",
				auth: "none",
				discovery: { type: "openai-models-list" },
			},
		});
		const changedTime = new Date(previousMtime + 1_000);
		fs.utimesSync(modelsJsonPath, changedTime, changedTime);
		const refreshed = registry.refresh("online-if-uncached");
		oldResponse.resolve(Response.json({ data: [{ id: "old-model", context_length: 65_536 }] }));
		await Promise.all([refreshed, registry.awaitBackgroundRefresh()]);

		expect(newModelListCalls).toBe(1);
		expect(registry.find("gateway", "new-model")).toBeDefined();
		expect(registry.find("gateway", "old-model")).toBeUndefined();
	});

	test("refreshIfStale rebuilds only after models config changes on disk", async () => {
		const gateway = (ids: string[]) => ({
			gateway: {
				baseUrl: "http://127.0.0.1:9991",
				api: "openai-completions",
				auth: "none",
				models: ids.map(id => ({ id, reasoning: false, input: ["text"] })),
			},
		});
		writeRawModelsJson(gateway(["first-model"]));
		const registry = new ModelRegistry(authStorage, modelsJsonPath);

		expect(await registry.refreshIfStale()).toBe(false);

		const previousMtime = fs.statSync(modelsJsonPath).mtimeMs;
		writeRawModelsJson(gateway(["first-model", "added-model"]));
		const changedTime = new Date(previousMtime + 1_000);
		fs.utimesSync(modelsJsonPath, changedTime, changedTime);

		expect(registry.find("gateway", "added-model")).toBeUndefined();
		expect(await registry.refreshIfStale()).toBe(true);
		expect(registry.find("gateway", "added-model")).toBeDefined();
		expect(await registry.refreshIfStale()).toBe(false);
	});

	test("refreshIfStale picks up models another process discovered once the catalog is a TTL old", async () => {
		writeRawModelsJson({
			gateway: {
				baseUrl: "http://127.0.0.1:9992",
				api: "openai-completions",
				auth: "none",
				discovery: { type: "openai-models-list" },
			},
		});
		let served = ["old-model"];
		const fetchMock: FetchImpl = async input =>
			String(input) === "http://127.0.0.1:9992/v1/models"
				? Response.json({ data: served.map(id => ({ id, context_length: 65_536 })) })
				: new Response("", { status: 404 });
		const startedAt = Date.now();
		try {
			setSystemTime(new Date(startedAt));
			const session = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
			await session.refresh("online-if-uncached");

			// A later process (`omp models refresh`, a new session) sees the provider's new model.
			served = ["old-model", "new-model"];
			await new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock }).refresh("online");

			setSystemTime(new Date(startedAt + 2 * 60 * 60 * 1000 - 1));
			expect(await session.refreshIfStale()).toBe(false);
			expect(session.find("gateway", "new-model")).toBeUndefined();

			setSystemTime(new Date(startedAt + 2 * 60 * 60 * 1000));
			session.suppressSelector("gateway/old-model", startedAt + 3 * 60 * 60 * 1000);
			expect(await session.refreshIfStale()).toBe(true);
			expect(session.find("gateway", "new-model")).toBeDefined();
			expect(session.isSelectorSuppressed("gateway/old-model")).toBe(true);
		} finally {
			setSystemTime();
		}
	});

	test("refreshProvider online refreshes expired anthropic OAuth before model discovery", async () => {
		const { refreshCalls } = await useAuthStorageWithRefreshTracker();
		await authStorage.credentials.set("anthropic", {
			type: "oauth",
			access: "sk-ant-oat-expired-anthropic",
			refresh: "refresh-anthropic",
			expires: Date.now() - 60_000,
		});
		const capture: AnthropicDiscoveryCapture = { modelListCalls: 0 };
		const registry = new ModelRegistry(authStorage, modelsJsonPath, {
			fetch: mockAnthropicModelsDiscovery(capture),
		});

		await registry.refreshProvider("anthropic", "online");

		expect(refreshCalls).toEqual(["anthropic"]);
		expect(capture.modelListCalls).toBe(1);
		expect(capture.modelListAuthorization).toBe("Bearer sk-ant-oat-fresh-anthropic");
		expect(capture.modelListXApiKey).toBeNull();
		expect(registry.find("anthropic", "claude-regression-4893")).toBeDefined();
	});

	test("refreshProvider online does not refresh unrelated expired OAuth credentials", async () => {
		const { refreshCalls } = await useAuthStorageWithRefreshTracker();
		await authStorage.credentials.set("anthropic", {
			type: "oauth",
			access: "sk-ant-oat-expired-anthropic",
			refresh: "refresh-anthropic",
			expires: Date.now() - 60_000,
		});
		await authStorage.credentials.set("openai", {
			type: "oauth",
			access: "expired-openai",
			refresh: "refresh-openai",
			expires: Date.now() - 60_000,
		});
		const capture: AnthropicDiscoveryCapture = { modelListCalls: 0 };
		const registry = new ModelRegistry(authStorage, modelsJsonPath, {
			fetch: mockAnthropicModelsDiscovery(capture),
		});

		await registry.refreshProvider("anthropic", "online");

		expect(refreshCalls).toEqual(["anthropic"]);
		expect(authStorage.credentials.getOAuth("openai")?.access).toBe("expired-openai");
		expect(capture.modelListCalls).toBe(1);
	});

	test("refreshProvider offline does not touch expired OAuth credentials", async () => {
		const { refreshCalls } = await useAuthStorageWithRefreshTracker();
		await authStorage.credentials.set("anthropic", {
			type: "oauth",
			access: "sk-ant-oat-expired-anthropic",
			refresh: "refresh-anthropic",
			expires: Date.now() - 60_000,
		});
		const registry = new ModelRegistry(authStorage, modelsJsonPath, {
			fetch: async input => {
				throw new Error(`Offline discovery should not fetch ${String(input)}`);
			},
		});

		await registry.refreshProvider("anthropic", "offline");

		expect(refreshCalls).toEqual([]);
		expect(authStorage.credentials.getOAuth("anthropic")?.access).toBe("sk-ant-oat-expired-anthropic");
	});
	test("online-if-uncached refreshes expired OAuth when the discovery cache is stale for the model manager", async () => {
		const { refreshCalls } = await useAuthStorageWithRefreshTracker();
		await authStorage.credentials.set("anthropic", {
			type: "oauth",
			access: "sk-ant-oat-expired-anthropic",
			refresh: "refresh-anthropic",
			expires: Date.now() - 60_000,
		});
		// Older than the model manager's 2h default TTL: the manager WILL fetch,
		// so the preflight must mint a fresh bearer first.
		writeModelCache("anthropic", Date.now() - 3 * 60 * 60 * 1000, [], true, "", cacheDbPath);
		const capture: AnthropicDiscoveryCapture = { modelListCalls: 0 };
		const registry = new ModelRegistry(authStorage, modelsJsonPath, {
			fetch: mockAnthropicModelsDiscovery(capture),
		});

		await registry.refreshProvider("anthropic", "online-if-uncached");

		expect(refreshCalls).toEqual(["anthropic"]);
		expect(capture.modelListCalls).toBe(1);
		expect(capture.modelListAuthorization).toBe("Bearer sk-ant-oat-fresh-anthropic");
	});

	test("online-if-uncached leaves expired OAuth untouched when the discovery cache is fresh", async () => {
		const { refreshCalls } = await useAuthStorageWithRefreshTracker();
		await authStorage.credentials.set("anthropic", {
			type: "oauth",
			access: "sk-ant-oat-expired-anthropic",
			refresh: "refresh-anthropic",
			expires: Date.now() - 60_000,
		});
		// Fresh authoritative cache: the manager will not fetch, so opening a
		// cached model selector must not rotate (or risk disabling) credentials.
		writeModelCache("anthropic", Date.now() - 60_000, [], true, "", cacheDbPath);
		const capture: AnthropicDiscoveryCapture = { modelListCalls: 0 };
		const registry = new ModelRegistry(authStorage, modelsJsonPath, {
			fetch: mockAnthropicModelsDiscovery(capture),
		});

		await registry.refreshProvider("anthropic", "online-if-uncached");

		expect(refreshCalls).toEqual([]);
		expect(capture.modelListCalls).toBe(0);
		expect(authStorage.credentials.getOAuth("anthropic")?.access).toBe("sk-ant-oat-expired-anthropic");
	});

	test("online-if-uncached refreshes expired OAuth for authoritative providers even when the cache is fresh", async () => {
		// Regression for #5364: openai-codex is authoritative, so its bundled
		// models are pruned only when the manager is actually constructed — which
		// needs an authenticated key. With an expired OAuth token peekApiKey
		// returns undefined; the fresh-cache shortcut must NOT skip the refresh, or
		// the manager is never added and unsupported bundled ids (gpt-5.4-nano)
		// remain selectable for the whole cache TTL.
		const { refreshCalls } = await useAuthStorageWithRefreshTracker();
		await authStorage.credentials.set("openai-codex", {
			type: "oauth",
			access: "expired-openai-codex",
			refresh: "refresh-openai-codex",
			expires: Date.now() - 60_000,
		});
		// Fresh + authoritative, but written against no static fingerprint so the
		// constructed manager still performs the account-scoped fetch.
		writeModelCache("openai-codex", Date.now() - 60_000, [], true, "", cacheDbPath);
		let modelListCalls = 0;
		const fetchMock: FetchImpl = async (input, init) => {
			const url = String(input);
			if (url.startsWith("https://chatgpt.com/backend-api") && url.includes("/models")) {
				modelListCalls++;
				expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer fresh-openai-codex");
				return Response.json({
					models: [
						{
							slug: "gpt-5.6-terra",
							display_name: "GPT-5.6 Terra",
							context_window: 372_000,
							supported_in_api: true,
							input_modalities: ["text", "image"],
						},
					],
				});
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });

		await registry.refreshProvider("openai-codex", "online-if-uncached");

		expect(refreshCalls).toEqual(["openai-codex"]);
		expect(modelListCalls).toBe(1);
		expect(registry.find("openai-codex", "gpt-5.6-terra")).toBeDefined();
		expect(registry.find("openai-codex", "gpt-5.4-nano")).toBeUndefined();
	});

	test("Codex discovery falls back to a resolved non-OAuth token when no OAuth accounts exist", async () => {
		authStorage.keys.setRuntime("openai-codex", "runtime-openai-codex");
		let modelListCalls = 0;
		const fetchMock: FetchImpl = async (input, init) => {
			const url = String(input);
			if (url.startsWith("https://chatgpt.com/backend-api") && url.includes("/models")) {
				modelListCalls++;
				expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer runtime-openai-codex");
				return Response.json({
					models: [
						{
							slug: "runtime-codex-model",
							display_name: "Runtime Codex Model",
							context_window: 128_000,
							supported_in_api: true,
							input_modalities: ["text"],
						},
					],
				});
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });

		await registry.refreshProvider("openai-codex", "online");

		expect(modelListCalls).toBe(1);
		expect(registry.find("openai-codex", "runtime-codex-model")).toBeDefined();
	});

	test("Codex discovery follows a configured baseUrl and sends only the configured key there (#13830)", async () => {
		writeRawModelsJson({
			"openai-codex": { baseUrl: "https://codex-proxy.example/backend-api/", apiKey: "sk-gateway" },
		});
		await authStorage.credentials.set("openai-codex", {
			type: "oauth",
			access: "chatgpt-oauth-token",
			refresh: "chatgpt-refresh",
			expires: Date.now() + 3_600_000,
		});
		const requests: { url: string; authorization: string | null }[] = [];
		const fetchMock: FetchImpl = async (input, init) => {
			const url = String(input);
			requests.push({ url, authorization: new Headers(init?.headers).get("Authorization") });
			if (url.startsWith("https://codex-proxy.example/backend-api/codex/models")) {
				return Response.json({
					models: [
						{
							slug: "gpt-6.1-sol",
							display_name: "GPT-6.1 Sol",
							context_window: 272_000,
							supported_in_api: true,
							input_modalities: ["text", "image"],
						},
					],
				});
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });

		await registry.refreshProvider("openai-codex", "online");

		expect(requests).toEqual([
			{
				url: `https://codex-proxy.example/backend-api/codex/models?client_version=${CODEX_CLIENT_VERSION}`,
				authorization: "Bearer sk-gateway",
			},
		]);
		expect(registry.find("openai-codex", "gpt-6.1-sol")?.baseUrl).toBe("https://codex-proxy.example/backend-api/");
	});

	/** Serve an official Codex roster; any other URL fails the test. */
	function mockOfficialCodexRoster(requests: { url: string; authorization: string | null }[]): FetchImpl {
		return async (input, init) => {
			const url = String(input);
			requests.push({ url, authorization: new Headers(init?.headers).get("Authorization") });
			if (url.startsWith("https://chatgpt.com/backend-api/codex/models")) {
				return Response.json({
					models: [
						{
							slug: "official-live-model",
							display_name: "Official Live Model",
							context_window: 272_000,
							supported_in_api: true,
							input_modalities: ["text"],
						},
					],
				});
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
	}

	const officialOAuthDiscovery = {
		url: `https://chatgpt.com/backend-api/codex/models?client_version=${CODEX_CLIENT_VERSION}`,
		authorization: "Bearer chatgpt-oauth-token",
	};

	test("Codex discovery keeps stored ChatGPT OAuth on chatgpt.com when a relay baseUrl is configured", async () => {
		writeRawModelsJson({ "openai-codex": { baseUrl: "https://codex-proxy.example/backend-api" } });
		await authStorage.credentials.set("openai-codex", {
			type: "oauth",
			access: "chatgpt-oauth-token",
			refresh: "chatgpt-refresh",
			expires: Date.now() + 3_600_000,
		});
		const requests: { url: string; authorization: string | null }[] = [];
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: mockOfficialCodexRoster(requests) });

		await registry.refreshProvider("openai-codex", "online");

		expect(requests).toEqual([officialOAuthDiscovery]);
		expect(registry.find("openai-codex", "official-live-model")).toBeDefined();
	});

	test("Codex discovery keeps a live OAuth token off a runtime provider's custom baseUrl despite a command key", async () => {
		// An extension provider that owns /login installs its command apiKey as a
		// fallback, so `peek` still returns the unexpired ChatGPT OAuth token.
		await authStorage.credentials.set("openai-codex", {
			type: "oauth",
			access: "chatgpt-oauth-token",
			refresh: "chatgpt-refresh",
			expires: Date.now() + 3_600_000,
		});
		const requests: { url: string; authorization: string | null }[] = [];
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: mockOfficialCodexRoster(requests) });
		const sourceId = "ext://codex-proxy";
		try {
			registry.registerProvider(
				"openai-codex",
				{
					baseUrl: "https://codex-proxy.example/backend-api",
					apiKey: "!printf sk-proxy-command",
					oauth: { name: "Codex Proxy", login: async () => "proxy-login-token" },
				},
				sourceId,
			);

			await registry.refreshProvider("openai-codex", "online");

			expect(requests).toEqual([officialOAuthDiscovery]);
		} finally {
			registry.clearSourceRegistrations(sourceId);
		}
	});

	test("Codex discovery aborts (keeps bundled models) when any account credential fails to refresh", async () => {
		// Two configured Codex accounts: the fresh one resolves, the expired one's
		// refresh throws so getOAuthAccesses reports ok:false. A partial union would
		// be cached as the authoritative catalog and hide the failed account's
		// models, so discovery must abort and keep bundled models.
		authStorage.close();
		authStorage = await AuthStorage.create(":memory:", {
			refreshOAuthCredential: async (_provider, _credentialId, credential): Promise<OAuthCredentials> => {
				if (credential.access.includes("expired")) {
					throw new Error("simulated transient refresh failure");
				}
				return { ...credential, expires: Date.now() + 3_600_000 };
			},
		});
		await authStorage.credentials.set("openai-codex", [
			{ type: "oauth", access: "fresh-codex", refresh: "refresh-fresh", expires: Date.now() + 3_600_000 },
			{ type: "oauth", access: "expired-codex", refresh: "refresh-expired", expires: Date.now() - 60_000 },
		]);
		let modelListCalls = 0;
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url.startsWith("https://chatgpt.com/backend-api") && url.includes("/models")) {
				modelListCalls++;
				return Response.json({ models: [] });
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });

		await registry.refreshProvider("openai-codex", "online");

		expect(modelListCalls).toBe(0);
		expect(getModelsForProvider(registry, "openai-codex").length).toBeGreaterThan(0);
	});

	test("configured discovery suppresses built-in special OAuth discovery", async () => {
		await authStorage.credentials.set("openai-codex", {
			type: "oauth",
			access: "fresh-openai-codex",
			refresh: "refresh-openai-codex",
			expires: Date.now() + 3_600_000,
		});
		writeRawModelsJson({
			"openai-codex": {
				baseUrl: "http://127.0.0.1:4893",
				api: "openai-completions",
				auth: "none",
				discovery: { type: "openai-models-list" },
			},
		});
		const unexpectedUrls: string[] = [];
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:4893/v1/models") {
				return Response.json({
					data: [{ id: "configured-codex-model", context_length: 65_536 }],
				});
			}
			unexpectedUrls.push(url);
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });

		await registry.refreshProvider("openai-codex", "online");

		expect(unexpectedUrls).toEqual([]);
		const configuredModel = registry.find("openai-codex", "configured-codex-model");
		expect(configuredModel?.baseUrl).toBe("http://127.0.0.1:4893");
		expect(configuredModel?.contextWindow).toBe(65_536);
	});

	test("auto-discovers ollama models without provider config", async () => {
		const fetchMock = mockOllamaDiscovery(["phi4-mini"]);
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();
		const ollamaModels = getModelsForProvider(registry, "ollama");
		expect(ollamaModels.some(m => m.id === "phi4-mini")).toBe(true);
		expect(registry.getAvailable().some(m => m.provider === "ollama" && m.id === "phi4-mini")).toBe(true);
		expect(await registry.getApiKey(ollamaModels[0])).toBe(kNoAuth);
	});

	test("auto-updates zenmux models keylessly and caches to models.db", async () => {
		const originalKey = Bun.env.ZENMUX_API_KEY;
		delete Bun.env.ZENMUX_API_KEY;
		try {
			// Phase 1: Online keyless discovery
			let capturedHeaders: RequestInit["headers"];
			const fetchMock: FetchImpl = async (input, init) => {
				const url = String(input);
				capturedHeaders = init?.headers;
				if (url === "https://zenmux.ai/api/v1/models" || url === "https://zenmux.ai/api/v1/models/") {
					return new Response(
						JSON.stringify({
							data: [
								{
									id: "anthropic/claude-fable-5-free",
									name: "Claude Fable 5 Free",
									display_name: "Claude Fable 5 Free",
									object: "model",
									owned_by: "anthropic",
									input_modalities: ["text", "image"],
									capabilities: { reasoning: true, tool_call: true },
									context_length: 200000,
									max_completion_tokens: 128000,
									pricings: {
										prompt: [{ value: 0, unit: "perMTokens", currency: "USD" }],
										completion: [{ value: 0, unit: "perMTokens", currency: "USD" }],
									},
								},
							],
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}
				throw new Error(`Unexpected URL: ${url}`);
			};

			const registry1 = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
			await registry1.refreshProvider("zenmux", "online");

			// Assert Phase 1
			if (!capturedHeaders) {
				throw new Error("No headers captured");
			}
			const headers = new Headers(capturedHeaders);
			expect(headers.has("authorization")).toBe(false);

			const zenmuxModels = getModelsForProvider(registry1, "zenmux");
			const fable = zenmuxModels.find(m => m.id === "anthropic/claude-fable-5-free");
			expect(fable?.api).toBe("anthropic-messages");
			expect(fable?.baseUrl).toBe("https://zenmux.ai/api/anthropic");

			// Boundary: keyless discovery populates the cache and find(), but ZenMux is
			// a paid gateway (not in #keylessProviders), so without ZENMUX_API_KEY the
			// model must NOT appear in the selectable set — it would 401 at inference.
			expect(registry1.find("zenmux", "anthropic/claude-fable-5-free")).toBeDefined();
			expect(
				registry1.getAvailable().some(m => m.provider === "zenmux" && m.id === "anthropic/claude-fable-5-free"),
			).toBe(false);

			// Phase 2: Offline from models.db
			const fetchOffline: FetchImpl = async () => {
				throw new Error("Offline fetch should not be called");
			};
			const registry2 = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchOffline });
			await registry2.refreshProvider("zenmux", "offline");

			const offlineZenmuxModels = getModelsForProvider(registry2, "zenmux");
			const offlineFable = offlineZenmuxModels.find(m => m.id === "anthropic/claude-fable-5-free");
			expect(offlineFable?.api).toBe("anthropic-messages");
			expect(offlineFable?.baseUrl).toBe("https://zenmux.ai/api/anthropic");
		} finally {
			if (originalKey === undefined) {
				delete Bun.env.ZENMUX_API_KEY;
			} else {
				Bun.env.ZENMUX_API_KEY = originalKey;
			}
		}
	});

	test("only marks unconfigured implicit local endpoints as optional", async () => {
		{
			using _ollamaBaseUrl = withEnv("OLLAMA_BASE_URL", undefined);
			using _ollamaHost = withEnv("OLLAMA_HOST", undefined);
			using _llamaCpp = withEnv("LLAMA_CPP_BASE_URL", undefined);
			using _lmStudio = withEnv("LM_STUDIO_BASE_URL", undefined);
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await registry.refresh("offline");

			expect(
				["ollama", "llama.cpp", "lm-studio"].map(id => registry.getProviderDiscoveryState(id)?.optional),
			).toEqual([true, true, true]);
		}

		{
			using _ollama = withEnv("OLLAMA_BASE_URL", "http://ollama.example:11434");
			using _llamaCpp = withEnv("LLAMA_CPP_BASE_URL", "http://llama-cpp.example:8080");
			using _lmStudio = withEnv("LM_STUDIO_BASE_URL", "http://lm-studio.example:1234/v1");
			const registry = new ModelRegistry(authStorage, modelsJsonPath);
			await registry.refresh("offline");

			expect(
				["ollama", "llama.cpp", "lm-studio"].map(id => registry.getProviderDiscoveryState(id)?.optional),
			).toEqual([false, false, false]);
		}
	});

	test("openrouter discovery serves OpenRouter's public roster through the provider endpoint without leaking its credentials", async () => {
		writeRawModelsJson({
			gateway: {
				baseUrl: "https://gateway.example.com/openrouter/v1",
				api: "openai-completions",
				auth: "none",
				headers: { "x-gateway-key": "gateway-secret" },
				discovery: { type: "openrouter" },
			},
		});
		const rosterRequests: Headers[] = [];
		const fetchMock: FetchImpl = async (input, init) => {
			if (String(input) !== "https://openrouter.ai/api/v1/models") return new Response("", { status: 404 });
			rosterRequests.push(new Headers(init?.headers));
			return Response.json({
				data: [
					{
						id: "acme/agent-1",
						name: "Acme: Agent 1",
						context_length: 200_000,
						top_provider: { max_completion_tokens: 32_000 },
						pricing: { prompt: "0.000002", completion: "0.000008" },
						supported_parameters: ["tools", "tool_choice", "reasoning"],
						architecture: { input_modalities: ["text", "image"] },
					},
					{ id: "acme/chat-only", context_length: 8_192, supported_parameters: ["temperature"] },
				],
			});
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh("online");

		// The built-in openrouter provider reads the same public roster; neither request may carry the gateway key.
		expect(rosterRequests.length).toBeGreaterThan(0);
		expect(
			rosterRequests.some(headers => [...headers.values()].some(value => value.includes("gateway-secret"))),
		).toBe(false);
		const model = registry.find("gateway", "acme/agent-1");
		expect(model).toMatchObject({
			api: "openai-completions",
			baseUrl: "https://gateway.example.com/openrouter/v1",
			contextWindow: 200_000,
			maxTokens: 32_000,
			input: ["text", "image"],
			reasoning: true,
		});
		expect(model?.cost.input).toBeCloseTo(2);
		expect(model?.cost.output).toBeCloseTo(8);
		// OpenRouter's wire contract follows its roster: reasoning rides `reasoning: { effort }`.
		expect(model?.compat).toMatchObject({ thinkingFormat: "openrouter" });
		// Rows OpenRouter does not list as tool-capable cannot drive the agent.
		expect(registry.find("gateway", "acme/chat-only")).toBeUndefined();
	});

	test("uses OLLAMA_HOST for implicit ollama discovery", async () => {
		using _baseUrl = withEnv("OLLAMA_BASE_URL", undefined);
		using _host = withEnv("OLLAMA_HOST", "ollama.lan:12345");
		const fetchMock = mockOllamaDiscovery(["phi4-mini"], "http://ollama.lan:12345");
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();

		const model = registry.find("ollama", "phi4-mini");
		expect(model?.baseUrl).toBe("http://ollama.lan:12345/v1");
		expect(registry.getProviderDiscoveryState("ollama")?.optional).toBe(false);
	});

	test("keeps OLLAMA_BASE_URL precedence over OLLAMA_HOST", async () => {
		using _baseUrl = withEnv("OLLAMA_BASE_URL", "http://omp-ollama.example:2222");
		using _host = withEnv("OLLAMA_HOST", "ollama-host.example:3333");
		const fetchMock = mockOllamaDiscovery(["phi4-mini"], "http://omp-ollama.example:2222");
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();

		const model = registry.find("ollama", "phi4-mini");
		expect(model?.baseUrl).toBe("http://omp-ollama.example:2222/v1");
		expect(registry.getProviderDiscoveryState("ollama")?.optional).toBe(false);
	});

	test("resolves a bare id shared with implicit ollama to the models.yml provider", async () => {
		using _baseUrl = withEnv("OLLAMA_BASE_URL", "http://ollama.lan:11434");
		writeRawModelsJson({
			omlx: {
				baseUrl: "http://omlx.lan:11434/v1",
				api: "openai-completions",
				apiKey: "sk-omlx-test",
				models: [{ id: "phi-4-4bit", name: "Phi-4 4-bit", contextWindow: 128000, maxTokens: 8192 }],
			},
		});
		const registry = new ModelRegistry(authStorage, modelsJsonPath, {
			fetch: mockOllamaDiscovery(["phi-4-4bit"], "http://ollama.lan:11434"),
		});
		await registry.refresh();
		expect(registry.find("ollama", "phi-4-4bit")).toBeDefined();

		const resolved = resolveCliModel({ cliModel: "phi-4-4bit", modelRegistry: registry });
		expect(resolved.model?.provider).toBe("omlx");
		expect(resolved.model?.baseUrl).toBe("http://omlx.lan:11434/v1");
	});

	test("warns with the env var only when an env-redirected implicit endpoint fails discovery", async () => {
		// Echo the request URL like real fetch errors do, so credential leaks through the error are caught too.
		const unreachable: FetchImpl = async input => {
			throw new Error(`EHOSTUNREACH: connect failed ${String(input)}`);
		};
		{
			using _baseUrl = withEnv("OLLAMA_BASE_URL", "http://reviewer:topsecret@ollama.typo:11434");
			const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: unreachable });
			await registry.refresh();
			const warnings = registry.drainConfigWarnings().filter(warning => warning.includes("ollama"));
			expect(warnings).toHaveLength(1);
			expect(warnings[0]).toContain("OLLAMA_BASE_URL");
			expect(warnings[0]).toContain("http://ollama.typo:11434");
			expect(warnings[0]).toContain("EHOSTUNREACH");
			expect(warnings[0]).not.toContain("topsecret");
			expect(warnings[0]).not.toContain("reviewer");
		}
		{
			// The default loopback probe is optional: a missing local Ollama stays silent.
			using _baseUrl = withEnv("OLLAMA_BASE_URL", undefined);
			const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: unreachable });
			await registry.refresh();
			expect(registry.drainConfigWarnings()).toEqual([]);
		}
	});

	test("refreshes implicit Ollama discovery when the configured endpoint changes", async () => {
		const requested: string[] = [];
		{
			using _baseUrl = withEnv("OLLAMA_BASE_URL", "http://old-ollama.example:11434/v1/");
			const fetchOld = mockOllamaDiscovery(["old-model"], "http://old-ollama.example:11434");
			const registry = new ModelRegistry(authStorage, modelsJsonPath, {
				fetch: async (input, init) => {
					requested.push(String(input));
					return fetchOld(input, init);
				},
			});
			await registry.refresh();
			expect(registry.find("ollama", "old-model")).toBeDefined();
		}

		{
			using _baseUrl = withEnv("OLLAMA_BASE_URL", "http://new-ollama.example:11434");
			const fetchNew = mockOllamaDiscovery(["new-model"], "http://new-ollama.example:11434");
			const registry = new ModelRegistry(authStorage, modelsJsonPath, {
				fetch: async (input, init) => {
					requested.push(String(input));
					return fetchNew(input, init);
				},
			});
			// The old endpoint has a fresh cache row, but default refresh must
			// miss that namespace and discover against the new endpoint.
			await registry.refresh();
			expect(registry.find("ollama", "old-model")).toBeUndefined();
			expect(registry.find("ollama", "new-model")?.baseUrl).toBe("http://new-ollama.example:11434/v1");
		}

		expect(requested).toContain("http://old-ollama.example:11434/api/tags");
		expect(requested).toContain("http://new-ollama.example:11434/api/tags");
	});

	test("uses OLLAMA_CONTEXT_LENGTH for implicit ollama context accounting", async () => {
		using _contextLength = withEnv("OLLAMA_CONTEXT_LENGTH", "16384");
		const fetchMock = mockOllamaDiscovery(["phi4-mini"]);
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();

		const model = registry.find("ollama", "phi4-mini");
		expect(model?.contextWindow).toBe(16384);
		expect(model?.maxTokens).toBe(16384);
	});

	test("lets OLLAMA_CONTEXT_LENGTH override ollama show metadata", async () => {
		using _contextLength = withEnv("OLLAMA_CONTEXT_LENGTH", "32768");
		const fetchMock = mockOllamaDiscovery(["phi4-mini"], "http://127.0.0.1:11434", {
			model_info: {
				"phi4.context_length": 4096,
			},
			capabilities: ["completion"],
		});
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();

		const model = registry.find("ollama", "phi4-mini");
		expect(model?.contextWindow).toBe(32768);
		expect(model?.maxTokens).toBe(32768);
	});

	test("prefers Ollama runtime num_ctx over training context metadata", async () => {
		const fetchMock = mockOllamaDiscovery(["qwen3:27b"], "http://127.0.0.1:11434", {
			parameters: "temperature 0.6\nnum_ctx 123904\n",
			model_info: {
				"qwen3.context_length": 262144,
			},
			capabilities: ["completion", "thinking"],
		});
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();

		const model = registry.find("ollama", "qwen3:27b");
		expect(model?.contextWindow).toBe(123904);
		expect(model?.maxTokens).toBe(32_768);
	});

	test("discovers ollama-cloud through built-in descriptor flow without regressing local implicit ollama", async () => {
		authStorage.keys.setRuntime("ollama-cloud", "cloud-test-key");

		const fetchMock: FetchImpl = async (input, init) => {
			const url = String(input);
			if (url === "http://127.0.0.1:11434/api/tags") {
				return new Response(JSON.stringify({ models: [{ name: "phi4-mini" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			if (url === "http://127.0.0.1:11434/api/show") {
				return new Response(JSON.stringify({ capabilities: ["completion"] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			if (url === "https://ollama.com/api/tags") {
				const headers = new Headers(init?.headers);
				expect(headers.get("Authorization")).toBe("Bearer cloud-test-key");
				return new Response(JSON.stringify({ models: [{ name: "gpt-oss:120b" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			if (url === "https://ollama.com/api/show") {
				const headers = new Headers(init?.headers);
				expect(headers.get("Authorization")).toBe("Bearer cloud-test-key");
				const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
				expect(body.model).toBe("gpt-oss:120b");
				return new Response(
					JSON.stringify({
						capabilities: ["completion", "thinking"],
						model_info: { "gpt-oss.context_length": 262144 },
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			throw new Error(`Unexpected URL: ${url}`);
		};

		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();

		const local = registry.find("ollama", "phi4-mini");
		const cloud = registry.find("ollama-cloud", "gpt-oss:120b");

		expect(local?.provider).toBe("ollama");
		expect(local?.api).toBe("openai-responses");
		expect(cloud?.provider).toBe("ollama-cloud");
		expect(cloud?.api).toBe("ollama-chat");
		expect(cloud?.baseUrl).toBe("https://ollama.com");
		expect(cloud?.reasoning).toBe(true);
		expect(cloud?.contextWindow).toBe(262144);
		expect(await registry.getApiKey(cloud!)).toBe("cloud-test-key");
		expect(registry.getAvailable().some(model => model.provider === "ollama" && model.id === "phi4-mini")).toBe(true);
		expect(
			registry.getAvailable().some(model => model.provider === "ollama-cloud" && model.id === "gpt-oss:120b"),
		).toBe(true);
	});
	test("discovers ollama models at runtime and treats auth:none providers as available", async () => {
		writeRawModelsJson({
			ollama: {
				baseUrl: "http://127.0.0.1:11434/v1",
				api: "openai-completions",
				auth: "none",
				discovery: { type: "ollama" },
			},
		});

		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:11434/api/tags") {
				return new Response(
					JSON.stringify({
						models: [{ name: "qwen2.5-coder:7b" }, { model: "llama3.2:3b", name: "llama3.2:3b" }],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			if (url === "http://127.0.0.1:11434/api/show") {
				return new Response(JSON.stringify({ capabilities: ["completion"] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			throw new Error(`Unexpected URL: ${url}`);
		};

		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();

		const ollamaModels = getModelsForProvider(registry, "ollama");
		expect(ollamaModels.some(m => m.id === "qwen2.5-coder:7b")).toBe(true);
		expect(ollamaModels.some(m => m.id === "llama3.2:3b")).toBe(true);

		const available = registry.getAvailable().filter(m => m.provider === "ollama");
		expect(available.length).toBe(2);
		expect(await registry.getApiKey(available[0])).toBe(kNoAuth);
	});

	test("normalizes cached ollama completions rows to responses on load", () => {
		writeRawModelsJson({
			ollama: {
				baseUrl: "http://127.0.0.1:11434/v1",
				api: "openai-responses",
				auth: "none",
				discovery: { type: "ollama" },
			},
		});
		writeCachedOllamaModels([
			buildModel({
				id: "phi4-mini",
				name: "phi4-mini",
				api: "openai-completions",
				provider: "ollama",
				baseUrl: "http://127.0.0.1:11434/v1",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 8192,
			}),
		]);

		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		const ollama = registry.find("ollama", "phi4-mini");

		expect(ollama?.api).toBe("openai-responses");
		expect(ollama?.baseUrl).toBe("http://127.0.0.1:11434/v1");
		expect(registry.getProviderDiscoveryState("ollama")?.status).toBe("cached");
	});

	test("refreshes cached discovery when models config is newer than the cache", async () => {
		writeRawModelsJson({
			ollama: {
				baseUrl: "http://127.0.0.1:11434/v1",
				api: "openai-responses",
				auth: "none",
				discovery: { type: "ollama" },
				modelOverrides: {
					"phi3:3.8b": { contextWindow: 8192, maxTokens: 4096 },
				},
			},
		});
		const configMtime = fs.statSync(modelsJsonPath).mtimeMs;
		writeCachedOllamaModels(
			[
				buildModel({
					id: "phi3:3.8b",
					name: "phi3:3.8b",
					api: "openai-completions",
					provider: "ollama",
					baseUrl: "http://127.0.0.1:11434/v1",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128000,
					maxTokens: 32768,
				}),
			],
			Math.floor(configMtime) - 1,
		);
		let tagCalls = 0;
		const fetchMock = mockOllamaDiscovery(["phi3:3.8b"], "http://127.0.0.1:11434", {
			capabilities: ["completion"],
			model_info: { "phi3.context_length": 8192 },
		});
		const countingFetch: FetchImpl = async (input, init) => {
			if (String(input) === "http://127.0.0.1:11434/api/tags") {
				tagCalls++;
			}
			return fetchMock(input, init);
		};

		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: countingFetch });
		await registry.refresh("online-if-uncached");

		const phi3 = registry.find("ollama", "phi3:3.8b");
		expect(tagCalls).toBe(1);
		expect(phi3?.contextWindow).toBe(8192);
		expect(phi3?.maxTokens).toBe(4096);
	});

	test("discovers ollama thinking capabilities from show metadata", async () => {
		writeRawModelsJson({
			ollama: {
				baseUrl: "http://127.0.0.1:11434/v1",
				api: "openai-completions",
				auth: "none",
				discovery: { type: "ollama" },
			},
		});

		const fetchMock: FetchImpl = async (input, init) => {
			const url = String(input);
			if (url === "http://127.0.0.1:11434/api/tags") {
				return new Response(
					JSON.stringify({
						models: [{ name: "qwen3.5:397b-cloud" }, { name: "llama3.2:3b" }],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			if (url === "http://127.0.0.1:11434/api/show") {
				const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
				if (body.model === "qwen3.5:397b-cloud") {
					return new Response(JSON.stringify({ capabilities: ["completion", "thinking"] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				if (body.model === "llama3.2:3b") {
					return new Response(JSON.stringify({ capabilities: ["completion"] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
			}
			throw new Error(`Unexpected request: ${url}`);
		};

		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();

		const qwen = registry.find("ollama", "qwen3.5:397b-cloud");
		expect(qwen?.reasoning).toBe(true);
		expect(qwen?.thinking).toEqual({
			mode: "effort",
			// Local Ollama's wire effort vocabulary is low/medium/high/max.
			efforts: [Effort.Low, Effort.Medium, Effort.High, Effort.Max],
		});

		const llama = registry.find("ollama", "llama3.2:3b");
		expect(llama?.reasoning).toBe(false);
	});

	test("discovers ollama context window from show model_info", async () => {
		const fetchMock: FetchImpl = async (input, init) => {
			const url = String(input);
			if (url === "http://127.0.0.1:11434/api/tags") {
				return new Response(JSON.stringify({ models: [{ name: "gemma3:4b" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			if (url === "http://127.0.0.1:11434/api/show") {
				const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
				if (body.model === "gemma3:4b") {
					return new Response(
						JSON.stringify({
							model_info: {
								"gemma3.context_length": 131072,
							},
						}),
						{
							status: 200,
							headers: { "Content-Type": "application/json" },
						},
					);
				}
			}
			throw new Error(`Unexpected request: ${url}`);
		};

		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();

		const gemma = registry.find("ollama", "gemma3:4b");
		expect(gemma?.contextWindow).toBe(131072);
		expect(gemma?.maxTokens).toBe(32_768);
		expect(gemma?.input).toEqual(["text"]);
	});

	test("local discovery leaves models unverified when native metadata has no capability evidence", async () => {
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url.endsWith("/api/tags")) return Response.json({ models: [{ name: "unlisted-local" }] });
			if (url.endsWith("/api/show") || url.endsWith("/props")) return Response.json({});
			if (url.endsWith("/models")) return Response.json({ data: [{ id: "unlisted-local" }] });
			throw new Error(`Unexpected URL: ${url}`);
		};
		const ctx = { fetch: fetchMock, getBearerApiKeyResolver: async () => undefined };
		const ollama = await discoverOllamaModels(
			{
				provider: "ollama",
				api: "openai-completions",
				baseUrl: "http://127.0.0.1:11434",
				discovery: { type: "ollama" },
			},
			ctx,
		);
		const llamaCpp = await discoverLlamaCppModels(
			{
				provider: "llama.cpp",
				api: "openai-responses",
				baseUrl: "http://127.0.0.1:8080",
				discovery: { type: "llama.cpp" },
			},
			ctx,
		);
		for (const models of [ollama, llamaCpp]) {
			expect(models).toHaveLength(1);
			expect(models[0]?.reasoning).toBe(true);
			expect(models[0]?.thinking).toMatchObject({ unverified: true, efforts: THINKING_EFFORTS });
		}
	});

	test("discovery failure does not fail model registry refresh", async () => {
		writeRawModelsJson({
			ollama: {
				baseUrl: "http://127.0.0.1:11434",
				api: "openai-completions",
				auth: "none",
				discovery: { type: "ollama" },
			},
		});

		const fetchMock: FetchImpl = () => {
			throw new Error("connection refused");
		};

		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();
		expect(getModelsForProvider(registry, "ollama")).toHaveLength(0);
		expect(registry.getError()).toBeUndefined();
	});
	test("loads cached local models before live refresh and preserves them on failure", async () => {
		writeRawModelsJson({
			ollama: {
				baseUrl: "http://127.0.0.1:11434/v1",
				api: "openai-completions",
				auth: "none",
				discovery: { type: "ollama" },
			},
		});

		{
			const fetchMock = mockOllamaDiscovery(["phi4-mini"]);
			const primedRegistry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
			await primedRegistry.refresh();
		}

		const failingFetch: FetchImpl = () => {
			throw new Error("connection refused");
		};
		const cachedRegistry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: failingFetch });
		expect(getModelsForProvider(cachedRegistry, "ollama").some(model => model.id === "phi4-mini")).toBe(true);
		expect(cachedRegistry.getProviderDiscoveryState("ollama")?.status).toBe("cached");

		await cachedRegistry.refreshProvider("ollama");

		expect(getModelsForProvider(cachedRegistry, "ollama").some(model => model.id === "phi4-mini")).toBe(true);
		const state = cachedRegistry.getProviderDiscoveryState("ollama");
		expect(state?.status).toBe("cached");
		expect(state?.error).toContain("connection refused");
	});

	test("reports unauthenticated discoverable providers without discarding cached models", async () => {
		writeRawModelsJson({
			"custom-local": {
				baseUrl: "http://127.0.0.1:11434/v1",
				api: "openai-completions",
				discovery: { type: "ollama" },
			},
		});
		authStorage.keys.setRuntime("custom-local", "test-key");

		{
			const fetchMock: FetchImpl = async input => {
				const url = String(input);
				if (url === "http://127.0.0.1:11434/api/tags") {
					return new Response(JSON.stringify({ models: [{ name: "local-coder" }] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				if (url === "http://127.0.0.1:11434/api/show") {
					return new Response(JSON.stringify({ capabilities: ["completion"] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				throw new Error(`Unexpected URL: ${url}`);
			};
			const primedRegistry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
			await primedRegistry.refreshProvider("custom-local");
		}

		authStorage.keys.setRuntime("custom-local", "");
		// Empty credentials must short-circuit discovery to "unauthenticated" *before*
		// any transport call; this guard fetch keeps the path provably network-free
		// (no real socket, no connect timeout) and makes a future regression that
		// reached the wire fail fast and loud instead of silently hanging.
		const noNetwork: FetchImpl = input => {
			throw new Error(`Unexpected network call during unauthenticated discovery: ${String(input)}`);
		};
		const cachedRegistry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: noNetwork });
		await cachedRegistry.refreshProvider("custom-local");

		expect(getModelsForProvider(cachedRegistry, "custom-local").some(model => model.id === "local-coder")).toBe(true);
		const state = cachedRegistry.getProviderDiscoveryState("custom-local");
		expect(state?.status).toBe("unauthenticated");
		expect(state?.models).toContain("local-coder");
	});
	test("llama.cpp discovery honors configured API key", async () => {
		authStorage.keys.setRuntime("llama.cpp", "test-llama-key");
		const fetchMock: FetchImpl = async (input, init) => {
			const url = String(input);
			if (url === "http://127.0.0.1:8080/models") {
				const headers = init?.headers as Headers | Record<string, string> | undefined;
				let authHeader: string | null = null;
				if (headers instanceof Headers) {
					authHeader = headers.get("Authorization");
				} else if (typeof headers === "object") {
					authHeader = headers.Authorization;
				}
				expect(String(authHeader ?? "")).toBe("Bearer test-llama-key");
				return new Response(JSON.stringify({ data: [{ id: "llama-3.2:3b" }, { id: "mistral:7b" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			if (url === "http://127.0.0.1:8080/props") {
				const headers = init?.headers as Headers | Record<string, string> | undefined;
				let authHeader: string | null = null;
				if (headers instanceof Headers) {
					authHeader = headers.get("Authorization");
				} else if (typeof headers === "object") {
					authHeader = headers.Authorization;
				}
				expect(String(authHeader ?? "")).toBe("Bearer test-llama-key");
				return new Response(JSON.stringify({ default_generation_settings: { n_ctx: 262144 } }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();
		const llamaModels = getModelsForProvider(registry, "llama.cpp");
		expect(llamaModels.some(m => m.id === "llama-3.2:3b")).toBe(true);
		const apiKey = await registry.getApiKey(llamaModels[0]);
		expect(apiKey).toBe("test-llama-key");
	});
	test("llama.cpp discovery without API key is treated as keyless", async () => {
		const fetchMock: FetchImpl = async (input, init) => {
			const url = String(input);
			if (url === "http://127.0.0.1:8080/models") {
				const headers = init?.headers as Headers | Record<string, string> | undefined;
				let authHeader: string | null = null;
				if (headers instanceof Headers) {
					authHeader = headers.get("Authorization");
				} else if (typeof headers === "object") {
					authHeader = headers.Authorization;
				}
				// When no API key, headers should be empty object or undefined
				expect(authHeader).toBeUndefined();
				return new Response(JSON.stringify({ data: [{ id: "llama-3.2:3b" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			if (url === "http://127.0.0.1:8080/props") {
				const headers = init?.headers as Headers | Record<string, string> | undefined;
				let authHeader: string | null = null;
				if (headers instanceof Headers) {
					authHeader = headers.get("Authorization");
				} else if (typeof headers === "object") {
					authHeader = headers.Authorization;
				}
				expect(authHeader).toBeUndefined();
				return new Response(JSON.stringify({ default_generation_settings: { n_ctx: 262144 } }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();
		const state = registry.getProviderDiscoveryState("llama.cpp");
		if (state?.status !== "ok") {
			throw new Error(`Discovery failed with status ${state?.status}: ${state?.error}`);
		}
		const llamaModels = getModelsForProvider(registry, "llama.cpp");
		const apiKey = await registry.getApiKey(llamaModels[0]);
		expect(apiKey).toBe(kNoAuth);
	});

	test.each(["implicit", "configured with /v1"])("llama.cpp discovery serves native judges (%s)", async mode => {
		const root = mode === "implicit" ? "http://127.0.0.1:8080" : "http://127.0.0.1:8080/local";
		if (mode !== "implicit") {
			writeRawModelsJson({
				"llama.cpp": {
					baseUrl: `${root}/v1`,
					api: "openai-responses",
					auth: "none",
					discovery: { type: "llama.cpp" },
				},
			});
		}
		const judgeId = "qwen3-8b"; // Router aliases need not describe the model behind them.
		const chatId = "llama-3.1-8b";
		const modelsUrl = mode === "implicit" ? `${root}/models` : `${root}/v1/models`;
		const fetchMock: FetchImpl = async (input, init) => {
			switch (String(input)) {
				case modelsUrl:
					return Response.json({
						data: [
							{ id: judgeId, architecture: { input_modalities: ["text"], output_modalities: ["decisions"] } },
							{ id: chatId, architecture: { output_modalities: ["text"] } },
						],
					});
				case `${root}/props`:
					return Response.json({ default_generation_settings: { n_ctx: 8192 } });
				case `${root}/v1/systemone`:
					expect(init?.method).toBe("POST");
					expect(JSON.parse(String(init?.body))).toMatchObject({ model: judgeId });
					return Response.json({ answers: { urgent: { type: "noul", noul: 0.9 } } });
				default:
					throw new Error(`Unexpected URL: ${String(input)}`);
			}
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock, cacheDbPath });
		await registry.refreshProvider("llama.cpp", "online");

		const decision = registry.find("llama.cpp", judgeId);
		if (!decision) throw new Error("Decision model missing from discovery");
		const judge = createNativeJudge(decision, { apiKey: "test-key", fetch: fetchMock });
		const { answers } = await judge.judge({
			state: "I was charged twice.",
			questions: { urgent: { type: "noul", instructions: "Does this need attention today?" } },
		});
		expect(answers.urgent).toEqual({ type: "noul", noul: 0.9 });
		expect(decision).toMatchObject({ kind: "judge", contextWindow: 8192 });
		expect(getModelsForProvider(registry, "llama.cpp").map(model => [model.id, model.api, model.baseUrl])).toEqual([
			[chatId, "openai-responses", `${root}/v1`],
		]);
	});

	test("does not send llama.cpp-local placeholder as discovery bearer", async () => {
		writeRawModelsJson({
			"llama.cpp": {
				baseUrl: "http://127.0.0.1:8080",
				apiKey: "llama-cpp-local",
				api: "openai-responses",
				discovery: { type: "llama.cpp" },
			},
		});

		const fetchMock: FetchImpl = async (input, init) => {
			const url = String(input);
			if (url === "http://127.0.0.1:8080/props") {
				const headers = init?.headers as Headers | Record<string, string> | undefined;
				const authHeader = headers instanceof Headers ? headers.get("Authorization") : headers?.Authorization;
				expect(authHeader).toBeUndefined();
				return new Response(JSON.stringify({ default_generation_settings: { n_ctx: 8192 } }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			if (url !== "http://127.0.0.1:8080/models") {
				throw new Error(`Unexpected URL: ${url}`);
			}
			const headers = init?.headers as Headers | Record<string, string> | undefined;
			const authHeader = headers instanceof Headers ? headers.get("Authorization") : headers?.Authorization;
			expect(authHeader).toBeUndefined();
			return new Response(JSON.stringify({ data: [{ id: "local-llama" }] }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		};

		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refreshProvider("llama.cpp");

		expect(registry.getProviderDiscoveryState("llama.cpp")?.status).toBe("ok");
	});
	test("llama.cpp discovery maps unlimited output limits to the context window", async () => {
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:8080/models") {
				return new Response(JSON.stringify({ data: [{ id: "qwen35-35b-a3b" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			if (url === "http://127.0.0.1:8080/props") {
				return new Response(
					JSON.stringify({
						default_generation_settings: {
							n_ctx: 262144,
							params: { max_tokens: -1, n_predict: -1 },
						},
						modalities: {
							vision: true,
							audio: false,
						},
					}),
					{
						status: 200,
						headers: { "Content-Type": "application/json" },
					},
				);
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();
		const llama = registry.find("llama.cpp", "qwen35-35b-a3b");
		expect(llama?.contextWindow).toBe(262144);
		expect(llama?.maxTokens).toBe(262144);
		expect(llama?.input).toEqual(["text", "image"]);
	});

	test("implicit llama.cpp discovery falls back to port 9931 when 8080 is unreachable", async () => {
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url.startsWith("http://127.0.0.1:8080/")) {
				throw new TypeError("Unable to connect");
			}
			if (url === "http://127.0.0.1:9931/models") {
				return new Response(JSON.stringify({ data: [{ id: "gemma-3-4b" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			if (url === "http://127.0.0.1:9931/props") {
				return new Response(JSON.stringify({ default_generation_settings: { n_ctx: 16384 } }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();
		const model = registry.find("llama.cpp", "gemma-3-4b");
		expect(model?.baseUrl).toBe("http://127.0.0.1:9931/v1");
		expect(model?.contextWindow).toBe(16384);
	});

	test("implicit llama.cpp discovery reports a 9931 auth rejection as unauthenticated, not an 8080 outage", async () => {
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url.startsWith("http://127.0.0.1:8080/")) {
				throw new TypeError("Unable to connect");
			}
			if (url.startsWith("http://127.0.0.1:9931/")) {
				return new Response("unauthorized", { status: 401 });
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();
		expect(registry.getProviderDiscoveryState("llama.cpp")?.status).toBe("unauthenticated");
	});

	test("implicit llama.cpp discovery does not bypass a failing 8080 server for 9931", async () => {
		const requested: string[] = [];
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			requested.push(url);
			if (url === "http://127.0.0.1:8080/models") {
				return new Response("internal error", { status: 500 });
			}
			if (url === "http://127.0.0.1:8080/props") {
				return new Response("internal error", { status: 500 });
			}
			if (url === "http://127.0.0.1:9931/models") {
				return new Response(JSON.stringify({ data: [{ id: "other-server-model" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();
		expect(registry.find("llama.cpp", "other-server-model")).toBeUndefined();
		expect(registry.getProviderDiscoveryState("llama.cpp")?.status).toBe("unavailable");
		expect(requested.some(url => url.startsWith("http://127.0.0.1:9931/"))).toBe(false);
	});

	test("llama.cpp discovery routes Qwen models to chat-completions with the top-level disable dialect", async () => {
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:8080/models") {
				return new Response(
					JSON.stringify({
						data: [
							{ id: "qwen3-8b" },
							{ id: "ternary-bonsai-27b-q2_0" },
							{ id: "bonsai-2-27b" },
							{ id: "llama-3.1-8b" },
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			if (url === "http://127.0.0.1:8080/props") {
				return new Response(
					JSON.stringify({
						default_generation_settings: { n_ctx: 32768, params: { max_tokens: -1, n_predict: -1 } },
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();

		for (const id of ["qwen3-8b", "ternary-bonsai-27b-q2_0", "bonsai-2-27b"]) {
			const qwen = registry.find("llama.cpp", id);
			expect(qwen?.reasoning).toBe(true);
			expect(qwen?.api).toBe("openai-completions");
			expect(qwen?.baseUrl).toBe("http://127.0.0.1:8080/v1");
			expect(qwen?.compat).toMatchObject({
				thinkingFormat: "qwen",
				reasoningDisableMode: "qwen-enable-thinking-false",
				qwenPreserveThinking: true,
			});
		}

		// Bonsai 2 is Qwen3.8-based: its template takes `reasoning_effort` with a
		// wire-exact low/medium/xhigh ladder and raises on anything else.
		const bonsai2 = registry.find("llama.cpp", "bonsai-2-27b");
		expect(bonsai2?.thinking).toEqual({
			mode: "effort",
			efforts: [Effort.Low, Effort.Medium, Effort.XHigh],
			requiresEffort: true,
		});
		expect(bonsai2?.compat).toMatchObject({ qwenTemplateReasoningEffort: true });
		const bonsai1 = registry.find("llama.cpp", "ternary-bonsai-27b-q2_0");
		expect(bonsai1?.compat).toMatchObject({ qwenTemplateReasoningEffort: false });

		const plain = registry.find("llama.cpp", "llama-3.1-8b");
		expect(plain?.api).toBe("openai-responses");
		expect(plain?.baseUrl).toBe("http://127.0.0.1:8080/v1");
		expect(plain?.compat).not.toMatchObject({ reasoningDisableMode: "qwen-enable-thinking-false" });
	});

	test("configured llama.cpp Qwen model keeps its /v1 runtime URL despite a native-root baseUrl override", async () => {
		writeRawModelsJson({
			"llama.cpp": {
				baseUrl: "http://127.0.0.1:8080",
				api: "openai-responses",
				auth: "none",
				discovery: { type: "llama.cpp" },
			},
		});
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:8080/models") {
				return Response.json({ data: [{ id: "qwen3-8b" }] });
			}
			if (url === "http://127.0.0.1:8080/props") {
				return Response.json({ default_generation_settings: { n_ctx: 32768 } });
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();

		// The configured provider's native-root baseUrl wins in mergeDiscoveredModel,
		// so without the outermost re-application the routed completions model would
		// revert to `http://127.0.0.1:8080` and POST to `/chat/completions`.
		const qwen = registry.find("llama.cpp", "qwen3-8b");
		expect(qwen?.api).toBe("openai-completions");
		expect(qwen?.baseUrl).toBe("http://127.0.0.1:8080/v1");
	});

	test("configured llama.cpp discovery keeps a pi-native gateway URL without doubling /v1", async () => {
		writeRawModelsJson({
			"custom-llama": {
				baseUrl: "http://gw:4000",
				api: "openai-responses",
				transport: "pi-native",
				auth: "none",
				discovery: { type: "llama.cpp" },
			},
		});
		const fetchMock: FetchImpl = async input => {
			if (String(input) === "http://gw:4000/models") {
				return Response.json({ data: [{ id: "prismml/Bonsai-2-27B-Q4_K_M.gguf" }] });
			}
			return Response.json({}, { status: 404 });
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();
		const model = registry.find("custom-llama", "prismml/Bonsai-2-27B-Q4_K_M.gguf");

		// The custom transport appends /v1/pi/stream to this gateway root.
		expect(model?.baseUrl).toBe("http://gw:4000");
		expect(model?.transport).toBe("pi-native");
		expect(model?.api).toBe("openai-completions");
		expect(model?.thinking?.efforts).toEqual([Effort.Low, Effort.Medium, Effort.XHigh]);
	});

	test("cached custom llama.cpp rows regain discovery policy without a successful probe", async () => {
		writeRawModelsJson({
			"custom-llama": {
				baseUrl: "http://remote:8080",
				api: "openai-responses",
				auth: "none",
				discovery: { type: "llama.cpp" },
			},
		});
		writeModelCache(
			"custom-llama",
			Date.now(),
			[
				buildModel({
					id: "prismml/Bonsai-2-27B-Q4_K_M.gguf",
					name: "Bonsai",
					api: "openai-responses",
					provider: "custom-llama",
					baseUrl: "http://remote:8080",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 32_768,
					maxTokens: 4096,
				}),
			],
			true,
			"",
			cacheDbPath,
		);
		const registry = new ModelRegistry(authStorage, modelsJsonPath, {
			fetch: async () => Response.json({}, { status: 503 }),
		});
		const before = registry.find("custom-llama", "prismml/Bonsai-2-27B-Q4_K_M.gguf");
		await registry.refreshProvider("custom-llama");
		const after = registry.find("custom-llama", "prismml/Bonsai-2-27B-Q4_K_M.gguf");
		for (const model of [before, after]) {
			expect(model?.api).toBe("openai-completions");
			expect(model?.baseUrl).toBe("http://remote:8080/v1");
			expect(model?.thinking?.efforts).toEqual([Effort.Low, Effort.Medium, Effort.XHigh]);
			expect(model?.thinking?.requiresEffort).toBe(true);
			expect(model?.compat).toMatchObject({
				thinkingFormat: "qwen",
				reasoningDisableMode: "qwen-enable-thinking-false",
				qwenTemplateReasoningEffort: true,
			});
		}
	});

	test("runtime metadata refresh probes native /models for a /v1-routed Qwen model", async () => {
		const requested: string[] = [];
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			requested.push(url);
			if (url === "http://127.0.0.1:8080/models") {
				return Response.json({ data: [{ id: "qwen3-8b" }] });
			}
			if (url === "http://127.0.0.1:8080/props") {
				return Response.json({ default_generation_settings: { n_ctx: 32_768 } });
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();
		const qwen = registry.find("llama.cpp", "qwen3-8b");
		expect(qwen?.baseUrl).toBe("http://127.0.0.1:8080/v1");

		await registry.refreshSelectedModelMetadata(qwen!);
		// The routed model carries a /v1 base URL, but the native metadata probe
		// (meta/status.args/architecture.input_modalities) must stay on /models.
		expect(requested).toContain("http://127.0.0.1:8080/models");
		expect(requested).not.toContain("http://127.0.0.1:8080/v1/models");
	});

	test("discoveryProbeTimeoutMs keeps loopback fast but gives non-loopback hosts a larger budget", () => {
		// Regression: the loopback-tuned probe timeout was applied to every host,
		// so a remote/LAN LLAMA_CPP_BASE_URL with normal round-trip latency timed
		// out and the model list came back empty (#7087). Loopback keeps the tight
		// budget; anything reached over the network gets a strictly larger one.
		const loopbackMs = 250;
		for (const host of [
			"http://127.0.0.1:8080",
			"http://127.5.6.7:8080",
			"http://localhost:8080",
			"http://[::1]:8080",
			"http://0.0.0.0:8080",
		]) {
			expect(discoveryProbeTimeoutMs(host, loopbackMs)).toBe(loopbackMs);
		}
		const remoteBudgets = [
			"http://remote-llama.test:8080",
			"http://192.168.1.50:8080",
			"http://172.18.0.3:8080",
			"http://10.0.0.4:8080",
			"http://box.local:8080",
		].map(host => discoveryProbeTimeoutMs(host, loopbackMs));
		for (const budget of remoteBudgets) {
			expect(budget).toBeGreaterThan(loopbackMs);
		}
		// A consistent budget for every non-loopback host, independent of the tight cap.
		expect(new Set(remoteBudgets).size).toBe(1);
		expect(discoveryProbeTimeoutMs("http://remote-llama.test:8080", 150)).toBe(remoteBudgets[0]);
	});

	test("discoveryProbeTimeoutMs uses explicit customTimeoutMs when provided", () => {
		expect(discoveryProbeTimeoutMs("http://127.0.0.1:8080", 250, 30_000)).toBe(30_000);
		expect(discoveryProbeTimeoutMs("http://remote-llama.test:8080", 250, 30_000)).toBe(30_000);
		expect(discoveryProbeTimeoutMs("http://127.0.0.1:8080", 250, 5_000)).toBe(5_000);
		// Invalid custom timeouts fall back to standard loopback/remote resolution
		expect(discoveryProbeTimeoutMs("http://127.0.0.1:8080", 250, -100)).toBe(250);
		expect(discoveryProbeTimeoutMs("http://127.0.0.1:8080", 250, 0)).toBe(250);
	});

	test("ProviderDiscoverySchema validates timeoutMs", () => {
		expect(ProviderDiscoverySchema.allows({ type: "llama.cpp", timeoutMs: 30_000 })).toBe(true);
		expect(ProviderDiscoverySchema.allows({ type: "ollama", timeoutMs: 5_000 })).toBe(true);
		expect(ProviderDiscoverySchema.allows({ type: "llama.cpp", timeoutMs: -500 })).toBe(false);
		expect(ProviderDiscoverySchema.allows({ type: "llama.cpp", timeoutMs: 0 })).toBe(false);
		expect(ProviderDiscoverySchema.allows({ type: "llama.cpp", timeoutMs: Number.NaN })).toBe(false);
		expect(ProviderDiscoverySchema.allows({ type: "llama.cpp", timeoutMs: "30000" as any })).toBe(false);
	});
	test("ProviderDiscoverySchema restricts injectV1 to openai-models-list", () => {
		expect(ProviderDiscoverySchema.allows({ type: "openai-models-list", injectV1: false })).toBe(true);
		expect(ProviderDiscoverySchema.allows({ type: "openai-models-list", injectV1: true })).toBe(true);
		expect(ProviderDiscoverySchema.allows({ type: "lm-studio", injectV1: false })).toBe(false);
		expect(ProviderDiscoverySchema.allows({ type: "proxy", injectV1: false })).toBe(false);
	});
	test("ProviderDiscoverySchema restricts advertisedReasoning to discovery that reads /v1/models rows", () => {
		for (const type of ["openai-models-list", "lm-studio", "proxy"] as const) {
			expect(ProviderDiscoverySchema.allows({ type, advertisedReasoning: false })).toBe(true);
		}
		// Ollama and llama.cpp derive capabilities from their own native probes.
		expect(ProviderDiscoverySchema.allows({ type: "ollama", advertisedReasoning: false })).toBe(false);
		expect(ProviderDiscoverySchema.allows({ type: "llama.cpp", advertisedReasoning: false })).toBe(false);
		// LiteLLM's authoritative reasoning metadata comes from
		// `/model_group/info`, so the flag would be a silent no-op whenever that
		// rich probe succeeds. Reject it instead of accepting an ignored setting.
		expect(ProviderDiscoverySchema.allows({ type: "litellm", advertisedReasoning: false })).toBe(false);
	});
	test("llama.cpp discovery marks per-model architecture image modalities as vision-capable", async () => {
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:8080/models") {
				return new Response(
					JSON.stringify({
						data: [
							{
								id: "q51q41_mtp_30tps_120k",
								architecture: {
									input_modalities: ["text", "image"],
									output_modalities: ["text"],
								},
								meta: { n_ctx: 123904 },
							},
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			if (url === "http://127.0.0.1:8080/props") {
				return new Response(JSON.stringify({ default_generation_settings: { n_ctx: 123904 } }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();
		const llama = registry.find("llama.cpp", "q51q41_mtp_30tps_120k");
		expect(llama?.contextWindow).toBe(123904);
		expect(llama?.input).toEqual(["text", "image"]);
	});

	test("llama.cpp discovery ignores positive props defaults as per-request limits, not hard caps", async () => {
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:8080/models") {
				return new Response(JSON.stringify({ data: [{ id: "bounded-output" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			if (url === "http://127.0.0.1:8080/props") {
				return new Response(
					JSON.stringify({
						default_generation_settings: {
							n_ctx: 262144,
							params: { max_tokens: 65536, n_predict: 65536 },
						},
					}),
					{
						status: 200,
						headers: { "Content-Type": "application/json" },
					},
				);
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();
		const llama = registry.find("llama.cpp", "bounded-output");
		expect(llama?.contextWindow).toBe(262144);
		expect(llama?.maxTokens).toBe(32_768);
	});
	test("llama.cpp discovery prefers runtime n_ctx over training context metadata", async () => {
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:8080/models") {
				return new Response(
					JSON.stringify({
						data: [
							{ id: "ctx-88k", meta: { n_ctx: 88832, n_ctx_train: 131072 } },
							{ id: "ctx-train", meta: { n_ctx_train: 65536 } },
							{ id: "unloaded" },
						],
					}),
					{
						status: 200,
						headers: { "Content-Type": "application/json" },
					},
				);
			}
			if (url === "http://127.0.0.1:8080/props") {
				return new Response(JSON.stringify({ default_generation_settings: { n_ctx: 128000 } }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();
		expect(registry.find("llama.cpp", "ctx-88k")?.contextWindow).toBe(88832);
		expect(registry.find("llama.cpp", "ctx-train")?.contextWindow).toBe(128000);
		expect(registry.find("llama.cpp", "unloaded")?.contextWindow).toBe(128000);
	});

	test("llama.cpp discovery falls back to n_ctx_train before the global default", async () => {
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:8080/models") {
				return new Response(
					JSON.stringify({
						data: [{ id: "ctx-train", meta: { n_ctx_train: 65536 } }, { id: "unloaded" }],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			if (url === "http://127.0.0.1:8080/props") {
				return new Response(JSON.stringify({ default_generation_settings: {} }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();
		expect(registry.find("llama.cpp", "ctx-train")?.contextWindow).toBe(65536);
		expect(registry.find("llama.cpp", "unloaded")?.contextWindow).toBe(128000);
	});
	test("llama.cpp router discovery reads --ctx-size from each preset's status.args and status.preset", async () => {
		// llama-server in router mode advertises each preset via /v1/models but
		// meta.n_ctx / n_ctx_train are only populated after the child instance
		// loads. Router-level /props returns a dummy n_ctx: 0. Without the
		// status.args / status.preset fallbacks every preset would collapse to
		// the 128k global default (issue #4190).
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:8080/models") {
				return new Response(
					JSON.stringify({
						object: "list",
						data: [
							{
								id: "long-preset",
								object: "model",
								status: {
									value: "unloaded",
									args: ["--model", "/models/l.gguf", "--ctx-size", "65536"],
									preset: "[long-preset]\nmodel = /models/l.gguf\nctx-size = 65536\n\n",
								},
								source: "preset",
							},
							{
								id: "short-preset",
								object: "model",
								status: {
									value: "unloaded",
									args: ["--model", "/models/s.gguf", "-c", "8192"],
								},
								source: "preset",
							},
							{
								id: "ini-only-preset",
								object: "model",
								status: {
									value: "unloaded",
									preset: "[ini-only-preset]\nmodel = /models/i.gguf\nctx-size = 32768\n\n",
								},
								source: "preset",
							},
							{
								id: "explicit-model-default",
								object: "model",
								// --ctx-size 0 means "loaded from model"; must NOT surface as 0.
								status: {
									value: "unloaded",
									args: ["--model", "/models/d.gguf", "--ctx-size", "0"],
								},
								source: "preset",
							},
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			if (url === "http://127.0.0.1:8080/props") {
				// Verbatim shape of get_router_props() — n_ctx: 0 dummy.
				return new Response(
					JSON.stringify({
						role: "router",
						max_instances: 4,
						models_autoload: true,
						model_alias: "llama-server",
						model_path: "none",
						default_generation_settings: { params: {}, n_ctx: 0 },
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();
		expect(registry.find("llama.cpp", "long-preset")?.contextWindow).toBe(65536);
		expect(registry.find("llama.cpp", "short-preset")?.contextWindow).toBe(8192);
		expect(registry.find("llama.cpp", "ini-only-preset")?.contextWindow).toBe(32768);
		// `--ctx-size 0` falls through past the configured hint to the global default.
		expect(registry.find("llama.cpp", "explicit-model-default")?.contextWindow).toBe(128000);
	});

	test("llama.cpp router preset refresh honors --ctx-size when the child hasn't been loaded yet", async () => {
		// Reporter's workflow: `/model` picks a preset. On its very first switch
		// the child hasn't been spawned yet (meta.n_ctx absent), but the
		// configured window is still what the user wants surfaced.
		writeModelCache(
			"llama.cpp",
			Date.now(),
			[
				buildModel({
					id: "cold-preset",
					name: "cold-preset",
					provider: "llama.cpp",
					api: "openai-responses",
					baseUrl: "http://127.0.0.1:8080",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128000,
					maxTokens: 32768,
				}),
			],
			true,
			"",
			cacheDbPath,
		);
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:8080/models") {
				return new Response(
					JSON.stringify({
						data: [
							{
								id: "cold-preset",
								status: {
									value: "unloaded",
									args: ["--model", "/models/c.gguf", "--ctx-size", "16384"],
								},
							},
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			if (url === "http://127.0.0.1:8080/props") {
				return new Response(JSON.stringify({ default_generation_settings: { params: {}, n_ctx: 0 } }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		const stale = registry.find("llama.cpp", "cold-preset");
		if (!stale) throw new Error("cached llama.cpp model missing");
		expect(stale.contextWindow).toBe(128000);
		const refreshed = await registry.refreshSelectedModelMetadata(stale);
		expect(refreshed.contextWindow).toBe(16384);
		expect(refreshed.maxTokens).toBe(16384);
		expect(registry.find("llama.cpp", "cold-preset")?.contextWindow).toBe(16384);

		await authStorage.credentials.set("projection-provider", {
			type: "oauth",
			access: "access-token",
			refresh: "refresh-token",
			expires: Date.now() + 60_000,
		});
		try {
			registry.registerProvider(
				"projection-provider",
				{
					api: "anthropic-messages",
					baseUrl: "https://example.invalid/",
					models: [
						{
							id: "projection-model",
							name: "Projection Model",
							reasoning: false,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 128000,
							maxTokens: 8192,
						},
					],
					oauth: {
						name: "Projection OAuth",
						login: async () => ({ access: "a", refresh: "r", expires: Date.now() + 60_000 }),
						refreshToken: async credentials => credentials,
						getApiKey: credentials => credentials.access,
						modifyModels: models => models,
					},
				},
				"ext://metadata-projection",
			);
			expect(registry.find("llama.cpp", "cold-preset")?.contextWindow).toBe(16384);
		} finally {
			registry.clearSourceRegistrations("ext://metadata-projection");
		}
	});

	test("llama.cpp selected model refresh patches newly loaded meta n_ctx and unlimited output limit", async () => {
		writeModelCache(
			"llama.cpp",
			Date.now(),
			[
				buildModel({
					id: "sleeping-model",
					name: "sleeping-model",
					provider: "llama.cpp",
					api: "openai-responses",
					baseUrl: "http://127.0.0.1:8080",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128000,
					maxTokens: 32768,
				}),
			],
			true,
			"",
			cacheDbPath,
		);
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:8080/models") {
				return new Response(JSON.stringify({ data: [{ id: "sleeping-model", meta: { n_ctx: 239104 } }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			if (url === "http://127.0.0.1:8080/props") {
				return new Response(
					JSON.stringify({
						default_generation_settings: {
							n_ctx: 239104,
							params: { max_tokens: -1, n_predict: -1 },
						},
					}),
					{
						status: 200,
						headers: { "Content-Type": "application/json" },
					},
				);
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		const stale = registry.find("llama.cpp", "sleeping-model");
		if (!stale) throw new Error("cached llama.cpp model missing");
		expect(stale.contextWindow).toBe(128000);
		const refreshed = await registry.refreshSelectedModelMetadata(stale);
		expect(refreshed.contextWindow).toBe(239104);
		expect(refreshed.maxTokens).toBe(239104);
		expect(registry.find("llama.cpp", "sleeping-model")?.contextWindow).toBe(239104);
	});

	test("llama.cpp selected model refresh marks cached text-only models image-capable from /props vision modality", async () => {
		writeModelCache(
			"llama.cpp",
			Date.now(),
			[
				buildModel({
					id: "vision-model",
					name: "vision-model",
					provider: "llama.cpp",
					api: "openai-responses",
					baseUrl: "http://127.0.0.1:8080",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128000,
					maxTokens: 32768,
				}),
			],
			true,
			"",
			cacheDbPath,
		);
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:8080/models") {
				return new Response(JSON.stringify({ data: [{ id: "vision-model", meta: { n_ctx: 239104 } }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			if (url === "http://127.0.0.1:8080/props") {
				return new Response(
					JSON.stringify({
						default_generation_settings: {
							n_ctx: 239104,
							params: { max_tokens: -1, n_predict: -1 },
						},
						modalities: { vision: true, audio: false, video: false },
					}),
					{
						status: 200,
						headers: { "Content-Type": "application/json" },
					},
				);
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		const stale = registry.find("llama.cpp", "vision-model");
		if (!stale) throw new Error("cached llama.cpp model missing");
		expect(stale.input).toEqual(["text"]);
		const refreshed = await registry.refreshSelectedModelMetadata(stale);
		expect(refreshed.input).toEqual(["text", "image"]);
		expect(registry.find("llama.cpp", "vision-model")?.input).toEqual(["text", "image"]);
	});

	test("llama.cpp selected model refresh reads image capability from per-model architecture", async () => {
		writeModelCache(
			"llama.cpp",
			Date.now(),
			[
				buildModel({
					id: "router-vision-model",
					name: "router-vision-model",
					provider: "llama.cpp",
					api: "openai-responses",
					baseUrl: "http://127.0.0.1:8080",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128000,
					maxTokens: 32768,
				}),
			],
			true,
			"",
			cacheDbPath,
		);
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:8080/models") {
				return new Response(
					JSON.stringify({
						data: [
							{
								id: "router-vision-model",
								architecture: {
									input_modalities: ["text", "image"],
									output_modalities: ["text"],
								},
								meta: { n_ctx: 239104 },
							},
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			if (url === "http://127.0.0.1:8080/props") {
				return new Response(
					JSON.stringify({
						default_generation_settings: {
							n_ctx: 239104,
							params: { max_tokens: -1, n_predict: -1 },
						},
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		const stale = registry.find("llama.cpp", "router-vision-model");
		if (!stale) throw new Error("cached llama.cpp model missing");
		expect(stale.input).toEqual(["text"]);
		const refreshed = await registry.refreshSelectedModelMetadata(stale);
		expect(refreshed.contextWindow).toBe(239104);
		expect(refreshed.input).toEqual(["text", "image"]);
		expect(registry.find("llama.cpp", "router-vision-model")?.input).toEqual(["text", "image"]);
	});

	test("llama.cpp selected model refresh leaves the cached model untouched when /models no longer lists it", async () => {
		writeModelCache(
			"llama.cpp",
			Date.now(),
			[
				buildModel({
					id: "swapped-out-model",
					name: "swapped-out-model",
					provider: "llama.cpp",
					api: "openai-responses",
					baseUrl: "http://127.0.0.1:8080",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128000,
					maxTokens: 32768,
				}),
			],
			true,
			"",
			cacheDbPath,
		);
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:8080/models") {
				return new Response(JSON.stringify({ data: [{ id: "another-model", meta: { n_ctx: 524288 } }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			if (url === "http://127.0.0.1:8080/props") {
				return new Response(
					JSON.stringify({
						default_generation_settings: {
							n_ctx: 524288,
							params: { max_tokens: -1, n_predict: -1 },
						},
					}),
					{
						status: 200,
						headers: { "Content-Type": "application/json" },
					},
				);
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		const stale = registry.find("llama.cpp", "swapped-out-model");
		if (!stale) throw new Error("cached llama.cpp model missing");
		const refreshed = await registry.refreshSelectedModelMetadata(stale);
		expect(refreshed.contextWindow).toBe(128000);
		expect(refreshed.maxTokens).toBe(32768);
	});

	test("llama.cpp selected model refresh clamps unlimited output to overridden context", async () => {
		writeRawModelsJson({
			"llama.cpp": {
				baseUrl: "http://127.0.0.1:8080",
				api: "openai-responses",
				auth: "none",
				discovery: { type: "llama.cpp" },
				modelOverrides: {
					"bounded-context-model": { contextWindow: 128000 },
				},
			},
		});
		writeModelCache(
			"llama.cpp",
			Date.now(),
			[
				buildModel({
					id: "bounded-context-model",
					name: "bounded-context-model",
					provider: "llama.cpp",
					api: "openai-responses",
					baseUrl: "http://127.0.0.1:8080",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 262144,
					maxTokens: 32768,
				}),
			],
			true,
			"",
			cacheDbPath,
		);
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:8080/models") {
				return new Response(JSON.stringify({ data: [{ id: "bounded-context-model", meta: { n_ctx: 262144 } }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			if (url === "http://127.0.0.1:8080/props") {
				return new Response(
					JSON.stringify({
						default_generation_settings: {
							n_ctx: 262144,
							params: { max_tokens: -1, n_predict: -1 },
						},
					}),
					{
						status: 200,
						headers: { "Content-Type": "application/json" },
					},
				);
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		const bounded = registry.find("llama.cpp", "bounded-context-model");
		if (!bounded) throw new Error("cached llama.cpp model missing");
		expect(bounded.contextWindow).toBe(128000);
		const refreshed = await registry.refreshSelectedModelMetadata(bounded);
		expect(refreshed.contextWindow).toBe(128000);
		expect(refreshed.maxTokens).toBe(128000);
	});

	test("llama.cpp selected model refresh does not resolve command api keys", async () => {
		const commandLogPath = path.join(tempDir, "llama-cpp-key-command.log");
		// Pre-create so the before/after comparison works whether or not
		// registry construction happens to invoke the key command itself.
		fs.writeFileSync(commandLogPath, "");
		writeRawModelsJson({
			"llama.cpp": {
				baseUrl: "http://127.0.0.1:8080",
				apiKey: `!"${process.execPath}" -e 'require("node:fs").appendFileSync(${JSON.stringify(commandLogPath)}, "x"); process.exit(1);'`,
				api: "openai-responses",
				discovery: { type: "llama.cpp" },
				models: [{ id: "protected-model", reasoning: false, input: ["text"] }],
			},
		});
		const fetchMock: FetchImpl = async (input, init) => {
			const url = String(input);
			if (url === "http://127.0.0.1:8080/models") {
				const headers = init?.headers as Headers | Record<string, string> | undefined;
				const authHeader = headers instanceof Headers ? headers.get("Authorization") : headers?.Authorization;
				expect(authHeader).toBeUndefined();
				return new Response(JSON.stringify({ data: [{ id: "protected-model", meta: { n_ctx: 239104 } }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		const commandOutputBeforeRefresh = fs.readFileSync(commandLogPath, "utf8");
		const model = registry.find("llama.cpp", "protected-model");
		if (!model) throw new Error("custom llama.cpp model missing");
		const refreshed = await registry.refreshSelectedModelMetadata(model);
		expect(refreshed.contextWindow).toBe(239104);
		expect(fs.readFileSync(commandLogPath, "utf8")).toBe(commandOutputBeforeRefresh);
	});

	test("llama.cpp selected model refresh preserves same-id custom limits", async () => {
		writeRawModelsJson({
			"llama.cpp": {
				baseUrl: "http://127.0.0.1:8080",
				api: "openai-responses",
				auth: "none",
				discovery: { type: "llama.cpp" },
				models: [
					{
						id: "pinned-model",
						reasoning: false,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 88832,
						maxTokens: 4096,
					},
				],
			},
		});
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:8080/models") {
				return new Response(JSON.stringify({ data: [{ id: "pinned-model", meta: { n_ctx: 239104 } }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		const pinned = registry.find("llama.cpp", "pinned-model");
		if (!pinned) throw new Error("custom llama.cpp model missing");
		const refreshed = await registry.refreshSelectedModelMetadata(pinned);
		expect(refreshed.contextWindow).toBe(88832);
		expect(refreshed.maxTokens).toBe(4096);
		const registryModel = registry.find("llama.cpp", "pinned-model");
		expect(registryModel?.contextWindow).toBe(88832);
		expect(registryModel?.maxTokens).toBe(4096);
	});

	test("llama.cpp refresh bypasses fresh cache so server restarts update n_ctx", async () => {
		writeModelCache(
			"llama.cpp",
			Date.now(),
			[
				buildModel({
					id: "restarted-model",
					name: "restarted-model",
					provider: "llama.cpp",
					api: "openai-responses",
					baseUrl: "http://127.0.0.1:8080",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128000,
					maxTokens: 32768,
				}),
			],
			true,
			"",
			cacheDbPath,
		);
		let modelListCalls = 0;
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:8080/models") {
				modelListCalls++;
				return new Response(JSON.stringify({ data: [{ id: "restarted-model", meta: { n_ctx: 88832 } }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			if (url === "http://127.0.0.1:8080/props") {
				return new Response(JSON.stringify({ default_generation_settings: { n_ctx: 0 } }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();
		expect(modelListCalls).toBe(1);
		expect(registry.find("llama.cpp", "restarted-model")?.contextWindow).toBe(88832);
	});
	test("discovers custom openai-compatible models and lets configured models override discovered fields", async () => {
		writeRawModelsJson({
			vllm: {
				baseUrl: "http://192.168.5.3:8085/v1",
				apiKey: "sk-1234",
				api: "openai-completions",
				auth: "apiKey",
				discovery: { type: "openai-models-list" },
				models: [{ id: "qwen3.6", name: "Qwen3.6", contextWindow: 128000, maxTokens: 8192 }],
			},
		});

		const fetchMock: FetchImpl = async (input, init) => {
			const url = String(input);
			if (url !== "http://192.168.5.3:8085/v1/models") {
				throw new Error(`Unexpected URL: ${url}`);
			}
			const headers = init?.headers as Headers | Record<string, string> | undefined;
			const authHeader = headers instanceof Headers ? headers.get("Authorization") : headers?.Authorization;
			expect(authHeader).toBe("Bearer sk-1234");
			return new Response(
				JSON.stringify({
					data: [{ id: "qwen3.6" }, { id: "vllm-lab-fork-b2" }],
				}),
				{
					status: 200,
					headers: { "Content-Type": "application/json" },
				},
			);
		};

		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refreshProvider("vllm");

		const providerModels = getModelsForProvider(registry, "vllm");
		expect(providerModels.map(model => model.id).sort()).toEqual(["qwen3.6", "vllm-lab-fork-b2"]);
		expect(registry.getProviderDiscoveryState("vllm")?.status).toBe("ok");

		const qwen = registry.find("vllm", "qwen3.6");
		expect(qwen?.api).toBe("openai-completions");
		expect(qwen?.provider).toBe("vllm");
		expect(qwen?.name).toBe("Qwen3.6");
		expect(qwen?.contextWindow).toBe(128000);
		expect(qwen?.maxTokens).toBe(8192);

		const discovered = registry.find("vllm", "vllm-lab-fork-b2");
		expect(discovered?.api).toBe("openai-completions");
		expect(discovered?.provider).toBe("vllm");
		expect(discovered?.name).toBe("vllm-lab-fork-b2");
		expect(discovered?.contextWindow).toBe(128000);
		expect(discovered?.maxTokens).toBe(32_768);
	});

	test("discovers multiple configurable vllm instances and preserves advertised context metadata", async () => {
		writeRawModelsJson({
			"vllm-fast": {
				baseUrl: "http://192.168.5.3:8085/v1",
				auth: "none",
				api: "openai-completions",
				discovery: { type: "openai-models-list" },
			},
			"vllm-long": {
				baseUrl: "http://192.168.5.4:8085/v1",
				auth: "none",
				api: "openai-completions",
				discovery: { type: "openai-models-list" },
			},
		});

		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://192.168.5.3:8085/v1/models") {
				return new Response(
					JSON.stringify({
						data: [{ id: "vllm-lab-fork-flash", max_model_len: 262_144 }],
					}),
					{
						status: 200,
						headers: { "Content-Type": "application/json" },
					},
				);
			}
			if (url === "http://192.168.5.4:8085/v1/models") {
				return new Response(
					JSON.stringify({
						data: [{ id: "vllm-lab-fork-long", context_length: "1048576" }],
					}),
					{
						status: 200,
						headers: { "Content-Type": "application/json" },
					},
				);
			}
			throw new Error(`Unexpected URL: ${url}`);
		};

		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refreshProvider("vllm-fast");
		await registry.refreshProvider("vllm-long");

		const fast = registry.find("vllm-fast", "vllm-lab-fork-flash");
		expect(fast?.contextWindow).toBe(262_144);
		expect(fast?.maxTokens).toBe(32_768);
		const long = registry.find("vllm-long", "vllm-lab-fork-long");
		expect(long?.contextWindow).toBe(1_048_576);
		expect(long?.maxTokens).toBe(32_768);
		expect(registry.getProviderDiscoveryState("vllm-fast")?.status).toBe("ok");
		expect(registry.getProviderDiscoveryState("vllm-long")?.status).toBe("ok");
	});

	test.each([true, false])("preserves the proxy offline roster (advertisedReasoning=%s)", advertisedReasoning => {
		const provider = "cached-proxy";
		const baseUrl = "https://proxy.example/v1";
		writeRawModelsJson({
			[provider]: {
				baseUrl,
				auth: "none",
				api: "openai-completions",
				discovery: { type: "proxy", advertisedReasoning },
			},
		});
		const bundled = getBundledModels("openai")[0];
		writeModelCache(
			`${provider}:proxy-v2-${advertisedReasoning ? "" : "advertised-off-"}context-v7`,
			Date.now(),
			[{ ...bundled, provider, baseUrl, id: "offline-only" }],
			true,
			"",
			cacheDbPath,
		);
		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		expect(registry.find(provider, "offline-only")?.baseUrl).toBe(baseUrl);
	});

	test("configured openai-models-list discovery ignores rows cached under the bare provider namespace", async () => {
		writeRawModelsJson({
			"vllm-fast": {
				baseUrl: "http://192.168.5.3:8085/v1",
				auth: "none",
				api: "openai-completions",
				discovery: { type: "openai-models-list" },
			},
		});
		writeModelCache(
			"vllm-fast",
			Date.now(),
			[
				buildModel({
					id: "Stale",
					name: "Stale",
					provider: "vllm-fast",
					api: "openai-completions",
					baseUrl: "http://192.168.5.3:8085/v1",
					contextWindow: 128_000,
					maxTokens: 32_768,
					reasoning: false,
					input: ["text"],
					cost: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
					},
				}),
			],
			true,
			"",
			cacheDbPath,
		);

		const calls: string[] = [];
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			calls.push(url);
			if (url !== "http://192.168.5.3:8085/v1/models") {
				throw new Error(`Unexpected URL: ${url}`);
			}
			return new Response(JSON.stringify({ data: [{ id: "Fresh", max_model_len: 262_144 }] }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		};

		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refreshProvider("vllm-fast", "online-if-uncached");

		expect(calls).toEqual(["http://192.168.5.3:8085/v1/models"]);
		expect(registry.find("vllm-fast", "Fresh")?.contextWindow).toBe(262_144);
		expect(registry.find("vllm-fast", "Stale")).toBeUndefined();
	});

	test.each([
		["openai-models-list", "gw:openai-models-list-context-v8"],
		["proxy", "gw:proxy-v2-context-v6"],
		["lm-studio", "gw"],
		["litellm", "gw:litellm-rich-v7"],
	] as const)(
		"%s discovery refetches rows cached before the reasoning object ladder was read",
		async (type, retiredCacheProviderId) => {
			writeRawModelsJson({
				gw: { baseUrl: "https://gw.example/v1", auth: "none", api: "openai-completions", discovery: { type } },
			});
			// A pre-fix build ignored the object and cached the row without its ladder.
			writeModelCache(
				retiredCacheProviderId,
				Date.now(),
				[
					buildModel({
						id: "acme-object",
						name: "acme-object",
						provider: "gw",
						api: "openai-completions",
						baseUrl: "https://gw.example/v1",
						contextWindow: 128_000,
						maxTokens: 32_768,
						reasoning: false,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					}),
				],
				true,
				"",
				cacheDbPath,
			);
			let modelListCalls = 0;
			const fetchMock: FetchImpl = async input => {
				if (String(input) !== "https://gw.example/v1/models") throw new Error(`Unexpected URL: ${String(input)}`);
				modelListCalls++;
				return Response.json({
					data: [
						{
							id: "acme-object",
							reasoning: { supported_efforts: ["none", "low", "high"], default_effort: "high" },
						},
					],
				});
			};
			const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
			await registry.refreshDiscoverableProviders(["gw"], "online-if-uncached");

			expect(modelListCalls).toBe(1);
			expect(registry.find("gw", "acme-object")?.thinking).toMatchObject({
				mode: "effort",
				efforts: [Effort.Low, Effort.High],
				defaultLevel: Effort.High,
			});
		},
	);

	test("uses default vllm baseUrl override for built-in discovery", async () => {
		writeRawModelsJson({ vllm: { baseUrl: "http://192.168.5.3:8085/v1", auth: "none" } });

		await authStorage.credentials.set("vllm", {
			type: "api_key",
			key: "vllm-local",
		});

		const fetchMock: FetchImpl = async (input, init) => {
			const url = String(input);
			if (url !== "http://192.168.5.3:8085/v1/models") {
				throw new Error(`Unexpected URL: ${url}`);
			}
			const headers = init?.headers as Headers | Record<string, string> | undefined;
			const authHeader = headers instanceof Headers ? headers.get("Authorization") : headers?.Authorization;
			expect(authHeader).toBeUndefined();
			expect(init?.signal).toBeInstanceOf(AbortSignal);
			return new Response(
				JSON.stringify({
					data: [{ id: "DeepSeek-V4-Flash", max_model_len: 262_144 }],
				}),
				{
					status: 200,
					headers: { "Content-Type": "application/json" },
				},
			);
		};

		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refreshProvider("vllm");

		const model = registry.find("vllm", "DeepSeek-V4-Flash");
		expect(model?.baseUrl).toBe("http://192.168.5.3:8085/v1");
		expect(model?.contextWindow).toBe(262_144);
		expect(model?.provider).toBe("vllm");
	});

	test("does not probe built-in vllm unless it is explicitly configured", async () => {
		writeRawModelsJson({});

		const urls: string[] = [];
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			urls.push(url);
			if (url === "http://127.0.0.1:8000/v1/models") {
				throw new Error("Unexpected default vLLM probe");
			}
			return new Response(JSON.stringify({ data: [] }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		};

		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();

		expect(urls).not.toContain("http://127.0.0.1:8000/v1/models");
	});

	test("treats auth none only vllm config as explicit built-in discovery", async () => {
		writeRawModelsJson({ vllm: { auth: "none" } });

		const fetchMock: FetchImpl = async (input, init) => {
			const url = String(input);
			if (url !== "http://127.0.0.1:8000/v1/models") {
				throw new Error(`Unexpected URL: ${url}`);
			}
			expect(init?.signal).toBeInstanceOf(AbortSignal);
			return new Response(
				JSON.stringify({
					data: [{ id: "DefaultVllm", max_model_len: 262_144 }],
				}),
				{
					status: 200,
					headers: { "Content-Type": "application/json" },
				},
			);
		};

		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refreshProvider("vllm");

		expect(registry.find("vllm", "DefaultVllm")?.contextWindow).toBe(262_144);
	});

	test("refetches built-in vllm discovery when the configured baseUrl changes", async () => {
		writeRawModelsJson({ vllm: { baseUrl: "http://192.168.5.3:8085/v1", auth: "none" } });

		const calls: string[] = [];
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://192.168.5.3:8085/v1/models") {
				calls.push(url);
				return new Response(JSON.stringify({ data: [{ id: "Old", max_model_len: 262_144 }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			if (url === "http://192.168.5.4:8085/v1/models") {
				calls.push(url);
				return new Response(JSON.stringify({ data: [{ id: "New", max_model_len: 524_288 }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			throw new Error(`Unexpected URL: ${url}`);
		};

		const firstRegistry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await firstRegistry.refreshProvider("vllm");
		expect(firstRegistry.find("vllm", "Old")?.contextWindow).toBe(262_144);

		writeRawModelsJson({ vllm: { baseUrl: "http://192.168.5.4:8085/v1", auth: "none" } });
		const secondRegistry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await secondRegistry.refresh();

		expect(secondRegistry.find("vllm", "New")?.contextWindow).toBe(524_288);
		expect(calls).toEqual(["http://192.168.5.3:8085/v1/models", "http://192.168.5.4:8085/v1/models"]);
	});

	test("loads built-in vllm cache from the configured baseUrl namespace", async () => {
		writeRawModelsJson({ vllm: { baseUrl: "http://192.168.5.3:8085/v1", auth: "none" } });

		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url !== "http://192.168.5.3:8085/v1/models") {
				throw new Error(`Unexpected URL: ${url}`);
			}
			return new Response(JSON.stringify({ data: [{ id: "Cached", max_model_len: 262_144 }] }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		};

		const firstRegistry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await firstRegistry.refreshProvider("vllm");
		expect(firstRegistry.find("vllm", "Cached")?.contextWindow).toBe(262_144);

		const cachedRegistry = new ModelRegistry(authStorage, modelsJsonPath, {
			fetch: async input => {
				throw new Error(`Unexpected online fetch: ${String(input)}`);
			},
		});
		expect(cachedRegistry.find("vllm", "Cached")?.contextWindow).toBe(262_144);
	});

	test("does not send vllm-local placeholder as discovery bearer", async () => {
		writeRawModelsJson({
			vllm: {
				baseUrl: "http://192.168.5.3:8085/v1",
				apiKey: "vllm-local",
				api: "openai-completions",
				discovery: { type: "openai-models-list" },
			},
		});

		const fetchMock: FetchImpl = async (input, init) => {
			const url = String(input);
			if (url !== "http://192.168.5.3:8085/v1/models") {
				throw new Error(`Unexpected URL: ${url}`);
			}
			const headers = init?.headers as Headers | Record<string, string> | undefined;
			const authHeader = headers instanceof Headers ? headers.get("Authorization") : headers?.Authorization;
			expect(authHeader).toBeUndefined();
			return new Response(
				JSON.stringify({
					data: [{ id: "DeepSeek-V4-Flash", max_model_len: 262_144 }],
				}),
				{
					status: 200,
					headers: { "Content-Type": "application/json" },
				},
			);
		};

		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refreshProvider("vllm");

		expect(registry.getProviderDiscoveryState("vllm")?.status).toBe("ok");
	});

	test("openai-models-list discovery honors API-reported context_length over fallback", async () => {
		writeRawModelsJson({
			"openai-test": {
				baseUrl: "http://127.0.0.1:9999",
				api: "openai-completions",
				auth: "none",
				discovery: { type: "openai-models-list" },
			},
		});
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:9999/v1/models") {
				return new Response(
					JSON.stringify({
						data: [
							{ id: "openai-test/contextual-model", context_length: 16385 },
							{ id: "openai-test/no-context-model" },
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();
		const contextual = registry
			.getAll()
			.find(m => m.provider === "openai-test" && m.id === "openai-test/contextual-model");
		expect(contextual?.contextWindow).toBe(16385);
		const fallback = registry
			.getAll()
			.find(m => m.provider === "openai-test" && m.id === "openai-test/no-context-model");
		expect(fallback?.contextWindow).toBe(128000);
	});
	test("openai-models-list discovery reads the endpoint's min_prompt_price and min_completion_price as cost", async () => {
		writeRawModelsJson({
			"openai-test": {
				baseUrl: "http://127.0.0.1:9994",
				api: "openai-completions",
				auth: "none",
				discovery: { type: "openai-models-list" },
			},
		});
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:9994/v1/models") {
				return new Response(
					JSON.stringify({
						data: [
							{ id: "openai-test/priced-model", min_prompt_price: 0.05, min_completion_price: 0.25 },
							{ id: "openai-test/free-model", min_prompt_price: 0, min_completion_price: 0 },
							{ id: "openai-test/unpriced-model" },
							{
								id: "openai-test/priced-embedder",
								output_modalities: ["embedding"],
								min_prompt_price: 0.02,
								min_completion_price: 0,
							},
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();
		const find = (id: string) => registry.getAll().find(m => m.provider === "openai-test" && m.id === id);
		expect(find("openai-test/priced-model")?.cost).toEqual({
			input: 0.05,
			output: 0.25,
			cacheRead: 0,
			cacheWrite: 0,
		});
		expect(find("openai-test/free-model")?.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		expect(find("openai-test/unpriced-model")?.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		// Embedding rows are task rows, a separate branch of discoverOpenAIModelsList.
		expect(registry.find("openai-test", "openai-test/priced-embedder")?.cost).toEqual({
			input: 0.02,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
		});
	});
	test("openai-models-list uses top_provider.max_completion_tokens over the bundled reference", async () => {
		writeRawModelsJson({
			"openai-test": {
				baseUrl: "http://127.0.0.1:9995",
				api: "openai-completions",
				auth: "none",
				discovery: { type: "openai-models-list" },
			},
		});
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:9995/v1/models") {
				return new Response(
					JSON.stringify({
						data: [
							// The bundled reference for this id advertises 65,536 output tokens.
							{
								id: "gemini-4-argon",
								context_length: 1_048_576,
								top_provider: { context_length: 1_048_576, max_completion_tokens: 32_768 },
							},
							{
								id: "openai-test/limits-win",
								limits: { max_output_tokens: 16_000 },
								top_provider: { max_completion_tokens: 32_768 },
							},
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();

		expect(registry.find("openai-test", "gemini-4-argon")?.maxTokens).toBe(32_768);
		expect(registry.find("openai-test", "openai-test/limits-win")?.maxTokens).toBe(16_000);
	});
	test("openai-models-list uses nested token limits with existing context precedence", async () => {
		writeRawModelsJson({
			"openai-test": {
				baseUrl: "http://127.0.0.1:9994",
				api: "openai-completions",
				auth: "none",
				discovery: { type: "openai-models-list" },
			},
		});
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:9994/v1/models") {
				return new Response(
					JSON.stringify({
						data: [
							{ id: "gpt-6.1-sol", limits: { max_input_tokens: 922_000, max_output_tokens: 128_000 } },
							{
								id: "openai-test/context-priority",
								context_length: 100_000,
								limits: { max_input_tokens: 922_000, max_output_tokens: 128_000 },
							},
							{ id: "openai-test/no-limits" },
							{
								id: "openai-test/malformed-limits",
								limits: { max_input_tokens: "invalid", max_output_tokens: "invalid" },
							},
							{ id: "openai-test/incomplete-limits", limits: { max_input_tokens: 922_000 } },
							{
								id: "openai-test/overflowing-limits",
								limits: { max_input_tokens: Number.MAX_SAFE_INTEGER, max_output_tokens: 32_768 },
							},
							{
								id: "openai-test/output-limit-with-invalid-input",
								limits: { max_input_tokens: "invalid", max_output_tokens: 64_000 },
							},
							{ id: "gpt-6-sol" },
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();

		const aiproxyModel = registry.find("openai-test", "gpt-6.1-sol");
		expect(aiproxyModel?.contextWindow).toBe(1_050_000);
		expect(aiproxyModel?.maxTokens).toBe(128_000);

		const contextPriority = registry.find("openai-test", "openai-test/context-priority");
		expect(contextPriority?.contextWindow).toBe(100_000);
		expect(contextPriority?.maxTokens).toBe(100_000);

		for (const id of [
			"openai-test/no-limits",
			"openai-test/malformed-limits",
			"openai-test/incomplete-limits",
			"openai-test/overflowing-limits",
		]) {
			const model = registry.find("openai-test", id);
			expect(model?.contextWindow).toBe(128_000);
			expect(model?.maxTokens).toBe(32_768);
		}

		const independentOutputLimit = registry.find("openai-test", "openai-test/output-limit-with-invalid-input");
		expect(independentOutputLimit?.contextWindow).toBe(128_000);
		expect(independentOutputLimit?.maxTokens).toBe(64_000);

		const legacyReference = registry.find("openai-test", "gpt-6-sol");
		expect(legacyReference?.contextWindow).toBe(1_050_000);
		expect(legacyReference?.maxTokens).toBe(128_000);
	});

	test("openai-models-list discovery honors a top-level max_tokens output limit", async () => {
		// A gateway that publishes a plain `max_tokens` on its `/v1/models` rows
		// had the value discarded, so the row fell back to the 32K discovery
		// default even though the provider advertised a higher output ceiling
		// (#13062). Unlike llama.cpp, where a positive `max_tokens` is a per-request
		// default the client may raise, a `/v1/models` row is a catalog entry
		// declaring what the endpoint accepts, so the value is a cap here.
		const ctx = {
			fetch: (async (input: unknown) => {
				if (String(input) !== "http://127.0.0.1:9993/v1/models") {
					throw new Error(`Unexpected URL: ${String(input)}`);
				}
				return new Response(
					JSON.stringify({
						data: [
							{ id: "openai-test/advertised-output-limit", max_tokens: 65_536 },
							{
								id: "openai-test/advertised-output-and-context",
								context_length: 1_048_576,
								max_tokens: 65_536,
							},
							// `limits.max_output_tokens` is the explicit output
							// field, so it outranks the flat `max_tokens` the same
							// way `max_output_length ?? entry.max_tokens` does in the
							// Synthetic catalog mapper.
							{
								id: "openai-test/nested-output-wins",
								max_tokens: 65_536,
								limits: { max_input_tokens: 131_072, max_output_tokens: 32_768 },
							},
							// Advertised above the context window: the cap keeps
							// following the provider value, bounded by the context.
							{ id: "openai-test/output-over-context", context_length: 8_192, max_tokens: 65_536 },
							{ id: "openai-test/no-limits" },
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}) satisfies FetchImpl,
			getBearerApiKeyResolver: async () => undefined,
		};
		const models = await discoverOpenAIModelsList(
			{
				provider: "openai-test",
				api: "openai-completions",
				baseUrl: "http://127.0.0.1:9993/v1",
				discovery: { type: "openai-models-list" },
			},
			ctx,
		);
		const maxTokensById: Record<string, number | null> = {};
		for (const model of models) maxTokensById[model.id] = model.maxTokens;

		expect(maxTokensById["openai-test/advertised-output-limit"]).toBe(65_536);
		const withContext = models.find(model => model.id === "openai-test/advertised-output-and-context");
		expect(withContext?.contextWindow).toBe(1_048_576);
		expect(withContext?.maxTokens).toBe(65_536);
		expect(maxTokensById["openai-test/nested-output-wins"]).toBe(32_768);
		expect(maxTokensById["openai-test/output-over-context"]).toBe(8_192);
		expect(maxTokensById["openai-test/no-limits"]).toBe(32_768);
	});

	test("openai-models-list discovery keeps anthropic-messages providers at the 8192 default", async () => {
		// Anthropic's stream converter sends `max_tokens` as `(model.maxTokens / 3) | 0`.
		// The 32K discovery default would surface as 10,922 requested output
		// tokens, above the Claude 3.x hard cap, so anthropic-messages providers
		// behind a bare `/v1/models` catalog keep the conservative 8K default.
		writeRawModelsJson({
			"third-party-anthropic": {
				baseUrl: "https://anthropic-reseller.example.com/v1",
				apiKey: "sk-test",
				api: "anthropic-messages",
				auth: "apiKey",
				discovery: { type: "openai-models-list" },
			},
		});

		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url !== "https://anthropic-reseller.example.com/v1/models") {
				throw new Error(`Unexpected URL: ${url}`);
			}
			return new Response(JSON.stringify({ data: [{ id: "claude-3-5-sonnet" }] }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		};

		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refreshProvider("third-party-anthropic");

		const sonnet = registry.find("third-party-anthropic", "claude-3-5-sonnet");
		expect(sonnet?.api).toBe("anthropic-messages");
		expect(sonnet?.maxTokens).toBe(8192);
	});

	test("openai-models-list skips a model whose id names two vendors instead of dropping the provider (#18770)", async () => {
		const ctx = {
			fetch: (async (input: unknown) => {
				if (String(input) !== "http://127.0.0.1:9993/v3/models") {
					throw new Error(`Unexpected URL: ${String(input)}`);
				}
				// Eden AI's gateway prefixes each id with the hosting vendor. Rows that
				// advertise reasoning levels are classified while their spec is prepared.
				const data = ["vertex/gemini-4-carbon@eu", "amazon/openai.gpt-6.1-sol", "mistral/mistral-large-latest"].map(
					id => ({
						id,
						object: "model",
						owned_by: id.split("/")[0],
						...(id.startsWith("mistral/") ? {} : { supported_reasoning_levels: ["low", "high"] }),
					}),
				);
				return new Response(JSON.stringify({ object: "list", data }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}) satisfies FetchImpl,
			getBearerApiKeyResolver: async () => undefined,
		};
		const models = await discoverOpenAIModelsList(
			{
				provider: "eden-ai",
				api: "openai-completions",
				baseUrl: "http://127.0.0.1:9993/v3",
				discovery: { type: "openai-models-list", injectV1: false },
			},
			ctx,
		);
		expect(models.map(model => model.id)).toEqual(["vertex/gemini-4-carbon@eu", "mistral/mistral-large-latest"]);
	});

	test("proxy discovery skips a model whose id names two vendors instead of dropping the provider (#18770)", async () => {
		const fetchMock: FetchImpl = async input => {
			if (String(input) !== "http://127.0.0.1:9992/v1/models") throw new Error(`Unexpected URL: ${String(input)}`);
			return Response.json({
				data: [
					{ id: "amazon/openai.gpt-6.1-sol", supported_endpoint_types: ["openai"] },
					{ id: "mistral/mistral-large-latest", supported_endpoint_types: ["openai"] },
				],
			});
		};
		const models = await discoverProxyModels(
			{
				provider: "proxy-test",
				api: "openai-completions",
				baseUrl: "http://127.0.0.1:9992/v1",
				discovery: { type: "proxy" },
			},
			{ fetch: fetchMock, getBearerApiKeyResolver: async () => undefined },
		);
		expect(models.map(model => model.id)).toEqual(["mistral/mistral-large-latest"]);
	});

	test("proxy discovery derives the context window from nested token limits before clamping the output cap", async () => {
		// A proxy that publishes only `limits.max_input_tokens` +
		// `limits.max_output_tokens` states a 400K window without
		// `context_length`. Ignoring the nested limits left the context at the
		// 128K default, and the new `Math.min` clamp then also truncated a valid
		// 200K output cap to 128K — diverging from the generic list discovery,
		// which already derives the window from the same row shape.
		const fetchMock: FetchImpl = async input => {
			if (String(input) !== "http://127.0.0.1:9992/v1/models") throw new Error(`Unexpected URL: ${String(input)}`);
			return Response.json({
				data: [
					{
						id: "openai-test/nested-limits",
						supported_endpoint_types: ["openai"],
						limits: { max_input_tokens: 200_000, max_output_tokens: 200_000 },
					},
					{
						id: "openai-test/incomplete-nested-limits",
						supported_endpoint_types: ["openai"],
						limits: { max_input_tokens: 200_000 },
					},
				],
			});
		};
		const models = await discoverProxyModels(
			{
				provider: "proxy-test",
				api: "openai-completions",
				baseUrl: "http://127.0.0.1:9992/v1",
				discovery: { type: "proxy" },
			},
			{ fetch: fetchMock, getBearerApiKeyResolver: async () => undefined },
		);

		const nested = models.find(model => model.id === "openai-test/nested-limits");
		expect(nested?.contextWindow).toBe(400_000);
		expect(nested?.maxTokens).toBe(200_000);

		// Half a budget is not a window: the guarded fallback must stay silent.
		const incomplete = models.find(model => model.id === "openai-test/incomplete-nested-limits");
		expect(incomplete?.contextWindow).toBe(DISCOVERY_DEFAULT_CONTEXT_WINDOW);
		expect(incomplete?.maxTokens).toBe(32_768);
	});

	test("litellm discovery skips a model group whose name names two vendors instead of dropping the provider (#18770)", async () => {
		const fetchMock: FetchImpl = async input => {
			if (String(input) !== "http://127.0.0.1:4001/model_group/info") {
				throw new Error(`Unexpected URL: ${String(input)}`);
			}
			return Response.json({
				data: [
					{ model_group: "amazon/openai.gpt-6.1-sol", providers: ["bedrock"] },
					{ model_group: "gpt-big", providers: ["openai"] },
				],
			});
		};
		const models = await discoverLiteLLMModels(
			{
				provider: "litellm-test",
				baseUrl: "http://127.0.0.1:4001",
				api: "openai-completions",
				discovery: { type: "litellm" },
			},
			{ fetch: fetchMock, getBearerApiKeyResolver: async () => undefined },
		);
		expect(models.map(model => model.id)).toEqual(["gpt-big"]);
	});

	// Runs one `/v1/models` payload through the real `openai-models-list`
	// discovery path and returns the output cap each row ended up with, so the
	// precedence assertions below observe the boundary a user sees rather than
	// an internal helper.
	async function discoverOutputLimits(data: Array<Record<string, unknown>>): Promise<Record<string, number | null>> {
		const ctx = {
			fetch: (async (input: unknown) => {
				if (String(input) !== "http://127.0.0.1:9993/v1/models") {
					throw new Error(`Unexpected URL: ${String(input)}`);
				}
				return new Response(JSON.stringify({ data }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}) satisfies FetchImpl,
			getBearerApiKeyResolver: async () => undefined,
		};
		const models = await discoverOpenAIModelsList(
			{
				provider: "openai-test",
				api: "openai-completions",
				baseUrl: "http://127.0.0.1:9993/v1",
				discovery: { type: "openai-models-list" },
			},
			ctx,
		);
		const maxTokensById: Record<string, number | null> = {};
		for (const model of models) maxTokensById[model.id] = model.maxTokens;
		return maxTokensById;
	}

	test("openai-models-list falls back to a usable flat max_tokens when the nested output limit is unusable", async () => {
		// An invalid nested output limit must not suppress a valid flat
		// `max_tokens`. `1.5` and `1e30` pass the positive-number check and then
		// fail the safe-integer check; when that second check ran on the merged
		// candidate instead of on each field, the merged value collapsed to
		// `undefined` and the row fell back to the 32K discovery default even
		// though a valid flat `max_tokens` sat on the same row (#13062).
		const maxTokensById = await discoverOutputLimits([
			{ id: "openai-test/fraction-nested", max_tokens: 65_536, limits: { max_output_tokens: 1.5 } },
			{ id: "openai-test/unsafe-integer-nested", max_tokens: 65_536, limits: { max_output_tokens: 1e30 } },
			{ id: "openai-test/zero-nested", max_tokens: 65_536, limits: { max_output_tokens: 0 } },
			{ id: "openai-test/negative-nested", max_tokens: 65_536, limits: { max_output_tokens: -1 } },
			{ id: "openai-test/text-nested", max_tokens: 65_536, limits: { max_output_tokens: "not-a-number" } },
			{ id: "openai-test/null-nested", max_tokens: 65_536, limits: { max_output_tokens: null } },
			{ id: "openai-test/array-nested", max_tokens: 65_536, limits: { max_output_tokens: [65_536] } },
		]);

		expect(maxTokensById["openai-test/fraction-nested"]).toBe(65_536);
		expect(maxTokensById["openai-test/unsafe-integer-nested"]).toBe(65_536);
		expect(maxTokensById["openai-test/zero-nested"]).toBe(65_536);
		expect(maxTokensById["openai-test/negative-nested"]).toBe(65_536);
		expect(maxTokensById["openai-test/text-nested"]).toBe(65_536);
		expect(maxTokensById["openai-test/null-nested"]).toBe(65_536);
		expect(maxTokensById["openai-test/array-nested"]).toBe(65_536);
	});

	test("openai-models-list keeps a usable nested output limit when the flat max_tokens is unusable", async () => {
		// The mirror of the case above, so the rule is stated once and reads the
		// same in both directions: each field is reduced to a usable output limit
		// on its own, then `limits.max_output_tokens` outranks the flat
		// `max_tokens` among the fields that survive. Precedence follows validity,
		// not presence and not field order, so an unusable flat field cannot
		// promote itself over a nested one that is fine.
		const maxTokensById = await discoverOutputLimits([
			{ id: "openai-test/invalid-flat", max_tokens: "not-a-number", limits: { max_output_tokens: 32_768 } },
			{ id: "openai-test/fraction-flat", max_tokens: 1.5, limits: { max_output_tokens: 32_768 } },
			{ id: "openai-test/zero-flat", max_tokens: 0, limits: { max_output_tokens: 32_768 } },
			{ id: "openai-test/absent-flat", limits: { max_output_tokens: 32_768 } },
			// Both usable: the explicit nested field still outranks the flat one.
			{ id: "openai-test/both-usable", max_tokens: 65_536, limits: { max_output_tokens: 32_768 } },
			// Neither usable: the 32K discovery default, unchanged.
			{ id: "openai-test/neither-usable", max_tokens: 1.5, limits: { max_output_tokens: 2.5 } },
		]);

		expect(maxTokensById["openai-test/invalid-flat"]).toBe(32_768);
		expect(maxTokensById["openai-test/fraction-flat"]).toBe(32_768);
		expect(maxTokensById["openai-test/zero-flat"]).toBe(32_768);
		expect(maxTokensById["openai-test/absent-flat"]).toBe(32_768);
		expect(maxTokensById["openai-test/both-usable"]).toBe(32_768);
		expect(maxTokensById["openai-test/neither-usable"]).toBe(32_768);
	});

	test("openai-models-list honors flat output caps over the bundled reference (#15811)", async () => {
		writeRawModelsJson({
			"openai-test": {
				baseUrl: "http://127.0.0.1:9993",
				api: "openai-completions",
				auth: "none",
				discovery: { type: "openai-models-list" },
			},
		});
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:9993/v1/models") {
				return Response.json({
					data: [
						// Resolves to a bundled reference whose output limit reaches the
						// whole window; the advertised cap must win.
						{
							id: "auto/deepseek-v4-flash",
							context_length: 1_000_000,
							max_input_tokens: 1_048_576,
							max_output_tokens: 384_000,
						},
						{ id: "openai-test/completion-cap", context_length: 200_000, max_completion_tokens: 8_192 },
						{
							id: "openai-test/nested-wins",
							context_length: 200_000,
							limits: { max_output_tokens: 16_000 },
							max_output_tokens: 64_000,
						},
						{
							id: "openai-test/malformed-flat",
							context_length: 200_000,
							max_output_tokens: 1.5,
							max_completion_tokens: 12_000,
						},
					],
				});
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();

		expect(registry.find("openai-test", "auto/deepseek-v4-flash")?.maxTokens).toBe(384_000);
		expect(registry.find("openai-test", "openai-test/completion-cap")?.maxTokens).toBe(8_192);
		expect(registry.find("openai-test", "openai-test/nested-wins")?.maxTokens).toBe(16_000);
		expect(registry.find("openai-test", "openai-test/malformed-flat")?.maxTokens).toBe(12_000);
	});

	test("openai-models-list discovery enriches thin /v1/models payloads from the bundled reference catalog", async () => {
		writeRawModelsJson({
			"openai-test": {
				baseUrl: "http://127.0.0.1:9997",
				api: "openai-completions",
				auth: "none",
				discovery: { type: "openai-models-list" },
			},
		});
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:9997/v1/models") {
				// Thin gateway payload: `{id, object, owned_by}` with no
				// `context_length` / `max_model_len`. Without reference lookup
				// every discovered model falls back to the 128K/33K default,
				// even when the id matches a bundled model with a much larger
				// intrinsic context window.
				return new Response(
					JSON.stringify({
						data: [
							{ id: "gpt-5", object: "model", owned_by: "gateway" },
							{ id: "unknown-proxy-model", object: "model", owned_by: "gateway" },
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();
		const proxied = registry.find("openai-test", "gpt-5");
		expect(proxied?.name).toBe("GPT-5");
		expect(proxied?.contextWindow).toBe(400_000);
		expect(proxied?.maxTokens).toBe(128_000);
		expect(proxied?.reasoning).toBe(true);
		expect(proxied?.thinking?.mode).toBe("effort");
		expect(proxied?.input).toEqual(["text", "image"]);
		const proxiedCompat = proxied?.compat as OpenAICompat | undefined;
		expect(proxiedCompat?.supportsReasoningEffort).toBe(true);
		expect(proxiedCompat?.omitReasoningEffort).toBe(false);
		// Proxy pricing is untrusted even when the identity resolves.
		expect(proxied?.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		// Unknown model ids stay on the default fallback path.
		const unknown = registry.find("openai-test", "unknown-proxy-model");
		expect(unknown?.contextWindow).toBe(128000);
		expect(unknown?.reasoning).toBe(true);
		expect(unknown?.thinking).toMatchObject({ unverified: true, efforts: THINKING_EFFORTS });
		expect(unknown?.compatConfig).not.toMatchObject({ supportsReasoningEffort: false });
	});

	test.each(["openai-models-list", "proxy", "lm-studio"])(
		"%s discovery distinguishes missing reasoning evidence from advertised true and false",
		async type => {
			const fetchMock: FetchImpl = async input => {
				const url = String(input);
				if (url.endsWith("/v1/models")) {
					return Response.json({
						data: [
							{ id: "unlisted-silent" },
							{ id: "unlisted-native", reasoning: true },
							{ id: "unlisted-plain", reasoning: false },
						],
					});
				}
				return new Response(null, { status: 404 });
			};
			const ctx = { fetch: fetchMock, getBearerApiKeyResolver: async () => undefined };
			const config: DiscoveryProviderConfig = {
				provider: "custom-discovery",
				api: "openai-completions",
				baseUrl: "https://custom.example/v1",
				discovery: {
					type: type === "proxy" ? "proxy" : type === "lm-studio" ? "lm-studio" : "openai-models-list",
				},
			};
			const models = await (type === "proxy"
				? discoverProxyModels(config, ctx)
				: discoverOpenAIModelsList(config, ctx));
			const silent = models.find(model => model.id === "unlisted-silent");
			expect(silent?.reasoning).toBe(true);
			expect(silent?.thinking).toMatchObject({ unverified: true, efforts: THINKING_EFFORTS });
			const native = models.find(model => model.id === "unlisted-native");
			expect(native?.reasoning).toBe(true);
			expect(native?.thinking?.unverified).not.toBe(true);
			const plain = models.find(model => model.id === "unlisted-plain");
			expect(plain?.reasoning).toBe(false);
			expect(plain?.thinking).toBeUndefined();
		},
	);

	test("openai-models-list discovery marks advertised reasoning ladders reasoning-capable (codex-lb metadata shape)", async () => {
		writeRawModelsJson({
			"openai-test": {
				baseUrl: "http://127.0.0.1:9994",
				api: "openai-completions",
				auth: "none",
				discovery: { type: "openai-models-list" },
			},
		});
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:9994/v1/models") {
				// codex-lb shape: the Codex registry nests `supported_reasoning_levels`
				// and `default_reasoning_level` under `metadata`. `acme-think-1` has
				// no bundled reference, so without advertised-level parsing it stays
				// non-reasoning and requests never carry `reasoning_effort`.
				return new Response(
					JSON.stringify({
						data: [
							{
								id: "acme-think-1",
								object: "model",
								owned_by: "codex-lb",
								metadata: {
									display_name: "Acme Think 1",
									context_window: 272000,
									input_modalities: ["text", "image"],
									supported_reasoning_levels: [
										{ effort: "low" },
										{ effort: "medium" },
										{ effort: "high" },
										{ effort: "xhigh" },
										{ effort: "max" },
										{ effort: "ultra" },
									],
									default_reasoning_level: "medium",
								},
							},
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();
		const advertised = registry.find("openai-test", "acme-think-1");
		// The same metadata block carries the route's identity and window; the
		// bundled-catalog fallback must not shadow what the server advertises.
		expect(advertised?.name).toBe("Acme Think 1");
		expect(advertised?.contextWindow).toBe(272_000);
		expect(advertised?.input).toEqual(["text", "image"]);
		expect(advertised?.reasoning).toBe(true);
		expect(advertised?.thinking?.mode).toBe("effort");
		expect(advertised?.thinking?.efforts).toEqual([Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max]);
		expect(advertised?.thinking?.defaultLevel).toBe(Effort.Medium);
		const advertisedCompat = advertised?.compat as OpenAICompat | undefined;
		expect(advertisedCompat?.supportsReasoningEffort).toBe(true);
		if (!advertised || advertised.api !== "openai-completions") {
			throw new Error("expected the discovered model to use OpenAI Completions");
		}
		// A request at effort `high` carries the wire effort.
		let requestPayload: Record<string, unknown> | undefined;
		const chatFetch: FetchImpl = async (input, init) => {
			requestPayload = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>;
			const events = [
				{ id: "chatcmpl-advertised-fixture", choices: [{ index: 0, delta: { role: "assistant", content: "OK" } }] },
				{ id: "chatcmpl-advertised-fixture", choices: [{ index: 0, finish_reason: "stop", delta: {} }] },
			];
			const body = `${events.map(event => `data: ${JSON.stringify(event)}`).join("\n\n")}\n\ndata: [DONE]\n\n`;
			return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
		};
		await streamOpenAICompletions(
			advertised as Model<"openai-completions">,
			{ messages: [{ role: "user", content: "Reply with exactly OK.", timestamp: Date.now() }] },
			{ apiKey: "TEST_KEY", fetch: chatFetch, reasoning: "high" },
		).result();
		expect(requestPayload?.reasoning_effort).toBe("high");
	});

	test("openai-models-list discovery reads advertised reasoning ladders from the reasoning object shape", async () => {
		// OpenRouter-style rows carry the ladder as `reasoning: { supported_efforts,
		// default_effort }` rather than the flat `supported_reasoning_levels` dialect.
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url.endsWith("/v1/models")) {
				return Response.json({
					data: [
						{
							id: "acme-object",
							reasoning: { supported_efforts: ["max", "none", "low", "high"], default_effort: "high" },
						},
						{
							id: "acme-object-nested",
							metadata: {
								reasoning: {
									supported_efforts: [{ effort: "low" }, { effort: "medium" }],
									default_effort: "medium",
								},
							},
						},
						{
							id: "acme-flat-and-object",
							supported_reasoning_levels: ["low", "high"],
							reasoning: { supported_efforts: ["medium", "high"], default_effort: "high" },
						},
						{
							id: "acme-object-mandatory",
							reasoning: { supported_efforts: ["low", "high"], mandatory: true },
						},
						{
							id: "acme-object-mandatory-vetoed",
							reasoning_required: false,
							reasoning: { supported_efforts: ["low", "high"], mandatory: true },
						},
						{
							id: "acme-object-thinking",
							reasoning: { supported_efforts: ["low", "high"], mandatory: false },
						},
					],
				});
			}
			return new Response(null, { status: 404 });
		};
		const models = await discoverOpenAIModelsList(
			{
				provider: "custom-discovery",
				api: "openai-completions",
				baseUrl: "https://custom.example/v1",
				discovery: { type: "openai-models-list" },
			},
			{ fetch: fetchMock, getBearerApiKeyResolver: async () => undefined },
		);
		const find = (id: string) => models.find(model => model.id === id);
		const object = find("acme-object");
		expect(object?.reasoning).toBe(true);
		// `none` is the wire off-switch, not an effort tier.
		expect(object?.thinking).toMatchObject({
			mode: "effort",
			efforts: [Effort.Low, Effort.High, Effort.Max],
			defaultLevel: Effort.High,
		});
		const compat = object?.compat;
		expect(compat && "supportsReasoningEffort" in compat ? compat.supportsReasoningEffort : undefined).toBe(true);
		expect(find("acme-object-nested")?.thinking).toMatchObject({
			mode: "effort",
			efforts: [Effort.Low, Effort.Medium],
			defaultLevel: Effort.Medium,
		});
		// A row sending both shapes keeps the flat ladder and never borrows the
		// object's `default_effort`, so the lowest tier stays the fallback default.
		expect(find("acme-flat-and-object")?.thinking).toMatchObject({
			efforts: [Effort.Low, Effort.High],
			defaultLevel: Effort.Low,
		});
		// `mandatory: true` locks reasoning on unless a flat `reasoning_required` says otherwise,
		// and `mandatory: false` leaves the identity lock of a `-thinking` id alone.
		expect(find("acme-object-mandatory")?.thinking?.requiresEffort).toBe(true);
		expect(find("acme-object-mandatory-vetoed")?.thinking?.requiresEffort).toBe(false);
		expect(find("acme-object-thinking")?.thinking?.requiresEffort).toBe(true);
		if (!object || object.api !== "openai-completions") {
			throw new Error("expected the discovered model to use OpenAI Completions");
		}
		let requestPayload: Record<string, unknown> | undefined;
		const chatFetch: FetchImpl = async (_input, init) => {
			requestPayload = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>;
			const events = [
				{ id: "chatcmpl-object-fixture", choices: [{ index: 0, delta: { role: "assistant", content: "OK" } }] },
				{ id: "chatcmpl-object-fixture", choices: [{ index: 0, finish_reason: "stop", delta: {} }] },
			];
			const body = `${events.map(event => `data: ${JSON.stringify(event)}`).join("\n\n")}\n\ndata: [DONE]\n\n`;
			return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
		};
		// A thinking-off request sends the `none` the object listed instead of the lowest tier.
		await streamOpenAICompletions(
			object as Model<"openai-completions">,
			{ messages: [{ role: "user", content: "Reply with exactly OK.", timestamp: Date.now() }] },
			{ apiKey: "TEST_KEY", fetch: chatFetch, disableReasoning: true },
		).result();
		expect(requestPayload?.reasoning_effort).toBe("none");
	});

	test("openai-models-list discovery locks reasoning on for a mandatory reasoning object without a ladder", async () => {
		// Like the OpenRouter catalog mapper, `reasoning: { mandatory: true }` without
		// `supported_efforts` keeps the ladder the row would otherwise get, locked on.
		const discover = (rows: Record<string, unknown>[]) =>
			discoverOpenAIModelsList(
				{
					provider: "custom-discovery",
					api: "openai-completions",
					baseUrl: "https://custom.example/v1",
					discovery: { type: "openai-models-list" },
				},
				{
					fetch: async input =>
						String(input).endsWith("/v1/models")
							? Response.json({ data: rows })
							: new Response(null, { status: 404 }),
					getBearerApiKeyResolver: async () => undefined,
				},
			);
		const [silent] = await discover([{ id: "gpt-5" }]);
		const [lockedSilent] = await discover([{ id: "gemini-3-pro" }]);
		const models = await discover([
			{ id: "gpt-5", reasoning: { mandatory: true } },
			{ id: "acme-native", reasoning: true },
			{ id: "acme-mandatory", reasoning: { mandatory: true } },
			{ id: "acme-mandatory-vetoed", reasoning_required: false, reasoning: { mandatory: true } },
			{ id: "gemini-3-pro", reasoning_required: false, reasoning: { mandatory: true } },
		]);
		const find = (id: string) => models.find(model => model.id === id);
		// A referenced id keeps the bundled reference's ladder and gains the lock.
		expect(silent?.thinking?.efforts?.length).toBeGreaterThan(0);
		expect(silent?.thinking?.requiresEffort).not.toBe(true);
		expect(find("gpt-5")?.thinking).toMatchObject({ efforts: silent?.thinking?.efforts, requiresEffort: true });
		// Without a reference the row gets the ladder `reasoning: true` would, locked on.
		const native = find("acme-native");
		expect(native?.thinking?.efforts?.length).toBeGreaterThan(0);
		expect(native?.thinking?.requiresEffort).not.toBe(true);
		const mandatory = find("acme-mandatory");
		expect(mandatory?.reasoning).toBe(true);
		expect(mandatory?.thinking).toMatchObject({ efforts: native?.thinking?.efforts, requiresEffort: true });
		expect(mandatory?.thinking?.unverified).not.toBe(true);
		// A flat `reasoning_required: false` still outranks `mandatory`, and overrides the
		// lock `gemini-3-pro` keeps from the catalog when its row is silent.
		expect(lockedSilent?.thinking?.requiresEffort).toBe(true);
		expect(find("gemini-3-pro")?.thinking?.requiresEffort).toBe(false);
		expect(find("acme-mandatory-vetoed")?.thinking?.requiresEffort).toBe(false);
	});

	test("openai-models-list discovery carries advertised effort aliases and mandatory reasoning", async () => {
		writeRawModelsJson({
			"example-gateway": {
				baseUrl: "http://127.0.0.1:9995",
				api: "openai-completions",
				auth: "none",
				discovery: { type: "openai-models-list" },
			},
		});
		// `example-route` serves low/high/max and names where unserved requests land
		// (unknown names are dropped) and that reasoning cannot be turned off.
		// `acme-*-thinking` ids are locked to mandatory reasoning by identity; an
		// explicit `reasoning_required: false` must win.
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:9995/v1/models") {
				return new Response(
					JSON.stringify({
						data: [
							{
								id: "example-route",
								object: "model",
								owned_by: "example-gateway",
								supported_reasoning_levels: ["low", "high", "max"],
								default_reasoning_level: "high",
								reasoning_effort_map: {
									minimal: "high",
									medium: "high",
									xhigh: "max",
									turbo: "low",
									ultra: "max",
								},
								reasoning_required: true,
							},
							{
								id: "example-optional-route",
								object: "model",
								owned_by: "example-gateway",
								supported_reasoning_levels: ["low", "high"],
								reasoning_required: false,
							},
							{
								id: "acme-locked-thinking",
								object: "model",
								owned_by: "example-gateway",
								supported_reasoning_levels: ["low", "high"],
							},
							{
								id: "acme-unlocked-thinking",
								object: "model",
								owned_by: "example-gateway",
								supported_reasoning_levels: ["low", "high"],
								reasoning_required: false,
							},
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();
		const model = registry.find("example-gateway", "example-route");
		expect(model?.thinking).toEqual({
			mode: "effort",
			efforts: [Effort.Low, Effort.High, Effort.Max],
			defaultLevel: Effort.High,
			effortMap: { minimal: "high", medium: "high", xhigh: "max" },
			requiresEffort: true,
		});
		const optional = registry.find("example-gateway", "example-optional-route");
		expect(optional?.thinking).toEqual({
			mode: "effort",
			efforts: [Effort.Low, Effort.High],
			defaultLevel: Effort.Low,
			requiresEffort: false,
		});
		expect(registry.find("example-gateway", "acme-locked-thinking")?.thinking?.requiresEffort).toBe(true);
		expect(registry.find("example-gateway", "acme-unlocked-thinking")?.thinking?.requiresEffort).toBe(false);
		if (!model || !optional) throw new Error("expected both discovered routes");
		async function sendThroughStreamSimple(
			target: Model,
			options: { reasoning?: Effort },
		): Promise<Record<string, unknown>> {
			let payload: Record<string, unknown> | undefined;
			const fetch: FetchImpl = async (_input, init) => {
				payload = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>;
				const events = [
					{ id: "chatcmpl-alias-fixture", choices: [{ index: 0, delta: { role: "assistant", content: "OK" } }] },
					{ id: "chatcmpl-alias-fixture", choices: [{ index: 0, finish_reason: "stop", delta: {} }] },
				];
				const body = `${events.map(event => `data: ${JSON.stringify(event)}`).join("\n\n")}\n\ndata: [DONE]\n\n`;
				return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
			};
			await streamSimple(
				target,
				{ messages: [{ role: "user", content: "Reply with exactly OK.", timestamp: Date.now() }] },
				{ apiKey: "TEST_KEY", fetch, ...options },
			).result();
			if (!payload) throw new Error("stream fixture did not make a request");
			return payload;
		}
		expect((await sendThroughStreamSimple(model, { reasoning: Effort.Minimal })).reasoning_effort).toBe("high");
		expect((await sendThroughStreamSimple(model, { reasoning: Effort.Medium })).reasoning_effort).toBe("high");
		// With no effort requested, the mandatory route still sends its lowest tier.
		expect((await sendThroughStreamSimple(model, {})).reasoning_effort).toBe("low");
		expect((await sendThroughStreamSimple(optional, {})).reasoning_effort).toBeUndefined();
	});

	test("openai-models-list discovery reads relay rows' advertised service tiers", async () => {
		writeRawModelsJson({
			"codex-relay": {
				baseUrl: "http://127.0.0.1:9994",
				api: "openai-completions",
				auth: "none",
				discovery: { type: "openai-models-list" },
			},
		});
		// Relays republish the Codex catalog's tiers as bare ids, or (codex-lb)
		// as codex-rs `{ id }` objects nested under `metadata`.
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:9994/v1/models") {
				return new Response(
					JSON.stringify({
						data: [
							{ id: "gpt-6.1-sol", object: "model", service_tiers: ["priority", "ultrafast"] },
							{ id: "gpt-6-sol", object: "model", service_tiers: ["priority"] },
							{
								id: "gpt-6-astra",
								object: "model",
								metadata: { service_tiers: [{ id: "ultrafast", name: "Ultrafast" }] },
							},
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();
		expect(registry.find("codex-relay", "gpt-6.1-sol")?.serviceTiers).toEqual(["priority", "ultrafast"]);
		expect(registry.find("codex-relay", "gpt-6-astra")?.serviceTiers).toEqual(["ultrafast"]);
		expect(registry.find("codex-relay", "gpt-6-sol")?.serviceTiers).toEqual(["priority"]);
	});

	test("openai-models-list discovery reads server-advertised input modalities for ids absent from the catalog", async () => {
		writeRawModelsJson({
			"openai-test": {
				baseUrl: "http://127.0.0.1:9996",
				api: "openai-completions",
				auth: "none",
				discovery: { type: "openai-models-list" },
			},
		});
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:9996/v1/models") {
				// Custom virtual tier ids that are absent from the bundled
				// catalog: their vision support can only come from the server row.
				return new Response(
					JSON.stringify({
						data: [
							{ id: "high", object: "model", input: ["text", "image"] },
							{ id: "leftover", object: "model", architecture: { input_modalities: ["text", "image"] } },
							{ id: "synthetic-tier", object: "model", input_modalities: ["text", "image"] },
							{ id: "low", object: "model", input: ["text"] },
							{ id: "medium", object: "model" },
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();
		// Direct `input`, top-level `input_modalities`, and OpenRouter-style
		// `architecture.input_modalities` all surface vision support.
		expect(registry.find("openai-test", "high")?.input).toEqual(["text", "image"]);
		expect(registry.find("openai-test", "leftover")?.input).toEqual(["text", "image"]);
		expect(registry.find("openai-test", "synthetic-tier")?.input).toEqual(["text", "image"]);
		// Server explicitly reports text-only; no image support invented.
		expect(registry.find("openai-test", "low")?.input).toEqual(["text"]);
		// Silent server → default text-only fallback.
		expect(registry.find("openai-test", "medium")?.input).toEqual(["text"]);
	});

	test("openai-models-list discovery routes explicit non-chat output modalities to their runner kind", async () => {
		writeRawModelsJson({
			"openai-test": {
				baseUrl: "http://127.0.0.1:9995",
				api: "openai-completions",
				auth: "none",
				discovery: { type: "openai-models-list" },
			},
		});
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:9995/v1/models") {
				return new Response(
					JSON.stringify({
						data: [
							{
								id: "openrouter/openai/text-embedding-3-small",
								architecture: { input_modalities: ["text"], output_modalities: ["embeddings"] },
								context_length: 8192,
							},
							{ id: "bare-embedder", output_modalities: ["embedding"] },
							{ id: "image-generator", output: ["image"] },
							{
								id: "vision-chat",
								architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
							},
							{ id: "multimodal-chat", architecture: { output_modalities: ["text", "image"] } },
							{ id: "speech-or-music", architecture: { output_modalities: ["audio"] } },
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();
		// Embedding rows answer through `{baseUrl}/embeddings`, never the chat API.
		expect(registry.find("openai-test", "openrouter/openai/text-embedding-3-small")).toMatchObject({
			kind: "embedding",
			api: "openai-embeddings",
			baseUrl: "http://127.0.0.1:9995/v1",
			contextWindow: 8192,
			maxTokens: null,
			supportsTools: false,
		});
		expect(registry.find("openai-test", "bare-embedder")?.kind).toBe("embedding");
		expect(registry.find("openai-test", "image-generator")).toMatchObject({
			kind: "image",
			api: "openai-images",
		});
		// Text output — including multimodal rows — stays on the provider's chat API,
		// and an audio-only row carries too little metadata to pick a runner.
		for (const id of ["vision-chat", "multimodal-chat", "speech-or-music"]) {
			const model = registry.find("openai-test", id);
			expect(model?.kind).toBeUndefined();
			expect(model?.api).toBe("openai-completions");
		}
		// The chat roster no longer offers models the chat endpoint cannot serve.
		const rosterFor = (kind: ModelKind) =>
			registry
				.getAll(kind)
				.filter(model => model.provider === "openai-test")
				.map(model => model.id)
				.sort();
		expect(rosterFor("chat")).toEqual(["multimodal-chat", "speech-or-music", "vision-chat"]);
		expect(rosterFor("embedding")).toEqual(["bare-embedder", "openrouter/openai/text-embedding-3-small"]);
		expect(rosterFor("image")).toEqual(["image-generator"]);
	});

	test("openai-models-list routes gateway speech and transcription rows by their declared modalities", async () => {
		writeRawModelsJson({
			"gateway-test": {
				baseUrl: "http://127.0.0.1:9993",
				api: "openai-completions",
				auth: "none",
				discovery: { type: "openai-models-list" },
			},
		});
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:9993/v1/models") {
				return new Response(
					JSON.stringify({
						data: [
							// Poe's rows, verbatim: a TTS voice and a music generator declare
							// the same `text->audio`, and Poe serves both on chat completions.
							{
								id: "orpheus-tts",
								architecture: {
									input_modalities: ["text"],
									output_modalities: ["audio"],
									modality: "text->audio",
								},
							},
							{
								id: "lyria",
								architecture: {
									input_modalities: ["text"],
									output_modalities: ["audio"],
									modality: "text->audio",
								},
							},
							{
								id: "vendor/audio-reader",
								architecture: { input_modalities: ["audio"], output_modalities: ["text"] },
							},
							// OpenRouter's TTS and STT rows, verbatim from its roster.
							{
								id: "speechify/simba-3.5",
								architecture: {
									modality: "text->speech",
									input_modalities: ["text"],
									output_modalities: ["speech"],
								},
							},
							{
								id: "x-ai/grok-stt-2.0",
								architecture: {
									modality: "audio->transcription",
									input_modalities: ["audio"],
									output_modalities: ["transcription"],
								},
							},
							{ id: "openrouter/vendor/tts-lite", architecture: { modality: "text->speech" } },
							// Nothing declared: stays chat, whatever the id suggests.
							{ id: "vendor/flash-tts", supported_methods: ["generateContent"] },
							{
								id: "vendor/chat",
								architecture: { modality: "text+image->text", output_modalities: ["text"] },
							},
							{
								id: "vendor/voice-chat",
								architecture: { input_modalities: ["text", "audio"], output_modalities: ["text", "audio"] },
							},
							{ id: "vendor/plain-chat" },
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();
		// Audio output, or text from audio input, names no endpoint: chat API.
		for (const id of ["orpheus-tts", "lyria", "vendor/audio-reader"]) {
			const model = registry.find("gateway-test", id);
			expect(model?.kind).toBeUndefined();
			expect(model?.api).toBe("openai-completions");
		}
		expect(registry.find("gateway-test", "speechify/simba-3.5")).toMatchObject({
			kind: "tts",
			api: "openai-speech",
			baseUrl: "http://127.0.0.1:9993/v1",
			supportsTools: false,
		});
		expect(registry.find("gateway-test", "x-ai/grok-stt-2.0")).toMatchObject({
			kind: "stt",
			api: "openai-transcriptions",
			baseUrl: "http://127.0.0.1:9993/v1",
			supportsTools: false,
		});
		const rosterFor = (kind: ModelKind) =>
			registry
				.getAll(kind)
				.filter(model => model.provider === "gateway-test")
				.map(model => model.id)
				.sort();
		expect(rosterFor("chat")).toEqual([
			"lyria",
			"orpheus-tts",
			"vendor/audio-reader",
			"vendor/chat",
			"vendor/flash-tts",
			"vendor/plain-chat",
			"vendor/voice-chat",
		]);
		expect(rosterFor("tts")).toEqual(["openrouter/vendor/tts-lite", "speechify/simba-3.5"]);
		expect(rosterFor("stt")).toEqual(["x-ai/grok-stt-2.0"]);
	});

	test("openai-models-list with injectV1: false hits {baseUrl}/models verbatim", async () => {
		// Gateways like opper.ai root their OpenAI-compatible surface at a
		// versioned path (`https://api.opper.ai/v3/compat`); the default
		// normalizer would force `/v1/models` onto that root and land on a
		// different (much smaller) model list than chat uses.
		writeRawModelsJson({
			"opper-test": {
				baseUrl: "https://api.opper.ai/v3/compat",
				api: "openai-completions",
				auth: "none",
				discovery: { type: "openai-models-list", injectV1: false },
			},
		});
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "https://api.opper.ai/v3/compat/models") {
				return new Response(JSON.stringify({ data: [{ id: "opper-full-a" }, { id: "opper-full-b" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();
		// Discovered models carry the configured URL as their chat base —
		// discovery and chat share the same endpoint root.
		expect(registry.find("opper-test", "opper-full-a")?.baseUrl).toBe("https://api.opper.ai/v3/compat");
		expect(registry.find("opper-test", "opper-full-b")?.baseUrl).toBe("https://api.opper.ai/v3/compat");
	});

	test("openai-models-list with injectV1: false strips query strings from the base URL", async () => {
		// Chat builds the inference URL by appending `/chat/completions` to the
		// base string, so a query in `baseUrl` would corrupt it
		// (`?token=x/chat/completions`). The bare normalizer drops queries and
		// hashes, matching the default mode's normalizer.
		writeRawModelsJson({
			"opper-test": {
				baseUrl: "https://api.opper.ai/v3/compat?token=gateway",
				api: "openai-completions",
				auth: "none",
				discovery: { type: "openai-models-list", injectV1: false },
			},
		});
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "https://api.opper.ai/v3/compat/models") {
				return new Response(JSON.stringify({ data: [{ id: "opper-full-a" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();
		expect(registry.find("opper-test", "opper-full-a")?.baseUrl).toBe("https://api.opper.ai/v3/compat");
	});

	test("lm-studio discovery keeps native VLM modalities over a thin OpenAI row", async () => {
		writeRawModelsJson({
			"lm-studio-test": {
				baseUrl: "http://127.0.0.1:9995",
				api: "openai-completions",
				auth: "none",
				discovery: { type: "lm-studio" },
			},
		});
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:9995/v1/models") {
				return new Response(JSON.stringify({ data: [{ id: "local-vlm", object: "model", input: ["text"] }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			if (url === "http://127.0.0.1:9995/api/v0/models") {
				return new Response(
					JSON.stringify({
						data: [{ id: "local-vlm", type: "vlm", capabilities: ["vision"], state: "loaded" }],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();
		expect(registry.find("lm-studio-test", "local-vlm")?.input).toEqual(["text", "image"]);
	});

	test("lm-studio discovery serves decision models as judges over /v1/decisions", async () => {
		writeRawModelsJson({
			"lm-studio-test": {
				baseUrl: "http://127.0.0.1:9995",
				api: "openai-completions",
				auth: "none",
				discovery: { type: "lm-studio" },
			},
		});
		const json = (body: unknown) =>
			new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:9995/v1/models") {
				return json({
					data: [
						{ id: "kev-0.8b", object: "model" },
						{ id: "plain-llm", object: "model" },
					],
				});
			}
			if (url === "http://127.0.0.1:9995/api/v0/models") {
				return json({ data: [{ id: "plain-llm", type: "llm" }] });
			}
			if (url === "http://127.0.0.1:9995/api/v1/models") {
				return json({
					models: [
						{ type: "decision", key: "kev-0.8b", max_context_length: 262144, has_vision_adapter: false },
						{ type: "llm", key: "plain-llm" },
					],
				});
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();

		const judgeModel = registry.find("lm-studio-test", "kev-0.8b");
		expect(judgeModel).toMatchObject({ api: "openai-decisions", kind: "judge", contextWindow: 262144 });
		expect(registry.find("lm-studio-test", "plain-llm")).toMatchObject({ api: "openai-completions" });

		const requests: { url: string; body: unknown }[] = [];
		const judge = createNativeJudge(judgeModel!, {
			apiKey: "lm-studio-local",
			fetch: async (input, init) => {
				requests.push({ url: String(input), body: JSON.parse(String(init?.body)) });
				return json({
					model: "kev-0.8b",
					answers: [{ type: "predicate", name: "urgent", probability: 0.9 }],
					usage: { input_tokens: 12, output_tokens: 0 },
				});
			},
		});
		const { answers } = await judge.judge({
			state: "I was charged twice.",
			questions: { urgent: { type: "noul", instructions: "Does this need attention today?" } },
		});

		expect(requests.map(request => request.url)).toEqual(["http://127.0.0.1:9995/v1/decisions"]);
		expect(requests[0]?.body).toMatchObject({ model: "kev-0.8b", input: "I was charged twice." });
		expect(answers.urgent).toEqual({ type: "noul", noul: 0.9 });
	});

	test("proxy discovery honors API-reported context_length and endpoint routing", async () => {
		writeRawModelsJson({
			"proxy-test": {
				baseUrl: "http://127.0.0.1:9998",
				auth: "none",
				discovery: { type: "proxy" },
			},
		});
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:9998/v1/models") {
				return new Response(
					JSON.stringify({
						data: [
							{ id: "anthropic-model", supported_endpoint_types: ["anthropic"], context_length: 200000 },
							{ id: "openai-model", supported_endpoint_types: ["openai"], context_length: 65536 },
							{ id: "zero-context-model", supported_endpoint_types: ["openai"], context_length: 0 },
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();
		const anthropic = registry.getAll().find(m => m.provider === "proxy-test" && m.id === "anthropic-model");
		expect(anthropic?.api).toBe("anthropic-messages");
		expect(anthropic?.contextWindow).toBe(200000);
		const openai = registry.getAll().find(m => m.provider === "proxy-test" && m.id === "openai-model");
		expect(openai?.api).toBe("openai-completions");
		expect(openai?.contextWindow).toBe(65536);
		// A non-positive upstream context_length must be rejected by the guard and
		// fall through to the bundled reference (absent here) then the default,
		// never pinning the model at a broken `0` window.
		const zeroCtx = registry.getAll().find(m => m.provider === "proxy-test" && m.id === "zero-context-model");
		expect(zeroCtx?.contextWindow).toBe(128000);
	});

	test("proxy discovery honors API-reported input modalities and output cap", async () => {
		writeRawModelsJson({
			"proxy-test": {
				baseUrl: "http://127.0.0.1:9998",
				auth: "none",
				discovery: { type: "proxy" },
			},
		});
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:9998/v1/models") {
				return new Response(
					JSON.stringify({
						data: [
							{
								id: "vision-row-model",
								supported_endpoint_types: ["openai"],
								context_length: 200000,
								input_modalities: ["text", "image"],
								max_output_tokens: 64000,
							},
							{
								id: "architecture-row-model",
								supported_endpoint_types: ["anthropic"],
								context_length: 200000,
								architecture: { input_modalities: ["text", "image", "pdf"] },
								limits: { max_output_tokens: 32000 },
							},
							{
								id: "clamped-row-model",
								supported_endpoint_types: ["openai"],
								context_length: 32000,
								max_output_tokens: 999999,
							},
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();

		const visionRow = registry.find("proxy-test", "vision-row-model");
		expect(visionRow?.input).toEqual(["text", "image"]);
		expect(visionRow?.maxTokens).toBe(64000);

		// OpenRouter-shaped rows carry the modalities under `architecture`.
		const architectureRow = registry.find("proxy-test", "architecture-row-model");
		expect(architectureRow?.input).toEqual(["text", "image"]);
		expect(architectureRow?.maxTokens).toBe(32000);

		// A row that advertises no modalities stays text-only, and an output cap
		// larger than the advertised context window is clamped to it.
		const clampedRow = registry.find("proxy-test", "clamped-row-model");
		expect(clampedRow?.input).toEqual(["text"]);
		expect(clampedRow?.maxTokens).toBe(32000);
	});

	test("proxy discovery keeps anthropic-routed models at the 8192 default to stay under Claude 3.x output caps", async () => {
		// Anthropic's stream converter sends `max_tokens` as `(model.maxTokens / 3) | 0`.
		// The 32K discovery default would surface as 10,922 — above the 8,192 hard
		// cap on classic Claude 3.x models — so the anthropic route keeps 8K.
		writeRawModelsJson({
			"newapi-proxy": {
				baseUrl: "https://proxy.example.com/v1",
				apiKey: "sk-test",
				api: "openai-completions",
				auth: "apiKey",
				discovery: { type: "proxy" },
			},
		});

		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url !== "https://proxy.example.com/v1/models") {
				throw new Error(`Unexpected URL: ${url}`);
			}
			return new Response(
				JSON.stringify({
					data: [
						{ id: "claude-3-5-sonnet", supported_endpoint_types: ["anthropic"] },
						{ id: "claude-3-5-haiku", supported_endpoint_types: ["anthropic", "openai"] },
					],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		};

		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refreshProvider("newapi-proxy");

		const sonnet = registry.find("newapi-proxy", "claude-3-5-sonnet");
		expect(sonnet?.api).toBe("anthropic-messages");
		expect(sonnet?.maxTokens).toBe(8192);

		// Dual-endpoint advertisements prefer the anthropic route in the proxy
		// branch, so they also stay capped at 8K.
		const haiku = registry.find("newapi-proxy", "claude-3-5-haiku");
		expect(haiku?.api).toBe("anthropic-messages");
		expect(haiku?.maxTokens).toBe(8192);
	});

	test("proxy discovery uses proxy-reported name over bundled placeholder", async () => {
		writeRawModelsJson({
			"proxy-test": {
				baseUrl: "http://127.0.0.1:9998",
				auth: "none",
				discovery: { type: "proxy" },
			},
		});
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:9998/v1/models") {
				return new Response(
					JSON.stringify({
						data: [
							{
								id: "act_two",
								name: "Act Two",
								supported_endpoint_types: ["openai"],
								context_length: 65536,
							},
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();
		const model = registry.find("proxy-test", "act_two");
		expect(model?.name).toBe("Act Two");
	});

	test("proxy discovery falls back to bundled name when proxy reports none", async () => {
		writeRawModelsJson({
			"proxy-test": {
				baseUrl: "http://127.0.0.1:9998",
				auth: "none",
				discovery: { type: "proxy" },
			},
		});
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:9998/v1/models") {
				return new Response(
					JSON.stringify({
						data: [
							{
								id: "gpt-5",
								supported_endpoint_types: ["openai"],
								context_length: 128000,
							},
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();
		const model = registry.find("proxy-test", "gpt-5");
		expect(model?.name).toBe("GPT-5");
	});

	test("proxy discovery adopts the ladder its /v1/models rows advertise and sends it as reasoning_effort", async () => {
		writeRawModelsJson({
			"proxy-test": {
				baseUrl: "http://127.0.0.1:9998",
				auth: "none",
				api: "openai-completions",
				discovery: { type: "proxy" },
			},
		});
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:9998/v1/models") {
				// A gateway that dispatches with its own catalog states the ladder it
				// accepts per row. `acme-think-1` is absent from the bundled catalog,
				// so before this the row stayed non-reasoning with no dial at all.
				return new Response(
					JSON.stringify({
						data: [
							{
								id: "acme-think-1",
								object: "model",
								supported_endpoint_types: ["openai"],
								supported_reasoning_levels: [
									{ effort: "none" },
									{ effort: "low" },
									{ effort: "high" },
									{ effort: "max" },
								],
							},
							{
								id: "acme-plain",
								object: "model",
								supported_endpoint_types: ["openai"],
							},
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();
		const advertised = registry.find("proxy-test", "acme-think-1");
		expect(advertised?.reasoning).toBe(true);
		expect(advertised?.thinking?.mode).toBe("effort");
		// `none` is the wire off-switch, not an effort tier.
		expect(advertised?.thinking?.efforts).toEqual([Effort.Low, Effort.High, Effort.Max]);
		const advertisedCompat = advertised?.compat as OpenAICompat | undefined;
		expect(advertisedCompat?.supportsReasoningEffort).toBe(true);
		expect(advertisedCompat?.omitReasoningEffort).toBe(false);
		if (!advertised || advertised.api !== "openai-completions") {
			throw new Error("expected the discovered model to use OpenAI Completions");
		}
		let requestPayload: Record<string, unknown> | undefined;
		const chatFetch: FetchImpl = async (input, init) => {
			requestPayload = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>;
			const events = [
				{ id: "chatcmpl-proxy-fixture", choices: [{ index: 0, delta: { role: "assistant", content: "OK" } }] },
				{ id: "chatcmpl-proxy-fixture", choices: [{ index: 0, finish_reason: "stop", delta: {} }] },
			];
			const body = `${events.map(event => `data: ${JSON.stringify(event)}`).join("\n\n")}\n\ndata: [DONE]\n\n`;
			return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
		};
		await streamOpenAICompletions(
			advertised as Model<"openai-completions">,
			{ messages: [{ role: "user", content: "Reply with exactly OK.", timestamp: Date.now() }] },
			{ apiKey: "TEST_KEY", fetch: chatFetch, reasoning: "max" },
		).result();
		expect(requestPayload?.reasoning_effort).toBe("max");
		// A thinking-off request sends the off-switch the endpoint advertised.
		// Without `acceptsNone`, `lowest-effort` clamped it to the lowest tier,
		// so a user picking "off" still paid for reasoning.
		await streamOpenAICompletions(
			advertised as Model<"openai-completions">,
			{ messages: [{ role: "user", content: "Reply with exactly OK.", timestamp: Date.now() }] },
			{ apiKey: "TEST_KEY", fetch: chatFetch, disableReasoning: true },
		).result();
		expect(requestPayload?.reasoning_effort).toBe("none");
		// A silent row remains eligible for request-time capability discovery.
		const plain = registry.find("proxy-test", "acme-plain");
		expect(plain?.reasoning).toBe(true);
		expect(plain?.thinking).toMatchObject({ unverified: true, efforts: THINKING_EFFORTS });
		expect(plain?.compatConfig).not.toMatchObject({ supportsReasoningEffort: false });
	});

	test("proxy discovery pins an advertised ladder's default so catalog policy cannot inject a tier it omits", async () => {
		writeRawModelsJson({
			"proxy-test": {
				baseUrl: "http://127.0.0.1:9998",
				auth: "none",
				api: "openai-completions",
				discovery: { type: "proxy" },
			},
		});
		// `kimi-k3` carries a bundled class-rule default of `max`. A gateway that
		// serves it with only `low`/`high` must not hand consumers
		// `{ efforts: ["low","high"], defaultLevel: "max" }`, which asks for a
		// tier the route rejects and leaves the metadata self-contradictory.
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:9998/v1/models") {
				return new Response(
					JSON.stringify({
						data: [
							{
								id: "kimi-k3",
								supported_endpoint_types: ["openai"],
								supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }],
							},
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();
		const model = registry.find("proxy-test", "kimi-k3");
		expect(model?.thinking?.efforts).toEqual([Effort.Low, Effort.High]);
		expect(model?.thinking?.defaultLevel).toBe(Effort.Low);
	});

	test("proxy discovery honors a row that declares it does not reason over a reasoning-enabled reference", async () => {
		writeRawModelsJson({
			"proxy-test": {
				baseUrl: "http://127.0.0.1:9998",
				auth: "none",
				api: "openai-completions",
				discovery: { type: "proxy" },
			},
		});
		// `gpt-5` resolves a reasoning-enabled bundled reference. The endpoint
		// stating `reasoning: false` outranks it: keeping the inherited dial sends
		// `reasoning_effort` to a route the deployment cannot reason with.
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:9998/v1/models") {
				return new Response(
					JSON.stringify({
						data: [
							{
								id: "gpt-5",
								supported_endpoint_types: ["openai"],
								reasoning: false,
								supported_reasoning_levels: [{ effort: "low" }, { effort: "max" }],
							},
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();
		const model = registry.find("proxy-test", "gpt-5");
		expect(model?.reasoning).toBe(false);
		expect(model?.thinking).toBeUndefined();
		expect((model?.compat as OpenAICompat | undefined)?.supportsReasoningEffort).toBe(false);
	});

	test("proxy discovery ignores the advertised ladder when discovery.advertisedReasoning is false", async () => {
		writeRawModelsJson({
			"proxy-test": {
				baseUrl: "http://127.0.0.1:9998",
				auth: "none",
				api: "openai-completions",
				discovery: { type: "proxy", advertisedReasoning: false },
			},
		});
		// Same row as the adopting test: the opt-out must fall back to the
		// bundled reference (absent here), not merely hide the picker entry.
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:9998/v1/models") {
				return new Response(
					JSON.stringify({
						data: [
							{
								id: "acme-think-1",
								object: "model",
								supported_endpoint_types: ["openai"],
								supported_reasoning_levels: [{ effort: "low" }, { effort: "max" }],
							},
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();
		const model = registry.find("proxy-test", "acme-think-1");
		expect(model?.reasoning).toBe(true);
		expect(model?.thinking).toMatchObject({ unverified: true, efforts: THINKING_EFFORTS });
	});

	test("proxy discovery keeps a catalog default that the advertised ladder contains", async () => {
		writeRawModelsJson({
			"proxy-test": {
				baseUrl: "http://127.0.0.1:9998",
				auth: "none",
				api: "openai-completions",
				discovery: { type: "proxy" },
			},
		});
		// `glm-5.3` carries a catalog class-rule default of `max`, and this
		// endpoint's ladder contains it. Pinning the ladder's first tier instead
		// would demote every gateway session to it, because
		// `pickInitialThinkingLevel` reads `thinking.defaultLevel` ahead of the
		// user's `defaultThinkingLevel` setting and each model switch reapplies it.
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:9998/v1/models") {
				return new Response(
					JSON.stringify({
						data: [
							{
								id: "glm-5.3",
								supported_endpoint_types: ["openai"],
								supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }, { effort: "max" }],
							},
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();
		const model = registry.find("proxy-test", "glm-5.3");
		expect(model?.thinking?.efforts).toEqual([Effort.Low, Effort.High, Effort.Max]);
		// The catalog's default survives because the ladder contains it; only an
		// out-of-ladder default falls back to the first tier.
		expect(model?.thinking?.defaultLevel).toBe(Effort.Max);
	});

	test("proxy discovery reads a reasoning denial nested under metadata", async () => {
		writeRawModelsJson({
			"proxy-test": {
				baseUrl: "http://127.0.0.1:9998",
				auth: "none",
				api: "openai-completions",
				discovery: { type: "proxy" },
			},
		});
		// codex-lb nests the reasoning fields, including the denial. Reading only
		// the top-level flag would keep the reference dial for exactly the ids
		// that carry a reasoning-enabled bundled entry.
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:9998/v1/models") {
				return new Response(
					JSON.stringify({
						data: [
							{
								id: "gpt-5",
								supported_endpoint_types: ["openai"],
								metadata: { reasoning: false, supported_reasoning_levels: [{ effort: "low" }] },
							},
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();
		const model = registry.find("proxy-test", "gpt-5");
		expect(model?.reasoning).toBe(false);
		expect(model?.thinking).toBeUndefined();
	});

	test("proxy discovery keeps an Anthropic row's thinking mode while adopting the advertised ladder", async () => {
		writeRawModelsJson({
			"proxy-test": {
				baseUrl: "http://127.0.0.1:9998",
				auth: "none",
				api: "openai-completions",
				discovery: { type: "proxy" },
			},
		});
		// A proxy row routes to `anthropic-messages` via `supported_endpoint_types`.
		// The advertised tiers replace the catalog ladder, but adaptive-vs-budget
		// is an Anthropic wire choice the identity still owns: a `budget` mode
		// would drop the adaptive `thinking` block the endpoint answers with.
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:9998/v1/models") {
				return new Response(
					JSON.stringify({
						data: [
							{
								id: "claude-sonnet-4-6",
								supported_endpoint_types: ["anthropic"],
								supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }],
							},
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();
		const model = registry.find("proxy-test", "claude-sonnet-4-6");
		expect(model?.api).toBe("anthropic-messages");
		expect(model?.thinking?.mode).toBe("anthropic-adaptive");
		expect(model?.thinking?.efforts).toEqual([Effort.Low, Effort.High]);
	});

	test("litellm discovery maps rich model metadata and keeps runtime /v1 baseUrl", async () => {
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:4000/model_group/info") {
				return Response.json({
					data: [
						{
							model_group: "gpt-big",
							providers: ["openai"],
							max_input_tokens: 262_144,
							max_output_tokens: 16_384,
							supports_vision: true,
							supports_reasoning: true,
							supported_openai_params: ["reasoning_effort"],
						},
					],
				});
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const models = await discoverLiteLLMModels(
			{
				provider: "litellm-test",
				baseUrl: "http://127.0.0.1:4000",
				api: "openai-completions",
				discovery: { type: "litellm" },
			},
			{ fetch: fetchMock, getBearerApiKeyResolver: async () => undefined },
		);
		const model = models.find(model => model.id === "gpt-big");
		if (!model) throw new Error("Missing discovered LiteLLM model");

		expect(model?.baseUrl).toBe("http://127.0.0.1:4000/v1");
		expect(model?.contextWindow).toBe(262_144);
		expect(model?.maxTokens).toBe(16_384);
		expect(model?.input).toEqual(["text", "image"]);
		expect(model?.reasoning).toBe(true);
		expect(model?.api).toBe("openai-responses");
		expect(model.provider).toBe("litellm-test");
		expect(model.providerType).toBe("litellm");
		if (model.api !== "openai-responses") throw new Error("Expected discovered Responses API");
		expect(
			resolveOpenAIRequestSetup(model as Model<"openai-responses">, {
				apiKey: "test",
				messages: [],
				sessionId: "rich-alias-session",
			}).requestHeaders["x-litellm-session-id"],
		).toBe("rich-alias-session");
	});

	test("configured litellm discovery omits non-conversational rich modes", async () => {
		writeRawModelsJson({
			"litellm-test": {
				baseUrl: "http://127.0.0.1:4004/v1",
				api: "openai-completions",
				auth: "none",
				discovery: { type: "litellm" },
			},
		});
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:4004/model_group/info") {
				return Response.json({
					data: [
						{ model_group: "drop-audio-speech", mode: "audio_speech", supports_vision: false },
						{ model_group: "drop-audio-transcription", mode: "audio_transcription", supports_vision: false },
						{ model_group: "drop-batch", mode: "batch", supports_vision: false },
						{ model_group: "drop-embedding", mode: "embedding", supports_vision: false },
						{ model_group: "drop-guardrail", mode: "guardrail", supports_vision: false },
						{ model_group: "drop-image-edit", mode: "image_edit", supports_vision: false },
						{ model_group: "drop-image-generation", mode: "image_generation", supports_vision: false },
						{ model_group: "drop-moderation", mode: "moderation", supports_vision: false },
						{ model_group: "drop-ocr", mode: "ocr", supports_vision: false },
						{ model_group: "drop-rerank", mode: "rerank", supports_vision: false },
						{ model_group: "drop-search", mode: "search", supports_vision: false },
						{ model_group: "drop-vector-store", mode: "vector_store", supports_vision: false },
						{ model_group: "drop-video-generation", mode: "video_generation", supports_vision: false },
						{ model_group: "keep-chat", mode: "chat", supports_vision: false },
						{ model_group: "keep-completion", mode: "completion", supports_vision: false },
						{ model_group: "keep-realtime", mode: "realtime", supports_vision: false },
						{ model_group: "maven-auto", mode: null, supports_vision: false },
					],
				});
			}
			throw new Error(`Unexpected URL: ${url}`);
		};

		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();

		expect(
			getModelsForProvider(registry, "litellm-test")
				.map(model => model.id)
				.sort(),
		).toEqual(["keep-chat", "keep-completion", "keep-realtime", "maven-auto"]);
	});

	test("configured litellm discovery replaces partially and fully filtered rich refreshes", async () => {
		writeRawModelsJson({
			"litellm-test": {
				baseUrl: "http://127.0.0.1:4006/v1",
				api: "openai-completions",
				auth: "none",
				discovery: { type: "litellm" },
			},
		});
		let modelGroups: Record<string, unknown>[] = [
			{
				model_group: "keep-chat-a",
				mode: "chat",
				providers: ["openai"],
				supports_vision: false,
			},
			{
				model_group: "keep-chat-b",
				mode: "chat",
				providers: ["openai"],
				supports_vision: false,
			},
		];
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:4006/model_group/info") {
				return Response.json({ data: modelGroups });
			}
			if (
				url === "http://127.0.0.1:4006/v2/model/info" ||
				url === "http://127.0.0.1:4006/model/info" ||
				url === "http://127.0.0.1:4006/v1/model/info"
			) {
				return new Response("Not Found", { status: 404 });
			}
			throw new Error(`/v1/models must not reintroduce the excluded model: ${url}`);
		};

		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh("online");
		expect(getModelsForProvider(registry, "litellm-test").map(model => model.id)).toEqual([
			"keep-chat-a",
			"keep-chat-b",
		]);

		modelGroups = [
			{ model_group: "keep-chat-a", mode: "chat", providers: ["openai"], supports_vision: false },
			{ model_group: "keep-chat-b", mode: "embedding" },
		];
		await registry.refresh("online");
		expect(getModelsForProvider(registry, "litellm-test").map(model => model.id)).toEqual(["keep-chat-a"]);

		modelGroups = [{ model_group: "keep-chat-a", mode: "embedding" }];
		await registry.refresh("online");
		expect(getModelsForProvider(registry, "litellm-test")).toEqual([]);
	});

	test("built-in litellm discovery replaces partially and fully filtered rich refreshes", async () => {
		using _litellmBaseUrl = withEnv("LITELLM_BASE_URL", "http://127.0.0.1:4007/v1");
		writeRawModelsJson({});
		authStorage.keys.setRuntime("litellm", "sk-litellm-test");
		let modelGroups: Record<string, unknown>[] = [
			{
				model_group: "keep-chat-a",
				mode: "chat",
				providers: ["openai"],
				supports_vision: false,
			},
			{
				model_group: "keep-chat-b",
				mode: "chat",
				providers: ["openai"],
				supports_vision: false,
			},
		];
		let scopedIds = ["keep-chat-a", "keep-chat-b"];
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "https://catalog.stencil.so/models.json.zstd") {
				return Response.json({});
			}
			if (url === "http://127.0.0.1:4007/v1/models") {
				return Response.json({ data: scopedIds.map(id => ({ id })) });
			}
			if (url === "http://127.0.0.1:4007/model_group/info") {
				return Response.json({ data: modelGroups });
			}
			if (
				url === "http://127.0.0.1:4007/v2/model/info" ||
				url === "http://127.0.0.1:4007/model/info" ||
				url === "http://127.0.0.1:4007/v1/model/info"
			) {
				return new Response("Not Found", { status: 404 });
			}
			throw new Error(`Unexpected URL: ${url}`);
		};

		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refreshProvider("litellm", "online");
		expect(getModelsForProvider(registry, "litellm").map(model => model.id)).toEqual(["keep-chat-a", "keep-chat-b"]);
		expect(registry.getProviderDiscoveryState("litellm")?.status).toBe("ok");

		modelGroups = [
			{ model_group: "keep-chat-a", mode: "chat", providers: ["openai"], supports_vision: false },
			{ model_group: "keep-chat-b", mode: "embedding" },
		];
		await registry.refreshProvider("litellm", "online");
		expect(getModelsForProvider(registry, "litellm").map(model => model.id)).toEqual(["keep-chat-a"]);

		scopedIds = ["keep-chat-a"];
		modelGroups = [{ model_group: "keep-chat-a", mode: "embedding" }];
		await registry.refreshProvider("litellm", "online");
		expect(getModelsForProvider(registry, "litellm")).toEqual([]);
	});

	test("litellm discovery enriches configured proxy models with bundled references", async () => {
		writeRawModelsJson({
			"litellm-test": {
				baseUrl: "http://127.0.0.1:4000/v1",
				api: "openai-completions",
				auth: "none",
				discovery: { type: "litellm" },
			},
		});
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:4000/model_group/info") {
				return Response.json({ data: [{ model_group: "gpt-5", supports_reasoning: true }] });
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();
		const model = registry.find("litellm-test", "gpt-5");

		expect(model?.name).toBe("GPT-5");
		expect(model?.contextWindow).toBe(400_000);
		expect(model?.maxTokens).toBe(128_000);
		expect(model?.thinking?.mode).toBe("effort");
		expect((model?.compat as OpenAICompat | undefined)?.supportsReasoningEffort).toBe(true);
	});

	test("litellm discovery defaults to LiteLLM local proxy when baseUrl is omitted", async () => {
		writeRawModelsJson({
			"litellm-test": {
				api: "openai-completions",
				auth: "none",
				discovery: { type: "litellm" },
			},
		});
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://localhost:4000/model_group/info") {
				return new Response("{}", { status: 404 });
			}
			if (url === "http://localhost:4000/v2/model/info" || url === "http://localhost:4000/model/info") {
				return new Response("{}", { status: 404 });
			}
			if (url === "http://localhost:4000/v1/model/info") {
				return new Response("{}", { status: 404 });
			}
			if (url === "http://localhost:4000/v1/models") {
				return Response.json({ data: [{ id: "default-litellm" }, { id: "openai/gpt-5" }] });
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();

		expect(registry.find("litellm-test", "default-litellm")?.baseUrl).toBe("http://localhost:4000/v1");
		expect(registry.find("litellm-test", "openai/gpt-5")?.api).toBe("openai-responses");
	});

	test("configured litellm /v1/models fallback preserves only selectable modes", async () => {
		writeRawModelsJson({
			"litellm-test": {
				baseUrl: "http://127.0.0.1:4005/v1",
				api: "openai-completions",
				auth: "none",
				discovery: { type: "litellm" },
			},
		});
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (
				url === "http://127.0.0.1:4005/model_group/info" ||
				url === "http://127.0.0.1:4005/v2/model/info" ||
				url === "http://127.0.0.1:4005/model/info" ||
				url === "http://127.0.0.1:4005/v1/model/info"
			) {
				return new Response("Not Found", { status: 404 });
			}
			if (url === "http://127.0.0.1:4005/v1/models") {
				return Response.json({
					data: [
						{ id: "drop-audio-speech", mode: "audio_speech" },
						{ id: "drop-audio-transcription", mode: "audio_transcription" },
						{ id: "drop-batch", mode: "batch" },
						{ id: "drop-embedding", mode: "embedding" },
						{ id: "drop-guardrail", mode: "guardrail" },
						{ id: "drop-image-edit", mode: "image_edit" },
						{ id: "drop-image-generation", mode: "image_generation" },
						{ id: "drop-moderation", mode: "moderation" },
						{ id: "drop-ocr", mode: "ocr" },
						{ id: "drop-rerank", mode: "rerank" },
						{ id: "drop-search", mode: "search" },
						{ id: "drop-vector-store", mode: "vector_store" },
						{ id: "drop-video-generation", mode: "video_generation" },
						{ id: "keep-chat", mode: "chat" },
						{ id: "keep-completion", mode: "completion" },
						{ id: "keep-realtime", mode: "realtime" },
						{ id: "keep-responses", mode: "responses" },
						{ id: "keep-null", mode: null },
						{ id: "keep-missing" },
						{ id: "keep-unknown", mode: "future_mode" },
						{ id: "keep-malformed", mode: { unexpected: true } },
					],
				});
			}
			throw new Error(`Unexpected URL: ${url}`);
		};

		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();

		expect(
			getModelsForProvider(registry, "litellm-test")
				.map(model => model.id)
				.sort(),
		).toEqual([
			"keep-chat",
			"keep-completion",
			"keep-malformed",
			"keep-missing",
			"keep-null",
			"keep-realtime",
			"keep-responses",
			"keep-unknown",
		]);
	});

	test("configured litellm discovery routes decisions-mode groups to the judge role on both paths (#16939)", async () => {
		writeRawModelsJson({
			"litellm-rich": {
				baseUrl: "http://127.0.0.1:4012/v1",
				api: "openai-completions",
				auth: "none",
				discovery: { type: "litellm" },
			},
			"litellm-fallback": {
				baseUrl: "http://127.0.0.1:4013/v1",
				api: "openai-completions",
				auth: "none",
				discovery: { type: "litellm" },
			},
		});
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:4012/model_group/info") {
				return Response.json({
					data: [
						{
							model_group: "typesafe/jev-1.14",
							mode: "decisions",
							providers: ["typesafe"],
							supports_vision: false,
						},
						{ model_group: "keep-chat", mode: "chat", providers: ["anthropic"], supports_vision: false },
					],
				});
			}
			if (url === "http://127.0.0.1:4013/v1/models") {
				return Response.json({
					data: [
						{ id: "typesafe/jev-1.14", mode: "decisions" },
						{ id: "keep-chat", mode: "chat" },
					],
				});
			}
			return new Response("Not Found", { status: 404 });
		};

		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();

		for (const provider of ["litellm-rich", "litellm-fallback"]) {
			expect(registry.find(provider, "typesafe/jev-1.14")).toMatchObject({ api: "openai-decisions", kind: "judge" });
			const chat = registry.find(provider, "keep-chat");
			expect(chat?.api).toBe("openai-completions");
			expect(chat?.kind).toBeUndefined();
		}
	});

	test("litellm discovery reuses configured bearer on rich and fallback requests", async () => {
		writeRawModelsJson({
			"litellm-test": {
				baseUrl: "http://127.0.0.1:4001",
				apiKey: "sk-1234",
				api: "openai-completions",
				auth: "apiKey",
				discovery: { type: "litellm" },
			},
		});
		const authByUrl = new Map<string, string | undefined>();
		const fetchMock: FetchImpl = async (input, init) => {
			const url = String(input);
			const headers = init?.headers as Record<string, string> | undefined;
			authByUrl.set(url, headers?.Authorization);
			if (url === "http://127.0.0.1:4001/model_group/info") {
				return new Response("{}", { status: 401 });
			}
			if (url === "http://127.0.0.1:4001/v2/model/info") {
				return new Response("{}", { status: 500 });
			}
			if (url === "http://127.0.0.1:4001/model/info" || url === "http://127.0.0.1:4001/v1/model/info") {
				return new Response("{}", { status: 404 });
			}
			if (url === "http://127.0.0.1:4001/v1/models") {
				return Response.json({ data: [{ id: "fallback-model" }] });
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();

		expect(authByUrl.get("http://127.0.0.1:4001/model_group/info")).toBe("Bearer sk-1234");
		expect(authByUrl.get("http://127.0.0.1:4001/v2/model/info")).toBe("Bearer sk-1234");
		expect(authByUrl.get("http://127.0.0.1:4001/model/info")).toBe("Bearer sk-1234");
		expect(authByUrl.get("http://127.0.0.1:4001/v1/model/info")).toBe("Bearer sk-1234");
		expect(authByUrl.get("http://127.0.0.1:4001/v1/models")).toBe("Bearer sk-1234");
		expect(registry.getProviderDiscoveryState("litellm-test")?.status).toBe("ok");
		expect(registry.find("litellm-test", "fallback-model")?.baseUrl).toBe("http://127.0.0.1:4001/v1");
	});

	test("litellm discovery rejects invalid rich limits and falls back safely", async () => {
		writeRawModelsJson({
			"litellm-test": {
				baseUrl: "http://127.0.0.1:4002/v1",
				api: "openai-completions",
				auth: "none",
				discovery: { type: "litellm" },
			},
		});
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:4002/model_group/info") {
				return Response.json({
					data: [{ model_group: "bad-limits", max_input_tokens: 0, max_output_tokens: "nope" }],
				});
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();
		const model = registry.find("litellm-test", "bad-limits");

		expect(model?.contextWindow).toBe(128000);
		expect(model?.maxTokens).toBe(32768);
	});

	test("litellm discovery accepts v2 model info when model_group info is absent", async () => {
		writeRawModelsJson({
			"litellm-test": {
				baseUrl: "http://127.0.0.1:4003/v1",
				api: "openai-completions",
				auth: "none",
				discovery: { type: "litellm" },
			},
		});
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:4003/model_group/info") {
				return new Response("{}", { status: 404 });
			}
			if (url === "http://127.0.0.1:4003/v2/model/info") {
				return Response.json({
					data: [
						{
							model_name: "team-gpt",
							model_info: { id: "deployment-id", max_input_tokens: 200_000, max_output_tokens: 12_000 },
						},
					],
				});
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();

		expect(registry.find("litellm-test", "team-gpt")?.contextWindow).toBe(200_000);
		expect(registry.find("litellm-test", "deployment-id")).toBeUndefined();
	});

	test("startup restores a legacy stale-marked Copilot -1m variant via requestModelId", async () => {
		// Regression for #6037/#6284: a synthesized Copilot `-1m` long-context
		// variant keeps the base model's transport headers via `requestModelId`.
		// The v10 cache omits headers, and legacy rows written by the old id-only
		// writer flag the variant unrestorable (its base is a different id). The
		// startup loader must still recover the headers from the bundled base and
		// keep the model selectable instead of dropping it.
		const bundledBase = getBundledModel("github-copilot", "gpt-5.6-sol");
		if (!bundledBase?.headers) {
			throw new Error("Expected bundled Copilot base to carry transport headers");
		}
		const cachedVariant = buildModel({
			...(bundledBase as ModelSpec<"openai-responses">),
			id: "gpt-5.6-sol-1m",
			name: "GPT-5.6 Sol (1M)",
			requestModelId: "gpt-5.6-sol",
			contextWindow: 1_050_000,
		});
		// Emulate a legacy write: the variant has no same-id static header source,
		// so it is flagged unrestorable even though its base carries the headers.
		authStorage.keys.setRuntime("github-copilot", "ghp_test_token");
		const cacheProviderId = resolveModelCacheProviderId("github-copilot", { apiKey: "ghp_test_token" });
		writeModelCache(cacheProviderId, Date.now(), [cachedVariant], true, "", cacheDbPath);
		const db = new Database(cacheDbPath);
		db.run("UPDATE model_cache SET header_restore_version = 0 WHERE provider_id = ?", [cacheProviderId]);
		db.close();

		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		await registry.hydrateCredentialScopedModelCaches();

		const restored = registry.find("github-copilot", "gpt-5.6-sol-1m");
		expect(restored?.headers).toEqual(bundledBase.headers);
	});

	test("repeated Copilot cache hydration keeps the cached catalog with two signed-in accounts", async () => {
		// Repeated offline reads must keep selecting the same account rather than
		// rotating from account A's row to account B's empty namespace.
		const bundledBase = getBundledModel("github-copilot", "gpt-5.6-sol");
		if (!bundledBase?.headers) {
			throw new Error("Expected bundled Copilot base to carry transport headers");
		}
		const cachedVariant = buildModel({
			...(bundledBase as ModelSpec<"openai-responses">),
			id: "gpt-5.6-sol-1m",
			name: "GPT-5.6 Sol (1M)",
			requestModelId: "gpt-5.6-sol",
			contextWindow: 1_050_000,
		});
		const expires = Date.now() + 3_600_000;
		await authStorage.credentials.set("github-copilot", [
			{ type: "oauth", access: "gho_account_a", refresh: "refresh-a", expires },
			{ type: "oauth", access: "gho_account_b", refresh: "refresh-b", expires },
		]);
		// Discovery's Copilot key is the structured peek of account A.
		const accountACacheId = resolveModelCacheProviderId("github-copilot", {
			apiKey: JSON.stringify({ token: "gho_account_a" }),
		});
		writeModelCache(accountACacheId, Date.now(), [cachedVariant], true, "", cacheDbPath, [bundledBase]);

		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		await registry.hydrateCredentialScopedModelCaches();
		await registry.hydrateCredentialScopedModelCaches();

		expect(registry.find("github-copilot", "gpt-5.6-sol-1m")?.headers).toEqual(bundledBase.headers);
	});

	test("launch cache hydration shares overlapping scopes and rechecks fresh inputs after settling", async () => {
		const key = encodeKiroCredential({ kind: "api_key", token: "ksk_initial", region: "us-east-1" });
		authStorage.keys.setRuntime("kiro", key);
		authStorage.keys.setRuntime("github-copilot", "gho_copilot");
		authStorage.keys.setRuntime("openrouter", "sk-or-unrelated");

		const model = buildModel({
			id: "scoped-kiro-model",
			name: "Initial Kiro catalog",
			api: "kiro-api",
			provider: "kiro",
			baseUrl: "https://q.us-east-1.amazonaws.com",
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 4096,
		});
		const cacheProviderId = resolveModelCacheProviderId("kiro", { apiKey: key });
		const fingerprint = fingerprintStaticModels([], { authoritative: true });
		expect(writeModelCache(cacheProviderId, Date.now(), [model], true, fingerprint, cacheDbPath)).toBe("written");
		const peek = vi.spyOn(authStorage.keys, "peek");
		const fetchMock = vi.fn(async () => new Response(null, { status: 500 }));
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		const hydrate = registry.createStartupModelCacheHydrator();
		await Promise.all([hydrate(new Set(["GitHub-Copilot"])), hydrate(new Set(["github-copilot", "Kiro"]))]);

		expect(peek.mock.calls.map(([provider]) => provider).sort()).toEqual(["github-copilot", "kiro"]);
		expect(registry.find("kiro", model.id)?.name).toBe(model.name);
		const cachedState = registry.getProviderDiscoveryState("kiro");
		expect(cachedState?.status).toBe("cached");
		const copilotBase = getBundledModel("github-copilot", "gpt-5.6-sol");
		if (!copilotBase) throw new Error("Expected a bundled Copilot model");
		const copilotId = "scoped-copilot-model";
		expect(registry.find("github-copilot", copilotId)).toBeUndefined();
		writeModelCache(
			resolveModelCacheProviderId("github-copilot", { apiKey: "gho_copilot" }),
			Date.now(),
			[{ ...copilotBase, id: copilotId, requestModelId: copilotBase.id }],
			true,
			"",
			cacheDbPath,
			[copilotBase],
		);
		await hydrate(new Set(["github-copilot"]));
		expect(registry.find("github-copilot", copilotId)?.name).toBe(copilotBase.name);

		// An independent SQLite writer can replace the row without changing our
		// auth/config or going through this process's model-cache invalidation.
		const db = new Database(cacheDbPath);
		try {
			db.run("UPDATE model_cache SET models = replace(models, ?, ?) WHERE provider_id = ?", [
				model.name,
				"Rewritten Kiro catalog",
				cacheProviderId,
			]);
		} finally {
			db.close();
		}
		const kiroOnly = new Set(["kiro"]);
		peek.mockClear();
		await hydrate(kiroOnly);
		expect(peek).toHaveBeenCalledTimes(1);
		expect(registry.find("kiro", model.id)?.name).toBe(model.name);

		await registry.hydrateCredentialScopedModelCaches(kiroOnly);
		expect(registry.find("kiro", model.id)?.name).toBe("Rewritten Kiro catalog");
		// A normal refresh superseded the launch's state; now cache this hit for
		// the launch again and check the next call actually validates the key.
		await hydrate(kiroOnly);

		const rotatedKey = encodeKiroCredential({ kind: "api_key", token: "ksk_rotated", region: "us-east-1" });
		const rotatedCacheId = resolveModelCacheProviderId("kiro", { apiKey: rotatedKey });
		const rotated = { ...model, name: "Rotated Kiro catalog" };
		expect(writeModelCache(rotatedCacheId, Date.now(), [rotated], true, fingerprint, cacheDbPath)).toBe("written");
		authStorage.keys.setRuntime("kiro", rotatedKey);
		peek.mockRejectedValueOnce(new Error("transient peek failure"));
		await hydrate(kiroOnly);
		expect(registry.find("kiro", model.id)?.name).toBe("Rewritten Kiro catalog");
		await hydrate(kiroOnly);
		expect(registry.find("kiro", model.id)?.name).toBe(rotated.name);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	test("Cursor startup hydration reads the row discovery wrote after the access token expired", async () => {
		// Cursor rows are keyed on the token's account subject, so a rotated token
		// keys the same row. Startup hydration reads offline, where peek drops an
		// expired token; without the credential the read could not key that row and
		// discovery-only Cursor models stayed missing until a refresh minted a token.
		const jwt = (claims: Record<string, unknown>) =>
			`${Buffer.from('{"alg":"HS256"}').toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
		const bundledBase = getBundledModel("cursor", "claude-opus-5-5");
		if (!bundledBase) {
			throw new Error("Expected bundled Cursor claude-opus-5-5 model to exist");
		}
		const discovered = buildModel({
			...(bundledBase as ModelSpec<"cursor-agent">),
			id: "claude-opus-5-5-1m",
			name: "Claude Opus 5.5 (1M)",
			contextWindow: 1_000_000,
		});
		const tokenAtWrite = jwt({ sub: "auth0|user_a", iat: 1_800_000_000, exp: 1_800_003_600 });
		const expiredStoredToken = jwt({ sub: "auth0|user_a", iat: 1_800_086_400, exp: 1_800_090_000 });
		const writeKey = cursorModelManagerOptions({ apiKey: tokenAtWrite }).cacheProviderId;
		if (!writeKey) throw new Error("Expected Cursor manager options to name a cache namespace");
		// Cursor discovery is authoritative: the row carries the manager's static fingerprint.
		const fingerprint = fingerprintStaticModels(getBundledModels("cursor"), { authoritative: true });
		writeModelCache(writeKey, Date.now(), [discovered], true, fingerprint, cacheDbPath);
		const authDbPath = path.join(tempDir, "startup-auth.db");
		const reader = await AuthStorage.create(authDbPath);
		authStorage.close();
		authStorage = reader;
		// Hydration must adopt credentials written through a separate connection
		// after its auth store opened, before filtering key sources.
		const writer = await AuthStorage.create(authDbPath);
		try {
			await writer.credentials.set("cursor", {
				type: "oauth",
				access: expiredStoredToken,
				refresh: "cursor-refresh",
				expires: Date.now() - 60_000,
			});
		} finally {
			writer.close();
		}

		const poll = vi.spyOn(authStorage.credentials, "poll");
		const peek = vi.spyOn(authStorage.keys, "peek");
		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		await registry.hydrateCredentialScopedModelCaches(new Set());
		await registry.hydrateCredentialScopedModelCaches(new Set(["openai", "cursor/not-a-provider"]));
		expect(poll).not.toHaveBeenCalled();
		expect(peek).not.toHaveBeenCalled();

		await registry.hydrateCredentialScopedModelCaches(new Set(["CuRsOr"]));

		expect(peek.mock.calls).toEqual([
			["cursor", undefined],
			["cursor", { includeExpired: true }],
		]);
		expect(registry.find("cursor", "claude-opus-5-5-1m")?.contextWindow).toBe(1_000_000);
	});

	test("startup drops a current Copilot alias whose headers differ from its bundled base", () => {
		const bundledBase = getBundledModel("github-copilot", "gpt-5.6-sol");
		if (!bundledBase?.headers) {
			throw new Error("Expected bundled Copilot base to carry transport headers");
		}
		const cachedAlias = buildModel({
			...(bundledBase as ModelSpec<"openai-responses">),
			id: "gpt-5.6-sol-custom",
			name: "GPT-5.6 Sol Custom Route",
			requestModelId: "gpt-5.6-sol",
			headers: { "X-Tenant-Route": "tenant-a" },
		});
		const cacheProviderId = resolveModelCacheProviderId("github-copilot");
		writeModelCache(cacheProviderId, Date.now(), [cachedAlias], true, "", cacheDbPath, [bundledBase]);

		const registry = new ModelRegistry(authStorage, modelsJsonPath);

		expect(registry.find("github-copilot", cachedAlias.id)).toBeUndefined();
		expect(registry.find("github-copilot", bundledBase.id)?.headers).toEqual(bundledBase.headers);
	});
});
