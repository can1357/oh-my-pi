import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import type { SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { retainModelCacheConnection } from "@oh-my-pi/pi-catalog/model-cache";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry, type ProviderConfigInput } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { pickDefaultAvailableModel } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { promptCacheRefresh } from "@oh-my-pi/pi-catalog/compat/prompt-cache-refresh";
import { CacheWarmer, promptCacheTtlMs } from "../src/session/cache-warmer";
import { offlineFetch, providerIds, useRegistryFixture, writeProviders } from "./helpers/t-model-3";

const OPUS = "us.anthropic.claude-opus-4-8";
const SHORT: SimpleStreamOptions = { cacheRetention: "short" };
const originalAgentDir = getAgentDir();
const originalAgentDirEnv = process.env.PI_CODING_AGENT_DIR;

const customProvider = (id: string, model: Record<string, unknown> = {}) => ({
	baseUrl: `https://${id}.example.com/v1`,
	apiKey: "TEST_KEY",
	api: "anthropic-messages",
	models: [{ id, name: id, input: ["text"], contextWindow: 100000, maxTokens: 8000, ...model }],
});

/**
 * Bedrock provider serving OPUS with an optional custom lifetime; `promptCache: null` also drops the cache compat.
 * `extra` may carry models.yml-only fields (modelOverrides, requestMetadata) for YAML use.
 */
function bedrock(promptCache?: Model["promptCache"] | null, extra: Record<string, unknown> = {}): ProviderConfigInput {
	const model = {
		id: OPUS,
		name: "Claude Opus cache fixture",
		input: ["text"],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		contextWindow: 200000,
		maxTokens: 8000,
		...(promptCache && { promptCache }),
		...(promptCache !== null && { compat: { promptCacheMode: "explicit", supportsLongPromptCacheRetention: true } }),
	} as NonNullable<ProviderConfigInput["models"]>[number];
	return {
		baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
		api: "bedrock-converse-stream",
		apiKey: "TEST_KEY",
		models: [model],
		...extra,
	} as ProviderConfigInput;
}

/**
 * Asserts the lifetimes the model's entries get (declared, else five minutes) and what a CacheWarmer schedules
 * from them, without ever streaming.
 */
function expectWarming(model: Model): void {
	const ttlMs = (model.promptCache?.short ?? 300) * 1000;
	expect(promptCacheTtlMs(model, "short")).toBe(ttlMs);
	expect(promptCacheTtlMs(model, "long")).toBe((model.promptCache?.long ?? 300) * 1000);
	const stream = vi.fn(() => {
		throw new Error("unexpected paid cache refresh in schedule-only test");
	});
	const warmer = new CacheWarmer({ stream, getPromptTokens: () => 100_000, getMode: () => "streaming" });
	const startedAt = Date.now();
	warmer.start({ model, context: { messages: [] }, options: SHORT }, () => undefined);
	try {
		if (promptCacheRefresh(model) === undefined) {
			expect(warmer.status).toMatchObject({ state: "inactive", reason: "provider has no prompt-cache refresh" });
			vi.advanceTimersByTime(270_000);
		} else {
			expect(warmer.status.state).toBe("scheduled");
			// Refresh 10% before expiry, but never later than 10s before it.
			expect(warmer.status.nextWarmAt).toBe(startedAt + Math.min(ttlMs * 0.9, ttlMs - 10_000));
		}
		expect(stream).not.toHaveBeenCalled();
	} finally {
		warmer.cancel();
	}
}

