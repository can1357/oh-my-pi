import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Api, FetchImpl, Model } from "@oh-my-pi/pi-ai";
import { createNativeJudge } from "@oh-my-pi/pi-ai/judgment";
import { unregisterOAuthProvider } from "@oh-my-pi/pi-ai/oauth";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/oauth/types";
import { streamGoogle } from "@oh-my-pi/pi-ai/providers/google";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { resolveOpenAIRequestSetup } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort, STANDARD_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import * as bundledReferences from "@oh-my-pi/pi-catalog/identity/bundled";
import { buildModelReferenceIndex } from "@oh-my-pi/pi-catalog/identity/reference";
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
	DISCOVERY_DEFAULT_MAX_TOKENS,
	type DiscoveryProviderConfig,
	discoverLiteLLMModels,
	discoverLlamaCppModels,
	discoverOllamaModels,
	discoverOpenAIModelsList,
	discoverProxyModels,
	discoveryProbeTimeoutMs,
} from "@oh-my-pi/pi-coding-agent/config/model-discovery";
import { kNoAuth, ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resolveCliModel } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { MODEL_ROLES } from "@oh-my-pi/pi-coding-agent/config/model-roles";
import { ProviderDiscoverySchema } from "@oh-my-pi/pi-coding-agent/config/models-config-schema";
import { resetSettingsForTest } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveDialect } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { logger, removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { saveEnv } from "./helpers/t-coding-agen-41";

/** With either half of these set, Vertex rows are addressable and the catalog skips its URL check. */
const VERTEX_ENV = [
	"GOOGLE_CLOUD_PROJECT",
	"GCP_PROJECT",
	"GCLOUD_PROJECT",
	"GOOGLE_VERTEX_LOCATION",
	"GOOGLE_CLOUD_LOCATION",
	"VERTEX_LOCATION",
];

type Json = Record<string, unknown>;
interface FetchCall {
	url: string;
	headers: Headers;
	body: Json | undefined;
	init: RequestInit | undefined;
}
/** A JSON body, or a handler whose non-Response result is served as JSON. */
type Route = Json | ((call: FetchCall) => unknown);
type RoutedFetch = FetchImpl & { calls: FetchCall[]; to(prefix: string): FetchCall[] };

/** Fetch mock that records every call; a key ending in `*` matches a URL prefix, unrouted URLs 404. */
function routes(table: Record<string, Route>): RoutedFetch {
	const calls: FetchCall[] = [];
	const fetchImpl: FetchImpl = async (input, init) => {
		const url = String(input);
		const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Json) : undefined;
		const call: FetchCall = { url, headers: new Headers(init?.headers), body, init };
		calls.push(call);
		const route =
			table[url] ??
			Object.entries(table).find(([key]) => key.endsWith("*") && url.startsWith(key.slice(0, -1)))?.[1];
		if (route === undefined) return new Response("", { status: 404 });
		const result = typeof route === "function" ? await route(call) : route;
		return result instanceof Response ? result : Response.json(result);
	};
	const to = (prefix: string) => calls.filter(call => call.url.startsWith(prefix));
	return Object.assign(fetchImpl, { calls, to });
}

const offline: FetchImpl = async input => {
	throw new Error(`Unexpected fetch: ${String(input)}`);
};
const auth = (calls: FetchCall[]) => calls.map(call => call.headers.get("authorization"));
const noKeyCtx = (fetch: FetchImpl) => ({ fetch, getBearerApiKeyResolver: async () => undefined });
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const GW = "http://127.0.0.1:9990";
const CUSTOM = "https://custom.example/v1";
const OLLAMA = "http://127.0.0.1:11434";
const LLAMA = "http://127.0.0.1:8080";
const UNLIMITED = { max_tokens: -1, n_predict: -1 };

/** A configured provider entry served without credentials. */
function provider(baseUrl: string | undefined, discovery: string | Json, extra: Json = {}): Json {
	return {
		baseUrl,
		api: "openai-completions",
		auth: "none",
		discovery: typeof discovery === "string" ? { type: discovery } : discovery,
		...extra,
	};
}

/** Run `data` through a direct `/v1/models` discovery call (no registry). */
async function discoverRows(
	data: Json[],
	type: "openai-models-list" | "proxy" | "lm-studio" = "openai-models-list",
): Promise<Model[]> {
	const config: DiscoveryProviderConfig = {
		provider: "custom",
		api: "openai-completions",
		baseUrl: CUSTOM,
		discovery: { type },
	};
	const ctx = noKeyCtx(routes({ [`${CUSTOM}/models`]: { data } }));
	return type === "proxy" ? discoverProxyModels(config, ctx) : discoverOpenAIModelsList(config, ctx);
}

function ollamaRoutes(
	names: string[],
	endpoint = OLLAMA,
	show: Route = { capabilities: ["completion"] },
): Record<string, Route> {
	return { [`${endpoint}/api/tags`]: { models: names.map(name => ({ name })) }, [`${endpoint}/api/show`]: show };
}

function llamaRoutes(models: Json[], settings: Json = {}, props: Json = {}, root = LLAMA): Record<string, Route> {
	return {
		[`${root}/models`]: { data: models },
		[`${root}/props`]: { default_generation_settings: settings, ...props },
	};
}

function localModel(provider: string, id: string, overrides: Partial<ModelSpec<Api>> = {}): Model {
	return buildModel({
		id,
		name: id,
		provider,
		api: "openai-responses",
		baseUrl: LLAMA,
		reasoning: false,
		input: ["text"],
		cost: ZERO_COST,
		contextWindow: 128000,
		maxTokens: 32768,
		...overrides,
	});
}

/** Assert fields with `toMatchObject`, treating `undefined` values as "must be absent". */
function expectFields(model: Model | undefined, expected: Json) {
	for (const key in expected) {
		const value = expected[key];
		if (value === undefined) expect(model?.[key as keyof Model]).toBeUndefined();
		else expect(model).toMatchObject({ [key]: value });
	}
}

/** Stream one OpenAI-completions request for `model` and return the `reasoning_effort` it sent. */
async function sentReasoningEffort(
	model: Model,
	options: { reasoning?: Effort; disableReasoning?: boolean },
	viaStreamSimple = false,
): Promise<unknown> {
	let payload: Json | undefined;
	const fetch: FetchImpl = async (_input, init) => {
		payload = JSON.parse(String(init?.body)) as Json;
		const chunks = [{ delta: { role: "assistant", content: "OK" } }, { finish_reason: "stop", delta: {} }];
		const events = chunks.map(
			choice => `data: ${JSON.stringify({ id: "chatcmpl-1", choices: [{ index: 0, ...choice }] })}`,
		);
		return new Response(`${events.join("\n\n")}\n\ndata: [DONE]\n\n`, {
			headers: { "content-type": "text/event-stream" },
		});
	};
	const context = { messages: [{ role: "user" as const, content: "Reply with exactly OK.", timestamp: Date.now() }] };
	const streamOptions = { apiKey: "TEST_KEY", fetch, ...options };
	const stream = viaStreamSimple
		? streamSimple(model, context, streamOptions)
		: streamOpenAICompletions(model as Model<"openai-completions">, context, streamOptions);
	await stream.result();
	if (!payload) throw new Error("stream fixture did not make a request");
	return payload.reasoning_effort;
}

const ISOLATED_ENV = [
	"ANTHROPIC_API_KEY",
	"LITELLM_BASE_URL",
	"LLAMA_CPP_BASE_URL",
	"LM_STUDIO_BASE_URL",
	"OLLAMA_BASE_URL",
	"OLLAMA_CONTEXT_LENGTH",
	"OLLAMA_HOST",
	"ZENMUX_API_KEY",
];

function setEnv(name: string, value: string | undefined) {
	if (value === undefined) delete Bun.env[name];
	else Bun.env[name] = value;
}

function withEnv(name: string, value: string | undefined) {
	const original = Bun.env[name];
	setEnv(name, value);
	return { [Symbol.dispose]: () => setEnv(name, original) };
}

