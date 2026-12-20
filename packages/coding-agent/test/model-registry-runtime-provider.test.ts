import { Database } from "bun:sqlite";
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
	stream,
} from "@oh-my-pi/pi-ai";
import { generateImage } from "@oh-my-pi/pi-ai/images";
import { getOAuthProviders, unregisterOAuthProviders } from "@oh-my-pi/pi-ai/oauth";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { toModelSpec } from "@oh-my-pi/pi-catalog/provider-models/bundled-references";
import { buildCustomModelOverlay, finalizeCustomModel } from "@oh-my-pi/pi-coding-agent/config/custom-models";
import { ModelRegistry, type ProviderConfigInput } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resolveCliModel } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { cfgExtendedContext } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { logger, removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";

// The stubbed fetch reads no key; the Gemini and Bedrock transports need one to send.
const placeholderKey = "probe-key";
// The transports retry a 5xx with backoff past a test's deadline; a 400 ends the request at once.
const refusedStatus = 400;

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

	test("a whitespace registered baseUrl with models fails as an omitted one does", () => {
		const config: ProviderConfigInput = { api: "openai-completions", apiKey: "RUNTIME_KEY", models: [baseModel] };
		const omitted = 'Provider blank-url-runtime: "baseUrl" is required when defining custom models.';
		expect(() => registry.registerProvider("blank-url-runtime", config)).toThrow(omitted);
		expect(() => registry.registerProvider("blank-url-runtime", { ...config, baseUrl: "   " })).toThrow(omitted);
	});

	test.each(["   ", ""])(
		"a registered model's blank baseUrl %j takes the provider's, and a set one still wins",
		blank => {
			const providerRoot = "https://proxy.example.invalid/v1";
			const ownRoot = "https://own.example.invalid/v1";
			registry.registerProvider("blank-url-runtime", {
				baseUrl: providerRoot,
				apiKey: "RUNTIME_KEY",
				api: "openai-completions",
				models: [
					{ ...baseModel, id: "blank-url-model", baseUrl: blank },
					{ ...baseModel, id: "own-url-model", baseUrl: ownRoot },
				],
			});
			expect([
				registry.find("blank-url-runtime", "blank-url-model")?.baseUrl,
				registry.find("blank-url-runtime", "own-url-model")?.baseUrl,
			]).toEqual([providerRoot, ownRoot]);
		},
	);

	test.each([
		{ name: "no registration baseUrl", registration: {} },
		{ name: "a whitespace registration baseUrl", registration: { baseUrl: "   " } },
	])("a rootless row is offered, and its request refuses, under $name", async ({ registration }) => {
		// Whether a request has a root is known at request time, after the transport's own
		// resolution. The registry offers the row; `openai-completions`, which has no endpoint of
		// its own, refuses the request instead of sending it to a relative URL.
		const ownRoot = "https://own.example.invalid/v1";
		registry.registerProvider(
			"blank-url-runtime",
			{
				...registration,
				apiKey: "RUNTIME_KEY",
				api: "openai-completions",
				fetchDynamicModels: async () => [
					{ ...baseModel, id: "blank-url-model", baseUrl: "   " },
					{ ...baseModel, id: "no-url-model" },
					{ ...baseModel, id: "own-url-model", baseUrl: ownRoot },
					{ ...baseModel, id: "padded-url-model", baseUrl: ` ${ownRoot} ` },
				],
			},
			"ext://runtime",
		);
		await registry.refreshRuntimeProviders("online");
		const row = (id: string) => registry.find("blank-url-runtime", id);
		expect({
			blank: row("blank-url-model")?.baseUrl,
			none: row("no-url-model")?.baseUrl,
			own: row("own-url-model")?.baseUrl,
			padded: row("padded-url-model")?.baseUrl,
		}).toEqual({ blank: "", none: "", own: ownRoot, padded: ownRoot });

		const urls: string[] = [];
		const fetch = (async (input: string | URL | Request) => {
			urls.push(input instanceof Request ? input.url : String(input));
			return new Response("{}", { status: refusedStatus });
		}) as typeof globalThis.fetch;
		const rootless = row("blank-url-model");
		if (!rootless) throw new Error("expected the rootless row to be offered");
		const result = await stream(
			rootless,
			{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
			{ apiKey: "RUNTIME_KEY", fetch },
		).result();
		expect({ urls, error: result.errorMessage }).toEqual({
			urls: [],
			error: "OpenAI request setup did not resolve a base URL",
		});
	});

	test.each([
		{
			name: "Moonshot's MOONSHOT_BASE_URL",
			provider: "moonshot",
			api: "openai-completions" as const,
			env: ["MOONSHOT_BASE_URL", "https://api.moonshot.cn/v1"] as const,
			url: "https://api.moonshot.cn/v1/chat/completions",
		},
		{
			name: "xAI's XAI_BASE_URL",
			provider: "xai",
			api: "openai-responses" as const,
			env: ["XAI_BASE_URL", "https://xai-proxy.example/v1"] as const,
			url: "https://xai-proxy.example/v1/responses",
		},
	])(
		"a rootless row under a provider whose root comes from $name reaches that root",
		async ({ provider, api, env, url }) => {
			// These roots are resolved per provider in the request setup, so only the request knows them.
			const [name, value] = env;
			const previous = Bun.env[name];
			Bun.env[name] = value;
			try {
				registry.registerProvider(
					provider,
					{ api, apiKey: "RUNTIME_KEY", fetchDynamicModels: async () => [{ ...baseModel, id: "rootless-probe" }] },
					"ext://runtime",
				);
				await registry.refreshRuntimeProviders("online");
				const model = registry.find(provider, "rootless-probe");
				const urls: string[] = [];
				const fetch = (async (input: string | URL | Request) => {
					urls.push(input instanceof Request ? input.url : String(input));
					return new Response("{}", { status: refusedStatus });
				}) as typeof globalThis.fetch;
				if (model) {
					await stream(
						model,
						{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
						{ apiKey: "RUNTIME_KEY", fetch },
					).result();
				}
				expect({ offered: model !== undefined, first: urls[0] }).toEqual({ offered: true, first: url });
			} finally {
				if (previous === undefined) delete Bun.env[name];
				else Bun.env[name] = previous;
			}
		},
	);

	test("a rootless hosted-image row is offered and generates through its carrier", async () => {
		// `images/openai-hosted.ts` builds the request on the carrier's root, not the image row's.
		registry.registerProvider(
			"image-root-probe",
			{
				api: "openai-responses",
				apiKey: "RUNTIME_KEY",
				fetchDynamicModels: async () => [
					{ ...baseModel, id: "gpt-6-luna", baseUrl: "https://api.openai.com/v1" },
					{ ...baseModel, id: "gpt-image-2", kind: "image" },
				],
			},
			"ext://runtime",
		);
		await registry.refreshRuntimeProviders("online");
		const image = registry.getAll("image").find(model => model.provider === "image-root-probe");
		const carrier = registry.find("image-root-probe", "gpt-6-luna");
		if (!image || !carrier) throw new Error("expected the image row and its carrier to be offered");
		const urls: string[] = [];
		const fetch = (async (input: string | URL | Request) => {
			urls.push(input instanceof Request ? input.url : String(input));
			return Response.json({ output: [{ type: "image_generation_call", result: "UklGRgAAAABXRUJQ" }] });
		}) as typeof globalThis.fetch;
		const result = await generateImage(image, { prompt: "probe" }, { apiKey: "RUNTIME_KEY", carrier, fetch });
		expect({ images: result.images.length, urls }).toEqual({
			images: 1,
			urls: ["https://api.openai.com/v1/responses"],
		});
	});

	test("a row from a second registration takes the URL the first one left", async () => {
		// An omitted field keeps the earlier registration's override, and projection applies that
		// URL; the row must not be judged against the second registration's absent one.
		const relay = "https://relay.example.invalid/v1";
		registry.registerProvider("split-registration", { baseUrl: relay, apiKey: "RUNTIME_KEY" }, "ext://runtime");
		registry.registerProvider(
			"split-registration",
			{ api: "openai-completions", fetchDynamicModels: async () => [{ ...baseModel, id: "relay-model" }] },
			"ext://runtime",
		);
		await registry.refreshRuntimeProviders("online");
		const model = registry.find("split-registration", "relay-model");
		const urls: string[] = [];
		const fetch = (async (input: string | URL | Request) => {
			urls.push(input instanceof Request ? input.url : String(input));
			return new Response("{}", { status: refusedStatus });
		}) as typeof globalThis.fetch;
		if (model) {
			await stream(
				model,
				{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
				{ apiKey: "RUNTIME_KEY", fetch },
			).result();
		}
		expect({ root: model?.baseUrl, first: urls[0] }).toEqual({
			root: relay,
			first: `${relay}/chat/completions`,
		});
	});

	test.each([
		{ name: "a URL scoped to another API", scope: "anthropic-messages", host: "generativelanguage.googleapis.com" },
		{ name: "no configured URL", scope: undefined, host: "generativelanguage.googleapis.com" },
		{ name: "a URL scoped to the row's API", scope: "google-generative-ai", host: "scoped-proxy.example.invalid" },
	])(
		"a rootless row takes the configured URL only where its scope covers the row's API: $name",
		async ({ scope, host }) => {
			// models.yml's `api` scopes its `baseUrl` to that API (`resolveProviderBaseUrl`). A row that
			// omits its API uses the registration's; fetched and cache-restored rows follow one rule.
			const provider = "scoped-runtime";
			const source = "ext://scoped-runtime";
			const proxy = "https://scoped-proxy.example.invalid/v1beta";
			fs.writeFileSync(
				modelsJsonPath,
				JSON.stringify({
					providers:
						scope === undefined ? {} : { [provider]: { baseUrl: proxy, api: scope, apiKey: "CONFIG_KEY" } },
				}),
			);
			const sentTo = async (target: ModelRegistry) => {
				const model = target.find(provider, "gemini-probe");
				if (!model) return undefined;
				const urls: string[] = [];
				const fetch = (async (input: string | URL | Request) => {
					urls.push(input instanceof Request ? input.url : String(input));
					return new Response("{}", { status: refusedStatus });
				}) as typeof globalThis.fetch;
				await stream(
					model,
					{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
					{ apiKey: "K", fetch },
				).result();
				return urls[0] && new URL(urls[0]).host;
			};
			const fetched = new ModelRegistry(authStorage, modelsJsonPath, { fetch: offlineFetch });
			fetched.registerProvider(
				provider,
				{
					api: "google-generative-ai",
					apiKey: "RUNTIME_KEY",
					fetchDynamicModels: async () => [{ ...baseModel, id: "gemini-probe" }],
				},
				source,
			);
			await fetched.refreshRuntimeProviders("online");
			const restored = new ModelRegistry(authStorage, modelsJsonPath, { fetch: offlineFetch });
			restored.registerProvider(
				provider,
				{
					api: "google-generative-ai",
					apiKey: "RUNTIME_KEY",
					fetchDynamicModels: async () => {
						throw new Error("extension endpoint down");
					},
				},
				source,
			);
			await restored.refreshRuntimeProviders("offline");
			expect({ fetched: await sentTo(fetched), restored: await sentTo(restored) }).toEqual({
				fetched: host,
				restored: host,
			});
		},
	);

	test.each(
		(
			[
				{
					name: "the scope moves to another API",
					later: { api: "anthropic-messages" },
					host: "generativelanguage.googleapis.com",
				},
				{ name: "the models.yml entry is removed", later: undefined, host: "generativelanguage.googleapis.com" },
				{
					name: "the scope is unchanged",
					later: { api: "google-generative-ai" },
					host: "scoped-proxy.example.invalid",
				},
			] as const
		).flatMap(entry => (["offline", "online-if-uncached"] as const).map(strategy => ({ ...entry, strategy }))),
	)(
		"a restored row takes the URL models.yml applies now, not the one its cache was written under: $name ($strategy)",
		async ({ later, host, strategy }) => {
			// The cache keeps a row's own root, so a row that had none takes the provider's effective
			// URL at each read. A URL the config has since scoped away or removed must not survive in
			// an extension's cached row for the cache's whole lifetime.
			const provider = "restored-scope-runtime";
			const source = "ext://restored-scope-runtime";
			const proxy = "https://scoped-proxy.example.invalid/v1beta";
			const config = (entry: { api: string } | undefined) =>
				fs.writeFileSync(
					modelsJsonPath,
					JSON.stringify({
						providers: entry ? { [provider]: { baseUrl: proxy, ...entry, apiKey: "CONFIG_KEY" } } : {},
					}),
				);
			const registration = (
				fetchDynamicModels: NonNullable<ProviderConfigInput["fetchDynamicModels"]>,
			): ProviderConfigInput => ({ api: "google-generative-ai", apiKey: "RUNTIME_KEY", fetchDynamicModels });

			config({ api: "google-generative-ai" });
			const fetched = new ModelRegistry(authStorage, modelsJsonPath, { fetch: offlineFetch });
			fetched.registerProvider(
				provider,
				registration(async () => [{ ...baseModel, id: "gemini-probe" }]),
				source,
			);
			await fetched.refreshRuntimeProviders("online");
			expect(fetched.find(provider, "gemini-probe")?.baseUrl).toBe(proxy);

			config(later);
			let extensionFetches = 0;
			const restored = new ModelRegistry(authStorage, modelsJsonPath, { fetch: offlineFetch });
			restored.registerProvider(
				provider,
				registration(async () => {
					extensionFetches += 1;
					throw new Error("extension endpoint down");
				}),
				source,
			);
			await restored.refreshRuntimeProviders(strategy);
			const model = restored.find(provider, "gemini-probe");
			const urls: string[] = [];
			const fetch = (async (input: string | URL | Request) => {
				urls.push(input instanceof Request ? input.url : String(input));
				return new Response("{}", { status: refusedStatus });
			}) as typeof globalThis.fetch;
			if (model) {
				await stream(
					model,
					{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
					{ apiKey: "K", fetch },
				).result();
			}
			expect({ offered: model !== undefined, host: urls[0] && new URL(urls[0]).host, extensionFetches }).toEqual({
				offered: true,
				host,
				extensionFetches: 0,
			});
		},
	);

	test.each([
		{ name: "no registration baseUrl", registration: {} },
		{ name: "a whitespace registration baseUrl", registration: { baseUrl: "   " } },
	])("a rootless row whose transport has a default endpoint stays offered, under $name", async ({ registration }) => {
		// Google's and Bedrock's transports send a model with no baseUrl to their own default host,
		// so such a row worked before the blank-root rule and keeps working.
		registry.registerProvider(
			"blank-url-runtime",
			{
				...registration,
				apiKey: "RUNTIME_KEY",
				api: "openai-completions",
				fetchDynamicModels: async () => [
					{ ...baseModel, id: "gemini-probe", api: "google-generative-ai" },
					{ ...baseModel, id: "bedrock-probe", api: "bedrock-converse-stream", baseUrl: "   " },
				],
			},
			"ext://runtime",
		);
		await registry.refreshRuntimeProviders("online");
		const sentTo = async (id: string) => {
			const model = registry.find("blank-url-runtime", id);
			if (!model) return undefined;
			const urls: string[] = [];
			const fetch = (async (input: string | URL | Request) => {
				urls.push(input instanceof Request ? input.url : String(input));
				return new Response("{}", { status: refusedStatus });
			}) as typeof globalThis.fetch;
			const options = { apiKey: placeholderKey, fetch, region: "us-east-1", maxRetries: 0 };
			await stream(model, { messages: [{ role: "user", content: "hi", timestamp: 0 }] }, options).result();
			return { root: model.baseUrl, host: urls[0] && new URL(urls[0]).host };
		};
		expect({ gemini: await sentTo("gemini-probe"), bedrock: await sentTo("bedrock-probe") }).toEqual({
			gemini: { root: "", host: "generativelanguage.googleapis.com" },
			bedrock: { root: "", host: "bedrock-runtime.us-east-1.amazonaws.com" },
		});
	});

	test("a fetched row with a null baseUrl takes the registration's, and its siblings stay", async () => {
		const providerRoot = "https://proxy.example.invalid/v1";
		registry.registerProvider(
			"blank-url-runtime",
			{
				baseUrl: providerRoot,
				apiKey: "RUNTIME_KEY",
				api: "openai-completions",
				fetchDynamicModels: async () => [
					{ ...baseModel, id: "null-url-model", baseUrl: null as unknown as string },
					{ ...baseModel, id: "good-model" },
				],
			},
			"ext://runtime",
		);
		await registry.refreshRuntimeProviders("online");
		expect([
			registry.find("blank-url-runtime", "null-url-model")?.baseUrl,
			registry.find("blank-url-runtime", "good-model")?.baseUrl,
		]).toEqual([providerRoot, providerRoot]);
	});

	test("a null registered baseUrl with models fails as an omitted one does", () => {
		const config: ProviderConfigInput = {
			api: "openai-completions",
			apiKey: "RUNTIME_KEY",
			baseUrl: null as unknown as string,
			models: [baseModel],
		};
		expect(() => registry.registerProvider("blank-url-runtime", config)).toThrow(
			'Provider blank-url-runtime: "baseUrl" is required when defining custom models.',
		);
	});

	test.each(["offline", "online-if-uncached"] as const)(
		"extension rows cached with blank and padded roots are published by the same rule (%s)",
		async strategy => {
			// An earlier release cached each fetched row with the root it came with: blank, empty,
			// valid or padded. A restart restores those rows from the extension's cache, and they
			// must meet the rule a fresh fetch applies.
			const provider = "legacy-root-runtime";
			const source = "ext://runtime";
			const cacheDbPath = path.join(tempDir, "models.db");
			const registration = (fetchDynamicModels: ProviderConfigInput["fetchDynamicModels"]): ProviderConfigInput => ({
				apiKey: "RUNTIME_KEY",
				api: "openai-completions",
				fetchDynamicModels,
			});
			// The extension's cache is keyed by its source, address and key: let one successful
			// fetch name that key, then put an earlier release's rows under it.
			registry.registerProvider(
				provider,
				registration(async () => [{ ...baseModel, id: "key-probe", baseUrl: "https://own.example.invalid/v1" }]),
				source,
			);
			await registry.refreshRuntimeProviders("online");
			registry.clearSourceRegistrations(source);
			const db = new Database(cacheDbPath, { readonly: true });
			const cacheProviderId = db
				.query<{ provider_id: string }, [string]>("SELECT provider_id FROM model_cache WHERE provider_id LIKE ?")
				.all(`${provider}:%`)
				.map(row => row.provider_id);
			db.close();
			expect(cacheProviderId).toHaveLength(1);
			const rows = [
				{ id: "blank-url-model", baseUrl: "   " },
				{ id: "empty-url-model", baseUrl: "" },
				{ id: "own-url-model", baseUrl: "https://own.example.invalid/v1" },
				{ id: "padded-url-model", baseUrl: " https://own.example.invalid/v1 " },
			];
			await resolveProviderModels(
				{
					providerId: provider as Parameters<typeof resolveProviderModels>[0]["providerId"],
					cacheProviderId: cacheProviderId[0],
					staticModels: [],
					cacheDbPath,
					cacheTtlMs: 24 * 60 * 60 * 1000,
					dynamicModelsAuthoritative: true,
					fetchDynamicModels: async () =>
						rows.map(row => {
							const overlay = buildCustomModelOverlay(
								provider,
								row.baseUrl,
								"openai-completions",
								undefined,
								undefined,
								undefined,
								undefined,
								undefined,
								undefined,
								row,
								undefined,
							);
							if (!overlay) throw new Error(`fixture row ${row.id} did not build`);
							return toModelSpec(finalizeCustomModel(overlay, { useDefaults: true }));
						}),
				},
				"online",
			);

			try {
				registry.registerProvider(
					provider,
					registration(async () => {
						throw new Error("extension endpoint down");
					}),
					source,
				);
				await registry.refreshRuntimeProviders(strategy);
				const root = (id: string) => registry.find(provider, id)?.baseUrl;
				expect({
					blank: root("blank-url-model"),
					empty: root("empty-url-model"),
					own: root("own-url-model"),
					padded: root("padded-url-model"),
				}).toEqual({
					blank: "",
					empty: "",
					own: "https://own.example.invalid/v1",
					padded: "https://own.example.invalid/v1",
				});
			} finally {
				registry.clearSourceRegistrations("ext://runtime");
			}
		},
	);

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

	test("an oauth.modifyModels hook keeps the configured limits and input of the rows it hands back", async () => {
		fs.writeFileSync(
			modelsJsonPath,
			JSON.stringify({
				providers: {
					anthropic: {
						modelOverrides: { "claude-haiku-5-5": { contextWindow: 50_000, maxTokens: 500, input: ["text"] } },
					},
				},
			}),
		);
		await login("anthropic");
		registry = new ModelRegistry(authStorage, modelsJsonPath, { fetch: offlineFetch });
		// The catalog pins Haiku 5.5 at 1,000,000/128,000 with images; the extension declares 90,000/900 with images.
		register(
			"anthropic",
			{
				api: "anthropic-messages",
				baseUrl: "https://example.invalid/",
				models: [
					{
						...baseModel,
						id: "claude-haiku-5-5",
						name: "Claude Haiku 5.5",
						input: ["text", "image"],
						contextWindow: 90_000,
						maxTokens: 900,
					},
				],
				oauth: {
					name: "Handing-back OAuth",
					login: async () => freshCreds(),
					refreshToken: async credentials => credentials,
					getApiKey: credentials => credentials.access,
					modifyModels: models => models,
				},
			},
			"ext://oauth",
		);
		const limits = () => {
			const model = registry.find("anthropic", "claude-haiku-5-5");
			return [model?.contextWindow, model?.maxTokens, model?.input];
		};
		const registered = limits();
		await registry.refresh("offline");
		expect([registered, limits()]).toEqual([
			[50_000, 500, ["text"]],
			[50_000, 500, ["text"]],
		]);
	});

	test("a row an oauth.modifyModels hook narrows never outputs past its window", async () => {
		const provider = "narrowing-provider";
		// The hook hands back its built row with a 1,000-token window and the 4,000-token output.
		await project(
			provider,
			models => models.map(model => (model.provider === provider ? { ...model, contextWindow: 1_000 } : model)),
			{ models: [{ ...baseModel, contextWindow: 90_000, maxTokens: 4_000 }] },
		);
		const model = registry.find(provider, baseModel.id);
		expect([model?.contextWindow, model?.maxTokens]).toEqual([1_000, 1_000]);
	});

	test("an oauth.modifyModels hook keeps every row's output cap that a narrower window lowered", async () => {
		const settings = Settings.isolated();
		cfgExtendedContext.set(settings, false);
		const policyRegistry = new ModelRegistry(authStorage, modelsJsonPath, {
			settings,
			cacheDbPath: path.join(tempDir, "models.db"),
			fetch: offlineFetch,
		});
		const provider = "cloning-provider";
		await login(provider);
		// The hook clones every row it is handed (`structuredClone`), Haiku 5.5's among them.
		register(
			provider,
			oauthConfig(provider, models => models),
			"ext://oauth",
			policyRegistry,
		);
		const bundled = getBundledModel("anthropic", "claude-haiku-5-5");
		const threshold = bundled?.cost.longContext?.inputThreshold;
		const standard = policyRegistry.find("anthropic", "claude-haiku-5-5");
		if (!standard || !bundled || threshold === undefined) throw new Error("expected Haiku 5.5 and its price tier");
		expect([standard.contextWindow, standard.maxTokens]).toEqual([threshold, threshold]);
		const extended = Settings.isolated();
		cfgExtendedContext.set(extended, true);
		const widened = policyRegistry.fitContextWindow(standard, extended);
		expect([widened.contextWindow, widened.maxTokens]).toEqual([bundled.contextWindow, bundled.maxTokens]);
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