describe("ModelRegistry default custom models config", () => {
	const fx = useRegistryFixture("model-registry-default-config-");
	beforeEach(() => {
		setAgentDir(fx.dir.path());
	});
	afterEach(() => {
		setAgentDir(originalAgentDir);
		if (originalAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = originalAgentDirEnv;
	});

	test.each([
		{ files: ["models.yaml"], winner: "models.yaml" },
		{ files: ["models.yml", "models.yaml"], winner: "models.yml" },
		{ files: ["models.yaml", "models.json"], winner: "models.yaml" },
	])("loads the default config $winner from $files", async ({ files, winner }) => {
		for (const file of files) await writeProviders(fx.dir.join(file), { precedence: customProvider(file) });
		const registry = new ModelRegistry(fx.auth, undefined, { cacheDbPath: ":memory:" });

		for (const file of files) {
			expect(registry.find("precedence", file)?.baseUrl).toBe(
				file === winner ? `https://${file}.example.com/v1` : undefined,
			);
		}
	});

	test("cold Stencil rows follow the deployment without flattening native wire paths", async () => {
		const previous = Bun.env.STENCIL_CLOUD_URL;
		try {
			Bun.env.STENCIL_CLOUD_URL = "http://localhost:9876/gateway/v1/";
			for (const configured of [false, true]) {
				const origin = configured ? "https://explicit.example" : "http://localhost:9876/gateway";
				const path = await writeProviders(
					fx.dir.join("models.yml"),
					configured ? { stencil: { baseUrl: origin } } : {},
				);
				const registry = new ModelRegistry(fx.auth, path, { fetch: offlineFetch, cacheDbPath: ":memory:" });
				for (const [id, suffix] of [
					["deepseek/deepseek-v4.1-flash", "/v1"],
					["openai/gpt-6.2-sol", "/v1"],
					["anthropic/claude-opus-5-5", ""],
					["jev-latest", ""],
				] as const) {
					expect(registry.find("stencil", id)?.baseUrl).toBe(origin + suffix);
				}
			}
		} finally {
			if (previous === undefined) delete Bun.env.STENCIL_CLOUD_URL;
			else Bun.env.STENCIL_CLOUD_URL = previous;
		}
	});

	test("a Stencil login without a pass can select Glimmer without inheriting pass chat models or judges", async () => {
		const provider = "stencil";
		const id = "meta/muse-glimmer-1.5";
		const access = "stencil-account";
		await fx.auth.credentials.set(provider, {
			type: "oauth",
			access,
			refresh: "refresh-test",
			expires: Date.now() + 3_600_000,
			accountId: "free-account",
		});
		const path = fx.dir.join("models.yml");
		const registry = new ModelRegistry(fx.auth, path, {
			fetch: async (_url, init) => {
				if (new Headers(init?.headers).get("authorization") !== `Bearer ${access}`) {
					return new Response("Unauthorized", { status: 401 });
				}
				return Response.json({
					data: [
						{
							id,
							poolTier: "free",
							contextWindow: 1_048_576,
							capabilities: ["streaming", "tools", "vision", "reasoning"],
						},
					],
				});
			},
		});
		await registry.refreshProvider(provider, "online");
		// Images also run on credits, so their unlisted rows stay without a pass.
		const available = [id, "xai/grok-imagine-image", "xai/grok-imagine-image-2.0"];
		expect(providerIds(registry, provider).sort()).toEqual(available);
		const selected = pickDefaultAvailableModel(registry.getAvailableForProviders(new Set([provider])))!;
		expect(selected).toMatchObject({
			id,
			api: "openai-completions",
			pricingStatus: "free",
			input: ["text", "image"],
			supportsTools: true,
			thinking: { efforts: ["low", "medium", "high", "xhigh"], defaultLevel: "xhigh" },
		});
		expect(await registry.getApiKey(selected)).toBe(access);
		const warm = new ModelRegistry(fx.auth, path, { fetch: offlineFetch });
		await warm.hydrateCredentialScopedModelCaches(new Set([provider]));
		expect(providerIds(warm, provider).sort()).toEqual(available);
	});

	test.each(["direct", "pi-native"] as const)("warm Stencil %s discovery isolates Max speeds", async transport => {
		// The warm registry hydrates from the rows the first one cached; both use this one connection.
		using _cache = retainModelCacheConnection(":memory:");
		const provider = "stencil";
		const id = "openai/gpt-6.2-sol";
		const baseUrl = "https://pass.example.test";
		const path = await writeProviders(fx.dir.join("models.yml"), {
			stencil: transport === "direct" ? { baseUrl } : { baseUrl, transport },
		});
		const maxKey = "sk-omp-max-test";
		fx.auth.keys.setRuntime(provider, maxKey);
		const registry = new ModelRegistry(fx.auth, path, {
			fetch: async (url, init) => {
				expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${maxKey}`);
				if (transport === "direct") {
					expect(String(url)).toBe(`${baseUrl}/v1/models`);
					return Response.json({ data: [{ id, capabilities: ["streaming", "fast", "ultrafast"] }] });
				}
				expect(String(url)).toBe(`${baseUrl}/v1/pi/models`);
				return Response.json({
					models: [
						{
							provider,
							id,
							name: "Sol",
							api: "openai-responses",
							input: ["text"],
							reasoning: true,
							contextWindow: 128_000,
							maxTokens: 32_000,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							serviceTiers: ["priority", "ultrafast"],
						},
					],
				});
			},
			cacheDbPath: ":memory:",
		});
		await registry.refreshProvider(provider, "online");
		expect(registry.find(provider, id)?.serviceTiers).toEqual(["priority", "ultrafast"]);

		const warm = new ModelRegistry(fx.auth, path, { fetch: offlineFetch, cacheDbPath: ":memory:" });
		const scope = new Set([provider]);
		expect(warm.find(provider, id)?.serviceTiers).toBeUndefined();
		await warm.hydrateCredentialScopedModelCaches(scope);
		expect(warm.find(provider, id)?.serviceTiers).toEqual(["priority", "ultrafast"]);
		fx.auth.keys.setRuntime(provider, "sk-omp-other-workspace");
		await warm.hydrateCredentialScopedModelCaches(scope);
		expect(warm.find(provider, id)?.serviceTiers).toBeUndefined();
		fx.auth.keys.setRuntime(provider, maxKey);
		await warm.hydrateCredentialScopedModelCaches(scope);
		expect(warm.find(provider, id)?.serviceTiers).toEqual(["priority", "ultrafast"]);
		fx.auth.keys.removeRuntime(provider);
		await warm.hydrateCredentialScopedModelCaches(scope);
		expect(warm.find(provider, id)?.serviceTiers).toBeUndefined();
	});

	test("retains STB decoder metadata on a renamed custom provider and loads Bedrock cache capabilities from an override", async () => {
		const compat = {
			promptCacheMode: "explicit",
			supportsLongPromptCacheRetention: false,
			promptCacheMinimumTokens: 1024,
			promptCacheMaximumCheckpoints: 4,
		};
		await writeProviders(fx.dir.join("models.yml"), {
			"managed-primary": customProvider("local-vision", { imageInputDecoder: "stb" }),
			"amazon-bedrock": { modelOverrides: { [OPUS]: { compat } } },
		});
		const registry = new ModelRegistry(fx.auth, undefined, { cacheDbPath: ":memory:" });

		expect(registry.find("managed-primary", "local-vision")?.imageInputDecoder).toBe("stb");
		expect(registry.find("amazon-bedrock", OPUS)?.compat).toMatchObject(compat);
	});

	describe("prompt cache lifetime configuration", () => {
		beforeEach(() => {
			vi.useFakeTimers();
		});
		afterEach(() => {
			vi.useRealTimers();
		});

		const override = (config: Record<string, unknown>) => ({ modelOverrides: { [OPUS]: config } });
		const CATALOG = { short: 300, long: 3600 };
		test.each<{
			name: string;
			yaml?: object;
			runtime?: ProviderConfigInput;
			promptCache?: Model["promptCache"];
			model?: Partial<Model>;
		}>([
			{ name: "the catalog default", promptCache: CATALOG },
			{ name: "an explicit empty model override", yaml: override({ promptCache: {} }), promptCache: {} },
			{
				name: "a one-tier override without inheriting long",
				yaml: override({ promptCache: { short: 90 }, compat: { supportsLongPromptCacheRetention: true } }),
				promptCache: { short: 90 },
			},
			{
				name: "a custom lifetime beside an unrelated override and provider fields",
				yaml: bedrock(
					{ short: 90 },
					{ requestMetadata: { regression: "custom" }, ...override({ maxTokens: 4321 }) },
				),
				promptCache: { short: 90 },
				model: { maxTokens: 4321, requestMetadata: { regression: "custom" } },
			},
			{
				name: "a runtime replacement over YAML",
				yaml: bedrock({ short: 90 }),
				runtime: bedrock({ short: 180 }),
				promptCache: { short: 180 },
			},
			{ name: "an empty runtime lifetime", yaml: bedrock({ short: 90 }), runtime: bedrock({}), promptCache: {} },
			{ name: "an absent runtime lifetime", yaml: bedrock({ short: 90 }), runtime: bedrock(), promptCache: CATALOG },
			{
				name: "a runtime API replacement without cache policy",
				runtime: bedrock(null, { api: "openai-completions", baseUrl: "https://openai-compatible.example.com/v1" }),
				model: { api: "openai-completions" },
			},
			{
				name: "a model override over runtime and YAML definitions",
				yaml: bedrock({ short: 90, long: 3600 }, override({ promptCache: { short: 120 } })),
				runtime: bedrock({ short: 180 }),
				promptCache: { short: 120 },
			},
		])(
			"$name sets the warming lifetime, also after an offline rebuild",
			async ({ yaml, runtime, promptCache, model }) => {
				const modelsPath = await writeProviders(fx.dir.join("models.yml"), yaml ? { "amazon-bedrock": yaml } : {});
				const registry = new ModelRegistry(fx.auth, modelsPath, { fetch: offlineFetch, cacheDbPath: ":memory:" });
				if (runtime) registry.registerProvider("amazon-bedrock", runtime, "ext://runtime-cache-lifetime");
				for (let rebuild = 0; rebuild < 2; rebuild++) {
					if (rebuild) await registry.refresh("offline");
					const opus = registry.find("amazon-bedrock", OPUS)!;
					expect(opus).toMatchObject(model ?? {});
					expect(opus.promptCache ?? {}).toEqual(promptCache ?? {});
					expectWarming(opus);
				}
			},
		);
	});
});
