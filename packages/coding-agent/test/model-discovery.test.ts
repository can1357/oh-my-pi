import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Api, FetchImpl, Model } from "@oh-my-pi/pi-ai";
import { createNativeJudge } from "@oh-my-pi/pi-ai/judgment";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/oauth/types";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { buildParams } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { resolveOpenAIRequestSetup } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { toPiNativeModelSpec } from "@oh-my-pi/pi-catalog/discovery/pi-native";
import { Effort, STANDARD_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import * as bundledReferences from "@oh-my-pi/pi-catalog/identity/bundled";
import { buildModelReferenceIndex } from "@oh-my-pi/pi-catalog/identity/reference";
import { readModelCache, writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { fingerprintStaticModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModel, getBundledModels } from "@oh-my-pi/pi-catalog/models";
import {
	cursorModelManagerOptions,
	PROVIDER_DESCRIPTORS,
	resolveEndpointModelCacheProviderId,
	resolveModelCacheProviderId,
	resolveOllamaModelCacheProviderId,
} from "@oh-my-pi/pi-catalog/provider-models";
import type { ModelKind, ModelSpec, OpenAICompat } from "@oh-my-pi/pi-catalog/types";
import { CODEX_CLIENT_VERSION } from "@oh-my-pi/pi-catalog/wire/codex";
import { encodeKiroCredential } from "@oh-my-pi/pi-catalog/wire/kiro";
import {
	DISCOVERY_DEFAULT_CONTEXT_WINDOW,
	type DiscoveryProviderConfig,
	DiscoveryHttpError,
	discoverLiteLLMModels,
	discoverLlamaCppModels,
	discoverModelsByProviderType,
	discoverOllamaModels,
	discoverOpenAIModelsList,
	discoverProxyModels,
	discoveryProbeTimeoutMs,
	isDiscoveryAuthRejection,
} from "@oh-my-pi/pi-coding-agent/config/model-discovery";
import { kNoAuth, ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { applyModelPatch, mergeDiscoveredModel } from "@oh-my-pi/pi-coding-agent/config/model-patch";
import { resolveCliModel } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { ProviderDiscoverySchema } from "@oh-my-pi/pi-coding-agent/config/models-config-schema";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveDialect } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { cfgExtendedContext } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { logger, removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";

// The stubbed fetches read no key; a provider needs one to send or to list.
const gatewayPlaceholderKey = "gateway-key";
const fixturePlaceholderKey = "fixture-key";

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
/** Anthropic's model list in pages of one: each page ends at `last_id` and says whether more follow. */
const anthropicPages = (ids: string[], failAfter?: string) => (call: FetchCall) => {
	const after = new URL(call.url).searchParams.get("after_id");
	if (after !== null && after === failAfter) return new Response("unavailable", { status: 503 });
	const index = after === null ? 0 : ids.indexOf(after) + 1;
	return { data: [{ id: ids[index] }], has_more: index < ids.length - 1, first_id: ids[index], last_id: ids[index] };
};
/**
 * Anthropic lists that stop before their last page: `noCursor`'s page says more follow but names
 * no next page; `noList` answers its second page with HTTP 200 and no model list; `nestedCursor`
 * says more follow inside a `result` envelope, where Anthropic's list, and LiteLLM's
 * Anthropic-shaped one, never put the cursor.
 */
const incompleteAnthropicLists: Record<"noCursor" | "noList" | "nestedCursor", (call: FetchCall) => Json> = {
	noCursor: () => ({ data: [{ id: "claude-sonnet-4-5" }], has_more: true }),
	noList: call =>
		new URL(call.url).searchParams.has("after_id")
			? { error: "model service unavailable" }
			: { data: [{ id: "claude-sonnet-4-5" }], has_more: true, last_id: "claude-sonnet-4-5" },
	nestedCursor: () => ({
		result: { data: [{ id: "claude-sonnet-4-5" }], has_more: true, last_id: "claude-sonnet-4-5" },
	}),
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

	test("keeps redirected built-in discovery at its endpoint and filters an aggregate roster by vendor", async () => {
		const credentials = { ["api" + "Key"]: "gateway-key" };
		writeRawModelsJson({
			anthropic: { baseUrl: "https://gateway.example/v1", ...credentials },
			google: { baseUrl: "https://gateway.example/v1beta", ...credentials },
			moonshot: { baseUrl: "https://gateway.example/v1", ...credentials },
		});
		const requests: Array<{ host: string; pathname: string }> = [];
		const registry = new ModelRegistry(authStorage, modelsJsonPath, {
			fetch: async (input, init) => {
				const url = new URL(String(input));
				requests.push({ host: url.host, pathname: url.pathname });
				if (url.host === "catalog.stencil.so") return Response.json({});
				if (url.host !== "gateway.example") throw new Error(`Unexpected discovery host: ${url.host}`);
				const headers = new Headers(init?.headers);
				if (headers.get("x-goog-api-key") === "gateway-key") {
					return Response.json({
						models: [
							{ name: "models/gemini-proxy-model", supportedGenerationMethods: ["generateContent"] },
							{ name: "models/claude-proxy-model", supportedGenerationMethods: ["generateContent"] },
						],
					});
				}
				if (headers.get("x-api-key") === "gateway-key") {
					return Response.json({ data: [{ id: "claude-proxy-model" }, { id: "gpt-proxy-model" }] });
				}
				if (headers.get("authorization") === "Bearer gateway-key") {
					return Response.json({ data: [{ id: "kimi-proxy-model" }, { id: "gemini-proxy-model" }] });
				}
				throw new Error(`Unexpected discovery headers for ${url}`);
			},
		});
		await Promise.all([
			registry.refreshProvider("anthropic", "online"),
			registry.refreshProvider("google", "online"),
			registry.refreshProvider("moonshot", "online"),
		]);
		expect(
			requests.every(request => request.host === "catalog.stencil.so" || request.host === "gateway.example"),
		).toBe(true);
		expect(
			requests
				.filter(request => request.host === "gateway.example")
				.map(request => request.pathname)
				.sort(),
		).toEqual(["/v1/models", "/v1/models", "/v1beta/models"]);
		expect(registry.find("anthropic", "claude-proxy-model")).toBeDefined();
		expect(registry.find("anthropic", "gpt-proxy-model")).toBeUndefined();
		expect(registry.find("google", "gemini-proxy-model")).toBeDefined();
		expect(registry.find("google", "claude-proxy-model")).toBeUndefined();
		expect(registry.find("moonshot", "kimi-proxy-model")).toBeDefined();
		expect(registry.find("moonshot", "gemini-proxy-model")).toBeUndefined();
	});

	test("offers a listing under a built-in provider's own prefix as its own row", async () => {
		// The gateway lists a model bare and under the `anthropic/` prefix: each listing is its own
		// row, named and sent by the id the gateway listed.
		const credentials = { ["api" + "Key"]: "gateway-key" };
		writeRawModelsJson({ anthropic: { baseUrl: "https://gateway.example/v1", ...credentials } });
		const registry = newRegistry(async (input, init) => {
			const url = new URL(String(input));
			if (url.host === "catalog.stencil.so") return Response.json({});
			if (url.host !== "gateway.example") throw new Error(`Unexpected discovery host: ${url.host}`);
			if (new Headers(init?.headers).get("x-api-key") === "gateway-key") {
				return Response.json({ data: [{ id: "claude-proxy-model" }, { id: "anthropic/claude-proxy-model" }] });
			}
			throw new Error(`Unexpected discovery headers for ${url}`);
		});
		await registry.refreshProvider("anthropic", "online");
		const wire = (id: string) => {
			const model = registry.find("anthropic", id);
			return model && (model.requestModelId ?? model.id);
		};
		expect({ bare: wire("claude-proxy-model"), prefixed: wire("anthropic/claude-proxy-model") }).toEqual({
			bare: "claude-proxy-model",
			prefixed: "anthropic/claude-proxy-model",
		});
		expect(providerIds(registry, "anthropic")).toEqual(
			expect.arrayContaining(["anthropic/claude-proxy-model", "claude-proxy-model"]),
		);
	});

	test("offers a catalog model a gateway lists only prefixed under that id, and keeps the catalog row", async () => {
		// The gateway serves a Claude model only under the `anthropic/` prefix. That listing is a
		// model of its own, named and sent by the listed id, and borrows nothing from the catalog row
		// of its bare id. The catalog row stays available by its exact name and sends that name.
		const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
		expect(bundled).toBeDefined();
		const credentials = { ["api" + "Key"]: "gateway-key" };
		writeRawModelsJson({ anthropic: { baseUrl: "https://gateway.example/v1", ...credentials } });
		const registry = newRegistry(async (input, init) => {
			const url = new URL(String(input));
			if (url.host === "catalog.stencil.so") return Response.json({});
			if (url.host !== "gateway.example") throw new Error(`Unexpected discovery host: ${url.host}`);
			if (new Headers(init?.headers).get("x-api-key") === "gateway-key") {
				return Response.json({ data: [{ id: "anthropic/claude-sonnet-4-5" }] });
			}
			throw new Error(`Unexpected discovery headers for ${url}`);
		});
		await registry.refreshProvider("anthropic", "online");
		const view = (id: string) => {
			const model = registry.find("anthropic", id);
			return { name: model?.name, wire: model && (model.requestModelId ?? model.id) };
		};
		expect(view("anthropic/claude-sonnet-4-5")).toEqual({
			name: "anthropic/claude-sonnet-4-5",
			wire: "anthropic/claude-sonnet-4-5",
		});
		expect(view("claude-sonnet-4-5")).toEqual({
			name: bundled?.name,
			wire: bundled?.requestModelId ?? "claude-sonnet-4-5",
		});
	});

	test.each([
		{
			name: "an Anthropic listing that names itself by its bare id",
			provider: "anthropic",
			listed: { id: "anthropic/claude-nodev-9", display_name: "claude-nodev-9" },
			catalog: {},
			expected: "claude-nodev-9",
		},
		{
			name: "an Anthropic listing with no name whose bare id models.dev names",
			provider: "anthropic",
			listed: { id: "anthropic/claude-nodev-9" },
			catalog: { anthropic: { models: { "claude-nodev-9": { name: "MDev Claude", tool_call: true } } } },
			expected: "anthropic/claude-nodev-9",
		},
		{
			name: "a github-copilot listing with no name whose bare id models.dev names",
			provider: "github-copilot",
			listed: { id: "github-copilot/claude-fable-5-pz3" },
			catalog: {
				"github-copilot": { models: { "claude-fable-5-pz3": { name: "MDev PZ3", tool_call: true } } },
			},
			expected: "github-copilot/claude-fable-5-pz3",
		},
		{
			name: "a github-copilot listing that names itself by its full listed id",
			provider: "github-copilot",
			listed: { id: "github-copilot/claude-fable-5-pz3", name: "github-copilot/claude-fable-5-pz3" },
			catalog: {
				"github-copilot": { models: { "claude-fable-5-pz3": { name: "MDev PZ3", tool_call: true } } },
			},
			expected: "github-copilot/claude-fable-5-pz3",
		},
	])("$name is named $expected", async ({ provider, listed, catalog, expected }) => {
		// A listing is its own row, named and sent by its listed id. A name the listing gives is kept,
		// also one equal to the bare id or to the listed id; a row nothing names takes its listed id.
		// models.dev names the bare id, which is not this row.
		const credentials = { ["api" + "Key"]: "gateway-key" };
		writeRawModelsJson({ [provider]: { baseUrl: "https://gateway.example/v1", ...credentials } });
		const bareId = listed.id.slice(provider.length + 1);
		expect(getBundledModel(provider as never, bareId)).toBeUndefined();
		const registry = new ModelRegistry(authStorage, modelsJsonPath, {
			fetch: async input => {
				const url = new URL(String(input));
				if (url.host === "catalog.stencil.so") return Response.json(catalog);
				if (url.host !== "gateway.example") return new Response("", { status: 404 });
				return Response.json({ object: "list", data: [{ ...listed, object: "model" }] });
			},
		});
		await registry.refreshProvider(provider, "online");
		const model = registry.find(provider, listed.id);
		expect({ name: model?.name, wire: model && (model.requestModelId ?? model.id) }).toEqual({
			name: expected,
			wire: listed.id,
		});
	});

	const blankNameCases = [
		{ provider: "anthropic", bareId: "claude-nodev-9", field: "display_name", devName: "MDev Claude" },
		{ provider: "github-copilot", bareId: "claude-fable-5-pz3", field: "name", devName: "MDev PZ3" },
	].flatMap(({ provider, bareId, field, devName }) =>
		[
			{ shape: "a missing", value: undefined },
			{ shape: "an empty", value: "" },
			{ shape: "a whitespace", value: "   " },
		].flatMap(({ shape, value }) =>
			[true, false].map(dev => ({
				label: `${provider}: ${shape} name, ${dev ? "with" : "without"} a models.dev entry for its bare id`,
				provider,
				listing: { id: `${provider}/${bareId}`, ...(value === undefined ? {} : { [field]: value }) },
				catalog: dev ? { [provider]: { models: { [bareId]: { name: devName, tool_call: true } } } } : {},
			})),
		),
	);

	test.each(blankNameCases)("$label is no name", async ({ provider, listing, catalog }) => {
		// An empty or whitespace listing name is no name, in every mapper that reads one: the row is
		// named by its listed id, as an unnamed one is (models.dev names the bare id, not this row),
		// and a Copilot 1M sibling takes the base's listed id.
		const credentials = { ["api" + "Key"]: "gateway-key" };
		writeRawModelsJson({ [provider]: { baseUrl: "https://gateway.example/v1", ...credentials } });
		const billing = {
			token_prices: {
				default: { context_max: 200_000, input_price: 500, output_price: 2500, cache_price: 50 },
				long_context: { context_max: 936_000, input_price: 500, output_price: 2500, cache_price: 50 },
			},
		};
		const capabilities = {
			type: "chat",
			limits: { max_context_window_tokens: 1_000_000, max_output_tokens: 64_000 },
		};
		const row = provider === "github-copilot" ? { ...listing, capabilities, billing } : listing;
		const registry = new ModelRegistry(authStorage, modelsJsonPath, {
			fetch: async input => {
				const url = new URL(String(input));
				if (url.host === "catalog.stencil.so") return Response.json(catalog);
				if (url.host !== "gateway.example") return new Response("", { status: 404 });
				return Response.json({ object: "list", data: [{ ...row, object: "model" }] });
			},
		});
		await registry.refreshProvider(provider, "online");
		const sibling = registry.find(provider, `${listing.id}-1m`)?.name;
		expect({ name: registry.find(provider, listing.id)?.name, sibling }).toEqual({
			name: listing.id,
			sibling: provider === "github-copilot" ? `${listing.id} (1M)` : undefined,
		});
	});

	test.each([
		{ name: "with a models.dev entry for its bare id", devName: "MDev PZ3" },
		{ name: "without one", devName: undefined },
	])(
		"an unnamed prefixed listing keeps its listed id as its name, live and after a restart, $name",
		async ({ devName }) => {
			// A listing is its own row: one nothing names is named by its listed id, and a models.dev
			// entry for its bare id names no such row. A restart reads the same name from the cache.
			const provider = "github-copilot";
			const bareId = "claude-fable-5-pz3";
			const listedId = `${provider}/${bareId}`;
			const credentials = { ["api" + "Key"]: "gateway-key" };
			writeRawModelsJson({ [provider]: { baseUrl: "https://gateway.example/v1", ...credentials } });
			const registry = new ModelRegistry(authStorage, modelsJsonPath, {
				fetch: async input => {
					const url = new URL(String(input));
					if (url.host === "catalog.stencil.so") {
						return Response.json(
							devName ? { [provider]: { models: { [bareId]: { name: devName, tool_call: true } } } } : {},
						);
					}
					if (url.host !== "gateway.example") return new Response("", { status: 404 });
					return Response.json({ object: "list", data: [{ id: listedId, object: "model" }] });
				},
			});
			await registry.refreshProvider(provider, "online");
			const db = new Database(cacheDbPath, { readonly: true });
			const cached = db
				.query<{ provider_id: string }, []>("SELECT provider_id FROM model_cache")
				.all()
				.filter(row => row.provider_id.startsWith(`${provider}:`));
			db.close();
			const offline = new ModelRegistry(authStorage, modelsJsonPath, {
				fetch: async () => {
					throw new Error("offline");
				},
			});
			await offline.refreshProvider(provider, "offline");
			expect({
				names: [registry.find(provider, listedId)?.name, offline.find(provider, listedId)?.name],
				cachedRows: cached.length > 0,
			}).toEqual({ names: [listedId, listedId], cachedRows: true });
		},
	);

	test("offers a catalog model listed only prefixed under that id, with the endpoint's prices and limits", async () => {
		// The prefixed listing is a model of its own: SambaNova's live prices and window are its own,
		// and it is named and sent by the listed id, borrowing nothing from the bundled row.
		const bundled = getBundledModel("sambanova", "gpt-oss-120b");
		expect(bundled?.contextWindow).not.toBe(65_536);
		expect(bundled?.cost.input).not.toBe(0.1);
		const credentials = { ["api" + "Key"]: "gateway-key" };
		writeRawModelsJson({
			sambanova: { baseUrl: "https://gateway.example/v1", ...credentials },
		});
		const listing = {
			id: "sambanova/gpt-oss-120b",
			context_length: 65_536,
			pricing: { prompt: 0.0000001, completion: 0.0000002 },
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, {
			fetch: async input => {
				const url = new URL(String(input));
				if (url.host === "catalog.stencil.so") return Response.json({});
				if (url.host !== "gateway.example") throw new Error(`Unexpected discovery host: ${url.host}`);
				return Response.json({ data: [listing] });
			},
		});

		await registry.refreshProvider("sambanova", "online");
		const model = registry.find("sambanova", "sambanova/gpt-oss-120b");
		expect(model?.name).toBe("sambanova/gpt-oss-120b");
		expect(model?.contextWindow).toBe(65_536);
		expect(model?.cost.input).toBe(0.1);
		expect(model?.cost.output).toBe(0.2);
		expect(model && (model.requestModelId ?? model.id)).toBe("sambanova/gpt-oss-120b");
	});

	test.each([
		{ provider: "coralbricks", id: "deepseek-v4.1-flash-fast", entry: { supports_chat: true } },
		{ provider: "synthetic", id: "hf:zai-org/GLM-5.3", entry: {} },
	])(
		"offers a $provider model listed only prefixed as its own row, which borrows no bundled price",
		async ({ provider, id, entry }) => {
			// A listing is its own row, named and sent by the listed id: a prefixed id does not find the
			// bundled row of its bare id, so it takes no price from it.
			const listed = `${provider}/${id}`;
			const bundled = getBundledModel(provider, id);
			expect(bundled?.cost.input).toBeGreaterThan(0);
			const credentials = { ["api" + "Key"]: "gateway-key" };
			writeRawModelsJson({
				[provider]: { baseUrl: "https://gateway.example/v1", ...credentials },
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath, {
				fetch: async input => {
					const url = new URL(String(input));
					if (url.host === "catalog.stencil.so") return Response.json({});
					if (url.host !== "gateway.example") throw new Error(`Unexpected discovery host: ${url.host}`);
					return Response.json({ data: [{ id: listed, ...entry }] });
				},
			});

			await registry.refreshProvider(provider, "online");
			const model = registry.find(provider, listed);
			expect(model && (model.requestModelId ?? model.id)).toBe(listed);
			expect(model?.cost.input).not.toBe(bundled?.cost.input);
		},
	);

	test.each([
		{ listing: "only prefixed", listed: "coralbricks/deepseek-v4.1-flash-fast", catalogName: false },
		{ listing: "bare", listed: "deepseek-v4.1-flash-fast", catalogName: true },
	])("keeps the capabilities a CoralBricks listing declares ($listing)", async ({ listed, catalogName }) => {
		// The bundled row has image input and reasoning; CoralBricks' live flags are authoritative, so
		// a listing that declares neither keeps neither, however it is spelled. Each spelling is its
		// own row: the bare one keeps the catalog's name, the prefixed one takes nothing from it.
		const bundled = getBundledModel("coralbricks", "deepseek-v4.1-flash-fast");
		expect(bundled?.input).toContain("image");
		expect(bundled?.reasoning).toBe(true);
		const credentials = { ["api" + "Key"]: "gateway-key" };
		writeRawModelsJson({
			coralbricks: { baseUrl: "https://gateway.example/v1", ...credentials },
		});
		const declared = { supports_chat: true, supports_image_input: false, supports_reasoning: false };
		const registry = new ModelRegistry(authStorage, modelsJsonPath, {
			fetch: async input => {
				const url = new URL(String(input));
				if (url.host === "catalog.stencil.so") return Response.json({});
				if (url.host !== "gateway.example") throw new Error(`Unexpected discovery host: ${url.host}`);
				return Response.json({ data: [{ id: listed, ...declared }] });
			},
		});

		await registry.refreshProvider("coralbricks", "online");
		const model = registry.find("coralbricks", listed);
		expect(model?.input).toEqual(["text"]);
		expect(model?.reasoning).toBe(false);
		if (catalogName) expect(model?.name).toBe(bundled?.name);
		else expect(model?.name).not.toBe(bundled?.name);
	});

	test.each([
		{
			// Moonshot maps with bundled references, which a prefixed id does not find.
			provider: "moonshot",
			id: "kimi-k2.6",
			entry: {},
			input: undefined,
		},
		{
			// Wafer maps without bundled references: the listing's vision flag is its input.
			provider: "wafer-serverless",
			id: "GLM-5.1",
			entry: { wafer: { capabilities: { vision: true } } },
			input: "text,image",
		},
		{
			// OpenAI's filter admits a listing by the id it names without the prefix (`gpt-`, `o3`, ...).
			provider: "openai",
			id: "gpt-4o-mini",
			entry: {},
			input: undefined,
		},
	])(
		"offers a $provider model listed only prefixed as its own row, under the listed id",
		async ({ provider, id, entry, input }) => {
			const listed = `${provider}/${id}`;
			expect(getBundledModel(provider, id)).toBeDefined();
			const credentials = { ["api" + "Key"]: "gateway-key" };
			writeRawModelsJson({
				[provider]: { baseUrl: "https://gateway.example/v1", ...credentials },
			});
			const roster = (listingId: string) =>
				new ModelRegistry(authStorage, modelsJsonPath, {
					fetch: async request => {
						const url = new URL(String(request));
						if (url.host === "catalog.stencil.so") return Response.json({});
						if (url.host !== "gateway.example") throw new Error(`Unexpected discovery host: ${url.host}`);
						return Response.json({ data: [{ id: listingId, ...entry }] });
					},
				});

			const prefixed = roster(listed);
			await prefixed.refreshProvider(provider, "online");
			const model = prefixed.find(provider, listed);
			if (input) expect(model?.input.join(",")).toBe(input);
			expect(model && (model.requestModelId ?? model.id)).toBe(listed);

			// Control: the bare listing at the same gateway is the bare row, sent under the bare id.
			const bare = roster(id);
			await bare.refreshProvider(provider, "online");
			const bareModel = bare.find(provider, id);
			expect(bareModel && (bareModel.requestModelId ?? bareModel.id)).toBe(id);
		},
	);

	test("offers an unbundled OpenAI model a gateway lists only under `openai/`, sent under that id", async () => {
		// A LiteLLM gateway lists GPT-6.9 Astra only as `openai/gpt-6.9-astra`. The catalog does not
		// bundle it: the family check and the OpenAI id filter admit it by the id it names without the
		// prefix, and the row keeps the listed id.
		expect(getBundledModel("openai", "gpt-6.9-astra")).toBeUndefined();
		const credentials = { ["api" + "Key"]: "gateway-key" };
		writeRawModelsJson({
			openai: { baseUrl: "https://gateway.example/v1", ...credentials },
		});
		const registry = new ModelRegistry(authStorage, modelsJsonPath, {
			fetch: async input => {
				const url = new URL(String(input));
				if (url.host === "catalog.stencil.so") return Response.json({});
				if (url.host !== "gateway.example") throw new Error(`Unexpected discovery host: ${url.host}`);
				return Response.json({ data: [{ id: "openai/gpt-6.9-astra" }] });
			},
		});

		await registry.refreshProvider("openai", "online");
		const model = registry.find("openai", "openai/gpt-6.9-astra");
		expect(model?.api).toBe("openai-responses");
		expect(model && (model.requestModelId ?? model.id)).toBe("openai/gpt-6.9-astra");
		expect(registry.find("openai", "gpt-6.9-astra")).toBeUndefined();
		if (!model) throw new Error("openai/gpt-6.9-astra is not offered");
		expect(await sentWireModel(model)).toBe("openai/gpt-6.9-astra");
	});

	test.each([
		{ listing: "under the provider's prefix", prefix: "moonshot/" },
		{ listing: "bare", prefix: "" },
	])("collapses an unbundled thinking pair listed $listing onto the ids the gateway listed", async ({ prefix }) => {
		// A pair the bundle does not know collapses at discovery onto the base the gateway listed:
		// `off` routes to it and the efforts to its `-thinking` row, each under the id the gateway listed.
		const base = "kimi-k9-preview";
		expect(getBundledModel("moonshot", base)).toBeUndefined();
		const credentials = { ["api" + "Key"]: "gateway-key" };
		writeRawModelsJson({
			moonshot: { baseUrl: "https://gateway.example/v1", ...credentials },
		});
		const registry = new ModelRegistry(authStorage, modelsJsonPath, {
			fetch: async input => {
				const url = new URL(String(input));
				if (url.host === "catalog.stencil.so") return Response.json({});
				if (url.host !== "gateway.example") throw new Error(`Unexpected discovery host: ${url.host}`);
				return Response.json({ data: [{ id: `${prefix}${base}` }, { id: `${prefix}${base}-thinking` }] });
			},
		});

		await registry.refreshProvider("moonshot", "online");
		const model = registry.find("moonshot", `${prefix}${base}`);
		const routes = Object.entries(model?.thinking?.effortRouting ?? {});
		expect(routes).toContainEqual(["off", `${prefix}${base}`]);
		expect(routes.some(([effort, wire]) => effort !== "off" && wire === `${prefix}${base}-thinking`)).toBe(true);
		expect(providerIds(registry, "moonshot").filter(id => id.includes(`${base}-thinking`))).toEqual([]);
	});

	test.each([
		{
			// A runner's id listed under the provider's prefix is a chat row of its own, sent as listed.
			listing: "DeepInfra's TTS runner id under the provider's prefix",
			provider: "deepinfra",
			runner: "hexgrad/Kokoro-82M",
			id: "deepinfra/hexgrad/Kokoro-82M",
			api: "openai-completions",
			listed: ["deepinfra/hexgrad/Kokoro-82M"],
			wire: "deepinfra/hexgrad/Kokoro-82M",
		},
		{
			listing: "DeepInfra's TTS runner bare",
			provider: "deepinfra",
			runner: "hexgrad/Kokoro-82M",
			id: "hexgrad/Kokoro-82M",
			api: "openai-speech",
			listed: ["hexgrad/Kokoro-82M"],
			wire: "hexgrad/Kokoro-82M",
		},
		{
			// The judge's target is listed only under the prefix: the authored judge is served by that
			// listing and sent under it.
			listing: "OpenAI's decisions judge, its target under the provider's prefix",
			provider: "openai",
			runner: "gpt-6-luna-decisions",
			id: "gpt-6-luna-decisions",
			api: "openai-decisions",
			listed: ["openai/gpt-6-luna-decisions", "openai/gpt-6-luna"],
			wire: "openai/gpt-6-luna",
		},
		{
			// The judge listed under the prefix is a row of its own: a judge by its bare id's catalog
			// kind, sent under its listed id.
			listing: "OpenAI's decisions judge listed under the provider's prefix",
			provider: "openai",
			runner: "gpt-6-luna-decisions",
			id: "openai/gpt-6-luna-decisions",
			api: "openai-decisions",
			listed: ["openai/gpt-6-luna-decisions", "openai/gpt-6-luna"],
			wire: "openai/gpt-6-luna-decisions",
		},
		{
			// The judge is listed bare and its target only under the prefix. The endpoint's list is the
			// roster, so the listed judge keeps its authored target, as an alias listed without its
			// target does.
			listing: "OpenAI's decisions judge bare, its target only under the provider's prefix",
			provider: "openai",
			runner: "gpt-6-luna-decisions",
			id: "gpt-6-luna-decisions",
			api: "openai-decisions",
			listed: ["gpt-6-luna-decisions", "openai/gpt-6-luna"],
			wire: "gpt-6-luna",
		},
	])(
		"keeps an authored runner apart from a chat listing, $listing, and sends it as the gateway lists it",
		async ({ provider, runner, id, api, listed, wire }) => {
			// An authored runner (its own speech route, an alias) is not replaced by a chat listing of
			// its id, and each row goes out under the id the gateway listed, once: a restart that merges
			// the cached row again does not add it twice. A listing under the provider's prefix is a
			// row of its own.
			expect(getBundledModel(provider, runner)).toBeDefined();
			const credentials = { ["api" + "Key"]: "gateway-key" };
			writeRawModelsJson({
				[provider]: { baseUrl: "https://gateway.example/v1", ...credentials },
			});
			const registry = (catalogStatus: number) =>
				new ModelRegistry(authStorage, modelsJsonPath, {
					fetch: async input => {
						const url = new URL(String(input));
						if (url.host === "catalog.stencil.so") return Response.json({}, { status: catalogStatus });
						if (url.host !== "gateway.example") throw new Error(`Unexpected discovery host: ${url.host}`);
						return Response.json({
							data: listed.map(listedId => ({ id: listedId, metadata: { tags: ["chat"] } })),
						});
					},
				});

			for (const catalogStatus of [200, 503]) {
				const current = registry(catalogStatus);
				await current.refreshProvider(provider, "online");
				await current.refreshProvider(provider, "online");
				const model = current.find(provider, id);
				expect(model?.api).toBe(api);
				expect(model?.requestModelId ?? model?.id).toBe(wire);
			}
		},
	);

	test.each([
		{
			runner: "OpenAI's decisions judge, its target listed only under the prefix, then bare",
			provider: "openai",
			id: "gpt-6-luna-decisions",
			before: ["openai/gpt-6-luna"],
			after: ["gpt-6-luna-decisions", "gpt-6-luna"],
			wire: "gpt-6-luna",
		},
		{
			runner: "OpenAI's decisions judge, its target listed bare, then only under the prefix",
			provider: "openai",
			id: "gpt-6-luna-decisions",
			before: ["gpt-6-luna-decisions", "gpt-6-luna"],
			after: ["openai/gpt-6-luna"],
			wire: "openai/gpt-6-luna",
		},
		{
			runner: "DeepInfra's TTS runner, its id listed prefixed then bare",
			provider: "deepinfra",
			id: "hexgrad/Kokoro-82M",
			before: ["deepinfra/hexgrad/Kokoro-82M"],
			after: ["hexgrad/Kokoro-82M"],
			wire: "hexgrad/Kokoro-82M",
		},
	])(
		"sends $runner as the endpoint lists it now, with the shared catalog down",
		async ({ provider, id, before, after, wire }) => {
			// With the shared catalog down, a restart merges the runner from the cache. The endpoint's
			// current listing, not the cached wire id, says what the runner is sent as: the judge's
			// target, bare or under the provider's prefix, serves the unlisted judge.
			const bundled = getBundledModel(provider, id);
			expect(bundled).toBeDefined();
			const credentials = { ["api" + "Key"]: "gateway-key" };
			writeRawModelsJson({
				[provider]: { baseUrl: "https://gateway.example/v1", ...credentials },
			});
			const registry = (listed: readonly string[]) =>
				new ModelRegistry(authStorage, modelsJsonPath, {
					fetch: async input => {
						const url = new URL(String(input));
						if (url.host === "catalog.stencil.so") return Response.json({}, { status: 503 });
						if (url.host !== "gateway.example") throw new Error(`Unexpected discovery host: ${url.host}`);
						return Response.json({
							data: listed.map(listedId => ({ id: listedId, metadata: { tags: ["chat"] } })),
						});
					},
				});

			await registry(before).refreshProvider(provider, "online");
			const restarted = registry(after);
			await restarted.refreshProvider(provider, "online");
			const model = restarted.find(provider, id);
			expect(model?.api).toBe(bundled?.api);
			expect(model?.requestModelId ?? model?.id).toBe(wire);
		},
	);

	/** The `model` field of the first request `model` sends; the request is answered with an error. */
	async function sentWireModel(model: Model, reasoning?: Effort): Promise<unknown> {
		const sent: unknown[] = [];
		const fetch: FetchImpl = async (_input, init) => {
			const body: unknown = JSON.parse(String(init?.body));
			sent.push(body && typeof body === "object" && "model" in body ? body.model : undefined);
			return Response.json({ error: { message: "captured" } }, { status: 400 });
		};
		await streamSimple(
			model,
			{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
			{ apiKey: gatewayPlaceholderKey, fetch, ...(reasoning ? { reasoning } : {}) },
		).result();
		return sent[0];
	}

	/** The JSON body of the first request `model` sends; the request is answered with an error. */
	async function sentRequestBody(model: Model, reasoning?: Effort): Promise<Record<string, unknown>> {
		const sent: Record<string, unknown>[] = [];
		const fetch: FetchImpl = async (_input, init) => {
			sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
			return Response.json({ error: { message: "captured" } }, { status: 400 });
		};
		await streamSimple(
			model,
			{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
			{ apiKey: gatewayPlaceholderKey, fetch, ...(reasoning ? { reasoning } : {}) },
		).result();
		return sent[0] ?? {};
	}

	test("offers an authored chat alias and its target listed under the provider's prefix as rows of their own", async () => {
		// `gpt-5.6-sol-pro` is GPT-5.6 Sol asked for pro reasoning. A gateway listing the alias and its
		// target under `openai/` lists two models: each is its own row and is sent under its own listed
		// id. The catalog's alias stays available by its exact name and sends its authored target.
		expect(getBundledModel("openai", "gpt-5.6-sol-pro")?.requestModelId).toBe("gpt-5.6-sol");
		const credentials = { ["api" + "Key"]: "gateway-key" };
		writeRawModelsJson({
			openai: { baseUrl: "https://gateway.example/v1", ...credentials },
		});
		const registry = new ModelRegistry(authStorage, modelsJsonPath, {
			fetch: async input => {
				const url = new URL(String(input));
				if (url.host === "catalog.stencil.so") return Response.json({});
				if (url.host !== "gateway.example") throw new Error(`Unexpected discovery host: ${url.host}`);
				return Response.json({ data: [{ id: "openai/gpt-5.6-sol-pro" }, { id: "openai/gpt-5.6-sol" }] });
			},
		});

		await registry.refreshProvider("openai", "online");
		const wire = (id: string) => {
			const model = registry.find("openai", id);
			return model && (model.requestModelId ?? model.id);
		};
		expect({
			alias: wire("openai/gpt-5.6-sol-pro"),
			target: wire("openai/gpt-5.6-sol"),
			catalogAlias: wire("gpt-5.6-sol-pro"),
		}).toEqual({ alias: "openai/gpt-5.6-sol-pro", target: "openai/gpt-5.6-sol", catalogAlias: "gpt-5.6-sol" });
		const model = registry.find("openai", "openai/gpt-5.6-sol-pro");
		if (!model) throw new Error("the prefixed alias is not offered");
		expect(await sentWireModel(model)).toBe("openai/gpt-5.6-sol-pro");
	});

	test("offers a prefixed-only listing under its listed id, with no bundled effort routing", async () => {
		// The bundled row routes thinking efforts to the `-thinking` variant by bare id. A gateway
		// listing both under `aimlapi/` lists a pair the bundle does not know: neither borrows the
		// bundled routing, and each is a row of its own that sends its listed id.
		const listed = "aimlapi/baidu/ernie-4-5-21b-a3b";
		const bundled = getBundledModel("aimlapi", "baidu/ernie-4-5-21b-a3b");
		expect(bundled?.thinking?.effortRouting?.off).toBe("baidu/ernie-4-5-21b-a3b");
		const credentials = { ["api" + "Key"]: "gateway-key" };
		writeRawModelsJson({
			aimlapi: { baseUrl: "https://gateway.example/v1", ...credentials },
		});
		const registry = new ModelRegistry(authStorage, modelsJsonPath, {
			fetch: async input => {
				const url = new URL(String(input));
				if (url.host === "catalog.stencil.so") return Response.json({});
				if (url.host !== "gateway.example") throw new Error(`Unexpected discovery host: ${url.host}`);
				return Response.json({ data: [{ id: listed }, { id: `${listed}-thinking` }] });
			},
		});

		await registry.refreshProvider("aimlapi", "online");
		const model = registry.find("aimlapi", listed);
		expect(model && (model.requestModelId ?? model.id)).toBe(listed);
		expect(model?.thinking?.effortRouting).toBeUndefined();
		// The variant's selector sends only an id the endpoint listed.
		const variant = registry.find("aimlapi", `${listed}-thinking`);
		expect([listed, `${listed}-thinking`]).toContain(variant ? (variant.requestModelId ?? variant.id) : "");
	});

	test.each([
		{ listing: "under the provider's prefix", listed: "aimlapi/baidu/ernie-4-5-21b-a3b", catalogRow: false },
		{ listing: "bare", listed: "baidu/ernie-4-5-21b-a3b", catalogRow: true },
	])(
		"offers no effort whose variant the gateway does not list, base listed $listing",
		async ({ listed, catalogRow }) => {
			// Every effort of the bundled row goes to the `-thinking` variant. A gateway listing only the
			// base cannot serve them: the bare base offers no effort and sends no effort to itself, which
			// does not reason. A base listed under the prefix is a row of its own and borrows no route.
			const bundled = getBundledModel("aimlapi", "baidu/ernie-4-5-21b-a3b");
			expect(bundled?.reasoning).toBe(true);
			expect(bundled?.thinking?.effortRouting?.high).toBe("baidu/ernie-4-5-21b-a3b-thinking");
			const credentials = { ["api" + "Key"]: "gateway-key" };
			writeRawModelsJson({
				aimlapi: { baseUrl: "https://gateway.example/v1", ...credentials },
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath, {
				fetch: async input => {
					const url = new URL(String(input));
					if (url.host === "catalog.stencil.so") return Response.json({});
					if (url.host !== "gateway.example") throw new Error(`Unexpected discovery host: ${url.host}`);
					return Response.json({ data: [{ id: listed }] });
				},
			});

			await registry.refreshProvider("aimlapi", "online");
			const model = registry.find("aimlapi", listed);
			if (!model) throw new Error("the base is not offered");
			expect(model.thinking?.effortRouting).toBeUndefined();
			const body = await sentRequestBody(model, Effort.High);
			expect(body.model).toBe(listed);
			if (catalogRow) {
				expect(model.reasoning).toBe(false);
				expect(model.thinking?.efforts ?? []).toEqual([]);
				expect(Object.keys(body).filter(key => key.includes("reasoning"))).toEqual([]);
			}
		},
	);

	test.each([
		{ patch: "reasoning", override: { reasoning: true } },
		{ patch: "thinking", override: { thinking: { mode: "effort", efforts: ["low", "medium", "high"] } } },
		{
			patch: "reasoning and thinking",
			override: { reasoning: true, thinking: { mode: "effort", efforts: ["low", "medium", "high"] } },
		},
	])(
		"a configured $patch override makes a row reason whose effort variants the gateway does not list",
		async ({ override }) => {
			// The gateway lists only the base, so discovery leaves the row with no effort and
			// no reasoning (the test above). A configured capability outranks that verdict: the
			// row reasons, and a high-effort request names the listed base with the effort.
			const listed = "baidu/ernie-4-5-21b-a3b";
			const credentials = { ["api" + "Key"]: "gateway-key" };
			writeRawModelsJson({
				aimlapi: {
					baseUrl: "https://gateway.example/v1",
					...credentials,
					modelOverrides: { [listed]: override },
				},
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath, {
				fetch: async input => {
					const url = new URL(String(input));
					if (url.host === "catalog.stencil.so") return Response.json({});
					if (url.host !== "gateway.example") throw new Error(`Unexpected discovery host: ${url.host}`);
					return Response.json({ data: [{ id: listed }] });
				},
			});

			await registry.refreshProvider("aimlapi", "online");
			const model = registry.find("aimlapi", listed);
			if (!model) throw new Error("the base is not offered");
			expect(model.reasoning).toBe(true);
			expect(model.thinking?.efforts ?? []).toContain(Effort.High);
			expect(model.thinking?.effortRouting).toBeUndefined();
			const body = await sentRequestBody(model, Effort.High);
			expect(body.model).toBe(listed);
			expect(body.reasoning_effort).toBe("high");
		},
	);

	test.each([
		{
			patch: "reasoning",
			row: "whose effort variants the gateway does not list",
			listed: "baidu/ernie-4-5-21b-a3b",
			override: { reasoning: true },
			efforts: [],
		},
		{
			patch: "thinking",
			row: "whose effort variants the gateway does not list",
			listed: "baidu/ernie-4-5-21b-a3b",
			override: { thinking: { mode: "effort", efforts: ["low", "medium", "high"] } },
			efforts: [Effort.Low, Effort.Medium, Effort.High],
		},
		{
			patch: "reasoning",
			row: "with no effort variants",
			listed: "Qwen/Qwen2.5-7B-Instruct-Turbo",
			override: { reasoning: true },
			efforts: [],
		},
	])(
		"a configured $patch override keeps the provider's trustExplicitThinkingOnly on a row $row",
		async ({ listed, override, efforts }) => {
			// The provider's compat says to trust only configured thinking. A model override lifts
			// only discovery's verdict that no effort route is listed: the row reasons as configured,
			// the provider's restriction stays, and no effort is derived beyond what is configured.
			const credentials = { ["api" + "Key"]: "gateway-key" };
			writeRawModelsJson({
				aimlapi: {
					baseUrl: "https://gateway.example/v1",
					...credentials,
					compat: { trustExplicitThinkingOnly: true },
					modelOverrides: { [listed]: override },
				},
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath, {
				fetch: async input => {
					const url = new URL(String(input));
					if (url.host === "catalog.stencil.so") return Response.json({});
					if (url.host !== "gateway.example") throw new Error(`Unexpected discovery host: ${url.host}`);
					return Response.json({ data: [{ id: listed }] });
				},
			});

			await registry.refreshProvider("aimlapi", "online");
			const model = registry.find("aimlapi", listed);
			if (!model) throw new Error("the listed model is not offered");
			expect(model.reasoning).toBe(true);
			expect((model.compatConfig as OpenAICompat | undefined)?.trustExplicitThinkingOnly).toBe(true);
			expect(model.thinking?.efforts ?? []).toEqual(efforts);
		},
	);

	test("a configured reasoning override keeps the trustExplicitThinkingOnly of a CoralBricks listing", async () => {
		// CoralBricks declares the row does not reason, so the catalog keeps only explicit
		// thinking for it. That is not discovery's no-listed-effort verdict: a configured
		// `reasoning: true` turns reasoning on but derives no effort.
		const listed = "deepseek-v4.1-flash-fast";
		const credentials = { ["api" + "Key"]: "gateway-key" };
		writeRawModelsJson({
			coralbricks: {
				baseUrl: "https://gateway.example/v1",
				...credentials,
				modelOverrides: { [listed]: { reasoning: true } },
			},
		});
		const declared = { supports_chat: true, supports_image_input: false, supports_reasoning: false };
		const registry = new ModelRegistry(authStorage, modelsJsonPath, {
			fetch: async input => {
				const url = new URL(String(input));
				if (url.host === "catalog.stencil.so") return Response.json({});
				if (url.host !== "gateway.example") throw new Error(`Unexpected discovery host: ${url.host}`);
				return Response.json({ data: [{ id: listed, ...declared }] });
			},
		});

		await registry.refreshProvider("coralbricks", "online");
		const model = registry.find("coralbricks", listed);
		if (!model) throw new Error("the listed model is not offered");
		expect(model.reasoning).toBe(true);
		expect((model.compatConfig as OpenAICompat | undefined)?.trustExplicitThinkingOnly).toBe(true);
		expect(model.thinking?.efforts ?? []).toEqual([]);
	});

	test("sends a bare listing no effort to its variant listed only under the prefix", async () => {
		// The base is listed bare and its thinking variant only as `aimlapi/...-thinking`. That listing
		// is a model of its own, so the bare base has no listed variant to route an effort to: a
		// high-effort request goes to the base, which does not reason, and the prefixed variant is
		// offered under its own listed id.
		const credentials = { ["api" + "Key"]: "gateway-key" };
		writeRawModelsJson({
			aimlapi: { baseUrl: "https://gateway.example/v1", ...credentials },
		});
		const registry = new ModelRegistry(authStorage, modelsJsonPath, {
			fetch: async input => {
				const url = new URL(String(input));
				if (url.host === "catalog.stencil.so") return Response.json({});
				if (url.host !== "gateway.example") throw new Error(`Unexpected discovery host: ${url.host}`);
				return Response.json({
					data: [{ id: "baidu/ernie-4-5-21b-a3b" }, { id: "aimlapi/baidu/ernie-4-5-21b-a3b-thinking" }],
				});
			},
		});

		await registry.refreshProvider("aimlapi", "online");
		const model = registry.find("aimlapi", "baidu/ernie-4-5-21b-a3b");
		if (!model) throw new Error("the base is not offered");
		expect(model.reasoning).toBe(false);
		expect(await sentWireModel(model, Effort.High)).toBe("baidu/ernie-4-5-21b-a3b");
		expect(await sentWireModel(model)).toBe("baidu/ernie-4-5-21b-a3b");
		const variant = registry.find("aimlapi", "aimlapi/baidu/ernie-4-5-21b-a3b-thinking");
		if (!variant) throw new Error("the prefixed variant is not offered");
		expect(await sentWireModel(variant)).toBe("aimlapi/baidu/ernie-4-5-21b-a3b-thinking");
	});

	test.each([
		{
			// The base is listed under `aimlapi/`, its thinking variant bare: the prefixed base is its
			// own row, so a high-effort request goes to it, not to the bare variant.
			sibling: "an effort variant",
			provider: "aimlapi",
			id: "aimlapi/baidu/ernie-4-5-21b-a3b",
			listing: ["aimlapi/baidu/ernie-4-5-21b-a3b", "baidu/ernie-4-5-21b-a3b-thinking"],
			reasoning: Effort.High,
			wire: "aimlapi/baidu/ernie-4-5-21b-a3b",
		},
		{
			// The pro alias is listed under `openai/`, its target bare: the prefixed alias is its own
			// row and is sent under its own listed id.
			sibling: "an alias's target",
			provider: "openai",
			id: "openai/gpt-5.6-sol-pro",
			listing: ["openai/gpt-5.6-sol-pro", "gpt-5.6-sol"],
			reasoning: undefined,
			wire: "openai/gpt-5.6-sol-pro",
		},
	])(
		"sends a prefixed listing under its own id, not to its bare sibling, $sibling",
		async ({ provider, id, listing, reasoning, wire }) => {
			const credentials = { ["api" + "Key"]: "gateway-key" };
			writeRawModelsJson({
				[provider]: { baseUrl: "https://gateway.example/v1", ...credentials },
			});
			const registry = new ModelRegistry(authStorage, modelsJsonPath, {
				fetch: async input => {
					const url = new URL(String(input));
					if (url.host === "catalog.stencil.so") return Response.json({});
					if (url.host !== "gateway.example") throw new Error(`Unexpected discovery host: ${url.host}`);
					return Response.json({ data: listing.map(listed => ({ id: listed })) });
				},
			});

			await registry.refreshProvider(provider, "online");
			const model = registry.find(provider, id);
			if (!model) throw new Error(`${provider}/${id} is not offered`);
			expect(await sentWireModel(model, reasoning)).toBe(wire);
		},
	);

	test("keeps a provider's own-prefixed ids when its catalog names them that way", async () => {
		// NVIDIA's catalog ids carry `nvidia/` themselves, so a redirected roster
		// listing them is not a doubled selector and keeps the id it listed.
		const bundled = getBundledModel("nvidia", "nvidia/llama-3.1-nemotron-70b-instruct");
		expect(bundled).toBeDefined();
		const credentials = { ["api" + "Key"]: "gateway-key" };
		writeRawModelsJson({
			nvidia: { baseUrl: "https://gateway.example/v1", ...credentials },
		});
		const registry = new ModelRegistry(authStorage, modelsJsonPath, {
			fetch: async input => {
				const url = new URL(String(input));
				if (url.host === "catalog.stencil.so") return Response.json({});
				if (url.host !== "gateway.example") throw new Error(`Unexpected discovery host: ${url.host}`);
				return Response.json({ data: [{ id: "nvidia/llama-3.1-nemotron-70b-instruct" }] });
			},
		});

		await registry.refreshProvider("nvidia", "online");
		expect(registry.find("nvidia", "nvidia/llama-3.1-nemotron-70b-instruct")).toBeDefined();
		expect(registry.find("nvidia", "llama-3.1-nemotron-70b-instruct")).toBeUndefined();
	});

	test("keeps a Groq catalog id named under its own prefix whole at a redirect", async () => {
		// Groq's catalog names `groq/compound` with its own prefix, and the id classifies
		// as no family: the listing keeps its id and its endpoint-reported window.
		const bundled = getBundledModel("groq", "groq/compound");
		expect(bundled?.contextWindow).not.toBe(65_536);
		const credentials = { ["api" + "Key"]: "gateway-key" };
		writeRawModelsJson({
			groq: { baseUrl: "https://gateway.example/v1", ...credentials },
		});
		const registry = new ModelRegistry(authStorage, modelsJsonPath, {
			fetch: async input => {
				const url = new URL(String(input));
				if (url.host === "catalog.stencil.so") return Response.json({});
				if (url.host !== "gateway.example") throw new Error(`Unexpected discovery host: ${url.host}`);
				return Response.json({ data: [{ id: "groq/compound", context_length: 65_536 }] });
			},
		});

		await registry.refreshProvider("groq", "online");
		const model = registry.find("groq", "groq/compound");
		expect(model?.contextWindow).toBe(65_536);
		expect(model?.requestModelId ?? model?.id).toBe("groq/compound");
		expect(registry.find("groq", "compound")).toBeUndefined();
	});

	test("offers a model listed both bare and prefixed as two rows, the bare one with the bundled image input", async () => {
		// The gateway lists a catalog model under the `anthropic/` prefix and bare, the prefixed id
		// first. Each listing is its own row: the bare one keeps the bundled row's image input, and the
		// prefixed one is sent under its listed id.
		const bundled = getBundledModel("anthropic", "claude-opus-5-5");
		expect(bundled).toBeDefined();
		expect(bundled?.input).toContain("image");
		const credentials = { ["api" + "Key"]: "gateway-key" };
		writeRawModelsJson({ anthropic: { baseUrl: "https://gateway.example/v1", ...credentials } });
		const registry = newRegistry(async (input, init) => {
			const url = new URL(String(input));
			if (url.host === "catalog.stencil.so") return Response.json({});
			if (url.host !== "gateway.example") throw new Error(`Unexpected discovery host: ${url.host}`);
			if (new Headers(init?.headers).get("x-api-key") === "gateway-key") {
				return Response.json({ data: [{ id: "anthropic/claude-opus-5-5" }, { id: "claude-opus-5-5" }] });
			}
			throw new Error(`Unexpected discovery headers for ${url}`);
		});
		await registry.refreshProvider("anthropic", "online");
		expect(registry.find("anthropic", "claude-opus-5-5")?.input).toContain("image");
		const prefixed = registry.find("anthropic", "anthropic/claude-opus-5-5");
		expect(prefixed && (prefixed.requestModelId ?? prefixed.id)).toBe("anthropic/claude-opus-5-5");
	});

	test("keeps a redirected provider's own catalog ids when they classify as no family", async () => {
		// Sakana's bundled ids (`fugu`, ...) classify as no family, so only catalog membership
		// marks them as its own. Its catalog entry makes discovery authoritative: the listed
		// model stays, the unlisted catalog rows go, and the foreign row is dropped. A provider
		// that takes its roster from the endpoint (Moonshot) keeps unlisted rows for their exact
		// selector, and Inception, whose ids are all so too, is disabled from 2026-12-29.
		expect(getBundledModel("sakana", "fugu")?.identity.class).toBe("unknown");
		expect(getBundledModel("sakana", "fugu-ultra")?.identity.class).toBe("unknown");
		const credentials = { ["api" + "Key"]: "gateway-key" };
		writeRawModelsJson({
			sakana: { baseUrl: "https://gateway.example/v1", ...credentials },
		});
		const registry = new ModelRegistry(authStorage, modelsJsonPath, {
			fetch: async input => {
				const url = new URL(String(input));
				if (url.host === "catalog.stencil.so") return Response.json({});
				if (url.host !== "gateway.example") throw new Error(`Unexpected discovery host: ${url.host}`);
				return Response.json({
					data: ["fugu", "gpt-proxy-model"].map(id => ({
						id,
						supported_endpoints: ["chat.completions"],
					})),
				});
			},
		});

		await registry.refreshProvider("sakana", "online");
		expect(registry.find("sakana", "fugu")).toBeDefined();
		expect(registry.find("sakana", "fugu-ultra")).toBeUndefined();
		expect(registry.find("sakana", "gpt-proxy-model")).toBeUndefined();
	});

	test("a polluted bare-id cache does not load when the built-in provider is redirected", () => {
		const foreignModel = {
			...getBundledModel("anthropic", "claude-sonnet-4-5")!,
			id: "openai/gpt-6-astra",
			name: "openai/gpt-6-astra",
		};
		cacheModels("anthropic", [foreignModel]);
		const credentials = { ["api" + "Key"]: "gateway-key" };
		writeRawModelsJson({ anthropic: { baseUrl: "https://gateway.example/v1", ...credentials } });
		const registry = newRegistry(async () => Response.json({}));
		expect(registry.find("anthropic", "openai/gpt-6-astra")).toBeUndefined();
	});

	test("a redirected built-in without a model list caches where the startup read looks", async () => {
		// Z.AI's manager has no model list of its own; its discovery reads only the shared
		// catalog. Redirected, it must write the endpoint-scoped namespace a restart reads,
		// not the vendor's.
		const gateway = "https://gateway.example/v1";
		expect(resolveModelCacheProviderId("zai", { baseUrl: gateway })).not.toBe("zai");
		const credentials = { ["api" + "Key"]: "gateway-key" };
		writeRawModelsJson({ zai: { baseUrl: gateway, ...credentials } });
		const fetch: FetchImpl = async input => {
			const url = new URL(String(input));
			if (url.host === "catalog.stencil.so") return Response.json({});
			throw new Error(`Unexpected discovery host: ${url.host}`);
		};

		await new ModelRegistry(authStorage, modelsJsonPath, { fetch }).refreshProvider("zai", "online");
		// The vendor's namespace stays as it was.
		expect(readModelCache("zai", 24 * 60 * 60 * 1000, Date.now, cacheDbPath)).toBeFalsy();

		// A restart reads the rows discovery wrote.
		const restarted = new ModelRegistry(authStorage, modelsJsonPath, { fetch });
		restarted.getAll();
		expect(restarted.getProviderDiscoveryState("zai")?.models.length).toBeGreaterThan(0);
	});

	test("a redirected provider that pins its own cache id keeps its full roster", async () => {
		const credentials = { ["api" + "Key"]: "cc-key" };
		writeRawModelsJson({ commandcode: { baseUrl: "https://cc.example/v1", ...credentials } });
		let modelsCalls = 0;
		const makeRegistry = () =>
			newRegistry(async input => {
				const url = new URL(String(input));
				if (url.host === "catalog.stencil.so") return Response.json({});
				if (url.host !== "cc.example") throw new Error(`Unexpected discovery host: ${url.host}`);
				modelsCalls += 1;
				return Response.json({ data: [{ id: "my-finetune" }, { id: "deepseek-ai/deepseek-r1" }] });
			});
		const registry = makeRegistry();
		await registry.refreshProvider("commandcode", "online");
		expect(registry.find("commandcode", "my-finetune")).toBeDefined();
		expect(registry.find("commandcode", "deepseek-ai/deepseek-r1")).toBeDefined();
		modelsCalls = 0;
		const restarted = makeRegistry();
		expect(restarted.find("commandcode", "my-finetune")).toBeDefined();
		expect(modelsCalls).toBe(0);
	});

	test.each(["gpt-6-luna", "openai/gpt-6-luna"])(
		"offers the Decisions judge for its listed target %s",
		async target => {
			const baseUrl = "https://gateway.example/v1";
			writeRawModelsJson({ openai: { baseUrl, ["api" + "Key"]: "gateway-key" } });
			const registry = new ModelRegistry(authStorage, modelsJsonPath, {
				fetch: async input =>
					new URL(String(input)).host === "gateway.example"
						? Response.json({ data: [{ id: target }] })
						: Response.json({}, { status: 503 }),
			});
			await registry.refreshProvider("openai", "online");
			for (const view of [registry, new ModelRegistry(authStorage, modelsJsonPath)]) {
				const judge = view
					.getAvailable("judge")
					.find(m => m.provider === "openai" && m.id === "gpt-6-luna-decisions");
				expect(judge).toMatchObject({ baseUrl, requestModelId: target });
			}
		},
	);

	test("a blank OpenCode Zen URL leaves the vendor judge request roots intact", async () => {
		const provider = "opencode-zen";
		writeRawModelsJson({ [provider]: { baseUrl: "   ", ["api" + "Key"]: "zen-key" } });
		const registry = new ModelRegistry(authStorage, modelsJsonPath, {
			fetch: async input =>
				String(input) === "https://opencode.ai/inference/v1/models"
					? Response.json({ data: [{ id: "glm-5" }] })
					: Response.json({}, { status: 503 }),
		});
		await registry.refreshProvider(provider, "online");
		const judges = registry.getAvailable("judge").filter(model => model.provider === provider);
		expect(judges.map(model => [model.id, model.baseUrl]).sort()).toEqual([
			["gemini-decision-1", "https://opencode.ai/inference/systemone"],
			["gpt-6-luna-decision", "https://opencode.ai/inference/systemone"],
			["jev-1.13", "https://opencode.ai/inference/systemone"],
			["jev-1.13-free", "https://opencode.ai/inference/systemone"],
			["jev-1.14", "https://opencode.ai/inference/systemone"],
		]);
	});

	test.each([
		{
			provider: "commandcode",
			listUrl: "https://api.commandcode.ai/provider/v1/models",
			listed: "glm-5",
			judge: "typesafe/jev",
			root: "https://api.commandcode.ai/provider",
		},
		{
			provider: "openai",
			listUrl: "https://api.openai.com/v1/models",
			listed: "gpt-4o",
			judge: "gpt-6-luna-decisions",
			root: "https://api.openai.com/v1",
		},
	])(
		"a blank $provider URL uses its vendor listing and cached judge",
		async ({ provider, listUrl, listed, judge, root }) => {
			writeRawModelsJson({ [provider]: { baseUrl: "   ", ["api" + "Key"]: "fixture-key" } });
			const urls: string[] = [];
			const registry = new ModelRegistry(authStorage, modelsJsonPath, {
				fetch: async input => {
					const url = String(input);
					if (url.startsWith("https://catalog.stencil.so/")) return Response.json({}, { status: 503 });
					urls.push(url);
					return Response.json({ data: [{ id: listed }] });
				},
			});
			await registry.refreshProvider(provider, "online");
			expect(urls).toEqual([listUrl]);
			expect(
				readModelCache(provider, 24 * 60 * 60 * 1000, Date.now, cacheDbPath)?.models.some(m => m.id === judge),
			).toBe(true);
			for (const view of [registry, new ModelRegistry(authStorage, modelsJsonPath)]) {
				expect(view.find(provider, judge)?.baseUrl).toBe(root);
			}
		},
	);

	test.each([
		"amazon-bedrock",
		"azure",
		"gitlab-duo",
		"minimax",
		"minimax-cn",
		"minimax-code",
		"minimax-code-cn",
		"modular",
		"snowflake",
	])("a blank %s URL keeps its bundled request roots, configured or registered", provider => {
		// These built-in providers have bundled models but no model manager. A blank URL is no
		// override: each model keeps the root it has when the field is omitted, never the whitespace.
		const credentials = { ["api" + "Key"]: "fixture-key" };
		const roots = (registry: ModelRegistry) =>
			Object.fromEntries(
				registry
					.getAll()
					.filter(model => model.provider === provider)
					.map(model => [model.id, model.baseUrl]),
			);
		writeRawModelsJson({ [provider]: credentials });
		const omitted = roots(new ModelRegistry(authStorage, modelsJsonPath));
		expect(Object.keys(omitted).length).toBeGreaterThan(0);
		expect(Object.values(omitted).some(root => root.trim() !== root)).toBe(false);

		writeRawModelsJson({ [provider]: { baseUrl: "   ", ...credentials } });
		const configured = roots(new ModelRegistry(authStorage, modelsJsonPath));
		writeRawModelsJson({ [provider]: credentials });
		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		registry.registerProvider(provider, { baseUrl: "   " });
		expect({ configured, registered: roots(registry) }).toEqual({ configured: omitted, registered: omitted });
	});

	test("a padded registered openai URL is trimmed for its listing and its rows", async () => {
		// A trailing space used to reach every request as `%20` before the appended path.
		const urls: string[] = [];
		const registry = new ModelRegistry(authStorage, modelsJsonPath, {
			fetch: async input => {
				const url = String(input);
				if (url.startsWith("https://catalog.stencil.so/")) return Response.json({}, { status: 503 });
				urls.push(url);
				return Response.json({ data: [{ id: "gpt-4o" }] });
			},
		});
		registry.registerProvider("openai", { baseUrl: " https://gw.example/v1 ", apiKey: fixturePlaceholderKey });
		await registry.refreshProvider("openai", "online");
		expect({ urls, root: registry.find("openai", "gpt-4o")?.baseUrl }).toEqual({
			urls: ["https://gw.example/v1/models"],
			root: "https://gw.example/v1",
		});
	});

	test.each([
		{ provider: "openai", listing: ["gpt-4o"] },
		{ provider: "openai", listing: ["gpt-4o", "gpt-6-luna-decisions", "openai/gpt-6-luna"] },
		{ provider: "opencode-zen", listing: ["glm-5"] },
		{
			provider: "opencode-zen",
			listing: [
				"glm-5",
				"jev-1.13",
				"opencode-zen/jev-1.13-free",
				"jev-1.14",
				"gemini-decision-1",
				"gpt-6-luna-decision",
			],
		},
		{ provider: "commandcode", listing: ["glm-5"] },
		{ provider: "commandcode", listing: ["glm-5", "typesafe/jev"] },
	])(
		"a completions-scoped gateway listing $listing keeps $provider's judges at the vendor, cold, refreshed and restarted",
		async ({ provider, listing }) => {
			// `api: openai-completions` sends only completions to the gateway (docs/models.md). A Decisions
			// or System One judge keeps its vendor root, which serves it listed or not: a row the gateway
			// lists under the judge's id neither hosts it nor renames its wire id.
			const vendorJudges: Record<string, readonly { id: string; wire: string; baseUrl: string }[]> = {
				openai: [{ id: "gpt-6-luna-decisions", wire: "gpt-6-luna", baseUrl: "https://api.openai.com/v1" }],
				"opencode-zen": ["gemini-decision-1", "gpt-6-luna-decision", "jev-1.13", "jev-1.13-free", "jev-1.14"].map(
					id => ({ id, wire: id, baseUrl: "https://opencode.ai/inference/systemone" }),
				),
				commandcode: [{ id: "typesafe/jev", wire: "typesafe/jev", baseUrl: "https://api.commandcode.ai/provider" }],
			};
			const config = {
				api: "openai-completions",
				baseUrl: "https://gateway.example/v1",
				["api" + "Key"]: "gateway-key",
			};
			writeRawModelsJson({ [provider]: config });
			// Under `transport: pi-native` the gateway's roster is its `GET /v1/pi/models` list of
			// omp's own rows (`fetchPiNativeModels`): here the catalog rows the listing names.
			const piNativeRoster = {
				models: listing.flatMap(id => {
					const bare = id.startsWith(`${provider}/`) ? id.slice(provider.length + 1) : id;
					const model = getBundledModel(provider as Parameters<typeof getBundledModel>[0], bare);
					return model ? [toPiNativeModelSpec(model)] : [];
				}),
			};
			const fetch: FetchImpl = async input => {
				const url = new URL(String(input));
				if (url.host !== "gateway.example") return Response.json({}, { status: 503 });
				return Response.json(
					url.pathname.endsWith("/v1/pi/models") ? piNativeRoster : { data: listing.map(id => ({ id })) },
				);
			};
			const offline: FetchImpl = async input => {
				throw new Error(`Unexpected request: ${String(input)}`);
			};
			const offered = (
				stage: string,
				registry: ModelRegistry,
			): { stage: string; judges: readonly { id: string; wire: string; baseUrl: string }[] } => ({
				stage,
				judges: registry
					.getAvailable("judge")
					.filter(model => model.provider === provider)
					.map(model => ({ id: model.id, wire: model.requestModelId ?? model.id, baseUrl: model.baseUrl }))
					.sort((left, right) => left.id.localeCompare(right.id)),
			});
			const judges = vendorJudges[provider]!;

			const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch });
			expect(offered("cold", registry)).toEqual({ stage: "cold", judges });
			await registry.refreshProvider(provider, "online");
			expect(offered("refreshed", registry)).toEqual({ stage: "refreshed", judges });
			const restarted = new ModelRegistry(authStorage, modelsJsonPath, { fetch: offline });
			expect(offered("restarted", restarted)).toEqual({ stage: "restarted", judges });
			// The same URL with pi-native is provider-wide (docs/models.md): every row rides the gateway, a
			// judge included. Its list prunes only unlisted chat rows (the registry's "roster" scope), so a
			// chat-only list offers the provider's bundled judges, as a list that names them does.
			writeRawModelsJson({ [provider]: { ...config, transport: "pi-native" } });
			const atGateway = (stage: string, registry: ModelRegistry) => ({
				stage,
				judges: offered(stage, registry).judges.map(({ id, baseUrl }) => ({ id, baseUrl })),
			});
			const gatewayJudges = judges.map(({ id }) => ({ id, baseUrl: config.baseUrl }));
			const wide = new ModelRegistry(authStorage, modelsJsonPath, { fetch });
			await wide.refreshProvider(provider, "online");
			expect(atGateway("pi-native", wide)).toEqual({ stage: "pi-native", judges: gatewayJudges });
			// A normal restart while the gateway is down, with the startup cache hydration a session runs
			// (`createStartupModelCacheHydrator`), offers the same bundled judges. That pass skips a pi-native
			// provider, so OpenCode Zen, whose cache only its resolved key reads, restarts from its bundle.
			const wideRestarted = new ModelRegistry(authStorage, modelsJsonPath, { fetch: offline });
			await wideRestarted.createStartupModelCacheHydrator()();
			expect(atGateway("pi-native restarted", wideRestarted)).toEqual({
				stage: "pi-native restarted",
				judges: gatewayJudges,
			});

			// Return to the narrower scope without refreshing. Its cache must not restore
			// a gateway root or a gateway spelling for the vendor's judge.
			writeRawModelsJson({ [provider]: config });
			const narrowed = new ModelRegistry(authStorage, modelsJsonPath, { fetch: offline });
			expect(offered("scope changed", narrowed)).toEqual({ stage: "scope changed", judges });
		},
	);

	test.each([
		// J-scope-out: the new scope no longer sends the seed's API to the gateway, while the row the
		// gateway's list warmed still holds it at the gateway root. The vendor is a cold destination: no
		// list was read there, so the seed's bundled row (its authored root and wire id) is what it offers.
		// A regression guard whose witness is the mutant M-scope-keep (the cached row wins for a seed the
		// scope moved out of the gateway), not the baseline: the gate's listing tag also dropped that row.
		{
			name: "unscoped to completions-scoped",
			from: {},
			to: { api: "openai-completions" },
			seed: "gpt-6-luna-decisions",
			route: "vendor",
		},
		{
			name: "Decisions-scoped to completions-scoped",
			from: { api: "openai-decisions" },
			to: { api: "openai-completions" },
			seed: "gpt-6-luna-decisions",
			route: "vendor",
		},
		{
			name: "unscoped to Decisions-scoped",
			from: {},
			to: { api: "openai-decisions" },
			seed: "daybreak-red-latest",
			route: "vendor",
		},
		// J-scope-in (control): the new scope still sends the judge's API to the gateway, so its cached row
		// is kept, root and listed wire id included.
		{
			name: "unscoped to Decisions-scoped",
			from: {},
			to: { api: "openai-decisions" },
			seed: "gpt-6-luna-decisions",
			route: "gateway",
		},
		{
			name: "Decisions-scoped to unscoped",
			from: { api: "openai-decisions" },
			to: {},
			seed: "gpt-6-luna-decisions",
			route: "gateway",
		},
	] as const)(
		"a restart after an OpenAI scope change, $name, offers $seed from the $route",
		async ({ from, to, seed, route }) => {
			// One address and one key: a scope change alone keeps the cache row they name, so a restart
			// still finds the row the gateway's list warmed. That row shows where a seed went under the
			// old scope only. The Decisions judge is listed under its target `openai/gpt-6-luna`, the
			// Responses seed Daybreak Red under its own id.
			const gateway = "https://gateway.example/v1";
			const credentials = { ["api" + "Key"]: "gateway-key" };
			const seeds = {
				"gpt-6-luna-decisions": { kind: "judge", listed: "openai/gpt-6-luna", bundled: "gpt-6-luna" },
				"daybreak-red-latest": { kind: "chat", listed: "daybreak-red-latest", bundled: "daybreak-red-latest" },
			} as const;
			const { kind, listed, bundled } = seeds[seed];
			const atGateway = [listed, gateway];
			const expected = route === "gateway" ? atGateway : [bundled, "https://api.openai.com/v1"];
			const fetch: FetchImpl = async input =>
				new URL(String(input)).host === "gateway.example"
					? Response.json({ data: [{ id: "gpt-4o" }, { id: "openai/gpt-6-luna" }, { id: "daybreak-red-latest" }] })
					: Response.json({}, { status: 503 });
			const offline: FetchImpl = async input => {
				throw new Error(`Unexpected request: ${String(input)}`);
			};
			// What the picker offers (`getAvailable`), not `find`: an exact lookup keeps a bundled row and
			// applies no picker filter.
			const offered = (stage: string, registry: ModelRegistry) => {
				const row = registry.getAvailable(kind).find(model => model.provider === "openai" && model.id === seed);
				return { stage, served: row && [row.requestModelId ?? row.id, row.baseUrl] };
			};

			writeRawModelsJson({ openai: { ...from, baseUrl: gateway, ...credentials } });
			const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch });
			await registry.refreshProvider("openai", "online");
			expect(offered("refreshed", registry)).toEqual({ stage: "refreshed", served: atGateway });
			// The warm row holds the gateway root: a restart under the same scope offers it from there.
			const warm = new ModelRegistry(authStorage, modelsJsonPath, { fetch: offline });
			expect(offered("warm restart", warm)).toEqual({ stage: "warm restart", served: atGateway });

			writeRawModelsJson({ openai: { ...to, baseUrl: gateway, ...credentials } });
			const restarted = new ModelRegistry(authStorage, modelsJsonPath, { fetch: offline });
			expect(offered("restarted", restarted)).toEqual({ stage: "restarted", served: expected });
			await restarted.refreshProvider("openai", "offline");
			expect(offered("offline refresh", restarted)).toEqual({ stage: "offline refresh", served: expected });
		},
	);

	test("a non-generated provider at a custom endpoint keeps its discovered model", async () => {
		writeRawModelsJson({ "lm-studio": { baseUrl: "https://gpu.example/v1" } });
		const registry = newRegistry(async input => {
			const url = new URL(String(input));
			if (url.host === "catalog.stencil.so") return Response.json({});
			if (url.host !== "gpu.example") throw new Error(`Unexpected discovery host: ${url.host}`);
			if (url.pathname === "/v1/models") return Response.json({ data: [{ id: "my-finetune" }] });
			return new Response("not found", { status: 404 });
		});
		await registry.refreshProvider("lm-studio", "online");
		expect(registry.find("lm-studio", "my-finetune")).toBeDefined();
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

	test("refreshIfStale picks up models another process discovered once the catalog is a TTL old", async () => {
		writeRawModelsJson({ gw: provider(GW, "openai-models-list") });
		let served = ["old-model"];
		const fetch = routes({ [`${GW}/v1/models`]: () => ({ data: served.map(id => ({ id })) }) });
		const startedAt = Date.now();
		const hour = 60 * 60 * 1000;
		try {
			setSystemTime(new Date(startedAt));
			const session = newRegistry(fetch);
			await session.refresh("online-if-uncached");

			// A later process (`omp models refresh`, a new session) sees the provider's new model.
			served = ["old-model", "new-model"];
			await newRegistry(fetch).refresh("online");

			setSystemTime(new Date(startedAt + 2 * hour - 1));
			expect(await session.refreshIfStale()).toBe(false);
			expect(session.find("gw", "new-model")).toBeUndefined();

			setSystemTime(new Date(startedAt + 2 * hour));
			session.suppressSelector("gw/old-model", startedAt + 3 * hour);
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

	test("a configured discovery entry's key replaces its configured authorization header, whatever its case", async () => {
		writeRawModelsJson({
			vllm: provider(VLLM, "openai-models-list", {
				apiKey: "sk-1234",
				auth: "apiKey",
				headers: { authorization: "Bearer configured-header" },
			}),
		});
		const fetch = routes({ [`${VLLM}/models`]: { data: [{ id: "qwen3.6" }] } });
		const registry = newRegistry(fetch);
		await registry.refreshProvider("vllm");

		// One credential, the key: never the configured header joined to it.
		expect(auth(fetch.calls)).toEqual(["Bearer sk-1234"]);
		expect(providerIds(registry, "vllm")).toEqual(["qwen3.6"]);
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
	): Promise<Model> {
		const reference = buildModel({
			id: "host-pinned-model",
			name: "Host Pinned Model",
			provider: referenceProvider,
			api: "openai-completions",
			baseUrl: "https://pinned-host.example/v1",
			reasoning: true,
			input: ["text"],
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

	/**
	 * `id` as a `locked-gateway` provider served over `api` lists it through `discovery`: its row
	 * names `endpoint` and lists `efforts` (`undefined` lists no ladder), plus `extra`.
	 */
	async function discoveredGatewayModel(
		discovery: { type: string },
		api: Api,
		id: string,
		efforts: string[] | undefined,
		endpoint: string,
		extra: Record<string, unknown> = {},
	): Promise<Model> {
		writeRawModelsJson({
			"locked-gateway": { baseUrl: "http://127.0.0.1:9997", auth: "none", api, discovery },
		});
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:9997/v1/models") {
				return Response.json({
					data: [
						{
							id,
							object: "model",
							supported_endpoint_types: [endpoint],
							...(efforts && { supported_reasoning_levels: efforts.map(effort => ({ effort })) }),
							...extra,
						},
					],
				});
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: fetchMock });
		await registry.refresh();
		const model = registry.find("locked-gateway", id);
		if (!model) throw new Error(`expected ${id} through ${String(discovery.type)}`);
		return model;
	}

	/** The request body `streamSimple` builds for `model` with `options`, as `onPayload` receives it. */
	async function sentPayload(
		model: Model,
		options: { disableReasoning?: boolean; reasoning?: Effort },
	): Promise<Record<string, unknown>> {
		let payload: Record<string, unknown> | undefined;
		// `onPayload` has the body before the request is sent; a 400 ends the request there,
		// where an empty stream is retried as a dropped one.
		const fetch: FetchImpl = async () => Response.json({ error: { message: "captured" } }, { status: 400 });
		await streamSimple(
			model,
			{ messages: [{ role: "user", content: "Reply with exactly OK.", timestamp: Date.now() }] },
			{
				apiKey: "TEST_KEY",
				fetch,
				...options,
				onPayload: sent => {
					payload = sent as Record<string, unknown>;
				},
			},
		).result();
		if (!payload) throw new Error(`no request payload for ${model.provider}/${model.id}`);
		return payload;
	}

	/** The `thinkingConfig` a Gemini API or Vertex request carries. */
	const googleThinkingConfig = (payload: Record<string, unknown>) =>
		(payload.config as { thinkingConfig?: unknown } | undefined)?.thinkingConfig;

	test("a listed none lets thinking stop for a locked model through proxy and models-list discovery", async () => {
		// `o3` is locked by the catalog's rules; a gateway that lists `none` says thinking may stop,
		// so a thinking-off request sends `none` instead of being clamped to the lowest tier, unless
		// the row states `reasoning_required: true`. A model served over a Gemini API never sends
		// `none`, so it keeps its lock and the catalog's thinking mode.
		const discovered = discoveredGatewayModel;
		const thinkingOffEffort = async (model: Model) => {
			let payload: Record<string, unknown> | undefined;
			const chatFetch: FetchImpl = async (_input, init) => {
				payload = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>;
				const events = [
					{ id: "chatcmpl-locked", choices: [{ index: 0, delta: { role: "assistant", content: "OK" } }] },
					{ id: "chatcmpl-locked", choices: [{ index: 0, finish_reason: "stop", delta: {} }] },
				];
				const body = `${events.map(event => `data: ${JSON.stringify(event)}`).join("\n\n")}\n\ndata: [DONE]\n\n`;
				return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
			};
			// streamSimple applies the lock: a locked model's thinking-off request is clamped.
			await streamSimple(
				model,
				{ messages: [{ role: "user", content: "Reply with exactly OK.", timestamp: Date.now() }] },
				{ apiKey: "TEST_KEY", fetch: chatFetch, disableReasoning: true },
			).result();
			return payload?.reasoning_effort;
		};
		const rows: unknown[] = [];
		for (const discovery of [{ type: "proxy" }, { type: "openai-models-list" }]) {
			const none = ["none", "low", "high"];
			const unlocked = await discovered(discovery, "openai-completions", "o3", none, "openai");
			// Without `none` the catalog's lock stays; a provider that sends the lowest tier for any
			// thinking-off request cannot show it on the wire, so only the lock is compared.
			const ruleLocked = await discovered(discovery, "openai-completions", "o3", ["low", "high"], "openai");
			// A stated lock outranks a listed `none`: locked, thinking-off is clamped to `low`.
			const statedLock = await discovered(discovery, "openai-completions", "o3", none, "openai", {
				reasoning_required: true,
			});
			const gemini = await discovered(discovery, "google-generative-ai", "gemini-2.5-pro", none, "gemini");
			const vertex = await discovered(discovery, "google-vertex", "gemini-2.5-pro", none, "gemini");
			rows.push([
				discovery.type,
				unlocked.thinking?.requiresEffort,
				await thinkingOffEffort(unlocked),
				ruleLocked.thinking?.requiresEffort,
				statedLock.thinking?.requiresEffort,
				await thinkingOffEffort(statedLock),
				gemini.thinking?.requiresEffort,
				gemini.thinking?.mode,
				vertex.thinking?.requiresEffort,
				vertex.thinking?.mode,
			]);
		}
		expect(rows).toEqual([
			["proxy", false, "none", true, true, "low", true, "budget", true, "budget"],
			["openai-models-list", false, "none", true, true, "low", true, "budget", true, "budget"],
		]);
	});

	test("a custom Gemini API or Vertex provider's Gemini 2.5 Pro takes the catalog's thinking budgets", async () => {
		// The budgets belong to the wire, not to the built-in provider's name: without them every tier
		// sends Google's dynamic budget (-1), so a thinking-off request, clamped to the lowest tier
		// because 2.5 Pro cannot stop thinking, still thinks without limit.
		const rows: unknown[] = [];
		for (const discovery of [{ type: "proxy" }, { type: "openai-models-list" }]) {
			for (const api of ["google-generative-ai", "google-vertex"] as const) {
				// The lowest listed tier is `low`; with no listed ladder it is the catalog's `minimal`.
				for (const efforts of [["none", "low", "high"], undefined]) {
					const model = await discoveredGatewayModel(discovery, api, "gemini-2.5-pro", efforts, "gemini");
					const off = googleThinkingConfig(await sentPayload(model, { disableReasoning: true }));
					const high = googleThinkingConfig(await sentPayload(model, { reasoning: Effort.High }));
					rows.push([discovery.type, api, efforts ? "listed" : "catalog", off, high]);
				}
			}
		}
		const budgets = (low: number) => [
			{ includeThoughts: true, thinkingBudget: low },
			{ includeThoughts: true, thinkingBudget: 32_768 },
		];
		expect(rows).toEqual(
			["proxy", "openai-models-list"].flatMap(discovery =>
				["google-generative-ai", "google-vertex"].flatMap(api => [
					[discovery, api, "listed", ...budgets(2048)],
					[discovery, api, "catalog", ...budgets(128)],
				]),
			),
		);
	});

	test("a custom Gemini API or Vertex provider never offers or sends minimal for Gemini 3.7+ Flash or Argon", async () => {
		// Google rejects thinkingLevel MINIMAL for these models (400 THINKING_LEVEL_MINIMAL), and both
		// wires send thinkingLevel, so a thinking-off request, clamped to the lowest tier because
		// Gemini 3+ cannot stop thinking, must send LOW. These rows are not collapsed variants, so no
		// effort routing maps minimal to LOW for them.
		const rows: unknown[] = [];
		for (const discovery of [{ type: "proxy" }, { type: "openai-models-list" }]) {
			for (const api of ["google-generative-ai", "google-vertex"] as const) {
				for (const id of ["gemini-3.7-flash", "gemini-4-argon"]) {
					const model = await discoveredGatewayModel(discovery, api, id, undefined, "gemini");
					const off = googleThinkingConfig(await sentPayload(model, { disableReasoning: true }));
					rows.push([discovery.type, api, id, model.thinking?.efforts, off]);
				}
			}
		}
		expect(rows).toEqual(
			["proxy", "openai-models-list"].flatMap(discovery =>
				["google-generative-ai", "google-vertex"].flatMap(api =>
					["gemini-3.7-flash", "gemini-4-argon"].map(id => [
						discovery,
						api,
						id,
						[Effort.Low, Effort.Medium, Effort.High],
						{ includeThoughts: true, thinkingLevel: "LOW" },
					]),
				),
			),
		);
	});

	test("a custom Bedrock Claude row with a listed ladder keeps Claude's thinking; a Bedrock GPT row keeps effort", async () => {
		// Bedrock picks Claude's budget or adaptive thinking on the wire; the OpenAI-style
		// `reasoning: {effort}` field is for the GPT models Bedrock serves.
		const rows: unknown[] = [];
		for (const discovery of [{ type: "proxy" }, { type: "openai-models-list" }]) {
			for (const id of ["us.anthropic.claude-sonnet-4-5-20250929-v1:0", "us.openai.gpt-6-sol"]) {
				const model = await discoveredGatewayModel(
					discovery,
					"bedrock-converse-stream",
					id,
					["low", "medium", "high"],
					"bedrock",
				);
				const sent = await sentPayload(model, { reasoning: Effort.High });
				rows.push([discovery.type, id, model.thinking?.mode, sent.additionalModelRequestFields]);
			}
		}
		expect(rows).toEqual(
			["proxy", "openai-models-list"].flatMap(discovery => [
				[
					discovery,
					"us.anthropic.claude-sonnet-4-5-20250929-v1:0",
					"budget",
					{ thinking: { type: "enabled", budget_tokens: 16_384, display: "summarized" } },
				],
				[discovery, "us.openai.gpt-6-sol", "effort", { reasoning: { effort: "high" } }],
			]),
		);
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