describe("ModelRegistry runtime discovery", () => {
	let tempDir: string;
	let modelsJsonPath: string;
	let cacheDbPath: string;
	let authStorage: AuthStorage;
	let savedEnv: [string, string | undefined][];

	beforeEach(async () => {
		resetSettingsForTest();
		// The developer's shell or ~/.omp/agent/.env must not redirect discovery probes.
		savedEnv = ISOLATED_ENV.map(name => [name, Bun.env[name]]);
		for (const name of ISOLATED_ENV) delete Bun.env[name];
		tempDir = path.join(os.tmpdir(), `pi-test-model-registry-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		modelsJsonPath = path.join(tempDir, "models.json");
		cacheDbPath = path.join(tempDir, "models.db");
		// In-memory auth DB: isolated per test without the disk-open cost.
		authStorage = await AuthStorage.create(":memory:");
	});

	afterEach(() => {
		vi.restoreAllMocks();
		resetSettingsForTest();
		for (const [name, value] of savedEnv) setEnv(name, value);
		authStorage.close();
		if (tempDir && fs.existsSync(tempDir)) removeSyncWithRetries(tempDir);
	});

	function newRegistry(fetch?: FetchImpl) {
		return new ModelRegistry(authStorage, modelsJsonPath, fetch && { fetch });
	}

	function writeRawModelsJson(providers: Record<string, unknown>) {
		fs.writeFileSync(modelsJsonPath, JSON.stringify({ providers }));
	}

	/** Rewrite models config with an mtime strictly newer than the previous write. */
	function rewriteModelsJson(providers: Record<string, unknown>) {
		const previousMtime = fs.statSync(modelsJsonPath).mtimeMs;
		writeRawModelsJson(providers);
		const changedTime = new Date(previousMtime + 1_000);
		fs.utimesSync(modelsJsonPath, changedTime, changedTime);
	}

	function cacheModels(cacheProviderId: string, models: Model[], updatedAt = Date.now()) {
		writeModelCache(cacheProviderId, updatedAt, models, true, "", cacheDbPath);
	}

	function providerIds(registry: ModelRegistry, providerId: string) {
		return registry
			.getAll()
			.filter(model => model.provider === providerId)
			.map(model => model.id)
			.sort();
	}

	/** Configure `gw` with discovery `type` and discover `data` from its `/v1/models` through the registry. */
	async function discoverGateway(type: string, data: Json[], extra: Json = {}) {
		writeRawModelsJson({ gw: provider(GW, type, extra) });
		const registry = newRegistry(routes({ [`${GW}/v1/models`]: { data } }));
		await registry.refresh();
		return registry;
	}

	function setOAuth(providerId: string, access: string, ttlMs = 3_600_000) {
		return authStorage.credentials.set(providerId, {
			type: "oauth",
			access,
			refresh: `refresh-${providerId}`,
			expires: Date.now() + ttlMs,
		});
	}

	async function useAuthStorageWithRefreshTracker() {
		authStorage.close();
		const refreshCalls: string[] = [];
		authStorage = await AuthStorage.create(":memory:", {
			refreshOAuthCredential: async (providerId, _credentialId, credential): Promise<OAuthCredentials> => {
				refreshCalls.push(providerId);
				return {
					...credential,
					access: providerId === "anthropic" ? FRESH_ANTHROPIC : `fresh-${providerId}`,
					expires: Date.now() + 3_600_000,
				};
			},
		});
		return { refreshCalls };
	}

	const FRESH_ANTHROPIC = "sk-ant-oat-fresh-anthropic";
	const EXPIRED_ANTHROPIC = "sk-ant-oat-expired-anthropic";
	const ANTHROPIC_API = "https://api.anthropic.com/";
	const anthropicFetch = () =>
		routes({
			"https://catalog.stencil.so/models.json.zstd": {},
			[`${ANTHROPIC_API}*`]: { data: [{ id: "claude-regression-4893", display_name: "Claude Regression 4893" }] },
		});

	const CODEX_MODELS = "https://chatgpt.com/backend-api/codex/models";
	const CODEX_MODELS_URL = `${CODEX_MODELS}?client_version=${CODEX_CLIENT_VERSION}`;
	const codexRoster = (slug: string) => ({
		models: [
			{ slug, display_name: slug, context_window: 272_000, supported_in_api: true, input_modalities: ["text"] },
		],
	});
	const requests = (fetch: RoutedFetch) => fetch.calls.map(call => [call.url, call.headers.get("authorization")]);

	test("a Vertex row whose address no variable fills is not offered", () => {
		// A partner-model row on Vertex carries its address as a template. The
		// request path fills it from the environment alone; with nothing to fill
		// it, the request goes to the host `{location}-aiplatform.googleapis.com`,
		// which resolves to no address, so the row cannot be used.
		const templated = getBundledModels("google-vertex").find(
			model => model.api === "anthropic-messages" && model.baseUrl.includes("{location}"),
		);
		expect(templated).toBeDefined();
		const credentials = { ["api" + "Key"]: "vertex-token" };
		writeRawModelsJson({ "google-vertex": { ...credentials } });
		const newRegistry = () =>
			new ModelRegistry(authStorage, modelsJsonPath, { fetch: async () => Response.json({}) });

		using _project = withEnv("GOOGLE_CLOUD_PROJECT", undefined);
		using _gcpProject = withEnv("GCP_PROJECT", undefined);
		using _gcloudProject = withEnv("GCLOUD_PROJECT", undefined);
		using _vertexLocation = withEnv("GOOGLE_VERTEX_LOCATION", undefined);
		using _cloudLocation = withEnv("GOOGLE_CLOUD_LOCATION", undefined);
		using _location = withEnv("VERTEX_LOCATION", undefined);
		expect(newRegistry().find("google-vertex", templated!.id)).toBeUndefined();
		// Gemini rows address Vertex without the template: their api composes the
		// URL, and an API key reaches the global endpoint with no project at all.
		expect(newRegistry().find("google-vertex", "gemini-3.1-pro-preview")).toBeDefined();

		// Control: the two variables the request path reads make the same row usable, so it is offered.
		using _setProject = withEnv("GOOGLE_CLOUD_PROJECT", "a-project");
		using _setLocation = withEnv("GOOGLE_CLOUD_LOCATION", "global");
		expect(newRegistry().find("google-vertex", templated!.id)).toBeDefined();
	});

	test("scoped discovery coalesces with an in-flight background refresh", async () => {
		writeRawModelsJson({ gw: provider(GW, "openai-models-list") });
		const response = Promise.withResolvers<Response>();
		const started = Promise.withResolvers<void>();
		const fetch = routes({
			[`${GW}/v1/models`]: () => {
				started.resolve();
				return response.promise;
			},
		});
		const registry = newRegistry(fetch);

		registry.refreshInBackground();
		await started.promise;
		const scopedRefresh = registry.refreshDiscoverableProviders(["gw"], "online-if-uncached");
		response.resolve(Response.json({ data: [{ id: "dynamic-model" }] }));
		await Promise.all([scopedRefresh, registry.awaitBackgroundRefresh()]);

		expect(fetch.to(`${GW}/v1/models`)).toHaveLength(1);
		expect(registry.find("gw", "dynamic-model")).toBeDefined();
	});

	test("openai-models-list prices chat and embedding rows in their advertised units", async () => {
		const registry = await discoverGateway("openai-models-list", [
			{ id: "priced", pricing: { prompt: "0.000003", completion: "0.000015", input_cache_read: "0.0000003" } },
			{
				id: "per-million",
				pricing: { unit: "per_million_tokens", prompt: "2", completion: "10", input_cache_read: "0.5" },
			},
			{ id: "embedding", output_modalities: ["embeddings"], pricing: { prompt: "0.00000025" } },
			{ id: "unpriced" },
		]);

		const priced = registry.find("gw", "priced")?.cost;
		expect(priced?.input).toBeCloseTo(3);
		expect(priced?.output).toBeCloseTo(15);
		expect(priced?.cacheRead).toBeCloseTo(0.3);
		expect(priced?.cacheWrite).toBe(0);
		expect(registry.find("gw", "per-million")?.cost).toEqual({ input: 2, output: 10, cacheRead: 0.5, cacheWrite: 0 });
		expect(registry.find("gw", "embedding")).toMatchObject({
			api: "openai-embeddings",
			cost: { ...ZERO_COST, input: 0.25 },
		});
		expect(registry.find("gw", "unpriced")?.cost).toEqual(ZERO_COST);
	});

	test("does not coalesce or apply discovery across provider config changes", async () => {
		writeRawModelsJson({ gw: provider("http://127.0.0.1:9992", "openai-models-list") });
		const oldResponse = Promise.withResolvers<Response>();
		const oldStarted = Promise.withResolvers<void>();
		const fetch = routes({
			"http://127.0.0.1:9992/v1/models": () => {
				oldStarted.resolve();
				return oldResponse.promise;
			},
			"http://127.0.0.1:9991/v1/models": { data: [{ id: "new-model" }] },
		});
		const registry = newRegistry(fetch);

		registry.refreshInBackground();
		await oldStarted.promise;
		rewriteModelsJson({ gw: provider("http://127.0.0.1:9991", "openai-models-list") });
		const refreshed = registry.refresh("online-if-uncached");
		oldResponse.resolve(Response.json({ data: [{ id: "old-model" }] }));
		await Promise.all([refreshed, registry.awaitBackgroundRefresh()]);

		expect(fetch.to("http://127.0.0.1:9991/v1/models")).toHaveLength(1);
		expect(registry.find("gw", "new-model")).toBeDefined();
		expect(registry.find("gw", "old-model")).toBeUndefined();
	});

	test("refreshIfStale rebuilds only after models config changes on disk", async () => {
		const gateway = (ids: string[]) => ({
			gw: { baseUrl: GW, api: "openai-completions", auth: "none", models: ids.map(id => ({ id })) },
		});
		writeRawModelsJson(gateway(["first-model"]));
		const registry = newRegistry();

		expect(await registry.refreshIfStale()).toBe(false);
		rewriteModelsJson(gateway(["first-model", "added-model"]));
		expect(registry.find("gw", "added-model")).toBeUndefined();
		expect(await registry.refreshIfStale()).toBe(true);
		expect(registry.find("gw", "added-model")).toBeDefined();
		expect(await registry.refreshIfStale()).toBe(false);
	});

	test("a provider's models land while a slower provider is still answering", async () => {
		const slowHost = "http://127.0.0.1:9991";
		writeRawModelsJson({
			fast: provider(GW, "openai-models-list"),
			slow: provider(slowHost, "openai-models-list"),
		});
		const slowResponse = Promise.withResolvers<Response>();
		const registry = newRegistry(
			routes({
				[`${GW}/v1/models`]: { data: [{ id: "fast-model" }] },
				[`${slowHost}/v1/models`]: () => slowResponse.promise,
			}),
		);
		const landed = Promise.withResolvers<void>();
		const stop = registry.onCatalogLanded(landed.resolve);

		const refreshed = registry.refresh("online-if-uncached");
		await landed.promise;
		stop();
		expect(registry.find("fast", "fast-model")).toBeDefined();
		expect(registry.find("slow", "slow-model")).toBeUndefined();

		slowResponse.resolve(Response.json({ data: [{ id: "slow-model" }] }));
		await refreshed;
		expect(registry.find("fast", "fast-model")).toBeDefined();
		expect(registry.find("slow", "slow-model")).toBeDefined();
	});

	test("a slow pass does not overwrite a newer list of a provider it landed early", async () => {
		const slowHost = "http://127.0.0.1:9991";
		writeRawModelsJson({
			fast: provider(GW, "openai-models-list"),
			slow: provider(slowHost, "openai-models-list"),
		});
		let served = "first-model";
		const slowResponse = Promise.withResolvers<Response>();
		const registry = newRegistry(
			routes({
				[`${GW}/v1/models`]: () => ({ data: [{ id: served }] }),
				[`${slowHost}/v1/models`]: () => slowResponse.promise,
			}),
		);
		const landed = Promise.withResolvers<void>();
		const stop = registry.onCatalogLanded(landed.resolve);
		const refreshed = registry.refresh("online-if-uncached");
		await landed.promise;
		stop();

		served = "second-model";
		await registry.refreshDiscoverableProviders(["fast"], "online");
		slowResponse.resolve(Response.json({ data: [{ id: "slow-model" }] }));
		await refreshed;
		expect(registry.find("fast", "second-model")).toBeDefined();
		expect(registry.find("fast", "first-model")).toBeUndefined();
	});

	test("an expired OAuth token that is slow to refresh does not hold back other built-in providers", async () => {
		await setOAuth("anthropic", "live-anthropic");
		await setOAuth("openai-codex", "expired-openai-codex", -60_000);
		const refreshGate = Promise.withResolvers<string | undefined>();
		const fetch = anthropicFetch();
		const registry = newRegistry(fetch);
		const getKey = registry.getApiKeyForProvider.bind(registry);
		vi.spyOn(registry, "getApiKeyForProvider").mockImplementation((id, ...rest) =>
			id === "openai-codex" ? refreshGate.promise : getKey(id, ...rest),
		);
		const landed = Promise.withResolvers<void>();
		const stop = registry.onCatalogLanded(() => {
			if (registry.find("anthropic", "claude-regression-4893")) landed.resolve();
		});

		const refreshed = registry.refreshDiscoverableProviders(["anthropic", "openai-codex"], "online");
		await landed.promise;
		stop();
		refreshGate.resolve(undefined);
		await refreshed;
		expect(registry.find("anthropic", "claude-regression-4893")).toBeDefined();
	});

	test("opening a view retries a provider whose last fetch failed, at most once a minute", async () => {
		writeRawModelsJson({ gw: provider(GW, "openai-models-list") });
		let up = false;
		const fetch = routes({
			[`${GW}/v1/models`]: () => (up ? { data: [{ id: "new-model" }] } : new Response("", { status: 503 })),
		});
		const startedAt = Date.now();
		try {
			setSystemTime(new Date(startedAt));
			const registry = newRegistry(fetch);
			await registry.refresh("online-if-uncached");
			expect(await registry.refreshIfStale()).toBe(true);
			const attempts = fetch.to(`${GW}/v1/models`).length;

			up = true;
			expect(await registry.refreshIfStale()).toBe(false);
			expect(fetch.to(`${GW}/v1/models`)).toHaveLength(attempts);

			setSystemTime(new Date(startedAt + 60_000));
			expect(await registry.refreshIfStale()).toBe(true);
			expect(registry.find("gw", "new-model")).toBeDefined();
		} finally {
			setSystemTime();
		}
	});

	test("refreshIfStale refetches a list that is five minutes old, keeping suppressions", async () => {
		writeRawModelsJson({ gw: provider(GW, "openai-models-list") });
		let served = ["old-model"];
		const fetch = routes({ [`${GW}/v1/models`]: () => ({ data: served.map(id => ({ id })) }) });
		const startedAt = Date.now();
		const hour = 60 * 60 * 1000;
		try {
			setSystemTime(new Date(startedAt));
			const session = newRegistry(fetch);
			await session.refresh("online-if-uncached");

			served = ["old-model", "new-model"];
			// Opening a view just before is no reason to hold the due refetch back: spacing is per provider.
			setSystemTime(new Date(startedAt + 5 * 60_000 - 1));
			await session.refreshIfStale();
			expect(fetch.to(`${GW}/v1/models`)).toHaveLength(1);
			expect(session.find("gw", "new-model")).toBeUndefined();

			setSystemTime(new Date(startedAt + 5 * 60_000));
			session.suppressSelector("gw/old-model", startedAt + hour);
			expect(await session.refreshIfStale()).toBe(true);
			expect(session.find("gw", "new-model")).toBeDefined();
			expect(session.isSelectorSuppressed("gw/old-model")).toBe(true);
		} finally {
			setSystemTime();
		}
	});

	test("refreshIfStale refetches a configured discovery provider once its catalog is past the TTL", async () => {
		writeRawModelsJson({ gw: provider(GW, "openai-models-list") });
		let served = ["old-model"];
		const fetch = routes({ [`${GW}/v1/models`]: () => ({ data: served.map(id => ({ id })) }) });
		const startedAt = Date.now();
		try {
			setSystemTime(new Date(startedAt));
			const session = newRegistry(fetch);
			await session.refresh("online-if-uncached");

			served = ["old-model", "new-model"];
			setSystemTime(new Date(startedAt + 3 * 60 * 60 * 1000));
			expect(await session.refreshIfStale()).toBe(true);
			expect(fetch.to(`${GW}/v1/models`)).toHaveLength(2);
			expect(session.find("gw", "new-model")).toBeDefined();
		} finally {
			setSystemTime();
		}
	});

	test("refreshProvider online refreshes only the target's expired OAuth before model discovery", async () => {
		const { refreshCalls } = await useAuthStorageWithRefreshTracker();
		await setOAuth("anthropic", EXPIRED_ANTHROPIC, -60_000);
		await setOAuth("openai", "expired-openai", -60_000);
		const fetch = anthropicFetch();
		const registry = newRegistry(fetch);

		await registry.refreshProvider("anthropic", "online");

		expect(refreshCalls).toEqual(["anthropic"]);
		expect(authStorage.credentials.getOAuth("openai")?.access).toBe("expired-openai");
		const modelList = fetch.to(ANTHROPIC_API);
		expect(auth(modelList)).toEqual([`Bearer ${FRESH_ANTHROPIC}`]);
		expect(modelList[0]?.headers.get("x-api-key")).toBeNull();
		expect(registry.find("anthropic", "claude-regression-4893")).toBeDefined();
	});

	test("refreshProvider offline does not touch expired OAuth credentials", async () => {
		const { refreshCalls } = await useAuthStorageWithRefreshTracker();
		await setOAuth("anthropic", EXPIRED_ANTHROPIC, -60_000);

		await newRegistry(offline).refreshProvider("anthropic", "offline");

		expect(refreshCalls).toEqual([]);
		expect(authStorage.credentials.getOAuth("anthropic")?.access).toBe(EXPIRED_ANTHROPIC);
	});

	test.each([
		// Older than the model manager's 2h TTL: the manager will fetch, so the preflight mints a fresh bearer.
		["stale", 3 * 60 * 60 * 1000, true],
		// Fresh authoritative cache: opening a cached selector must not rotate (or risk disabling) credentials.
		["fresh", 60_000, false],
	] as const)(
		"online-if-uncached with a %s discovery cache refreshes expired OAuth only when it will fetch",
		async (_label, cacheAge, refreshes) => {
			const { refreshCalls } = await useAuthStorageWithRefreshTracker();
			await setOAuth("anthropic", EXPIRED_ANTHROPIC, -60_000);
			cacheModels("anthropic", [], Date.now() - cacheAge);
			const fetch = anthropicFetch();

			await newRegistry(fetch).refreshProvider("anthropic", "online-if-uncached");

			expect(refreshCalls).toEqual(refreshes ? ["anthropic"] : []);
			expect(auth(fetch.to(ANTHROPIC_API))).toEqual(refreshes ? [`Bearer ${FRESH_ANTHROPIC}`] : []);
		},
	);

	test("online-if-uncached refreshes expired OAuth for authoritative providers even when the cache is fresh (#5364)", async () => {
		// openai-codex prunes its bundled models only once its manager is built, which needs an
		// authenticated key; skipping the refresh would keep unsupported ids (gpt-5.4-nano) selectable.
		const { refreshCalls } = await useAuthStorageWithRefreshTracker();
		await setOAuth("openai-codex", "expired-openai-codex", -60_000);
		// Fresh + authoritative, but written against no static fingerprint so the manager still fetches.
		cacheModels("openai-codex", [], Date.now() - 60_000);
		const fetch = routes({ [`${CODEX_MODELS}*`]: codexRoster("gpt-5.6-terra") });
		const registry = newRegistry(fetch);

		await registry.refreshProvider("openai-codex", "online-if-uncached");

		expect(refreshCalls).toEqual(["openai-codex"]);
		expect(auth(fetch.to(CODEX_MODELS))).toEqual(["Bearer fresh-openai-codex"]);
		expect(registry.find("openai-codex", "gpt-5.6-terra")).toBeDefined();
		expect(registry.find("openai-codex", "gpt-5.4-nano")).toBeUndefined();
	});

	test("Codex discovery falls back to a resolved non-OAuth token when no OAuth accounts exist", async () => {
		authStorage.keys.setRuntime("openai-codex", "runtime-openai-codex");
		const fetch = routes({ [`${CODEX_MODELS}*`]: codexRoster("runtime-codex-model") });
		const registry = newRegistry(fetch);

		await registry.refreshProvider("openai-codex", "online");

		expect(auth(fetch.to(CODEX_MODELS))).toEqual(["Bearer runtime-openai-codex"]);
		expect(registry.find("openai-codex", "runtime-codex-model")).toBeDefined();
	});

	test("Codex discovery follows a configured baseUrl and sends only the configured key there (#13830)", async () => {
		const relay = "https://codex-proxy.example/backend-api/";
		writeRawModelsJson({ "openai-codex": { baseUrl: relay, apiKey: "sk-gateway" } });
		await setOAuth("openai-codex", "chatgpt-oauth-token");
		const fetch = routes({ [`${relay}codex/models*`]: codexRoster("gpt-6.1-sol") });
		const registry = newRegistry(fetch);

		await registry.refreshProvider("openai-codex", "online");

		expect(requests(fetch)).toEqual([
			[`${relay}codex/models?client_version=${CODEX_CLIENT_VERSION}`, "Bearer sk-gateway"],
		]);
		expect(registry.find("openai-codex", "gpt-6.1-sol")?.baseUrl).toBe(relay);
	});

	test("Codex discovery keeps stored ChatGPT OAuth on chatgpt.com when a relay baseUrl is configured", async () => {
		writeRawModelsJson({ "openai-codex": { baseUrl: "https://codex-proxy.example/backend-api" } });
		await setOAuth("openai-codex", "chatgpt-oauth-token");
		const fetch = routes({ [`${CODEX_MODELS}*`]: codexRoster("official-live-model") });
		const registry = newRegistry(fetch);

		await registry.refreshProvider("openai-codex", "online");

		expect(requests(fetch)).toEqual([[CODEX_MODELS_URL, "Bearer chatgpt-oauth-token"]]);
		expect(registry.find("openai-codex", "official-live-model")).toBeDefined();
	});

	test("Codex discovery keeps a live OAuth token off a runtime provider's custom baseUrl despite a command key", async () => {
		// An extension provider that owns /login installs its command apiKey as a
		// fallback, so `peek` still returns the unexpired ChatGPT OAuth token.
		await setOAuth("openai-codex", "chatgpt-oauth-token");
		const fetch = routes({ [`${CODEX_MODELS}*`]: codexRoster("official-live-model") });
		const registry = newRegistry(fetch);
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
			expect(requests(fetch)).toEqual([[CODEX_MODELS_URL, "Bearer chatgpt-oauth-token"]]);
		} finally {
			registry.clearSourceRegistrations(sourceId);
		}
	});

	test("Codex discovery aborts (keeps bundled models) when any account credential fails to refresh", async () => {
		// A partial union would be cached as the authoritative catalog and hide the failed account's models.
		authStorage.close();
		authStorage = await AuthStorage.create(":memory:", {
			refreshOAuthCredential: async (_provider, _credentialId, credential): Promise<OAuthCredentials> => {
				if (credential.access.includes("expired")) throw new Error("simulated transient refresh failure");
				return { ...credential, expires: Date.now() + 3_600_000 };
			},
		});
		await authStorage.credentials.set("openai-codex", [
			{ type: "oauth", access: "fresh-codex", refresh: "refresh-fresh", expires: Date.now() + 3_600_000 },
			{ type: "oauth", access: "expired-codex", refresh: "refresh-expired", expires: Date.now() - 60_000 },
		]);
		const fetch = routes({ [`${CODEX_MODELS}*`]: { models: [] } });
		const registry = newRegistry(fetch);

		await registry.refreshProvider("openai-codex", "online");

		expect(fetch.to(CODEX_MODELS)).toEqual([]);
		expect(providerIds(registry, "openai-codex").length).toBeGreaterThan(0);
	});

	test("Codex discovery tags an account a credential source lends after discovery landed", async () => {
		// Selection prefers tagged accounts and reads each one's Ultrafast offer from its tag.
		await authStorage.credentials.set("openai-codex", {
			type: "oauth",
			access: "stored-codex",
			refresh: "refresh-stored",
			expires: Date.now() + 3_600_000,
			accountId: "acct-stored",
		});
		const roster = (serviceTiers: string[]) => ({
			models: [
				{
					slug: "gpt-6.1-sol",
					display_name: "gpt-6.1-sol",
					context_window: 272_000,
					supported_in_api: true,
					input_modalities: ["text"],
					service_tiers: serviceTiers.map(id => ({ id, name: id })),
				},
			],
		});
		const fetch = routes({
			[`${CODEX_MODELS}*`]: call =>
				roster(
					call.headers.get("authorization") === "Bearer lent-codex" ? ["priority", "ultrafast"] : ["priority"],
				),
		});
		const registry = newRegistry(fetch);
		const accountAccess = () => registry.find("openai-codex", "gpt-6.1-sol")?.accountAccess;
		await registry.refreshProvider("openai-codex", "online");
		expect(accountAccess()).toEqual({ "acct-stored": { serviceTiers: ["priority"] } });

		// Every discovery landing reaches the registry's followers as a batch.
		const lentTagged = Promise.withResolvers<void>();
		const follower = registry.subscribeMirror(() => {
			if (accountAccess()?.["acct-lent"] !== undefined) lentTagged.resolve();
		});
		authStorage.credentials.setSource("openai-codex", {
			list: async () => [
				{
					key: "lent.json",
					credential: { access: "lent-codex", expires: Date.now() + 3_600_000, accountId: "acct-lent" },
				},
			],
			fetch: async () => null,
		});
		await lentTagged.promise;
		follower.unsubscribe();

		expect(accountAccess()).toEqual({
			"acct-stored": { serviceTiers: ["priority"] },
			"acct-lent": { serviceTiers: ["priority", "ultrafast"] },
		});
		expect(auth(fetch.to(CODEX_MODELS)).filter(header => header === "Bearer lent-codex")).toHaveLength(1);
	});

	describe("with an extension hook that breaks on models listed for a stored account", () => {
		const sourceId = "ext://acme-breaking";
		const login = (accountId: string) => ({
			type: "oauth" as const,
			access: `${accountId}-access`,
			refresh: `${accountId}-refresh`,
			expires: Date.now() + 3_600_000,
			accountId,
		});
		const codexRoutes = () =>
			routes({
				[`${CODEX_MODELS}*`]: {
					models: [
						{
							slug: "gpt-6.1-sol",
							display_name: "gpt-6.1-sol",
							context_window: 272_000,
							supported_in_api: true,
							input_modalities: ["text"],
						},
					],
				},
			});
		let broken: boolean;

		/** A registry whose `acme` hook returns a baseUrl that is no string for account-tagged rows while `broken`. */
		async function breakingRegistry(fetch: RoutedFetch): Promise<ModelRegistry> {
			for (const key of VERTEX_ENV) delete process.env[key];
			broken = true;
			await authStorage.credentials.set("acme", login("acme-account"));
			await authStorage.credentials.set("openai-codex", login("acct-first"));
			const registry = newRegistry(fetch);
			registry.registerProvider(
				"acme",
				{
					baseUrl: "http://127.0.0.1:9/v1",
					api: "openai-completions",
					models: [{ id: "chat" }] as never,
					oauth: {
						name: "Acme",
						login: async () => "unused",
						modifyModels: models =>
							models.map(model => (broken && model.accountAccess ? { ...model, baseUrl: 5 as never } : model)),
					},
				},
				sourceId,
			);
			return registry;
		}

		let restoreVertexEnv: () => void;
		beforeEach(() => {
			restoreVertexEnv = saveEnv(VERTEX_ENV);
		});
		afterEach(() => {
			unregisterOAuthProvider("acme");
			restoreVertexEnv();
		});

		test("the account coverage check reports the failure instead of raising it uncaught", async () => {
			const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
			const registry = await breakingRegistry(codexRoutes());
			await registry.refresh("online").catch(() => {});
			await Bun.sleep(0);
			expect(warn.mock.calls.map(([message]) => message)).toContain("Discovery account coverage check failed");

			broken = false;
			expect(registry.find("openai-codex", "gpt-6.1-sol")?.accountAccess).toHaveProperty("acct-first");
		});

		test("a disposed registry no longer discovers models for added accounts", async () => {
			const fetch = codexRoutes();
			const registry = await breakingRegistry(fetch);
			broken = false;
			await registry.refresh("online");
			await Bun.sleep(0);
			const before = fetch.to(CODEX_MODELS).length;
			expect(before).toBeGreaterThan(0);

			// A live registry on the same storage hears of the added account after the disposed one would, so once it
			// has tagged that account a discovery by the disposed one would have fetched too.
			const live = newRegistry(codexRoutes());
			await live.refreshProvider("openai-codex", "online");
			const discovered = Promise.withResolvers<void>();
			const follower = live.subscribeMirror(() => {
				if (live.find("openai-codex", "gpt-6.1-sol")?.accountAccess?.["acct-second"]) discovered.resolve();
			});

			registry.dispose();
			await authStorage.credentials.set("openai-codex", [login("acct-first"), login("acct-second")]);
			await discovered.promise;
			follower.unsubscribe();
			expect(fetch.to(CODEX_MODELS)).toHaveLength(before);
		});
	});

	test("configured discovery suppresses built-in special OAuth discovery", async () => {
		await setOAuth("openai-codex", "fresh-openai-codex");
		writeRawModelsJson({ "openai-codex": provider("http://127.0.0.1:4893", "openai-models-list") });
		const listUrl = "http://127.0.0.1:4893/v1/models";
		const fetch = routes({ [listUrl]: { data: [{ id: "configured-codex-model", context_length: 65_536 }] } });
		const registry = newRegistry(fetch);

		await registry.refreshProvider("openai-codex", "online");

		expect(fetch.calls.map(call => call.url)).toEqual([listUrl]);
		expect(registry.find("openai-codex", "configured-codex-model")).toMatchObject({
			baseUrl: "http://127.0.0.1:4893",
			contextWindow: 65_536,
		});
	});

	test("auto-discovers ollama models without provider config", async () => {
		const registry = newRegistry(routes(ollamaRoutes(["phi4-mini"])));
		await registry.refresh();
		const model = registry.getAvailable().find(m => m.provider === "ollama" && m.id === "phi4-mini");
		expect(model).toBeDefined();
		expect(await registry.getApiKey(model!)).toBe(kNoAuth);
	});

	test("auto-updates zenmux models keylessly and caches to models.db", async () => {
		const fable = "anthropic/claude-fable-5-free";
		const fetch = routes({
			"https://zenmux.ai/api/v1/models*": {
				data: [
					{
						id: fable,
						input_modalities: ["text", "image"],
						capabilities: { reasoning: true, tool_call: true },
						context_length: 200000,
						max_completion_tokens: 128000,
					},
				],
			},
		});
		const online = newRegistry(fetch);
		await online.refreshProvider("zenmux", "online");
		const cached = newRegistry(offline);
		await cached.refreshProvider("zenmux", "offline");

		expect(fetch.calls.some(call => call.headers.has("authorization"))).toBe(false);
		for (const registry of [online, cached]) {
			expect(registry.find("zenmux", fable)).toMatchObject({
				api: "anthropic-messages",
				baseUrl: "https://zenmux.ai/api/anthropic",
			});
		}
		// ZenMux is a paid gateway: without ZENMUX_API_KEY the model must not be selectable (it would 401).
		expect(online.getAvailable().some(m => m.provider === "zenmux" && m.id === fable)).toBe(false);
	});

	test("only marks unconfigured implicit local endpoints as optional", async () => {
		const optional = async () => {
			const registry = newRegistry();
			await registry.refresh("offline");
			return ["ollama", "llama.cpp", "lm-studio"].map(id => registry.getProviderDiscoveryState(id)?.optional);
		};
		expect(await optional()).toEqual([true, true, true]);

		using _ollama = withEnv("OLLAMA_BASE_URL", "http://ollama.example:11434");
		using _llamaCpp = withEnv("LLAMA_CPP_BASE_URL", "http://llama-cpp.example:8080");
		using _lmStudio = withEnv("LM_STUDIO_BASE_URL", "http://lm-studio.example:1234/v1");
		expect(await optional()).toEqual([false, false, false]);
	});

	test("openrouter discovery serves OpenRouter's public roster through the provider endpoint without leaking its credentials", async () => {
		writeRawModelsJson({
			gw: provider("https://gateway.example.com/openrouter/v1", "openrouter", {
				headers: { "x-gateway-key": "gateway-secret" },
			}),
		});
		const rosterUrl = "https://openrouter.ai/api/v1/models";
		const fetch = routes({
			[rosterUrl]: {
				data: [
					{
						id: "acme/agent-1",
						context_length: 200_000,
						top_provider: { max_completion_tokens: 32_000 },
						pricing: { prompt: "0.000002", completion: "0.000008" },
						supported_parameters: ["tools", "tool_choice", "reasoning"],
						architecture: { input_modalities: ["text", "image"] },
					},
					{ id: "acme/chat-only", context_length: 8_192, supported_parameters: ["temperature"] },
				],
			},
		});
		const registry = newRegistry(fetch);
		await registry.refresh("online");

		// The built-in openrouter provider reads the same roster; no request may carry the gateway key.
		const roster = fetch.to(rosterUrl);
		expect(roster.length).toBeGreaterThan(0);
		expect(roster.some(call => [...call.headers.values()].some(value => value.includes("gateway-secret")))).toBe(
			false,
		);
		const model = registry.find("gw", "acme/agent-1");
		expect(model).toMatchObject({
			api: "openai-completions",
			baseUrl: "https://gateway.example.com/openrouter/v1",
			contextWindow: 200_000,
			maxTokens: 32_000,
			input: ["text", "image"],
			reasoning: true,
			// OpenRouter's wire contract follows its roster: reasoning rides `reasoning: { effort }`.
			compat: { thinkingFormat: "openrouter" },
		});
		expect(model?.cost.input).toBeCloseTo(2);
		expect(model?.cost.output).toBeCloseTo(8);
		// Rows OpenRouter does not list as tool-capable cannot drive the agent.
		expect(registry.find("gw", "acme/chat-only")).toBeUndefined();
	});

	test.each([
		[undefined, "ollama.lan:12345", "http://ollama.lan:12345"],
		["http://omp-ollama.example:2222", "ollama-host.example:3333", "http://omp-ollama.example:2222"],
	])("implicit ollama with OLLAMA_BASE_URL=%s OLLAMA_HOST=%s discovers %s", async (baseUrl, host, endpoint) => {
		using _baseUrl = withEnv("OLLAMA_BASE_URL", baseUrl);
		using _host = withEnv("OLLAMA_HOST", host);
		const registry = newRegistry(routes(ollamaRoutes(["phi4-mini"], endpoint)));
		await registry.refresh();

		expect(registry.find("ollama", "phi4-mini")?.baseUrl).toBe(`${endpoint}/v1`);
		expect(registry.getProviderDiscoveryState("ollama")?.optional).toBe(false);
	});

	test("resolves a bare id shared with implicit ollama to the models.yml provider", async () => {
		using _baseUrl = withEnv("OLLAMA_BASE_URL", "http://ollama.lan:11434");
		writeRawModelsJson({
			omlx: {
				baseUrl: "http://omlx.lan:11434/v1",
				api: "openai-completions",
				apiKey: "sk-omlx-test",
				models: [{ id: "phi-4-4bit" }],
			},
		});
		const registry = newRegistry(routes(ollamaRoutes(["phi-4-4bit"], "http://ollama.lan:11434")));
		await registry.refresh();
		expect(registry.find("ollama", "phi-4-4bit")).toBeDefined();

		const resolved = resolveCliModel({ cliModel: "phi-4-4bit", modelRegistry: registry });
		expect(resolved.model).toMatchObject({ provider: "omlx", baseUrl: "http://omlx.lan:11434/v1" });
	});

	test("implicit local probes share an in-flight reservation and retry after the offline cooldown", async () => {
		const now = Date.now();
		const probeStarted = Promise.withResolvers<void>();
		const refused = Promise.withResolvers<Response>();
		const lmStudio = "http://127.0.0.1:1234/v1/models";
		const fallbackLlama = "http://127.0.0.1:9931/models";
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const unreachable = () => {
			throw Object.assign(new TypeError("Unable to connect"), { code: "ECONNREFUSED" });
		};
		let online = false;
		const fetch = routes({
			[`${OLLAMA}/api/tags`]: () => {
				probeStarted.resolve();
				return online ? { models: [{ name: "recovered-ollama" }] } : refused.promise;
			},
			[`${LLAMA}/models`]: unreachable,
			[fallbackLlama]: unreachable,
			[lmStudio]: unreachable,
		});
		try {
			setSystemTime(new Date(now));
			const first = newRegistry(fetch);
			first.refreshInBackground();
			await probeStarted.promise;
			const concurrent = newRegistry(fetch);
			const concurrentRefresh = concurrent.refresh();
			refused.reject(Object.assign(new TypeError("Unable to connect"), { code: "ECONNREFUSED" }));
			await Promise.all([first.awaitBackgroundRefresh(), concurrentRefresh]);

			const later = newRegistry(fetch);
			await later.refresh();
			for (const url of [`${OLLAMA}/api/tags`, `${LLAMA}/models`, fallbackLlama, lmStudio]) {
				expect(fetch.to(url)).toHaveLength(1);
			}
			for (const registry of [first, concurrent, later]) {
				for (const id of ["ollama", "llama.cpp", "lm-studio"]) {
					const state = registry.getProviderDiscoveryState(id);
					expect(state).toMatchObject({ status: "unavailable", optional: true });
					expect(state?.error).toBeUndefined();
				}
			}
			expect(
				warn.mock.calls.filter(
					([message, context]) =>
						message === "model discovery failed for provider" &&
						(context?.provider === "ollama" ||
							context?.provider === "llama.cpp" ||
							context?.provider === "lm-studio"),
				),
			).toEqual([]);

			setSystemTime(new Date(now + 60_001));
			online = true;
			await later.retryUnavailableDiscovery();
			expect(later.find("ollama", "recovered-ollama")).toBeDefined();
			expect(fetch.to(`${OLLAMA}/api/tags`)).toHaveLength(2);
		} finally {
			setSystemTime();
		}
	});

	test("a concurrent startup reuses the successful local roster rather than repeating discovery", async () => {
		const list = Promise.withResolvers<Response>();
		const started = Promise.withResolvers<void>();
		const listUrl = `${LLAMA}/models`;
		const fetch = routes({
			[listUrl]: () => {
				started.resolve();
				return list.promise;
			},
		});
		const first = newRegistry(fetch);
		const firstRefresh = first.refreshDiscoverableProviders(["llama.cpp"]);
		await started.promise;
		const concurrent = newRegistry(fetch);
		const concurrentRefresh = concurrent.refreshDiscoverableProviders(["llama.cpp"]);
		list.resolve(Response.json({ data: [{ id: "shared-local" }] }));
		await Promise.all([firstRefresh, concurrentRefresh]);

		expect(fetch.to(listUrl)).toHaveLength(1);
		expect(concurrent.find("llama.cpp", "shared-local")).toBeDefined();
	});

	test("an explicit targeted refresh bypasses the implicit local cooldown and clears it on recovery", async () => {
		const listUrl = `${OLLAMA}/api/tags`;
		let online = false;
		const fetch = routes({
			[listUrl]: () => {
				if (!online) throw Object.assign(new TypeError("Unable to connect"), { code: "ECONNREFUSED" });
				return { models: [{ name: "started-local" }] };
			},
		});
		await newRegistry(fetch).refreshDiscoverableProviders(["ollama"]);
		online = true;
		const registry = newRegistry(fetch);
		await registry.refreshProvider("ollama", "online");
		expect(registry.find("ollama", "started-local")).toBeUndefined();

		await registry.refreshProvider("ollama", "online", { refreshCommandCredentials: true });
		expect(registry.find("ollama", "started-local")).toBeDefined();
		expect(fetch.to(listUrl)).toHaveLength(2);
		const later = newRegistry(fetch);
		await later.refreshProvider("ollama", "online");
		expect(later.find("ollama", "started-local")).toBeDefined();
		expect(fetch.to(listUrl)).toHaveLength(3);
	});

	test("warns with the env var only when an env-redirected implicit endpoint fails discovery", async () => {
		// Echo the request URL like real fetch errors do, so credential leaks through the error are caught too.
		const unreachable: FetchImpl = async input => {
			throw new Error(`EHOSTUNREACH: connect failed ${String(input)}`);
		};
		const ollamaWarnings = async () => {
			const registry = newRegistry(unreachable);
			await registry.refreshDiscoverableProviders(["ollama"]);
			return registry.drainConfigWarnings();
		};
		// The default loopback probe is optional: a missing local Ollama stays silent.
		expect(await ollamaWarnings()).toEqual([]);

		// Even an explicit endpoint with the same normalized URL must be probed.
		using _baseUrl = withEnv("OLLAMA_BASE_URL", "http://reviewer:topsecret@127.0.0.1:11434");
		const warnings = await ollamaWarnings();
		expect(warnings).toHaveLength(1);
		for (const fragment of ["OLLAMA_BASE_URL", OLLAMA, "EHOSTUNREACH"]) {
			expect(warnings[0]).toContain(fragment);
		}
		expect(warnings[0]).not.toContain("topsecret");
		expect(warnings[0]).not.toContain("reviewer");
	});

	test("refreshes implicit Ollama discovery when the configured endpoint changes", async () => {
		const fetch = routes({
			...ollamaRoutes(["old-model"], "http://old-ollama.example:11434"),
			...ollamaRoutes(["new-model"], "http://new-ollama.example:11434"),
		});
		{
			using _baseUrl = withEnv("OLLAMA_BASE_URL", "http://old-ollama.example:11434/v1/");
			const registry = newRegistry(fetch);
			await registry.refresh();
			expect(registry.find("ollama", "old-model")).toBeDefined();
		}
		using _baseUrl = withEnv("OLLAMA_BASE_URL", "http://new-ollama.example:11434");
		const registry = newRegistry(fetch);
		// The old endpoint has a fresh cache row, but default refresh must miss that namespace.
		await registry.refresh();

		expect(registry.find("ollama", "old-model")).toBeUndefined();
		expect(registry.find("ollama", "new-model")?.baseUrl).toBe("http://new-ollama.example:11434/v1");
		expect(fetch.to("http://new-ollama.example:11434/api/tags")).toHaveLength(1);
	});

	test("OLLAMA_CONTEXT_LENGTH overrides ollama show metadata for context accounting", async () => {
		using _contextLength = withEnv("OLLAMA_CONTEXT_LENGTH", "16384");
		const show = { model_info: { "phi4.context_length": 4096 }, capabilities: ["completion"] };
		const registry = newRegistry(routes(ollamaRoutes(["phi4-mini"], OLLAMA, show)));
		await registry.refresh();

		expect(registry.find("ollama", "phi4-mini")).toMatchObject({ contextWindow: 16384, maxTokens: 16384 });
	});

	test("ollama show metadata drives thinking, runtime num_ctx and training context", async () => {
		const shows: Record<string, Json> = {
			"qwen3.5:397b-cloud": {
				parameters: "temperature 0.6\nnum_ctx 123904\n",
				model_info: { "qwen3.context_length": 262144 },
				capabilities: ["completion", "thinking"],
			},
			"gemma3:4b": { model_info: { "gemma3.context_length": 131072 } },
			"llama3.2:3b": { capabilities: ["completion"] },
		};
		const registry = newRegistry(
			routes(ollamaRoutes(Object.keys(shows), OLLAMA, call => shows[String(call.body?.model)])),
		);
		await registry.refresh();

		// Runtime num_ctx outranks the training context length.
		const qwen = registry.find("ollama", "qwen3.5:397b-cloud");
		expect(qwen).toMatchObject({ contextWindow: 123904, maxTokens: 32_768, reasoning: true });
		// Local Ollama's wire effort vocabulary is low/medium/high/max.
		expect(qwen?.thinking).toEqual({
			mode: "effort",
			efforts: [Effort.Low, Effort.Medium, Effort.High, Effort.Max],
		});
		expect(registry.find("ollama", "gemma3:4b")).toMatchObject({
			contextWindow: 131072,
			maxTokens: 32_768,
			input: ["text"],
		});
		expect(registry.find("ollama", "llama3.2:3b")?.reasoning).toBe(false);
	});

	test("discovers ollama-cloud through built-in descriptor flow without regressing local implicit ollama", async () => {
		authStorage.keys.setRuntime("ollama-cloud", "cloud-test-key");
		const cloudShow = { capabilities: ["completion", "thinking"], model_info: { "gpt-oss.context_length": 262144 } };
		const fetch = routes({
			...ollamaRoutes(["phi4-mini"]),
			...ollamaRoutes(["gpt-oss:120b"], "https://ollama.com", cloudShow),
		});
		const registry = newRegistry(fetch);
		await registry.refresh();

		expect([...new Set(auth(fetch.to("https://ollama.com/")))]).toEqual(["Bearer cloud-test-key"]);
		expect(fetch.to("https://ollama.com/api/show").map(call => call.body?.model)).toEqual(["gpt-oss:120b"]);
		expect(registry.find("ollama", "phi4-mini")?.api).toBe("openai-responses");
		const cloud = registry.find("ollama-cloud", "gpt-oss:120b");
		expect(cloud).toMatchObject({
			api: "ollama-chat",
			baseUrl: "https://ollama.com",
			reasoning: true,
			contextWindow: 262144,
		});
		expect(await registry.getApiKey(cloud!)).toBe("cloud-test-key");
		const available = registry.getAvailable().map(model => `${model.provider}/${model.id}`);
		expect(available).toContain("ollama/phi4-mini");
		expect(available).toContain("ollama-cloud/gpt-oss:120b");
	});

	test("discovers local and cloud ollama decision models as judges over System One", async () => {
		// The configured `/v1` base URL must not leak into the judge's route.
		writeRawModelsJson({ ollama: provider(`${OLLAMA}/v1`, "ollama", { api: "openai-responses" }) });
		authStorage.keys.setRuntime("ollama-cloud", "cloud-test-key");
		const show: Route = call => ({
			capabilities: String(call.body?.model).startsWith("clef") ? ["decision", "vision"] : ["completion"],
		});
		const registry = newRegistry(
			routes({
				...ollamaRoutes(["clef-flash:latest", "phi4-mini"], OLLAMA, show),
				...ollamaRoutes(["clef-2:35b-a3b", "gpt-oss:120b"], "https://ollama.com", show),
			}),
		);
		await registry.refresh();

		expect(registry.find("ollama", "phi4-mini")?.api).toBe("openai-responses");
		expect(registry.find("ollama-cloud", "gpt-oss:120b")?.api).toBe("ollama-chat");
		for (const [providerId, id, root] of [
			["ollama", "clef-flash:latest", OLLAMA],
			["ollama-cloud", "clef-2:35b-a3b", "https://ollama.com"],
		] as const) {
			const judgeModel = registry.find(providerId, id);
			expect(judgeModel).toMatchObject({ api: "ollama-systemone", kind: "judge", input: ["text", "image"] });
			const judgeFetch = routes({ "*": { model: id, answers: { urgent: { type: "noul", noul: 0.9 } }, usage: {} } });
			const { answers } = await createNativeJudge(judgeModel!, { apiKey: "test-key", fetch: judgeFetch }).judge({
				state: "I was charged twice.",
				questions: { urgent: { type: "noul", instructions: "Does this need attention today?" } },
			});
			expect(judgeFetch.calls.map(call => call.url)).toEqual([`${root}/v1/systemone`]);
			expect(answers.urgent).toEqual({ type: "noul", noul: 0.9 });
		}
	});

	test("discovers configured ollama models at runtime and treats auth:none providers as available", async () => {
		writeRawModelsJson({ ollama: provider(`${OLLAMA}/v1`, "ollama") });
		const fetch = routes({
			...ollamaRoutes([]),
			[`${OLLAMA}/api/tags`]: {
				models: [{ name: "qwen2.5-coder:7b" }, { model: "llama3.2:3b", name: "llama3.2:3b" }],
			},
		});
		const registry = newRegistry(fetch);
		await registry.refresh();

		const available = registry.getAvailable().filter(m => m.provider === "ollama");
		expect(available.map(m => m.id).sort()).toEqual(["llama3.2:3b", "qwen2.5-coder:7b"]);
		expect(await registry.getApiKey(available[0])).toBe(kNoAuth);
	});

	test("normalizes cached ollama completions rows to responses on load", () => {
		writeRawModelsJson({ ollama: provider(`${OLLAMA}/v1`, "ollama", { api: "openai-responses" }) });
		cacheModels(resolveOllamaModelCacheProviderId("ollama"), [
			localModel("ollama", "phi4-mini", { api: "openai-completions", baseUrl: `${OLLAMA}/v1` }),
		]);

		const registry = newRegistry();

		expect(registry.find("ollama", "phi4-mini")).toMatchObject({
			api: "openai-responses",
			baseUrl: `${OLLAMA}/v1`,
		});
		expect(registry.getProviderDiscoveryState("ollama")?.status).toBe("cached");
	});

	test("refreshes cached discovery when models config is newer than the cache", async () => {
		writeRawModelsJson({
			ollama: provider(`${OLLAMA}/v1`, "ollama", {
				api: "openai-responses",
				modelOverrides: { "phi3:3.8b": { contextWindow: 8192, maxTokens: 4096 } },
			}),
		});
		const configMtime = fs.statSync(modelsJsonPath).mtimeMs;
		cacheModels(
			resolveOllamaModelCacheProviderId("ollama"),
			[localModel("ollama", "phi3:3.8b", { api: "openai-completions", baseUrl: `${OLLAMA}/v1` })],
			Math.floor(configMtime) - 1,
		);
		const show = { capabilities: ["completion"], model_info: { "phi3.context_length": 8192 } };
		const fetch = routes(ollamaRoutes(["phi3:3.8b"], OLLAMA, show));
		const registry = newRegistry(fetch);

		await registry.refresh("online-if-uncached");

		expect(fetch.to(`${OLLAMA}/api/tags`)).toHaveLength(1);
		expect(registry.find("ollama", "phi3:3.8b")).toMatchObject({ contextWindow: 8192, maxTokens: 4096 });
	});

	test("local discovery leaves models unverified when native metadata has no capability evidence", async () => {
		const ctx = noKeyCtx(
			routes({
				[`${OLLAMA}/api/tags`]: { models: [{ name: "unlisted-local" }] },
				[`${OLLAMA}/api/show`]: {},
				[`${LLAMA}/props`]: {},
				[`${LLAMA}/models`]: { data: [{ id: "unlisted-local" }] },
			}),
		);
		const ollama = await discoverOllamaModels(
			{ provider: "ollama", api: "openai-completions", baseUrl: OLLAMA, discovery: { type: "ollama" } },
			ctx,
		);
		const llamaCpp = await discoverLlamaCppModels(
			{ provider: "llama.cpp", api: "openai-responses", baseUrl: LLAMA, discovery: { type: "llama.cpp" } },
			ctx,
		);
		for (const models of [ollama, llamaCpp]) {
			expect(models).toHaveLength(1);
			expect(models[0]?.reasoning).toBe(true);
			expect(models[0]?.thinking).toMatchObject({ unverified: true, efforts: STANDARD_EFFORTS });
		}
	});

	test("ollama tools capability selects native tool calling or the text dialect under auto", async () => {
		const shows: Record<string, Json> = {
			"no-tools": { capabilities: ["completion", "thinking"] },
			"with-tools": { capabilities: ["completion", "tools"] },
			"record-no-tools": { capabilities: { completion: true, tools: false } },
			"no-capabilities": { model_info: { "llama.context_length": 8192 } },
		};
		const models = await discoverOllamaModels(
			{ provider: "ollama", api: "openai-responses", baseUrl: OLLAMA, discovery: { type: "ollama" } },
			noKeyCtx(routes(ollamaRoutes(Object.keys(shows), OLLAMA, call => shows[String(call.body?.model)]))),
		);
		const byId = new Map(models.map(model => [model.id, model]));
		const dialect = (id: string) => resolveDialect("auto", byId.get(id));

		expect(byId.get("no-tools")?.supportsTools).toBe(false);
		expect(dialect("no-tools")).toBeDefined();
		expect(byId.get("record-no-tools")?.supportsTools).toBe(false);
		expect(dialect("record-no-tools")).toBeDefined();
		expect(byId.get("with-tools")?.supportsTools).toBe(true);
		expect(dialect("with-tools")).toBeUndefined();
		// Older Ollama without `capabilities` keeps native mode.
		expect(byId.get("no-capabilities")?.supportsTools).toBeUndefined();
		expect(dialect("no-capabilities")).toBeUndefined();
	});

	test("loads cached local models before live refresh and preserves them when discovery fails", async () => {
		writeRawModelsJson({ ollama: provider(`${OLLAMA}/v1`, "ollama") });
		const failing: FetchImpl = () => {
			throw new Error("connection refused");
		};
		const uncached = newRegistry(failing);
		await uncached.refresh();
		// A discovery failure never fails the registry refresh.
		expect(providerIds(uncached, "ollama")).toEqual([]);
		expect(uncached.getError()).toBeUndefined();

		await newRegistry(routes(ollamaRoutes(["phi4-mini"]))).refresh();
		const cachedRegistry = newRegistry(failing);
		expect(providerIds(cachedRegistry, "ollama")).toEqual(["phi4-mini"]);
		expect(cachedRegistry.getProviderDiscoveryState("ollama")?.status).toBe("cached");

		await cachedRegistry.refreshProvider("ollama");

		expect(providerIds(cachedRegistry, "ollama")).toEqual(["phi4-mini"]);
		const state = cachedRegistry.getProviderDiscoveryState("ollama");
		expect(state?.status).toBe("cached");
		expect(state?.error).toContain("connection refused");
	});

	test("reports unauthenticated discoverable providers without discarding cached models", async () => {
		writeRawModelsJson({
			"custom-local": { baseUrl: `${OLLAMA}/v1`, api: "openai-completions", discovery: { type: "ollama" } },
		});
		authStorage.keys.setRuntime("custom-local", "test-key");
		await newRegistry(routes(ollamaRoutes(["local-coder"]))).refreshProvider("custom-local");

		authStorage.keys.setRuntime("custom-local", "");
		// Empty credentials must short-circuit to "unauthenticated" before any transport call.
		const cachedRegistry = newRegistry(offline);
		await cachedRegistry.refreshProvider("custom-local");

		expect(providerIds(cachedRegistry, "custom-local")).toEqual(["local-coder"]);
		const state = cachedRegistry.getProviderDiscoveryState("custom-local");
		expect(state?.status).toBe("unauthenticated");
		expect(state?.models).toContain("local-coder");
	});

	test("an expired roster without credentials stays cached instead of being fetched unauthenticated", async () => {
		const endpoint = "http://127.0.0.1:11500";
		writeRawModelsJson({
			"custom-local": { baseUrl: `${endpoint}/v1`, api: "openai-completions", discovery: { type: "ollama" } },
		});
		const startedAt = Date.now();
		try {
			setSystemTime(new Date(startedAt));
			authStorage.keys.setRuntime("custom-local", "test-key");
			await newRegistry(routes(ollamaRoutes(["local-coder"], endpoint))).refreshProvider("custom-local");

			authStorage.keys.setRuntime("custom-local", "");
			setSystemTime(new Date(startedAt + 3 * 60 * 60 * 1000));
			const fetch = routes(ollamaRoutes(["anonymous-model"], endpoint));
			const registry = newRegistry(fetch);
			await registry.refresh("online-if-uncached");

			expect(fetch.to(endpoint)).toHaveLength(0);
			expect(registry.getProviderDiscoveryState("custom-local")?.status).toBe("unauthenticated");
			expect(providerIds(registry, "custom-local")).toEqual(["local-coder"]);
		} finally {
			setSystemTime();
		}
	});

	test.each([
		["test-llama-key", "Bearer test-llama-key", "test-llama-key"],
		[undefined, null, kNoAuth],
	])("llama.cpp discovery with API key %s sends authorization %s", async (key, authorization, apiKey) => {
		if (key) authStorage.keys.setRuntime("llama.cpp", key);
		const fetch = routes(llamaRoutes([{ id: "llama-3.2:3b" }], { n_ctx: 262144 }));
		const registry = newRegistry(fetch);
		await registry.refresh();

		expect(registry.getProviderDiscoveryState("llama.cpp")?.status).toBe("ok");
		expect([...new Set(auth(fetch.to(LLAMA)))]).toEqual([authorization]);
		expect(await registry.getApiKey(registry.find("llama.cpp", "llama-3.2:3b")!)).toBe(apiKey);
	});

	test.each(["implicit", "configured with /v1"])("llama.cpp discovery serves native judges (%s)", async mode => {
		const root = mode === "implicit" ? LLAMA : `${LLAMA}/local`;
		if (mode !== "implicit") {
			writeRawModelsJson({ "llama.cpp": provider(`${root}/v1`, "llama.cpp", { api: "openai-responses" }) });
		}
		const judgeId = "qwen3-8b"; // Router aliases need not describe the model behind them.
		const chatId = "llama-3.1-8b";
		const fetch = routes({
			[mode === "implicit" ? `${root}/models` : `${root}/v1/models`]: {
				data: [
					{ id: judgeId, architecture: { input_modalities: ["text"], output_modalities: ["decisions"] } },
					{ id: chatId, architecture: { output_modalities: ["text"] } },
				],
			},
			[`${root}/props`]: { default_generation_settings: { n_ctx: 8192 } },
			[`${root}/v1/systemone`]: { answers: { urgent: { type: "noul", noul: 0.9 } } },
		});
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch, cacheDbPath });
		await registry.refreshProvider("llama.cpp", "online");

		const decision = registry.find("llama.cpp", judgeId);
		if (!decision) throw new Error("Decision model missing from discovery");
		const judge = createNativeJudge(decision, { apiKey: "test-key", fetch });
		const { answers } = await judge.judge({
			state: "I was charged twice.",
			questions: { urgent: { type: "noul", instructions: "Does this need attention today?" } },
		});
		expect(answers.urgent).toEqual({ type: "noul", noul: 0.9 });
		const [judgeCall] = fetch.to(`${root}/v1/systemone`);
		expect(judgeCall?.init?.method).toBe("POST");
		expect(judgeCall?.body).toMatchObject({ model: judgeId });
		expect(decision).toMatchObject({ kind: "judge", contextWindow: 8192 });
		expect(
			registry
				.getAll()
				.filter(model => model.provider === "llama.cpp")
				.map(model => [model.id, model.api, model.baseUrl]),
		).toEqual([[chatId, "openai-responses", `${root}/v1`]]);
	});

	test.each([
		[
			"llama.cpp",
			{ baseUrl: LLAMA, apiKey: "llama-cpp-local", api: "openai-responses", discovery: { type: "llama.cpp" } },
			llamaRoutes([{ id: "local-model" }], { n_ctx: 8192 }),
		],
		[
			"vllm",
			{
				baseUrl: "http://192.168.5.3:8085/v1",
				apiKey: "vllm-local",
				api: "openai-completions",
				discovery: { type: "openai-models-list" },
			},
			{ "http://192.168.5.3:8085/v1/models": { data: [{ id: "local-model", max_model_len: 262_144 }] } },
		],
	])("does not send the %s local placeholder as a discovery bearer", async (providerId, config, table) => {
		writeRawModelsJson({ [providerId]: config });
		const fetch = routes(table);
		const registry = newRegistry(fetch);
		await registry.refreshProvider(providerId);

		expect(registry.getProviderDiscoveryState(providerId)?.status).toBe("ok");
		expect(fetch.calls.length).toBeGreaterThan(0);
		expect(fetch.calls.some(call => call.headers.has("authorization"))).toBe(false);
	});

	test.each([
		["/props modalities", {}, { modalities: { vision: true, audio: false } }],
		[
			"per-model architecture",
			{ architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] } },
			{},
		],
	])(
		"llama.cpp discovery reads vision from %s and maps unlimited output to the window",
		async (_label, row, props) => {
			const registry = newRegistry(
				routes(llamaRoutes([{ id: "vlm", ...row }], { n_ctx: 262144, params: UNLIMITED }, props)),
			);
			await registry.refresh();

			expect(registry.find("llama.cpp", "vlm")).toMatchObject({
				contextWindow: 262144,
				maxTokens: 262144,
				input: ["text", "image"],
			});
		},
	);

	const unreachable8080: Record<string, Route> = {
		[`${LLAMA}/*`]: () => {
			throw new TypeError("Unable to connect");
		},
	};
	const failing8080: Record<string, Route> = { [`${LLAMA}/*`]: () => new Response("internal error", { status: 500 }) };
	const invalid8080: Record<string, Route> = { [`${LLAMA}/*`]: { data: [{ unrelated: "not a model" }] } };
	test.each([
		["unreachable", unreachable8080],
		["serving a failing HTTP app", failing8080],
		["serving an invalid roster", invalid8080],
	] as const)("implicit llama.cpp discovery falls back to 9931 when 8080 is %s", async (_label, legacyPort) => {
		const fetch = routes({
			...legacyPort,
			...llamaRoutes([{ id: "gemma-3-4b" }], { n_ctx: 16384 }, {}, "http://127.0.0.1:9931"),
		});
		const registry = newRegistry(fetch);
		await registry.refreshDiscoverableProviders(["llama.cpp"]);

		expect(registry.find("llama.cpp", "gemma-3-4b")).toMatchObject({
			baseUrl: "http://127.0.0.1:9931/v1",
			contextWindow: 16384,
		});
	});

	test.each([
		["HTTP", failing8080, "HTTP 500"],
		["malformed roster", invalid8080, "Invalid model list"],
	] as const)("llama.cpp surfaces %s failures when no fallback succeeds", async (_label, legacyPort, message) => {
		const fetch = routes({
			...legacyPort,
			"http://127.0.0.1:9931/*": () => {
				throw new TypeError("Unable to connect");
			},
		});
		for (let attempt = 0; attempt < 2; attempt++) {
			const registry = newRegistry(fetch);
			await registry.refreshDiscoverableProviders(["llama.cpp"]);
			expect(registry.getProviderDiscoveryState("llama.cpp")).toMatchObject({
				status: "unavailable",
				error: expect.stringContaining(message),
			});
		}
		expect(fetch.to(`${LLAMA}/models`)).toHaveLength(2);
	});

	test("implicit llama.cpp discovery reports a 9931 auth rejection as unauthenticated, not an 8080 outage", async () => {
		const registry = newRegistry(
			routes({
				...unreachable8080,
				"http://127.0.0.1:9931/*": () => new Response("unauthorized", { status: 401 }),
			}),
		);
		await registry.refresh();
		expect(registry.getProviderDiscoveryState("llama.cpp")?.status).toBe("unauthenticated");
	});

	test("llama.cpp discovery routes Qwen models to chat-completions with the top-level disable dialect", async () => {
		const qwenIds = ["qwen3-8b", "ternary-bonsai-27b-q2_0", "bonsai-2-27b"];
		const rows = [...qwenIds, "llama-3.1-8b"].map(id => ({ id }));
		const registry = newRegistry(routes(llamaRoutes(rows, { n_ctx: 32768, params: UNLIMITED })));
		await registry.refresh();

		for (const id of qwenIds) {
			expect(registry.find("llama.cpp", id)).toMatchObject({
				reasoning: true,
				api: "openai-completions",
				baseUrl: `${LLAMA}/v1`,
				compat: {
					thinkingFormat: "qwen",
					reasoningDisableMode: "qwen-enable-thinking-false",
					qwenPreserveThinking: true,
				},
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
		expect(registry.find("llama.cpp", "ternary-bonsai-27b-q2_0")?.compat).toMatchObject({
			qwenTemplateReasoningEffort: false,
		});
		const plain = registry.find("llama.cpp", "llama-3.1-8b");
		expect(plain).toMatchObject({ api: "openai-responses", baseUrl: `${LLAMA}/v1` });
		expect(plain?.compat).not.toMatchObject({ reasoningDisableMode: "qwen-enable-thinking-false" });
	});

	test("configured llama.cpp Qwen model keeps its /v1 runtime URL despite a native-root baseUrl override", async () => {
		writeRawModelsJson({ "llama.cpp": provider(LLAMA, "llama.cpp", { api: "openai-responses" }) });
		const fetch = routes(llamaRoutes([{ id: "qwen3-8b" }], { n_ctx: 32768 }));
		const registry = newRegistry(fetch);
		await registry.refresh();

		// The configured native-root baseUrl wins in mergeDiscoveredModel; without the outermost
		// re-application the routed completions model would POST to `${LLAMA}/chat/completions`.
		const qwen = registry.find("llama.cpp", "qwen3-8b");
		expect(qwen).toMatchObject({ api: "openai-completions", baseUrl: `${LLAMA}/v1` });

		// The native metadata probe must stay on /models despite the /v1 model base URL.
		await registry.refreshSelectedModelMetadata(qwen!);
		const urls = fetch.calls.map(call => call.url);
		expect(urls).toContain(`${LLAMA}/models`);
		expect(urls).not.toContain(`${LLAMA}/v1/models`);
	});

	test("configured llama.cpp discovery keeps a pi-native gateway URL without doubling /v1", async () => {
		writeRawModelsJson({
			"custom-llama": provider("http://gw:4000", "llama.cpp", { api: "openai-responses", transport: "pi-native" }),
		});
		const id = "prismml/Bonsai-2-27B-Q4_K_M.gguf";
		const registry = newRegistry(routes({ "http://gw:4000/models": { data: [{ id }] } }));
		await registry.refresh();
		const model = registry.find("custom-llama", id);

		// The custom transport appends /v1/pi/stream to this gateway root.
		expect(model).toMatchObject({ baseUrl: "http://gw:4000", transport: "pi-native", api: "openai-completions" });
		expect(model?.thinking?.efforts).toEqual([Effort.Low, Effort.Medium, Effort.XHigh]);
	});

	test("cached custom llama.cpp rows regain discovery policy without a successful probe", async () => {
		writeRawModelsJson({ "custom-llama": provider("http://remote:8080", "llama.cpp", { api: "openai-responses" }) });
		const id = "prismml/Bonsai-2-27B-Q4_K_M.gguf";
		cacheModels("custom-llama", [
			localModel("custom-llama", id, { baseUrl: "http://remote:8080", contextWindow: 32_768, maxTokens: 4096 }),
		]);
		const registry = newRegistry(async () => Response.json({}, { status: 503 }));
		const before = registry.find("custom-llama", id);
		await registry.refreshProvider("custom-llama");
		const after = registry.find("custom-llama", id);

		for (const model of [before, after]) {
			expect(model).toMatchObject({
				api: "openai-completions",
				baseUrl: "http://remote:8080/v1",
				thinking: { efforts: [Effort.Low, Effort.Medium, Effort.XHigh], requiresEffort: true },
				compat: {
					thinkingFormat: "qwen",
					reasoningDisableMode: "qwen-enable-thinking-false",
					qwenTemplateReasoningEffort: true,
				},
			});
		}
	});

	test("discoveryProbeTimeoutMs keeps loopback fast but gives non-loopback hosts a larger budget (#7087)", () => {
		// A remote/LAN LLAMA_CPP_BASE_URL with normal latency timed out under the loopback budget.
		const loopbackMs = 250;
		for (const host of ["127.0.0.1", "127.5.6.7", "localhost", "[::1]", "0.0.0.0"]) {
			expect(discoveryProbeTimeoutMs(`http://${host}:8080`, loopbackMs)).toBe(loopbackMs);
		}
		const remoteBudgets = ["remote-llama.test", "192.168.1.50", "172.18.0.3", "10.0.0.4", "box.local"].map(host =>
			discoveryProbeTimeoutMs(`http://${host}:8080`, loopbackMs),
		);
		// One consistent budget for every non-loopback host, independent of the tight cap.
		expect(new Set(remoteBudgets).size).toBe(1);
		expect(remoteBudgets[0]).toBeGreaterThan(loopbackMs);
		expect(discoveryProbeTimeoutMs("http://remote-llama.test:8080", 150)).toBe(remoteBudgets[0]);
		// An explicit positive customTimeoutMs wins; invalid ones fall back to the standard resolution.
		expect(discoveryProbeTimeoutMs("http://127.0.0.1:8080", 250, 30_000)).toBe(30_000);
		expect(discoveryProbeTimeoutMs("http://remote-llama.test:8080", 250, 5_000)).toBe(5_000);
		expect(discoveryProbeTimeoutMs("http://127.0.0.1:8080", 250, -100)).toBe(250);
		expect(discoveryProbeTimeoutMs("http://127.0.0.1:8080", 250, 0)).toBe(250);
	});

	test.each([
		[{ type: "llama.cpp", timeoutMs: 30_000 }, true],
		[{ type: "ollama", timeoutMs: 5_000 }, true],
		[{ type: "llama.cpp", timeoutMs: -500 }, false],
		[{ type: "llama.cpp", timeoutMs: 0 }, false],
		[{ type: "llama.cpp", timeoutMs: Number.NaN }, false],
		[{ type: "llama.cpp", timeoutMs: "30000" }, false],
		[{ type: "openai-models-list", injectV1: false }, true],
		[{ type: "openai-models-list", injectV1: true }, true],
		[{ type: "lm-studio", injectV1: false }, false],
		[{ type: "proxy", injectV1: false }, false],
		[{ type: "openai-models-list", advertisedReasoning: false }, true],
		[{ type: "lm-studio", advertisedReasoning: false }, true],
		[{ type: "proxy", advertisedReasoning: false }, true],
		// Ollama and llama.cpp derive capabilities from their own native probes.
		[{ type: "ollama", advertisedReasoning: false }, false],
		[{ type: "llama.cpp", advertisedReasoning: false }, false],
		// LiteLLM's reasoning metadata comes from `/model_group/info`, so the flag would be a silent no-op.
		[{ type: "litellm", advertisedReasoning: false }, false],
	])("ProviderDiscoverySchema allows %o: %p", (discovery, allowed) => {
		expect(ProviderDiscoverySchema.allows(discovery)).toBe(allowed);
	});

	test.each([
		// Positive props max_tokens are per-request defaults, not hard caps.
		["props n_ctx", { n_ctx: 128000, params: { max_tokens: 65536, n_predict: 65536 } }, 128000],
		["no props n_ctx", {}, 65536],
	])(
		"llama.cpp context precedence with %s: runtime meta n_ctx, then props, then n_ctx_train",
		async (_label, settings, trainContext) => {
			const rows = [
				{ id: "ctx-88k", meta: { n_ctx: 88832, n_ctx_train: 131072 } },
				{ id: "ctx-train", meta: { n_ctx_train: 65536 } },
				{ id: "unloaded" },
			];
			const registry = newRegistry(routes(llamaRoutes(rows, settings)));
			await registry.refresh();

			expect(registry.find("llama.cpp", "ctx-88k")?.contextWindow).toBe(88832);
			expect(registry.find("llama.cpp", "ctx-train")?.contextWindow).toBe(trainContext);
			expect(registry.find("llama.cpp", "unloaded")).toMatchObject({ contextWindow: 128000, maxTokens: 32_768 });
		},
	);

	test("llama.cpp router discovery reads --ctx-size from each preset's status.args and status.preset (#4190)", async () => {
		// Router-mode presets only fill meta.n_ctx once their child loads, and router /props reports a dummy n_ctx: 0.
		const preset = (id: string, status: Json) => ({ id, status: { value: "unloaded", ...status } });
		const registry = newRegistry(
			routes(
				llamaRoutes(
					[
						preset("long-preset", {
							args: ["--model", "/models/l.gguf", "--ctx-size", "65536"],
							preset: "[long-preset]\nctx-size = 65536\n",
						}),
						preset("short-preset", { args: ["--model", "/models/s.gguf", "-c", "8192"] }),
						preset("ini-only-preset", {
							preset: "[ini-only-preset]\nmodel = /models/i.gguf\nctx-size = 32768\n\n",
						}),
						// --ctx-size 0 means "loaded from model"; must NOT surface as 0.
						preset("explicit-model-default", { args: ["--model", "/models/d.gguf", "--ctx-size", "0"] }),
					],
					{ params: {}, n_ctx: 0 },
					{ role: "router", model_path: "none" },
				),
			),
		);
		await registry.refresh();

		expect(registry.find("llama.cpp", "long-preset")?.contextWindow).toBe(65536);
		expect(registry.find("llama.cpp", "short-preset")?.contextWindow).toBe(8192);
		expect(registry.find("llama.cpp", "ini-only-preset")?.contextWindow).toBe(32768);
		expect(registry.find("llama.cpp", "explicit-model-default")?.contextWindow).toBe(128000);
	});

	test("llama.cpp router preset refresh honors --ctx-size when the child hasn't been loaded yet", async () => {
		// First `/model` switch to a preset: the child is not spawned (no meta.n_ctx), but its configured window applies.
		cacheModels("llama.cpp", [localModel("llama.cpp", "cold-preset")]);
		const status = { value: "unloaded", args: ["--model", "/models/c.gguf", "--ctx-size", "16384"] };
		const registry = newRegistry(routes(llamaRoutes([{ id: "cold-preset", status }], { params: {}, n_ctx: 0 })));
		const refreshed = await registry.refreshSelectedModelMetadata(registry.find("llama.cpp", "cold-preset")!);
		expect(refreshed).toMatchObject({ contextWindow: 16384, maxTokens: 16384 });
		expect(registry.find("llama.cpp", "cold-preset")?.contextWindow).toBe(16384);

		// The patched metadata survives a later registry projection (an extension provider registering).
		await setOAuth("projection-provider", "access-token", 60_000);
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
							cost: ZERO_COST,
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

	const loadedMeta = { meta: { n_ctx: 239104 } };
	const loadedSettings = { n_ctx: 239104, params: UNLIMITED };
	test.each([
		[
			"patches a newly loaded meta n_ctx and unlimited output",
			loadedMeta,
			{},
			{ contextWindow: 239104, maxTokens: 239104 },
		],
		[
			"marks a text-only model image-capable from /props vision",
			loadedMeta,
			{ modalities: { vision: true, audio: false, video: false } },
			{ input: ["text", "image"] },
		],
		[
			"reads image capability from per-model architecture",
			{ ...loadedMeta, architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] } },
			{},
			{ contextWindow: 239104, input: ["text", "image"] },
		],
		[
			"leaves the model untouched when /models no longer lists it",
			{ id: "another-model", meta: { n_ctx: 524288 } },
			{},
			{ contextWindow: 128000, maxTokens: 32768, input: ["text"] },
		],
	])("llama.cpp selected model refresh %s", async (_label, row, props, expected) => {
		cacheModels("llama.cpp", [localModel("llama.cpp", "cached")]);
		const registry = newRegistry(routes(llamaRoutes([{ id: "cached", ...row }], loadedSettings, props)));
		const refreshed = await registry.refreshSelectedModelMetadata(registry.find("llama.cpp", "cached")!);

		expect(refreshed).toMatchObject(expected);
		expect(registry.find("llama.cpp", "cached")).toMatchObject(expected);
	});

	test("llama.cpp selected model refresh clamps unlimited output to overridden context", async () => {
		writeRawModelsJson({
			"llama.cpp": provider(LLAMA, "llama.cpp", {
				api: "openai-responses",
				modelOverrides: { bounded: { contextWindow: 128000 } },
			}),
		});
		cacheModels("llama.cpp", [localModel("llama.cpp", "bounded", { contextWindow: 262144 })]);
		const registry = newRegistry(
			routes(llamaRoutes([{ id: "bounded", meta: { n_ctx: 262144 } }], { n_ctx: 262144, params: UNLIMITED })),
		);
		const bounded = registry.find("llama.cpp", "bounded");
		expect(bounded?.contextWindow).toBe(128000);

		const refreshed = await registry.refreshSelectedModelMetadata(bounded!);
		expect(refreshed).toMatchObject({ contextWindow: 128000, maxTokens: 128000 });
	});

	test("llama.cpp selected model refresh does not resolve command api keys", async () => {
		const commandLogPath = path.join(tempDir, "llama-cpp-key-command.log");
		// Pre-create so the comparison works whether or not registry construction runs the command itself.
		fs.writeFileSync(commandLogPath, "");
		writeRawModelsJson({
			"llama.cpp": {
				baseUrl: LLAMA,
				apiKey: `!"${process.execPath}" -e 'require("node:fs").appendFileSync(${JSON.stringify(commandLogPath)}, "x"); process.exit(1);'`,
				api: "openai-responses",
				discovery: { type: "llama.cpp" },
				models: [{ id: "protected-model", reasoning: false, input: ["text"] }],
			},
		});
		const fetch = routes({ [`${LLAMA}/models`]: { data: [{ id: "protected-model", meta: { n_ctx: 239104 } }] } });
		const registry = newRegistry(fetch);
		const commandOutputBeforeRefresh = fs.readFileSync(commandLogPath, "utf8");

		const refreshed = await registry.refreshSelectedModelMetadata(registry.find("llama.cpp", "protected-model")!);

		expect(refreshed.contextWindow).toBe(239104);
		expect(auth(fetch.to(`${LLAMA}/models`))).toEqual([null]);
		expect(fs.readFileSync(commandLogPath, "utf8")).toBe(commandOutputBeforeRefresh);
	});

	test("llama.cpp selected model refresh preserves same-id custom limits", async () => {
		writeRawModelsJson({
			"llama.cpp": provider(LLAMA, "llama.cpp", {
				api: "openai-responses",
				models: [{ id: "pinned-model", reasoning: false, input: ["text"], contextWindow: 88832, maxTokens: 4096 }],
			}),
		});
		const registry = newRegistry(
			routes({ [`${LLAMA}/models`]: { data: [{ id: "pinned-model", meta: { n_ctx: 239104 } }] } }),
		);

		const refreshed = await registry.refreshSelectedModelMetadata(registry.find("llama.cpp", "pinned-model")!);

		const pinned = { contextWindow: 88832, maxTokens: 4096 };
		expect(refreshed).toMatchObject(pinned);
		expect(registry.find("llama.cpp", "pinned-model")).toMatchObject(pinned);
	});

	test("llama.cpp refresh bypasses fresh cache so server restarts update n_ctx", async () => {
		cacheModels("llama.cpp", [localModel("llama.cpp", "restarted-model")]);
		const fetch = routes(llamaRoutes([{ id: "restarted-model", meta: { n_ctx: 88832 } }], { n_ctx: 0 }));
		const registry = newRegistry(fetch);
		await registry.refresh();

		expect(fetch.to(`${LLAMA}/models`)).toHaveLength(1);
		expect(registry.find("llama.cpp", "restarted-model")?.contextWindow).toBe(88832);
	});

	const VLLM = "http://192.168.5.3:8085/v1";
	test("discovers custom openai-compatible models and lets configured models override discovered fields", async () => {
		writeRawModelsJson({
			vllm: provider(VLLM, "openai-models-list", {
				apiKey: "sk-1234",
				auth: "apiKey",
				models: [{ id: "qwen3.6", name: "Qwen3.6", contextWindow: 128000, maxTokens: 8192 }],
			}),
		});
		const fetch = routes({ [`${VLLM}/models`]: { data: [{ id: "qwen3.6" }, { id: "vllm-lab-fork-b2" }] } });
		const registry = newRegistry(fetch);
		await registry.refreshProvider("vllm");

		expect(auth(fetch.calls)).toEqual(["Bearer sk-1234"]);
		expect(providerIds(registry, "vllm")).toEqual(["qwen3.6", "vllm-lab-fork-b2"]);
		expect(registry.getProviderDiscoveryState("vllm")?.status).toBe("ok");
		const shared = { api: "openai-completions", provider: "vllm" };
		expect(registry.find("vllm", "qwen3.6")).toMatchObject({
			...shared,
			name: "Qwen3.6",
			contextWindow: 128000,
			maxTokens: 8192,
		});
		expect(registry.find("vllm", "vllm-lab-fork-b2")).toMatchObject({
			...shared,
			name: "vllm-lab-fork-b2",
			contextWindow: 128000,
			maxTokens: 32_768,
		});
	});

	test("discovers multiple configurable vllm instances and preserves advertised context metadata", async () => {
		writeRawModelsJson({
			"vllm-fast": provider(VLLM, "openai-models-list"),
			"vllm-long": provider("http://192.168.5.4:8085/v1", "openai-models-list"),
		});
		const registry = newRegistry(
			routes({
				[`${VLLM}/models`]: { data: [{ id: "flash", max_model_len: 262_144 }] },
				"http://192.168.5.4:8085/v1/models": { data: [{ id: "long", context_length: "1048576" }] },
			}),
		);
		await registry.refreshProvider("vllm-fast");
		await registry.refreshProvider("vllm-long");

		expect(registry.find("vllm-fast", "flash")).toMatchObject({ contextWindow: 262_144, maxTokens: 32_768 });
		expect(registry.find("vllm-long", "long")).toMatchObject({ contextWindow: 1_048_576, maxTokens: 32_768 });
		expect(registry.getProviderDiscoveryState("vllm-fast")?.status).toBe("ok");
		expect(registry.getProviderDiscoveryState("vllm-long")?.status).toBe("ok");
	});

	test.each([true, false])("preserves the proxy offline roster (advertisedReasoning=%s)", advertisedReasoning => {
		const baseUrl = "https://proxy.example/v1";
		writeRawModelsJson({ "cached-proxy": provider(baseUrl, { type: "proxy", advertisedReasoning }) });
		const bundled = getBundledModels("openai")[0];
		cacheModels(`cached-proxy:proxy-v2-${advertisedReasoning ? "" : "advertised-off-"}context-v8`, [
			{ ...bundled, provider: "cached-proxy", baseUrl, id: "offline-only" },
		]);
		expect(newRegistry().find("cached-proxy", "offline-only")?.baseUrl).toBe(baseUrl);
	});

	test("configured litellm fallback refetches rows cached before a flat context_window was read", async () => {
		const baseUrl = `${GW}/v1`;
		writeRawModelsJson({ "litellm-test": provider(baseUrl, "litellm") });
		cacheModels("litellm-test:litellm-rich-v10", [
			localModel("litellm-test", "flat-window", {
				api: "openai-completions",
				baseUrl,
				contextWindow: 128_000,
			}),
		]);
		const registry = newRegistry(
			routes({ [`${baseUrl}/models`]: { data: [{ id: "flat-window", context_window: 1_000_000 }] } }),
		);
		await registry.refreshProvider("litellm-test", "online-if-uncached");

		expect(registry.find("litellm-test", "flat-window")?.contextWindow).toBe(1_000_000);
	});

	test("configured openai-models-list discovery ignores rows cached under the bare provider namespace", async () => {
		writeRawModelsJson({ "vllm-fast": provider(VLLM, "openai-models-list") });
		cacheModels("vllm-fast", [localModel("vllm-fast", "Stale", { api: "openai-completions", baseUrl: VLLM })]);
		const fetch = routes({ [`${VLLM}/models`]: { data: [{ id: "Fresh", max_model_len: 262_144 }] } });
		const registry = newRegistry(fetch);
		await registry.refreshProvider("vllm-fast", "online-if-uncached");

		expect(fetch.calls.map(call => call.url)).toEqual([`${VLLM}/models`]);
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
			writeRawModelsJson({ gw: provider("https://gw.example/v1", type) });
			// A pre-fix build ignored the object and cached the row without its ladder.
			cacheModels(retiredCacheProviderId, [
				localModel("gw", "acme-object", { api: "openai-completions", baseUrl: "https://gw.example/v1" }),
			]);
			const fetch = routes({
				"https://gw.example/v1/models": {
					data: [
						{
							id: "acme-object",
							reasoning: { supported_efforts: ["none", "low", "high"], default_effort: "high" },
						},
					],
				},
			});
			const registry = newRegistry(fetch);
			await registry.refreshDiscoverableProviders(["gw"], "online-if-uncached");

			expect(fetch.to("https://gw.example/v1/models")).toHaveLength(1);
			expect(registry.find("gw", "acme-object")?.thinking).toMatchObject({
				mode: "effort",
				efforts: [Effort.Low, Effort.High],
				defaultLevel: Effort.High,
			});
		},
	);

	test("uses default vllm baseUrl override for built-in discovery", async () => {
		writeRawModelsJson({ vllm: { baseUrl: VLLM, auth: "none" } });
		await authStorage.credentials.set("vllm", { type: "api_key", key: "vllm-local" });
		const fetch = routes({ [`${VLLM}/models`]: { data: [{ id: "DeepSeek-V4-Flash", max_model_len: 262_144 }] } });
		const registry = newRegistry(fetch);
		await registry.refreshProvider("vllm");

		expect(auth(fetch.calls)).toEqual([null]);
		expect(fetch.calls[0]?.init?.signal).toBeInstanceOf(AbortSignal);
		expect(registry.find("vllm", "DeepSeek-V4-Flash")).toMatchObject({
			provider: "vllm",
			baseUrl: VLLM,
			contextWindow: 262_144,
		});
	});

	test("probes built-in vllm only when it is explicitly configured, auth none alone included", async () => {
		const defaultUrl = "http://127.0.0.1:8000/v1/models";
		writeRawModelsJson({});
		const fetch = routes({ [defaultUrl]: { data: [{ id: "DefaultVllm", max_model_len: 262_144 }] } });
		await newRegistry(fetch).refresh();
		expect(fetch.to(defaultUrl)).toEqual([]);

		writeRawModelsJson({ vllm: { auth: "none" } });
		const registry = newRegistry(fetch);
		await registry.refreshProvider("vllm");
		expect(registry.find("vllm", "DefaultVllm")?.contextWindow).toBe(262_144);
	});

	test("caches built-in vllm discovery per configured baseUrl", async () => {
		writeRawModelsJson({ vllm: { baseUrl: VLLM, auth: "none" } });
		const fetch = routes({
			[`${VLLM}/models`]: { data: [{ id: "Old", max_model_len: 262_144 }] },
			"http://192.168.5.4:8085/v1/models": { data: [{ id: "New", max_model_len: 524_288 }] },
		});
		await newRegistry(fetch).refreshProvider("vllm");
		// The cache row is keyed by the configured baseUrl, so a new registry serves it offline.
		expect(newRegistry(offline).find("vllm", "Old")?.contextWindow).toBe(262_144);

		writeRawModelsJson({ vllm: { baseUrl: "http://192.168.5.4:8085/v1", auth: "none" } });
		const moved = newRegistry(fetch);
		await moved.refresh();

		expect(moved.find("vllm", "New")?.contextWindow).toBe(524_288);
		expect(fetch.to("http://192.168.5.").map(call => call.url)).toEqual([
			`${VLLM}/models`,
			"http://192.168.5.4:8085/v1/models",
		]);
	});

	test("openai-models-list resolves context and output limits from row fields and bundled references (#13062, #15811)", async () => {
		const nestedOutput = (max_output_tokens: unknown) => ({ max_tokens: 65_536, limits: { max_output_tokens } });
		const flatOutput = (max_tokens: unknown) => ({ max_tokens, limits: { max_output_tokens: 32_768 } });
		// [row, expected maxTokens, expected contextWindow]
		const cases: [Json, number, number?][] = [
			[{ id: "context-length", context_length: 16385 }, 16385, 16385],
			[{ id: "no-limits" }, 32_768, 128_000],
			// The bundled reference advertises 65,536 output tokens; the row's cap wins.
			[
				{
					id: "gemini-4-argon",
					context_length: 1_048_576,
					top_provider: { context_length: 1_048_576, max_completion_tokens: 32_768 },
				},
				32_768,
			],
			[
				{
					id: "limits-win",
					limits: { max_output_tokens: 16_000 },
					top_provider: { max_completion_tokens: 32_768 },
				},
				16_000,
			],
			// Nested input + output limits sum to the window.
			[{ id: "gpt-6.1-sol", limits: { max_input_tokens: 922_000, max_output_tokens: 128_000 } }, 128_000, 1_050_000],
			[
				{
					id: "context-priority",
					context_length: 100_000,
					limits: { max_input_tokens: 922_000, max_output_tokens: 128_000 },
				},
				100_000,
				100_000,
			],
			[
				{ id: "malformed-limits", limits: { max_input_tokens: "invalid", max_output_tokens: "invalid" } },
				32_768,
				128_000,
			],
			[{ id: "incomplete-limits", limits: { max_input_tokens: 922_000 } }, 32_768, 128_000],
			[
				{
					id: "overflowing-limits",
					limits: { max_input_tokens: Number.MAX_SAFE_INTEGER, max_output_tokens: 32_768 },
				},
				32_768,
				128_000,
			],
			[
				{ id: "output-with-invalid-input", limits: { max_input_tokens: "invalid", max_output_tokens: 64_000 } },
				64_000,
				128_000,
			],
			[{ id: "gpt-6-sol" }, 128_000, 1_050_000],
			// A `/v1/models` row is a catalog entry, so a flat `max_tokens` is a cap (unlike llama.cpp's per-request default).
			[{ id: "flat-max-tokens", max_tokens: 65_536 }, 65_536],
			[{ id: "flat-max-tokens-and-context", context_length: 1_048_576, max_tokens: 65_536 }, 65_536, 1_048_576],
			[{ id: "flat-over-context", context_length: 8_192, max_tokens: 65_536 }, 8_192],
			// Gateways such as OpenGateway publish a flat `context_window` that the row otherwise omits.
			[{ id: "flat-window", context_window: 1_000_000, max_output_tokens: 65_536 }, 65_536, 1_000_000],
			[
				{
					id: "flat-window-outranks-sum",
					context_window: 1_000_000,
					limits: { max_input_tokens: 922_000, max_output_tokens: 128_000 },
				},
				128_000,
				1_000_000,
			],
			[{ id: "length-outranks-flat-window", context_length: 100_000, context_window: 1_000_000 }, 32_768, 100_000],
			[
				{ id: "metadata-outranks-flat-window", metadata: { context_window: 200_000 }, context_window: 1_000_000 },
				32_768,
				200_000,
			],
			[{ id: "malformed-flat-window", context_window: "1M" }, 32_768, 128_000],
			[
				{
					id: "fraction-flat-window",
					context_window: 0.5,
					limits: { max_input_tokens: 100_000, max_output_tokens: 32_768 },
				},
				32_768,
				132_768,
			],
			[
				{
					id: "nested-outranks-flat",
					max_tokens: 65_536,
					limits: { max_input_tokens: 131_072, max_output_tokens: 32_768 },
				},
				32_768,
			],
			// Each field is validated on its own; an unusable one never suppresses or outranks a usable one.
			[{ id: "fraction-nested", ...nestedOutput(1.5) }, 65_536],
			[{ id: "unsafe-integer-nested", ...nestedOutput(1e30) }, 65_536],
			[{ id: "zero-nested", ...nestedOutput(0) }, 65_536],
			[{ id: "negative-nested", ...nestedOutput(-1) }, 65_536],
			[{ id: "text-nested", ...nestedOutput("not-a-number") }, 65_536],
			[{ id: "null-nested", ...nestedOutput(null) }, 65_536],
			[{ id: "array-nested", ...nestedOutput([65_536]) }, 65_536],
			[{ id: "invalid-flat", ...flatOutput("not-a-number") }, 32_768],
			[{ id: "fraction-flat", ...flatOutput(1.5) }, 32_768],
			[{ id: "zero-flat", ...flatOutput(0) }, 32_768],
			[{ id: "absent-flat", limits: { max_output_tokens: 32_768 } }, 32_768],
			[{ id: "neither-usable", max_tokens: 1.5, limits: { max_output_tokens: 2.5 } }, 32_768],
			// Flat output caps outrank a bundled reference whose output reaches the whole window.
			[
				{
					id: "auto/deepseek-v4-flash",
					context_length: 1_000_000,
					max_input_tokens: 1_048_576,
					max_output_tokens: 384_000,
				},
				384_000,
			],
			[{ id: "completion-cap", context_length: 200_000, max_completion_tokens: 8_192 }, 8_192],
			[
				{
					id: "nested-wins",
					context_length: 200_000,
					limits: { max_output_tokens: 16_000 },
					max_output_tokens: 64_000,
				},
				16_000,
			],
			[
				{ id: "malformed-flat", context_length: 200_000, max_output_tokens: 1.5, max_completion_tokens: 12_000 },
				12_000,
			],
		];
		const registry = await discoverGateway(
			"openai-models-list",
			cases.map(([row]) => row),
		);

		for (const [row, maxTokens, contextWindow] of cases) {
			const expected = contextWindow === undefined ? { maxTokens } : { maxTokens, contextWindow };
			expect(registry.find("gw", String(row.id))).toMatchObject({ id: row.id, ...expected });
		}
	});

	test("proxy discovery derives the context window from nested token limits before clamping the output cap", async () => {
		const endpoints = { supported_endpoint_types: ["openai"] };
		const models = await discoverRows(
			[
				{ id: "nested-limits", ...endpoints, limits: { max_input_tokens: 200_000, max_output_tokens: 200_000 } },
				{ id: "incomplete-nested-limits", ...endpoints, limits: { max_input_tokens: 200_000 } },
				// OpenGateway-shaped proxy rows publish the window as a flat `context_window`.
				{ id: "flat-window", ...endpoints, context_window: 1_000_000 },
				{ id: "length-outranks-flat-window", ...endpoints, context_length: 100_000, context_window: 1_000_000 },
			],
			"proxy",
		);

		expect(models.find(model => model.id === "nested-limits")).toMatchObject({
			contextWindow: 400_000,
			maxTokens: 200_000,
		});
		// Half a budget is not a window: the guarded fallback must stay silent.
		expect(models.find(model => model.id === "incomplete-nested-limits")).toMatchObject({
			contextWindow: DISCOVERY_DEFAULT_CONTEXT_WINDOW,
			maxTokens: 32_768,
		});
		expect(models.find(model => model.id === "flat-window")).toMatchObject({
			contextWindow: 1_000_000,
			maxTokens: 32_768,
		});
		expect(models.find(model => model.id === "length-outranks-flat-window")).toMatchObject({
			contextWindow: 100_000,
		});
	});

	test.each(["openai-models-list", "proxy"])(
		"%s discovery keeps anthropic-messages routes at the 8192 default",
		async type => {
			// Anthropic's stream converter sends `max_tokens` as `(model.maxTokens / 3) | 0`, so the 32K discovery
			// default would request 10,922 output tokens, above the Claude 3.x hard cap.
			const anthropic = { supported_endpoint_types: ["anthropic"] };
			const registry = await discoverGateway(
				type,
				[
					{ id: "claude-3-5-sonnet", ...anthropic },
					// Dual-endpoint advertisements prefer the anthropic route in the proxy branch.
					{ id: "claude-3-5-haiku", supported_endpoint_types: ["anthropic", "openai"] },
				],
				type === "proxy" ? {} : { api: "anthropic-messages" },
			);

			for (const id of ["claude-3-5-sonnet", "claude-3-5-haiku"]) {
				expect(registry.find("gw", id)).toMatchObject({ api: "anthropic-messages", maxTokens: 8192 });
			}
		},
	);

	test("discovery skips a model whose id names two vendors instead of dropping the provider (#18770)", async () => {
		const twoVendors = "amazon/openai.gpt-6.1-sol";
		// Rows that advertise reasoning levels are classified while their spec is prepared.
		const levels = { supported_reasoning_levels: ["low", "high"] };
		const list = await discoverRows([
			{ id: "vertex/gemini-4-carbon@eu", ...levels },
			{ id: twoVendors, ...levels },
			{ id: "mistral/mistral-large-latest" },
		]);
		expect(list.map(model => model.id)).toEqual(["vertex/gemini-4-carbon@eu", "mistral/mistral-large-latest"]);

		const endpoints = { supported_endpoint_types: ["openai"] };
		const proxy = await discoverRows(
			[
				{ id: twoVendors, ...endpoints },
				{ id: "mistral/mistral-large-latest", ...endpoints },
			],
			"proxy",
		);
		expect(proxy.map(model => model.id)).toEqual(["mistral/mistral-large-latest"]);

		const litellm = await discoverLiteLLMModels(
			{ provider: "litellm-test", baseUrl: GW, api: "openai-completions", discovery: { type: "litellm" } },
			noKeyCtx(
				routes({
					[`${GW}/model_group/info`]: {
						data: [
							{ model_group: twoVendors, providers: ["bedrock"] },
							{ model_group: "gpt-big", providers: ["openai"] },
						],
					},
				}),
			),
		);
		expect(litellm.map(model => model.id)).toEqual(["gpt-big"]);
	});

	test("openai-models-list discovery enriches thin /v1/models payloads from the bundled reference catalog", async () => {
		// Thin gateway rows carry no window; a bundled id still gets its intrinsic metadata.
		const registry = await discoverGateway("openai-models-list", [
			{ id: "gpt-5", object: "model", owned_by: "gateway" },
			{ id: "unknown-proxy-model", object: "model", owned_by: "gateway" },
		]);
		expect(registry.find("gw", "gpt-5")).toMatchObject({
			name: "GPT-5",
			contextWindow: 400_000,
			maxTokens: 128_000,
			reasoning: true,
			thinking: { mode: "effort" },
			input: ["text", "image"],
			compat: { supportsReasoningEffort: true, omitReasoningEffort: false },
			// Proxy pricing is untrusted even when the identity resolves.
			cost: ZERO_COST,
		});
		// Unknown model ids stay on the default fallback path.
		const unknown = registry.find("gw", "unknown-proxy-model");
		expect(unknown).toMatchObject({
			contextWindow: 128000,
			reasoning: true,
			thinking: { unverified: true, efforts: STANDARD_EFFORTS },
		});
		expect(unknown?.compatConfig).not.toMatchObject({ supportsReasoningEffort: false });
	});

	/** Discover `vendor/host-pinned-model` as provider "custom" against one bundled reference row. */
	async function discoverWithReference(
		type: "openai-models-list" | "proxy" | "litellm",
		referenceProvider: string,
		compat: OpenAICompat,
		input: Model["input"] = ["text"],
	): Promise<Model> {
		const reference = buildModel({
			id: "host-pinned-model",
			name: "Host Pinned Model",
			provider: referenceProvider,
			api: "openai-completions",
			baseUrl: "https://pinned-host.example/v1",
			reasoning: true,
			input,
			cost: ZERO_COST,
			contextWindow: 128_000,
			maxTokens: 16_384,
			compat,
		});
		vi.spyOn(bundledReferences, "getBundledModelReferenceIndex").mockReturnValue(
			buildModelReferenceIndex([reference]),
		);
		// A LiteLLM row whose rich metadata answers without `supported_openai_params`.
		const [model] =
			type === "litellm"
				? await discoverLiteLLMModels(
						{ provider: "custom", baseUrl: GW, api: "openai-completions", discovery: { type } },
						noKeyCtx(
							routes({ [`${GW}/model_group/info`]: { data: [{ model_group: "vendor/host-pinned-model" }] } }),
						),
					)
				: await discoverRows([{ id: "vendor/host-pinned-model" }], type);
		expect(model?.reasoning).toBe(true);
		return model!;
	}

	// The reference row's `supportsReasoningEffort: false` is its host's contract,
	// not the model's: a "custom" reference is the discovering host and binds it,
	// while a gateway serving another host's model keeps its own default.
	test.each([
		["openai-models-list", "pinned-host", "high"],
		["proxy", "pinned-host", "high"],
		["litellm", "pinned-host", "high"],
		["openai-models-list", "custom", undefined],
		["proxy", "custom", undefined],
		["litellm", "custom", undefined],
	] as const)(
		"%s discovery from a %s reference that omits reasoning_effort sends %p",
		async (type, referenceProvider, expected) => {
			const model = await discoverWithReference(type, referenceProvider, { supportsReasoningEffort: false });
			expect(await sentReasoningEffort(model, { reasoning: Effort.High })).toBe(expected);
		},
	);

	// Forwarding audio and video is the host's contract too; text and images describe the model.
	test.each([
		["openai-models-list", "pinned-host", ["text", "image"]],
		["proxy", "pinned-host", ["text", "image"]],
		["litellm", "pinned-host", ["text", "image"]],
		["openai-models-list", "custom", ["text", "image", "audio", "video"]],
		["proxy", "custom", ["text", "image", "audio", "video"]],
		["litellm", "custom", ["text", "image", "audio", "video"]],
	] as const)("%s discovery from a %s reference takes %p input", async (type, referenceProvider, expected) => {
		const model = await discoverWithReference(type, referenceProvider, {}, ["text", "image", "audio", "video"]);
		expect(model.input).toEqual([...expected]);
	});

	// A reference's `reasoningEffortMap` rewrites tiers on its own host's wire only.
	test.each([
		["pinned-host", "high"],
		["custom", "max"],
	] as const)(
		"openai-models-list discovery from a %s reference with a reasoning-effort map sends %p",
		async (referenceProvider, expected) => {
			const model = await discoverWithReference("openai-models-list", referenceProvider, {
				reasoningEffortMap: { [Effort.High]: "max" },
			});
			expect(await sentReasoningEffort(model, { reasoning: Effort.High })).toBe(expected);
		},
	);

	test.each(["openai-models-list", "proxy", "lm-studio"] as const)(
		"%s discovery distinguishes missing reasoning evidence from advertised true and false",
		async type => {
			const models = await discoverRows(
				[
					{ id: "unlisted-silent" },
					{ id: "unlisted-native", reasoning: true },
					{ id: "unlisted-plain", reasoning: false },
				],
				type,
			);
			const find = (id: string) => models.find(model => model.id === id);
			expect(find("unlisted-silent")).toMatchObject({
				reasoning: true,
				thinking: { unverified: true, efforts: STANDARD_EFFORTS },
			});
			expect(find("unlisted-native")?.reasoning).toBe(true);
			expect(find("unlisted-native")?.thinking?.unverified).not.toBe(true);
			expectFields(find("unlisted-plain"), { reasoning: false, thinking: undefined });
		},
	);

	test("openai-models-list discovery keeps MiMo's effort remap on a custom gateway", async () => {
		// The remap is MiMo lineage, not a borrowed host contract: without it a gateway sends `minimal`/`xhigh`,
		// which MiMo does not serve, whenever probing is off.
		// Venice's vendor-prefixed spelling is MiMo too.
		const rows = await discoverRows([{ id: "XiaomiMiMo/MiMo-V2.5" }, { id: "xiaomi-mimo-v2-6-flash" }]);
		expect(rows).toHaveLength(2);
		for (const mimo of rows) {
			expect(mimo?.compat).toMatchObject({ reasoningEffortMap: { minimal: "low", xhigh: "high" } });
		}
	});

	test("openai-models-list discovery marks advertised reasoning ladders reasoning-capable (codex-lb metadata shape)", async () => {
		// codex-lb nests `supported_reasoning_levels`, `default_reasoning_level`, identity and window under `metadata`;
		// `acme-think-1` has no bundled reference, so only the advertised levels make it reasoning-capable.
		const levels = ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"].map(effort => ({ effort }));
		const registry = await discoverGateway("openai-models-list", [
			{
				id: "acme-think-1",
				object: "model",
				owned_by: "codex-lb",
				metadata: {
					display_name: "Acme Think 1",
					context_window: 272000,
					input_modalities: ["text", "image"],
					supported_reasoning_levels: levels,
					default_reasoning_level: "medium",
				},
			},
		]);
		const advertised = registry.find("gw", "acme-think-1");

		expect(advertised).toMatchObject({
			name: "Acme Think 1",
			contextWindow: 272_000,
			input: ["text", "image"],
			reasoning: true,
			thinking: {
				mode: "effort",
				efforts: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
				defaultLevel: Effort.Medium,
			},
			compat: { supportsReasoningEffort: true },
		});
		expect(await sentReasoningEffort(advertised!, { reasoning: Effort.High })).toBe("high");
	});

	test.each(["openai-models-list", "proxy"] as const)(
		"%s discovery sends both minimal and max when a custom route advertises them",
		async type => {
			const levels = ["max", "low", "none", "minimal", "high"];
			const [flat, nested] = await discoverRows(
				[
					{ id: "acme-flat", supported_reasoning_levels: levels, default_reasoning_level: "minimal" },
					{ id: "acme-nested", reasoning: { supported_efforts: levels, default_effort: "minimal" } },
				],
				type,
			);

			for (const model of [flat, nested]) {
				expect(model.thinking).toMatchObject({
					efforts: [Effort.Minimal, Effort.Low, Effort.High, Effort.Max],
					defaultLevel: Effort.Minimal,
				});
				expect(await sentReasoningEffort(model, { reasoning: Effort.Minimal }, true)).toBe("minimal");
				expect(await sentReasoningEffort(model, { reasoning: Effort.Max }, true)).toBe("max");
				expect(await sentReasoningEffort(model, { disableReasoning: true })).toBe("none");
			}
		},
	);

	test("discovery respects model-specific minimal support across GPT generations", async () => {
		const [classic, ...restricted] = await discoverRows(
			["gpt-5.1", "gpt-5.2", "gpt-5.4", "gpt-5.6", "openai/gpt-6.1-sol"].map(id => ({
				id,
				supported_reasoning_levels: ["minimal", "low", "high"],
				default_reasoning_level: "minimal",
				reasoning_effort_map: { medium: "minimal" },
			})),
		);
		expect(classic.thinking?.defaultLevel).toBe(Effort.Minimal);
		expect(await sentReasoningEffort(classic, { reasoning: Effort.Minimal }, true)).toBe("minimal");
		expect(restricted).toHaveLength(4);
		for (const model of restricted) {
			expect(model.thinking?.efforts).toEqual([Effort.Low, Effort.High]);
			expect(model.thinking?.defaultLevel).not.toBe(Effort.Minimal);
			expect(model.thinking?.effortMap?.medium).toBeUndefined();
			expect(await sentReasoningEffort(model, { reasoning: Effort.Minimal }, true)).toBe("low");
		}
	});

	test("discovery only maps requests to efforts advertised by the route", async () => {
		const [model] = await discoverRows([
			{
				id: "acme-limited",
				supported_reasoning_levels: ["low", "high"],
				reasoning_effort_map: { medium: "max", xhigh: "high" },
			},
		]);
		expect(model.thinking?.effortMap).toEqual({ xhigh: "high" });
		expect(await sentReasoningEffort(model, { reasoning: Effort.Medium }, true)).not.toBe("max");
	});

	test("openai-models-list discovery reads advertised reasoning ladders from the reasoning object shape", async () => {
		// OpenRouter-style rows carry the ladder as `reasoning: { supported_efforts, default_effort }`.
		const ladder = { supported_efforts: ["low", "high"] };
		const models = await discoverRows([
			{
				id: "acme-object",
				reasoning: { supported_efforts: ["max", "none", "low", "high"], default_effort: "high" },
			},
			{
				id: "acme-object-nested",
				metadata: {
					reasoning: { supported_efforts: [{ effort: "low" }, { effort: "medium" }], default_effort: "medium" },
				},
			},
			{
				id: "acme-flat-and-object",
				supported_reasoning_levels: ["low", "high"],
				reasoning: { supported_efforts: ["medium", "high"], default_effort: "high" },
			},
			{ id: "acme-object-mandatory", reasoning: { ...ladder, mandatory: true } },
			{ id: "acme-object-mandatory-vetoed", reasoning_required: false, reasoning: { ...ladder, mandatory: true } },
			{ id: "acme-object-thinking", reasoning: { ...ladder, mandatory: false } },
		]);
		const find = (id: string) => models.find(model => model.id === id);
		const object = find("acme-object");

		// `none` is the wire off-switch, not an effort tier.
		expect(object).toMatchObject({
			reasoning: true,
			thinking: { mode: "effort", efforts: [Effort.Low, Effort.High, Effort.Max], defaultLevel: Effort.High },
			compat: { supportsReasoningEffort: true },
		});
		expect(find("acme-object-nested")?.thinking).toMatchObject({
			mode: "effort",
			efforts: [Effort.Low, Effort.Medium],
			defaultLevel: Effort.Medium,
		});
		// A row sending both shapes keeps the flat ladder and never borrows the object's `default_effort`.
		expect(find("acme-flat-and-object")?.thinking).toMatchObject({
			efforts: [Effort.Low, Effort.High],
			defaultLevel: Effort.Low,
		});
		// `mandatory: true` locks reasoning on unless a flat `reasoning_required` says otherwise,
		// and `mandatory: false` leaves the identity lock of a `-thinking` id alone.
		expect(find("acme-object-mandatory")?.thinking?.requiresEffort).toBe(true);
		expect(find("acme-object-mandatory-vetoed")?.thinking?.requiresEffort).toBe(false);
		expect(find("acme-object-thinking")?.thinking?.requiresEffort).toBe(true);
		// A thinking-off request sends the `none` the object listed instead of the lowest tier.
		expect(await sentReasoningEffort(object!, { disableReasoning: true })).toBe("none");
	});

	test("openai-models-list discovery locks reasoning on for a mandatory reasoning object without a ladder", async () => {
		// Like the OpenRouter catalog mapper, `reasoning: { mandatory: true }` keeps the ladder the row would otherwise get.
		const [silent] = await discoverRows([{ id: "gpt-5" }]);
		const [lockedSilent] = await discoverRows([{ id: "gemini-3-pro" }]);
		const models = await discoverRows([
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
		expect(mandatory).toMatchObject({
			reasoning: true,
			thinking: { efforts: native?.thinking?.efforts, requiresEffort: true },
		});
		expect(mandatory?.thinking?.unverified).not.toBe(true);
		// A flat `reasoning_required: false` outranks `mandatory` and the catalog lock `gemini-3-pro` keeps when silent.
		expect(lockedSilent?.thinking?.requiresEffort).toBe(true);
		expect(find("gemini-3-pro")?.thinking?.requiresEffort).toBe(false);
		expect(find("acme-mandatory-vetoed")?.thinking?.requiresEffort).toBe(false);
	});

	test("openai-models-list discovery carries advertised effort aliases and mandatory reasoning", async () => {
		// `example-route` names where unserved requests land (unknown names are dropped) and that reasoning
		// cannot be turned off; `acme-*-thinking` ids are locked by identity unless `reasoning_required: false`.
		const levels = { supported_reasoning_levels: ["low", "high"] };
		const registry = await discoverGateway("openai-models-list", [
			{
				id: "example-route",
				supported_reasoning_levels: ["low", "high", "max"],
				default_reasoning_level: "high",
				reasoning_effort_map: {
					minimal: "high",
					medium: "high",
					xhigh: "max",
					turbo: "low",
					ultra: "max",
					persistent: "max",
				},
				reasoning_required: true,
			},
			{ id: "example-optional-route", ...levels, reasoning_required: false },
			{ id: "acme-locked-thinking", ...levels },
			{ id: "acme-unlocked-thinking", ...levels, reasoning_required: false },
		]);
		const model = registry.find("gw", "example-route");
		const optional = registry.find("gw", "example-optional-route");

		expect(model?.thinking).toEqual({
			mode: "effort",
			efforts: [Effort.Low, Effort.High, Effort.Max],
			defaultLevel: Effort.High,
			effortMap: { minimal: "high", medium: "high", xhigh: "max" },
			requiresEffort: true,
			// The listing advertises the ladder, not which request fields the untyped gateway honors.
			dialectUnverified: true,
		});
		expect(optional?.thinking).toEqual({
			mode: "effort",
			efforts: [Effort.Low, Effort.High],
			defaultLevel: Effort.Low,
			requiresEffort: false,
			dialectUnverified: true,
		});
		expect(registry.find("gw", "acme-locked-thinking")?.thinking?.requiresEffort).toBe(true);
		expect(registry.find("gw", "acme-unlocked-thinking")?.thinking?.requiresEffort).toBe(false);
		expect(await sentReasoningEffort(model!, { reasoning: Effort.Minimal }, true)).toBe("high");
		expect(await sentReasoningEffort(model!, { reasoning: Effort.Medium }, true)).toBe("high");
		// With no effort requested, the mandatory route still sends its lowest tier.
		expect(await sentReasoningEffort(model!, {}, true)).toBe("low");
		expect(await sentReasoningEffort(optional!, {}, true)).toBeUndefined();
	});

	test("openai-models-list discovery reads relay rows' advertised service tiers", async () => {
		// Relays republish Codex tiers as bare ids, or (codex-lb) as `{ id }` objects nested under `metadata`.
		const registry = await discoverGateway("openai-models-list", [
			{ id: "gpt-6.1-sol", service_tiers: ["priority", "ultrafast"] },
			{ id: "gpt-6-sol", service_tiers: ["priority"] },
			{ id: "gpt-6-astra", metadata: { service_tiers: [{ id: "ultrafast", name: "Ultrafast" }] } },
		]);
		expect(registry.find("gw", "gpt-6.1-sol")?.serviceTiers).toEqual(["priority", "ultrafast"]);
		expect(registry.find("gw", "gpt-6-sol")?.serviceTiers).toEqual(["priority"]);
		expect(registry.find("gw", "gpt-6-astra")?.serviceTiers).toEqual(["ultrafast"]);
	});

	test("openai-models-list discovery reads server-advertised input modalities for ids absent from the catalog", async () => {
		const vision: Model["input"] = ["text", "image"];
		const registry = await discoverGateway("openai-models-list", [
			{ id: "high", input: vision },
			{ id: "leftover", architecture: { input_modalities: vision } },
			{ id: "synthetic-tier", input_modalities: vision },
			{ id: "low", input: ["text"] },
			{ id: "medium" },
		]);
		// Direct `input`, top-level and OpenRouter-style `architecture.input_modalities` all surface vision;
		// explicit text-only and silent rows stay text-only.
		const inputs = Object.fromEntries(
			["high", "leftover", "synthetic-tier", "low", "medium"].map(id => [id, registry.find("gw", id)?.input]),
		);
		expect(inputs).toEqual({
			high: vision,
			leftover: vision,
			"synthetic-tier": vision,
			low: ["text"],
			medium: ["text"],
		});
	});

	function rosterFor(registry: ModelRegistry, kind: ModelKind) {
		return registry
			.getAll(kind)
			.filter(model => model.provider === "gw")
			.map(model => model.id)
			.sort();
	}

	test("openai-models-list discovery routes explicit non-chat output modalities to their runner kind", async () => {
		const registry = await discoverGateway("openai-models-list", [
			{
				id: "openrouter/openai/text-embedding-3-small",
				architecture: { input_modalities: ["text"], output_modalities: ["embeddings"] },
				context_length: 8192,
			},
			{ id: "bare-embedder", output_modalities: ["embedding"] },
			{ id: "image-generator", output: ["image"] },
			{ id: "vision-chat", architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] } },
			{ id: "multimodal-chat", architecture: { output_modalities: ["text", "image"] } },
			{ id: "speech-or-music", architecture: { output_modalities: ["audio"] } },
		]);

		// Embedding rows answer through `{baseUrl}/embeddings`, never the chat API.
		expect(registry.find("gw", "openrouter/openai/text-embedding-3-small")).toMatchObject({
			kind: "embedding",
			api: "openai-embeddings",
			baseUrl: `${GW}/v1`,
			contextWindow: 8192,
			maxTokens: null,
			supportsTools: false,
		});
		expect(registry.find("gw", "bare-embedder")?.kind).toBe("embedding");
		expect(registry.find("gw", "image-generator")).toMatchObject({ kind: "image", api: "openai-images" });
		// Text output (multimodal included) stays on chat; an audio-only row carries too little to pick a runner.
		for (const id of ["vision-chat", "multimodal-chat", "speech-or-music"]) {
			expectFields(registry.find("gw", id), { kind: undefined, api: "openai-completions" });
		}
		expect(rosterFor(registry, "chat")).toEqual(["multimodal-chat", "speech-or-music", "vision-chat"]);
		expect(rosterFor(registry, "embedding")).toEqual(["bare-embedder", "openrouter/openai/text-embedding-3-small"]);
		expect(rosterFor(registry, "image")).toEqual(["image-generator"]);
	});

	test("openai-models-list routes gateway speech and transcription rows by their declared modalities", async () => {
		const textToAudio = { input_modalities: ["text"], output_modalities: ["audio"], modality: "text->audio" };
		const registry = await discoverGateway("openai-models-list", [
			// Poe serves both a TTS voice and a music generator declaring `text->audio` on chat completions.
			{ id: "orpheus-tts", architecture: textToAudio },
			{ id: "lyria", architecture: textToAudio },
			{ id: "vendor/audio-reader", architecture: { input_modalities: ["audio"], output_modalities: ["text"] } },
			// OpenRouter's TTS and STT rows.
			{
				id: "speechify/simba-3.5",
				architecture: { modality: "text->speech", input_modalities: ["text"], output_modalities: ["speech"] },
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
			{ id: "vendor/chat", architecture: { modality: "text+image->text", output_modalities: ["text"] } },
			{
				id: "vendor/voice-chat",
				architecture: { input_modalities: ["text", "audio"], output_modalities: ["text", "audio"] },
			},
		]);

		// Audio output, or text from audio input, names no endpoint: chat API.
		for (const id of ["orpheus-tts", "lyria", "vendor/audio-reader"]) {
			expectFields(registry.find("gw", id), { kind: undefined, api: "openai-completions" });
		}
		const runner = { baseUrl: `${GW}/v1`, supportsTools: false };
		expect(registry.find("gw", "speechify/simba-3.5")).toMatchObject({
			kind: "tts",
			api: "openai-speech",
			...runner,
		});
		expect(registry.find("gw", "x-ai/grok-stt-2.0")).toMatchObject({
			kind: "stt",
			api: "openai-transcriptions",
			...runner,
		});
		expect(rosterFor(registry, "chat")).toEqual([
			"lyria",
			"orpheus-tts",
			"vendor/audio-reader",
			"vendor/chat",
			"vendor/flash-tts",
			"vendor/voice-chat",
		]);
		expect(rosterFor(registry, "tts")).toEqual(["openrouter/vendor/tts-lite", "speechify/simba-3.5"]);
		expect(rosterFor(registry, "stt")).toEqual(["x-ai/grok-stt-2.0"]);
	});

	test("openai-models-list with injectV1: false lists {baseUrl}/models verbatim and drops the query from the chat base", async () => {
		// Gateways like opper.ai root their OpenAI surface at a versioned path, where a forced `/v1/models` lists
		// different models; chat appends `/chat/completions` to the base, so a query string would corrupt it.
		writeRawModelsJson({
			opper: provider("https://api.opper.ai/v3/compat?token=gateway", {
				type: "openai-models-list",
				injectV1: false,
			}),
		});
		const registry = newRegistry(
			routes({ "https://api.opper.ai/v3/compat/models": { data: [{ id: "opper-full-a" }] } }),
		);
		await registry.refresh();
		expect(registry.find("opper", "opper-full-a")?.baseUrl).toBe("https://api.opper.ai/v3/compat");
	});

	test.each(["gemini-3.7-flash", "gemini-3.8-flash"])(
		"native Gemini discovery keeps %s on supported thinking levels for a custom gateway",
		async id => {
			const config: DiscoveryProviderConfig = {
				provider: "gemini-gateway",
				api: "google-generative-ai",
				baseUrl: CUSTOM,
				discovery: { type: "openai-models-list" },
			};
			const [model] = await discoverOpenAIModelsList(
				config,
				noKeyCtx(
					routes({
						[`${CUSTOM}/models`]: {
							models: [{ name: `models/${id}`, supportedGenerationMethods: ["generateContent"] }],
						},
					}),
				),
			);
			if (!model) throw new Error("Missing discovered Gemini model");
			expect(model.thinking?.efforts).toEqual([Effort.Low, Effort.Medium, Effort.High]);
			let payload: { generationConfig?: { thinkingConfig?: { thinkingLevel?: string } } } | undefined;
			const fetch: FetchImpl = async (_url, init) => {
				payload = JSON.parse(String(init?.body));
				const chunk = { candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] };
				return new Response(`data: ${JSON.stringify(chunk)}\n\n`, {
					headers: { "content-type": "text/event-stream" },
				});
			};
			const context = { messages: [{ role: "user" as const, content: "Hi", timestamp: 1 }] };
			expect(() => streamSimple(model, context, { apiKey: "test", fetch, reasoning: Effort.Minimal })).toThrow(
				/Thinking effort minimal is not supported/,
			);
			expect(payload).toBeUndefined();
			await streamSimple(model, context, { apiKey: "test", fetch, disableReasoning: true }).result();
			expect(payload?.generationConfig?.thinkingConfig?.thinkingLevel).toBe("LOW");
		},
	);

	test.each(["gemma-4-31b-it", "gemma-4-26b-a4b-it"])(
		"native Gemini discovery sends %s thinking levels through a custom gateway",
		async id => {
			const config: DiscoveryProviderConfig = {
				provider: "gemini-gateway",
				api: "google-generative-ai",
				baseUrl: CUSTOM,
				discovery: { type: "openai-models-list" },
			};
			const [model] = await discoverOpenAIModelsList(
				config,
				noKeyCtx(
					routes({
						[`${CUSTOM}/models`]: {
							models: [{ name: `models/${id}`, supportedGenerationMethods: ["generateContent"] }],
						},
					}),
				),
			);
			if (!model) throw new Error("Missing discovered Gemma model");
			const context = { messages: [{ role: "user" as const, content: "Hi", timestamp: 1 }] };
			for (const [options, expected] of [
				[{ reasoning: Effort.High }, { includeThoughts: true, thinkingLevel: "HIGH" }],
				[{ disableReasoning: true }, { includeThoughts: false, thinkingLevel: "MINIMAL" }],
			] as const) {
				let payload: { generationConfig?: { thinkingConfig?: unknown } } | undefined;
				const fetch: FetchImpl = async (_url, init) => {
					payload = JSON.parse(String(init?.body));
					const chunk = { candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] };
					return new Response(`data: ${JSON.stringify(chunk)}\n\n`, {
						headers: { "content-type": "text/event-stream" },
					});
				};
				await streamSimple(model, context, { apiKey: "test", fetch, ...options }).result();
				expect(payload?.generationConfig?.thinkingConfig).toEqual(expected);
			}
		},
	);

	test("native Gemini discovery sends Gemini 2.5 thinking budgets through a custom gateway", async () => {
		const ids = ["gemini-2.5-pro", "gemini-2.5-flash", "gemini-2.5-flash-lite"];
		const models = await discoverOpenAIModelsList(
			{
				provider: "gemini-gateway",
				api: "google-generative-ai",
				baseUrl: CUSTOM,
				discovery: { type: "openai-models-list" },
			},
			noKeyCtx(
				routes({
					[`${CUSTOM}/models`]: {
						models: ids.map(id => ({ name: `models/${id}`, supportedGenerationMethods: ["generateContent"] })),
					},
				}),
			),
		);
		expect(models.map(model => model.id)).toEqual(ids);
		const context = { messages: [{ role: "user" as const, content: "Hi", timestamp: 1 }] };
		const budgets: unknown[] = [];
		const fetch: FetchImpl = async (_url, init) => {
			const payload: { generationConfig?: { thinkingConfig?: { thinkingBudget?: number } } } = JSON.parse(
				String(init?.body),
			);
			budgets.push(payload.generationConfig?.thinkingConfig?.thinkingBudget);
			const chunk = { candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] };
			return new Response(`data: ${JSON.stringify(chunk)}\n\n`, {
				headers: { "content-type": "text/event-stream" },
			});
		};
		for (const model of models) {
			await streamSimple(model, context, { apiKey: "test", fetch, reasoning: Effort.Low }).result();
		}
		expect(budgets).toEqual([2048, 2048, 2048]);
	});

	test("native Gemini discovery preserves the image model role for bundled image models", async () => {
		const config: DiscoveryProviderConfig = {
			provider: "gemini-gateway",
			api: "google-generative-ai",
			baseUrl: CUSTOM,
			discovery: { type: "openai-models-list" },
		};
		const [flashImage, proImage, chat] = await discoverOpenAIModelsList(
			config,
			noKeyCtx(
				routes({
					[`${CUSTOM}/models`]: {
						models: ["gemini-2.5-flash-image", "gemini-3-pro-image", "gemini-2.5-flash"].map(name => ({
							name: `models/${name}`,
							supportedGenerationMethods: ["generateContent"],
						})),
					},
				}),
			),
		);
		for (const model of [flashImage, proImage]) {
			if (!model) throw new Error("Missing discovered Gemini image model");
			expect(MODEL_ROLES.image.accepts(model)).toBe(true);
			expect(MODEL_ROLES.default.accepts(model)).toBe(false);
		}
		if (!chat) throw new Error("Missing discovered Gemini chat model");
		expect(MODEL_ROLES.default.accepts(chat)).toBe(true);
	});

	test.each([
		["gemini-4-argon", [Effort.Low, Effort.Medium, Effort.High]],
		["gemini-4-argon-cyber-permissive", [Effort.Low, Effort.Medium, Effort.High]],
		["gemini-4-carbon", [Effort.Low, Effort.Medium, Effort.High]],
		["gemini-4-hydrogen", [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh]],
		["gemini-4-neon", [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh]],
	] as const)("native Gemini discovery preserves %s thinking levels through a custom gateway", async (id, efforts) => {
		const config: DiscoveryProviderConfig = {
			provider: "gemini-gateway",
			api: "google-generative-ai",
			baseUrl: CUSTOM,
			discovery: { type: "openai-models-list" },
		};
		const [model] = await discoverOpenAIModelsList(
			config,
			noKeyCtx(
				routes({
					[`${CUSTOM}/models`]: {
						models: [{ name: `models/${id}`, supportedGenerationMethods: ["generateContent"] }],
					},
				}),
			),
		);
		if (!model) throw new Error("Missing discovered Gemini model");
		expect(model.thinking?.efforts).toEqual(efforts);
		let payload: { generationConfig?: { thinkingConfig?: { thinkingLevel?: string } } } | undefined;
		const fetch: FetchImpl = async (_url, init) => {
			payload = JSON.parse(String(init?.body));
			const chunk = { candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] };
			return new Response(`data: ${JSON.stringify(chunk)}\n\n`, {
				headers: { "content-type": "text/event-stream" },
			});
		};
		const context = { messages: [{ role: "user" as const, content: "Hi", timestamp: 1 }] };
		await streamSimple(model, context, { apiKey: "test", fetch, disableReasoning: true }).result();
		expect(payload?.generationConfig?.thinkingConfig?.thinkingLevel).toBe("LOW");
	});

	test.each([
		[
			"native Gemini",
			{
				models: [
					{ name: "models/gemini-4-carbon", supportedGenerationMethods: ["generateContent"], thinking: false },
				],
			},
		],
		["OpenAI-compatible", { data: [{ id: "gemini-4-carbon", reasoning: false }] }],
	])("%s discovery keeps Gemini 4 thinking off when the gateway denies it", async (_shape, roster) => {
		const config: DiscoveryProviderConfig = {
			provider: "gemini-gateway",
			api: "google-generative-ai",
			baseUrl: CUSTOM,
			discovery: { type: "openai-models-list" },
		};
		const fetch = routes({
			[`${CUSTOM}/models`]: roster,
			[`${CUSTOM}/models/gemini-4-carbon:streamGenerateContent*`]: () =>
				new Response('data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}\n\n', {
					headers: { "content-type": "text/event-stream" },
				}),
		});
		const [model] = await discoverOpenAIModelsList(config, noKeyCtx(fetch));
		if (!model) throw new Error("Missing discovered Gemini model");
		const context = { messages: [{ role: "user" as const, content: "Hi", timestamp: 1 }] };
		await streamSimple(model, context, { apiKey: "test", fetch, disableReasoning: true }).result();

		const [request] = fetch.to(`${CUSTOM}/models/gemini-4-carbon:streamGenerateContent`);
		expect(request?.body?.generationConfig).toBeDefined();
		expect(request?.body?.generationConfig).not.toHaveProperty("thinkingConfig");
	});

	test("native Gemini discovery fills missing chat limits and caps output to context", async () => {
		const config: DiscoveryProviderConfig = {
			provider: "gemini-gateway",
			api: "google-generative-ai",
			baseUrl: CUSTOM,
			discovery: { type: "openai-models-list" },
		};
		const windows = [
			["unknown-limits", {}, DISCOVERY_DEFAULT_CONTEXT_WINDOW, DISCOVERY_DEFAULT_MAX_TOKENS],
			["output-only", { outputTokenLimit: 1024 }, DISCOVERY_DEFAULT_CONTEXT_WINDOW, 1024],
			["input-only", { inputTokenLimit: 8192 }, 8192, 8192],
			["bounded-output", { inputTokenLimit: 4096, outputTokenLimit: 65536 }, 4096, 4096],
		] as const;
		const models = await discoverOpenAIModelsList(
			config,
			noKeyCtx(
				routes({
					[`${CUSTOM}/models`]: {
						models: windows.map(([name, limits]) => ({
							name: `models/${name}`,
							supportedGenerationMethods: ["generateContent"],
							...limits,
						})),
					},
				}),
			),
		);
		for (const [id, , contextWindow, maxTokens] of windows) {
			expect(models.find(model => model.id === id)).toMatchObject({ contextWindow, maxTokens });
		}
	});

	test("native Gemini discovery keeps unadvertised thinking unknown but respects explicit false", async () => {
		const config: DiscoveryProviderConfig = {
			provider: "gemini-gateway",
			api: "google-generative-ai",
			baseUrl: CUSTOM,
			discovery: { type: "openai-models-list" },
		};
		const [unknown, disabled] = await discoverOpenAIModelsList(
			config,
			noKeyCtx(
				routes({
					[`${CUSTOM}/models`]: {
						models: [
							{ name: "models/custom-chat", supportedGenerationMethods: ["generateContent"] },
							{ name: "models/other-chat", supportedGenerationMethods: ["generateContent"], thinking: false },
						],
					},
				}),
			),
		);
		expect(unknown).toMatchObject({ reasoning: true, thinking: { unverified: true } });
		expect(disabled).toMatchObject({ reasoning: false });
		expect(disabled?.thinking).toBeUndefined();
	});

	test("native Gemini discovery honors the advertised reasoning opt-out", async () => {
		const config: DiscoveryProviderConfig = {
			provider: "gemini-gateway",
			api: "google-generative-ai",
			baseUrl: CUSTOM,
			discovery: { type: "openai-models-list", advertisedReasoning: false },
		};
		const [unknown, bundled] = await discoverOpenAIModelsList(
			config,
			noKeyCtx(
				routes({
					[`${CUSTOM}/models`]: {
						models: [
							{ name: "models/custom-chat", supportedGenerationMethods: ["generateContent"], thinking: true },
							{
								name: "models/gemini-2.5-flash",
								supportedGenerationMethods: ["generateContent"],
								thinking: false,
							},
						],
					},
				}),
			),
		);
		expect(unknown).toMatchObject({ reasoning: true, thinking: { unverified: true } });
		expect(bundled).toMatchObject({ reasoning: true });
		expect(bundled?.thinking?.unverified).not.toBe(true);
	});

	test("native Gemini discovery only allows top-k for rows with a positive topK", async () => {
		const config: DiscoveryProviderConfig = {
			provider: "gemini-gateway",
			api: "google-generative-ai",
			baseUrl: CUSTOM,
			discovery: { type: "openai-models-list" },
		};
		const models = await discoverOpenAIModelsList(
			config,
			noKeyCtx(
				routes({
					[`${CUSTOM}/models`]: {
						models: [undefined, 0, 40].map((topK, index) => ({
							name: `models/custom-chat-${index}`,
							supportedGenerationMethods: ["generateContent"],
							topK,
						})),
					},
				}),
			),
		);
		for (const [index, topK] of [undefined, undefined, 40].entries()) {
			const model = models[index];
			expect(model?.id).toBe(`custom-chat-${index}`);
			if (model?.api !== "google-generative-ai") throw new Error("Missing discovered Gemini model");
			let generationConfig: { temperature?: number; topK?: number } | undefined;
			const fetch: FetchImpl = async (_url, init) => {
				generationConfig = JSON.parse(String(init?.body)).generationConfig;
				const chunk = { candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] };
				return new Response(`data: ${JSON.stringify(chunk)}\n\n`, {
					headers: { "content-type": "text/event-stream" },
				});
			};
			const context = { messages: [{ role: "user" as const, content: "Hi", timestamp: 1 }] };
			await streamGoogle(model as Model<"google-generative-ai">, context, {
				apiKey: "test",
				fetch,
				temperature: 0.5,
				topK: 40,
			}).result();
			expect(generationConfig?.temperature).toBe(0.5);
			expect(generationConfig?.topK).toBe(topK);
		}
	});

	test("openai-models-list discovers native Gemini chat models at the configured gateway URL", async () => {
		const baseUrl = `${GW}/gemini/v1beta`;
		writeRawModelsJson({
			"gemini-gateway": provider(
				baseUrl,
				{ type: "openai-models-list", injectV1: false },
				{ api: "google-generative-ai", headers: { "x-gateway": "gemini" } },
			),
		});
		const fetch = routes({
			[`${baseUrl}/models`]: {
				models: [
					{
						name: "models/gemini-2.5-flash",
						displayName: "Gateway Flash",
						inputTokenLimit: 123456,
						outputTokenLimit: 4321,
						supportedGenerationMethods: ["generateContent", "countTokens"],
					},
					{ name: "models/gemini-embedding", supportedGenerationMethods: ["embedContent"] },
				],
			},
		});
		const registry = newRegistry(fetch);
		await registry.refresh();

		expect(fetch.to(GW).map(call => call.url)).toEqual([`${baseUrl}/models`]);
		expect(providerIds(registry, "gemini-gateway")).toEqual(["gemini-2.5-flash"]);
		const model = registry.find("gemini-gateway", "gemini-2.5-flash");
		expect(model).toMatchObject({
			provider: "gemini-gateway",
			api: "google-generative-ai",
			name: "Gateway Flash",
			baseUrl,
			contextWindow: 123456,
			maxTokens: 4321,
			input: ["text", "image", "audio", "video"],
			reasoning: true,
			cost: ZERO_COST,
		});
		expect(await model?.resolveHeaders?.()).toEqual({ "x-gateway": "gemini" });
	});

	test.each([
		["models", { models: [{ name: "models/qwen3-8b", supportedGenerationMethods: ["generateContent"] }] }],
		["data", { data: [{ id: "qwen3-8b" }] }],
	] as const)("openai-models-list applies endpoint-type routing to Gemini %s rows", async (_shape, payload) => {
		const config: DiscoveryProviderConfig = {
			provider: "gemini-gateway",
			api: "google-generative-ai",
			baseUrl: CUSTOM,
			type: "llama.cpp",
			discovery: { type: "openai-models-list" },
		};
		const models = await discoverOpenAIModelsList(config, noKeyCtx(routes({ [`${CUSTOM}/models`]: payload })));

		expect(models[0]).toMatchObject({
			id: "qwen3-8b",
			provider: "gemini-gateway",
			providerType: "llama.cpp",
			api: "openai-completions",
		});
	});

	test("openai-models-list follows native Gemini pages with gateway credentials and stops at a repeated token", async () => {
		const baseUrl = `${GW}/gemini/v1beta`;
		const modelsUrl = `${baseUrl}/models`;
		const nextUrl = `${modelsUrl}?pageToken=next+%2B%2F%3D`;
		const first = { name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"] };
		writeRawModelsJson({
			"gemini-gateway": provider(
				baseUrl,
				{ type: "openai-models-list", injectV1: false },
				{
					api: "google-generative-ai",
					auth: undefined,
					apiKey: "gateway-test-key",
					headers: { "x-gateway": "gemini" },
				},
			),
		});
		const fetch = routes({
			[modelsUrl]: { models: [first], nextPageToken: "next +/=" },
			[nextUrl]: {
				models: [
					{ ...first, displayName: "Gateway Flash" },
					{ name: "models/gateway-preview", supportedGenerationMethods: ["generateContent"], thinking: true },
					{ name: "models/amazon/openai.gpt-6.1-sol", supportedGenerationMethods: ["generateContent"] },
				],
				nextPageToken: "next +/=",
			},
		});
		const registry = newRegistry(fetch);
		await registry.refreshProvider("gemini-gateway");

		const calls = fetch.to(GW);
		expect(calls.map(call => call.url)).toEqual([modelsUrl, nextUrl]);
		expect(calls.map(call => call.headers.get("x-gateway"))).toEqual(["gemini", "gemini"]);
		expect(auth(calls)).toEqual(["Bearer gateway-test-key", "Bearer gateway-test-key"]);
		expect(calls.map(call => call.headers.get("x-goog-api-key"))).toEqual([null, null]);
		expect(providerIds(registry, "gemini-gateway")).toEqual(["gateway-preview", "gemini-2.5-flash"]);
		expect(registry.find("gemini-gateway", "gateway-preview")?.reasoning).toBe(true);
		expect(registry.find("gemini-gateway", "gemini-2.5-flash")?.name).toBe("Gateway Flash");
	});

	test.each([401, 403])(
		"native Gemini discovery retries HTTP %i with the Google key header and keeps it across pages",
		async status => {
			const baseUrl = `${GW}/gemini/v1beta`;
			const modelsUrl = `${baseUrl}/models`;
			const nextUrl = `${modelsUrl}?pageToken=next`;
			writeRawModelsJson({
				"gemini-gateway": provider(
					baseUrl,
					{ type: "openai-models-list", injectV1: false },
					{
						api: "google-generative-ai",
						auth: undefined,
						apiKey: "gateway-test-key",
						headers: { "x-gateway": "gemini" },
					},
				),
			});
			const requiresGoogleKey = (call: FetchCall) =>
				call.headers.get("x-goog-api-key") === "gateway-test-key" && !call.headers.has("authorization");
			const fetch = routes({
				[modelsUrl]: call =>
					requiresGoogleKey(call)
						? {
								models: [{ name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"] }],
								nextPageToken: "next",
							}
						: new Response(null, { status }),
				[nextUrl]: call =>
					requiresGoogleKey(call)
						? { models: [{ name: "models/gemini-2.5-pro", supportedGenerationMethods: ["generateContent"] }] }
						: new Response(null, { status }),
			});
			const registry = newRegistry(fetch);
			await registry.refreshProvider("gemini-gateway");

			expect(providerIds(registry, "gemini-gateway")).toEqual(["gemini-2.5-flash", "gemini-2.5-pro"]);
			const calls = fetch.to(GW);
			expect(calls.map(call => call.url)).toEqual([modelsUrl, modelsUrl, nextUrl]);
			expect(auth(calls)).toEqual(["Bearer gateway-test-key", null, null]);
			expect(calls.slice(1).map(call => call.init?.redirect)).toEqual(["manual", "manual"]);
			expect(calls.map(call => call.headers.get("x-gateway"))).toEqual(["gemini", "gemini", "gemini"]);
		},
	);

	test("Gemini gateway discovery refreshes the bearer when the Google key probe rejects it", async () => {
		const config: DiscoveryProviderConfig = {
			provider: "gemini-gateway",
			api: "google-generative-ai",
			baseUrl: CUSTOM,
			discovery: { type: "openai-models-list" },
		};
		const modelsUrl = `${CUSTOM}/models`;
		const fetch = routes({
			[modelsUrl]: call => {
				if (call.headers.get("authorization") === "Bearer refreshed") return { data: [{ id: "gateway-chat" }] };
				if (call.headers.has("x-goog-api-key")) return new Response(null, { status: 400 });
				return new Response(null, { status: 401 });
			},
		});
		const models = await discoverOpenAIModelsList(config, {
			fetch,
			getBearerApiKeyResolver:
				async () =>
				({ error, lastChance }) =>
					error === undefined ? "expired" : lastChance ? undefined : "refreshed",
		});

		expect(models.map(model => model.id)).toEqual(["gateway-chat"]);
		expect(auth(fetch.to(modelsUrl))).toEqual(["Bearer expired", null, "Bearer refreshed"]);
	});

	test("openai-models-list stops native Gemini discovery after 25 pages with distinct tokens", async () => {
		const modelsUrl = `${GW}/v1/models`;
		writeRawModelsJson({ gw: provider(GW, "openai-models-list", { api: "google-generative-ai" }) });
		let page = 0;
		const fetch = routes({
			[`${modelsUrl}*`]: () => {
				page += 1;
				return {
					models: [{ name: `models/gateway-chat-${page}`, supportedGenerationMethods: ["generateContent"] }],
					nextPageToken: String(page),
				};
			},
		});
		const registry = newRegistry(fetch);
		await registry.refreshProvider("gw");

		const calls = fetch.to(modelsUrl);
		expect(calls).toHaveLength(25);
		expect(calls.at(-1)?.url).toBe(`${modelsUrl}?pageToken=24`);
		expect(registry.find("gw", "gateway-chat-25")?.id).toBe("gateway-chat-25");
	});

	test.each([
		[401, "unauthenticated"],
		[503, "unavailable"],
	] as const)("openai-models-list reports native Gemini page HTTP %i with status %s", async (status, state) => {
		const baseUrl = `${GW}/gemini/v1beta`;
		const modelsUrl = `${baseUrl}/models`;
		const nextUrl = `${modelsUrl}?pageToken=next`;
		writeRawModelsJson({
			"gemini-gateway": provider(
				baseUrl,
				{ type: "openai-models-list", injectV1: false },
				{ api: "google-generative-ai" },
			),
		});
		const fetch = routes({
			[modelsUrl]: {
				models: [{ name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"] }],
				nextPageToken: "next",
			},
			[nextUrl]: () => new Response(null, { status }),
		});
		const registry = newRegistry(fetch);
		await registry.refreshProvider("gemini-gateway");

		expect(registry.getProviderDiscoveryState("gemini-gateway")).toMatchObject({
			status: state,
			error: `HTTP ${status} from ${nextUrl}`,
			models: [],
		});
		expect(providerIds(registry, "gemini-gateway")).toEqual([]);
	});

	test.each([
		["google-generative-ai", [{ id: "openai-roster-row" }], ["openai-roster-row"]],
		["openai-completions", [{ id: "openai-roster-row" }], ["openai-roster-row"]],
		["google-generative-ai", [], []],
		["openai-completions", undefined, []],
	] as const)("openai-models-list preserves %s data precedence for %j", async (api, data, ids) => {
		const modelsUrl = `${GW}/v1/models`;
		writeRawModelsJson({ gw: provider(GW, "openai-models-list", { api }) });
		const fetch = routes({
			[modelsUrl]: {
				data,
				models: [{ name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"] }],
				nextPageToken: "ignore",
			},
		});
		const registry = newRegistry(fetch);
		await registry.refreshProvider("gw");

		expect(providerIds(registry, "gw")).toEqual([...ids]);
		expect(fetch.to(GW).map(call => call.url)).toEqual([modelsUrl]);
	});

	test("lm-studio discovery keeps native VLM modalities over a thin OpenAI row", async () => {
		writeRawModelsJson({ lms: provider(GW, "lm-studio") });
		const registry = newRegistry(
			routes({
				[`${GW}/v1/models`]: { data: [{ id: "local-vlm", input: ["text"] }] },
				[`${GW}/api/v0/models`]: {
					data: [{ id: "local-vlm", type: "vlm", capabilities: ["vision"], state: "loaded" }],
				},
			}),
		);
		await registry.refresh();
		expect(registry.find("lms", "local-vlm")?.input).toEqual(["text", "image"]);
	});

	test("lm-studio discovery keeps the loaded context window over a flat architectural one", async () => {
		writeRawModelsJson({ lms: provider(GW, "lm-studio") });
		const registry = newRegistry(
			routes({
				[`${GW}/v1/models`]: { data: [{ id: "local-llm", context_window: 262_144 }] },
				[`${GW}/api/v0/models`]: {
					data: [{ id: "local-llm", type: "llm", state: "loaded", loaded_context_length: 82_000 }],
				},
			}),
		);
		await registry.refresh();
		expect(registry.find("lms", "local-llm")?.contextWindow).toBe(82_000);
	});

	test("lm-studio discovery serves decision models as judges over /v1/decisions", async () => {
		writeRawModelsJson({ lms: provider(GW, "lm-studio") });
		const registry = newRegistry(
			routes({
				[`${GW}/v1/models`]: { data: [{ id: "kev-0.8b" }, { id: "plain-llm" }] },
				[`${GW}/api/v0/models`]: { data: [{ id: "plain-llm", type: "llm" }] },
				[`${GW}/api/v1/models`]: {
					models: [
						{ type: "decision", key: "kev-0.8b", max_context_length: 262144, has_vision_adapter: false },
						{ type: "llm", key: "plain-llm" },
					],
				},
			}),
		);
		await registry.refresh();

		const judgeModel = registry.find("lms", "kev-0.8b");
		expect(judgeModel).toMatchObject({ api: "openai-decisions", kind: "judge", contextWindow: 262144 });
		expect(registry.find("lms", "plain-llm")).toMatchObject({ api: "openai-completions" });

		const judgeFetch = routes({
			"*": {
				model: "kev-0.8b",
				answers: [{ type: "predicate", name: "urgent", probability: 0.9 }],
				usage: { input_tokens: 12, output_tokens: 0 },
			},
		});
		const judge = createNativeJudge(judgeModel!, { apiKey: "lm-studio-local", fetch: judgeFetch });
		const { answers } = await judge.judge({
			state: "I was charged twice.",
			questions: { urgent: { type: "noul", instructions: "Does this need attention today?" } },
		});

		expect(judgeFetch.calls.map(call => call.url)).toEqual([`${GW}/v1/decisions`]);
		expect(judgeFetch.calls[0]?.body).toMatchObject({ model: "kev-0.8b", input: "I was charged twice." });
		expect(answers.urgent).toEqual({ type: "noul", noul: 0.9 });
	});

	test("proxy discovery maps advertised context, endpoint routing, modalities, output caps and names", async () => {
		const openai = { supported_endpoint_types: ["openai"] };
		const cases: [Json, Json][] = [
			[
				{ id: "anthropic-model", supported_endpoint_types: ["anthropic"], context_length: 200000 },
				{ api: "anthropic-messages", contextWindow: 200000 },
			],
			[
				{ id: "openai-model", ...openai, context_length: 65536 },
				{ api: "openai-completions", contextWindow: 65536 },
			],
			// A non-positive upstream context_length falls through to the default, never a broken `0` window.
			[{ id: "zero-context-model", ...openai, context_length: 0 }, { contextWindow: 128000 }],
			[
				{
					id: "vision-row",
					...openai,
					context_length: 200000,
					input_modalities: ["text", "image"],
					max_output_tokens: 64000,
				},
				{ input: ["text", "image"], maxTokens: 64000 },
			],
			// OpenRouter-shaped rows carry the modalities under `architecture`.
			[
				{
					id: "architecture-row",
					supported_endpoint_types: ["anthropic"],
					context_length: 200000,
					architecture: { input_modalities: ["text", "image", "pdf"] },
					limits: { max_output_tokens: 32000 },
				},
				{ input: ["text", "image"], maxTokens: 32000 },
			],
			// No advertised modalities stays text-only; an output cap above the window is clamped to it.
			[
				{ id: "clamped-row", ...openai, context_length: 32000, max_output_tokens: 999999 },
				{ input: ["text"], maxTokens: 32000 },
			],
			// The proxy-reported name outranks the bundled one, which still fills a silent row.
			[{ id: "act_two", name: "Act Two", ...openai }, { name: "Act Two" }],
			[{ id: "gpt-5", ...openai, context_length: 128000 }, { name: "GPT-5" }],
		];
		const registry = await discoverGateway(
			"proxy",
			cases.map(([row]) => row),
		);

		for (const [row, expected] of cases) {
			expect(registry.find("gw", String(row.id))).toMatchObject({ id: row.id, ...expected });
		}
	});

	test("proxy discovery adopts the ladder its /v1/models rows advertise and sends it as reasoning_effort", async () => {
		// `acme-think-1` is absent from the bundled catalog: only the advertised ladder gives it a dial.
		const registry = await discoverGateway("proxy", [
			{
				id: "acme-think-1",
				supported_endpoint_types: ["openai"],
				supported_reasoning_levels: ["none", "low", "high", "max"].map(effort => ({ effort })),
			},
			{ id: "acme-plain", supported_endpoint_types: ["openai"] },
		]);
		const advertised = registry.find("gw", "acme-think-1");

		// `none` is the wire off-switch, not an effort tier.
		expect(advertised).toMatchObject({
			reasoning: true,
			thinking: { mode: "effort", efforts: [Effort.Low, Effort.High, Effort.Max] },
			compat: { supportsReasoningEffort: true, omitReasoningEffort: false },
		});
		expect(await sentReasoningEffort(advertised!, { reasoning: Effort.Max })).toBe("max");
		// A thinking-off request sends the advertised off-switch instead of paying for the lowest tier.
		expect(await sentReasoningEffort(advertised!, { disableReasoning: true })).toBe("none");
		// A silent row remains eligible for request-time capability discovery.
		const plain = registry.find("gw", "acme-plain");
		expect(plain).toMatchObject({ reasoning: true, thinking: { unverified: true, efforts: STANDARD_EFFORTS } });
		expect(plain?.compatConfig).not.toMatchObject({ supportsReasoningEffort: false });
	});

	const ladder = (...efforts: string[]) => ({ supported_reasoning_levels: efforts.map(effort => ({ effort })) });
	test.each([
		[
			// The bundled class-rule default `max` is outside the served ladder, so the first tier is pinned.
			"pins an advertised ladder's default so catalog policy cannot inject a tier it omits",
			{ id: "kimi-k3", ...ladder("low", "high") },
			{},
			{ thinking: { efforts: [Effort.Low, Effort.High], defaultLevel: Effort.Low } },
		],
		[
			// Pinning the first tier would demote every session: `defaultLevel` outranks the user's setting.
			"keeps a catalog default that the advertised ladder contains",
			{ id: "glm-5.3", ...ladder("low", "high", "max") },
			{},
			{ thinking: { efforts: [Effort.Low, Effort.High, Effort.Max], defaultLevel: Effort.Max } },
		],
		[
			"honors a row that declares it does not reason over a reasoning-enabled reference",
			{ id: "gpt-5", reasoning: false, ...ladder("low", "max") },
			{},
			{ reasoning: false, thinking: undefined, compat: { supportsReasoningEffort: false } },
		],
		[
			"reads a reasoning denial nested under metadata",
			{ id: "gpt-5", metadata: { reasoning: false, ...ladder("low") } },
			{},
			{ reasoning: false, thinking: undefined },
		],
		[
			// The opt-out falls back to the bundled reference (absent here), not merely hiding the picker entry.
			"ignores the advertised ladder when discovery.advertisedReasoning is false",
			{ id: "acme-think-1", ...ladder("low", "max") },
			{ advertisedReasoning: false },
			{ reasoning: true, thinking: { unverified: true, efforts: STANDARD_EFFORTS } },
		],
		[
			// Adaptive-vs-budget is an Anthropic wire choice the identity still owns.
			"keeps an Anthropic row's thinking mode while adopting the advertised ladder",
			{ id: "claude-sonnet-4-6", supported_endpoint_types: ["anthropic"], ...ladder("low", "high") },
			{},
			{ api: "anthropic-messages", thinking: { mode: "anthropic-adaptive", efforts: [Effort.Low, Effort.High] } },
		],
	])("proxy discovery %s", async (_label, row, discovery, expected) => {
		const registry = await discoverGateway("proxy", [{ supported_endpoint_types: ["openai"], ...row }], {
			discovery: { type: "proxy", ...discovery },
		});
		expectFields(registry.find("gw", row.id), expected);
	});

	test("litellm discovery maps rich model metadata and keeps runtime /v1 baseUrl", async () => {
		const models = await discoverLiteLLMModels(
			{ provider: "litellm-test", baseUrl: GW, api: "openai-completions", discovery: { type: "litellm" } },
			noKeyCtx(
				routes({
					[`${GW}/model_group/info`]: {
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
					},
				}),
			),
		);
		const model = models.find(model => model.id === "gpt-big");

		expect(model).toMatchObject({
			baseUrl: `${GW}/v1`,
			contextWindow: 262_144,
			maxTokens: 16_384,
			input: ["text", "image"],
			reasoning: true,
			api: "openai-responses",
			provider: "litellm-test",
			providerType: "litellm",
		});
		const setup = resolveOpenAIRequestSetup(model as Model<"openai-responses">, {
			apiKey: "test",
			messages: [],
			sessionId: "rich-alias-session",
		});
		expect(setup.requestHeaders["x-litellm-session-id"]).toBe("rich-alias-session");
	});

	test.each(["rich", "fallback"] as const)(
		"configured litellm %s discovery keeps only conversational modes",
		async source => {
			const dropped = [
				"audio_speech",
				"audio_transcription",
				"batch",
				"embedding",
				"guardrail",
				"image_edit",
				"image_generation",
				"moderation",
				"ocr",
				"rerank",
				"search",
				"vector_store",
				"video_generation",
			];
			const kept: [string, unknown][] = [
				["keep-chat", "chat"],
				["keep-completion", "completion"],
				["keep-realtime", "realtime"],
				["keep-responses", "responses"],
				["keep-null", null],
				["keep-missing", undefined],
				["keep-unknown", "future_mode"],
				["keep-malformed", { unexpected: true }],
			];
			const modes = [...dropped.map((mode): [string, unknown] => [`drop-${mode}`, mode]), ...kept];
			const data = modes.map(([id, mode]) => (source === "rich" ? { model_group: id, mode } : { id, mode }));
			writeRawModelsJson({ "litellm-test": provider(`${GW}/v1`, "litellm") });
			const registry = newRegistry(
				routes({ [source === "rich" ? `${GW}/model_group/info` : `${GW}/v1/models`]: { data } }),
			);
			await registry.refresh();

			expect(providerIds(registry, "litellm-test")).toEqual(kept.map(([id]) => id).sort());
		},
	);

	test.each(["configured", "built-in"] as const)(
		"%s litellm discovery replaces partially and fully filtered rich refreshes",
		async kind => {
			const providerId = kind === "configured" ? "litellm-test" : "litellm";
			using _litellmBaseUrl = withEnv("LITELLM_BASE_URL", kind === "built-in" ? `${GW}/v1` : undefined);
			if (kind === "configured") {
				writeRawModelsJson({ "litellm-test": provider(`${GW}/v1`, "litellm") });
			} else {
				writeRawModelsJson({});
				authStorage.keys.setRuntime("litellm", "sk-litellm-test");
			}
			const chat = (model_group: string) => ({ model_group, mode: "chat", providers: ["openai"] });
			let groups: Json[] = [];
			// `/v1/models` keeps listing excluded ids: it must never reintroduce them.
			let listed: string[] = [];
			const registry = newRegistry(
				routes({
					[`${GW}/model_group/info`]: () => ({ data: groups }),
					[`${GW}/v1/models`]: () => ({ data: listed.map(id => ({ id })) }),
				}),
			);
			const refresh = async (nextGroups: Json[], nextListed: string[]) => {
				groups = nextGroups;
				listed = nextListed;
				await registry.refreshProvider(providerId, "online");
				return providerIds(registry, providerId);
			};

			expect(await refresh([chat("chat-a"), chat("chat-b")], ["chat-a", "chat-b"])).toEqual(["chat-a", "chat-b"]);
			expect(registry.getProviderDiscoveryState(providerId)?.status).toBe("ok");
			expect(
				await refresh([chat("chat-a"), { model_group: "chat-b", mode: "embedding" }], ["chat-a", "chat-b"]),
			).toEqual(["chat-a"]);
			expect(await refresh([{ model_group: "chat-a", mode: "embedding" }], ["chat-a"])).toEqual([]);
		},
	);

	test("litellm discovery enriches configured proxy models with bundled references", async () => {
		writeRawModelsJson({ "litellm-test": provider(`${GW}/v1`, "litellm") });
		const registry = newRegistry(
			routes({ [`${GW}/model_group/info`]: { data: [{ model_group: "gpt-5", supports_reasoning: true }] } }),
		);
		await registry.refresh();

		expect(registry.find("litellm-test", "gpt-5")).toMatchObject({
			name: "GPT-5",
			contextWindow: 400_000,
			maxTokens: 128_000,
			thinking: { mode: "effort" },
			compat: { supportsReasoningEffort: true },
		});
	});

	test("litellm discovery defaults to LiteLLM local proxy when baseUrl is omitted", async () => {
		writeRawModelsJson({ "litellm-test": provider(undefined, "litellm") });
		const registry = newRegistry(
			routes({ "http://localhost:4000/v1/models": { data: [{ id: "default-litellm" }, { id: "openai/gpt-5" }] } }),
		);
		await registry.refresh();

		expect(registry.find("litellm-test", "default-litellm")?.baseUrl).toBe("http://localhost:4000/v1");
		expect(registry.find("litellm-test", "openai/gpt-5")?.api).toBe("openai-responses");
	});

	test("configured litellm discovery routes decisions-mode groups to the judge role on both paths (#16939)", async () => {
		writeRawModelsJson({
			"litellm-rich": provider("http://127.0.0.1:4012/v1", "litellm"),
			"litellm-fallback": provider("http://127.0.0.1:4013/v1", "litellm"),
		});
		const judgeId = "typesafe/jev-1.14";
		const registry = newRegistry(
			routes({
				"http://127.0.0.1:4012/model_group/info": {
					data: [
						{ model_group: judgeId, mode: "decisions", providers: ["typesafe"] },
						{ model_group: "keep-chat", mode: "chat", providers: ["anthropic"] },
					],
				},
				"http://127.0.0.1:4013/v1/models": {
					data: [
						{ id: judgeId, mode: "decisions" },
						{ id: "keep-chat", mode: "chat" },
					],
				},
			}),
		);
		await registry.refresh();

		for (const providerId of ["litellm-rich", "litellm-fallback"]) {
			expect(registry.find(providerId, judgeId)).toMatchObject({ api: "openai-decisions", kind: "judge" });
			expectFields(registry.find(providerId, "keep-chat"), { api: "openai-completions", kind: undefined });
		}
	});

	test("litellm discovery reuses configured bearer on rich and fallback requests", async () => {
		writeRawModelsJson({ "litellm-test": provider(GW, "litellm", { apiKey: "sk-1234", auth: "apiKey" }) });
		const fetch = routes({
			[`${GW}/model_group/info`]: () => new Response("{}", { status: 401 }),
			[`${GW}/v2/model/info`]: () => new Response("{}", { status: 500 }),
			[`${GW}/v1/models`]: { data: [{ id: "fallback-model" }] },
		});
		const registry = newRegistry(fetch);
		await registry.refresh();

		const probes = ["model_group/info", "v2/model/info", "model/info", "v1/model/info", "v1/models"];
		for (const probe of probes) {
			expect(auth(fetch.to(`${GW}/${probe}`))[0]).toBe("Bearer sk-1234");
		}
		expect(registry.getProviderDiscoveryState("litellm-test")?.status).toBe("ok");
		expect(registry.find("litellm-test", "fallback-model")?.baseUrl).toBe(`${GW}/v1`);
	});

	test("litellm discovery rejects invalid rich limits and falls back safely", async () => {
		writeRawModelsJson({ "litellm-test": provider(`${GW}/v1`, "litellm") });
		const registry = newRegistry(
			routes({
				[`${GW}/model_group/info`]: {
					data: [{ model_group: "bad-limits", max_input_tokens: 0, max_output_tokens: "nope" }],
				},
			}),
		);
		await registry.refresh();

		expect(registry.find("litellm-test", "bad-limits")).toMatchObject({ contextWindow: 128000, maxTokens: 32768 });
	});

	test("litellm discovery accepts v2 model info when model_group info is absent", async () => {
		writeRawModelsJson({ "litellm-test": provider(`${GW}/v1`, "litellm") });
		const registry = newRegistry(
			routes({
				[`${GW}/v2/model/info`]: {
					data: [
						{
							model_name: "team-gpt",
							model_info: { id: "deployment-id", max_input_tokens: 200_000, max_output_tokens: 12_000 },
						},
					],
				},
			}),
		);
		await registry.refresh();

		expect(registry.find("litellm-test", "team-gpt")?.contextWindow).toBe(200_000);
		expect(registry.find("litellm-test", "deployment-id")).toBeUndefined();
	});

	function copilotBase() {
		const base = getBundledModel("github-copilot", "gpt-5.3-codex");
		if (!base?.headers) throw new Error("Expected bundled Copilot base to carry transport headers");
		return base;
	}

	/** A synthesized Copilot `-1m` long-context variant routed to its base via `requestModelId`. */
	function copilotLongContextVariant(base: Model) {
		return buildModel({
			...(base as ModelSpec<"openai-responses">),
			id: "gpt-5.3-codex-1m",
			name: "GPT-5.3 Codex (1M)",
			requestModelId: "gpt-5.3-codex",
			contextWindow: 1_050_000,
		});
	}

	test("startup restores a legacy stale-marked Copilot -1m variant via requestModelId (#6037, #6284)", async () => {
		// The cache omits headers, and legacy id-only writes flag the variant unrestorable (its base is a different
		// id); the startup loader must still recover the headers from the bundled base and keep it selectable.
		const base = copilotBase();
		authStorage.keys.setRuntime("github-copilot", "ghp_test_token");
		const cacheProviderId = resolveModelCacheProviderId("github-copilot", { apiKey: "ghp_test_token" });
		cacheModels(cacheProviderId, [copilotLongContextVariant(base)]);
		const db = new Database(cacheDbPath);
		db.run("UPDATE model_cache SET header_restore_version = 0 WHERE provider_id = ?", [cacheProviderId]);
		db.close();

		const registry = newRegistry();
		await registry.hydrateCredentialScopedModelCaches();

		expect(registry.find("github-copilot", "gpt-5.3-codex-1m")?.headers).toEqual(base.headers);
	});

	test("repeated Copilot cache hydration keeps the cached catalog with two signed-in accounts", async () => {
		// Repeated offline reads must keep selecting account A rather than rotating to account B's empty namespace.
		const base = copilotBase();
		const expires = Date.now() + 3_600_000;
		await authStorage.credentials.set("github-copilot", [
			{ type: "oauth", access: "gho_account_a", refresh: "refresh-a", expires },
			{ type: "oauth", access: "gho_account_b", refresh: "refresh-b", expires },
		]);
		// Discovery's Copilot key is the structured peek of account A.
		const accountACacheId = resolveModelCacheProviderId("github-copilot", {
			apiKey: JSON.stringify({ token: "gho_account_a" }),
		});
		writeModelCache(accountACacheId, Date.now(), [copilotLongContextVariant(base)], true, "", cacheDbPath, [base]);

		const registry = newRegistry();
		await registry.hydrateCredentialScopedModelCaches();
		await registry.hydrateCredentialScopedModelCaches();

		expect(registry.find("github-copilot", "gpt-5.3-codex-1m")?.headers).toEqual(base.headers);
	});

	test("launch cache hydration shares overlapping scopes and rechecks fresh inputs after settling", async () => {
		const key = encodeKiroCredential({ kind: "api_key", token: "ksk_initial", region: "us-east-1" });
		authStorage.keys.setRuntime("kiro", key);
		authStorage.keys.setRuntime("github-copilot", "gho_copilot");
		authStorage.keys.setRuntime("openrouter", "sk-or-unrelated");
		const model = localModel("kiro", "scoped-kiro-model", {
			name: "Initial Kiro catalog",
			api: "kiro-api",
			baseUrl: "https://q.us-east-1.amazonaws.com",
			maxTokens: 4096,
		});
		const cacheProviderId = resolveModelCacheProviderId("kiro", { apiKey: key });
		const fingerprint = fingerprintStaticModels([], { authoritative: true });
		expect(writeModelCache(cacheProviderId, Date.now(), [model], true, fingerprint, cacheDbPath)).toBe("written");
		const peek = vi.spyOn(authStorage.keys, "peek");
		const fetchMock = vi.fn(async () => new Response(null, { status: 500 }));
		const registry = newRegistry(fetchMock);
		const hydrate = registry.createStartupModelCacheHydrator();
		await Promise.all([hydrate(new Set(["GitHub-Copilot"])), hydrate(new Set(["github-copilot", "Kiro"]))]);

		expect(peek.mock.calls.map(([providerId]) => providerId).sort()).toEqual(["github-copilot", "kiro"]);
		expect(registry.find("kiro", model.id)?.name).toBe(model.name);
		expect(registry.getProviderDiscoveryState("kiro")?.status).toBe("cached");
		const base = getBundledModel("github-copilot", "gpt-5.6-sol");
		if (!base) throw new Error("Expected a bundled Copilot model");
		const copilotId = "scoped-copilot-model";
		expect(registry.find("github-copilot", copilotId)).toBeUndefined();
		writeModelCache(
			resolveModelCacheProviderId("github-copilot", { apiKey: "gho_copilot" }),
			Date.now(),
			[{ ...base, id: copilotId, requestModelId: base.id }],
			true,
			"",
			cacheDbPath,
			[base],
		);
		await hydrate(new Set(["github-copilot"]));
		expect(registry.find("github-copilot", copilotId)?.name).toBe(base.name);

		// An independent SQLite writer can replace the row without changing our auth/config
		// or going through this process's model-cache invalidation.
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
		// A normal refresh superseded the launch's state; cache this hit for the launch again
		// and check the next call actually validates the key.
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
		// Cursor rows are keyed on the token's account subject, so a rotated token keys the same row. Startup
		// hydration reads offline, where peek drops an expired token; it must still key that row.
		const jwt = (claims: Record<string, unknown>) =>
			`${Buffer.from('{"alg":"HS256"}').toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
		const base = getBundledModel("cursor", "claude-opus-5-5");
		if (!base) throw new Error("Expected bundled Cursor claude-opus-5-5 model to exist");
		const discovered = buildModel({
			...(base as ModelSpec<"cursor-agent">),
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
		authStorage.close();
		authStorage = await AuthStorage.create(authDbPath);
		// Hydration must adopt credentials written through a separate connection after its store opened.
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
		const registry = newRegistry();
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
		const base = copilotBase();
		const cachedAlias = buildModel({
			...(base as ModelSpec<"openai-responses">),
			id: "gpt-5.6-sol-custom",
			name: "GPT-5.6 Sol Custom Route",
			requestModelId: "gpt-5.6-sol",
			headers: { "X-Tenant-Route": "tenant-a" },
		});
		writeModelCache(resolveModelCacheProviderId("github-copilot"), Date.now(), [cachedAlias], true, "", cacheDbPath, [
			base,
		]);

		const registry = newRegistry();

		expect(registry.find("github-copilot", cachedAlias.id)).toBeUndefined();
		expect(registry.find("github-copilot", base.id)?.headers).toEqual(base.headers);
	});
});
