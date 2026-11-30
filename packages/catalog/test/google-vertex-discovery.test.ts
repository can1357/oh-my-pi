import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import {
	googleModelManagerOptions,
	googleVertexModelManagerOptions,
} from "@oh-my-pi/pi-catalog/provider-models/google";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models/cache-provider-id";
import { PROVIDER_DESCRIPTORS } from "@oh-my-pi/pi-catalog/provider-models/descriptors";
import { typesafeModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/special";
import {
	MODELS_DEV_PROVIDER_DESCRIPTORS,
	mapModelsDevToModels,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import { spec, withTempDir } from "./helpers/ucatalog2";

const VERTEX = "https://{location}-aiplatform.googleapis.com";
const PROJECT = `${VERTEX}/v1/projects/{project}/locations/{location}`;

const gemini = <TApi extends Api>(provider: "google" | "google-vertex", api: TApi, id: string) =>
	buildModel(
		spec(api, provider, id, {
			baseUrl: provider === "google-vertex" ? VERTEX : "https://generativelanguage.googleapis.com/v1beta",
			reasoning: true,
			input: ["text", "image"],
			contextWindow: 1_048_576,
			maxTokens: 65_536,
		}),
	);

/** Resolves `staticModels` offline over a cache seeded with `stale` from an older merge version. */
async function resolveOverStaleCache(
	providerId: "google" | "google-vertex",
	options: object,
	staticModels: Model[],
	stale: Model[],
) {
	return withTempDir(async dir => {
		const cacheDbPath = path.join(dir, `${providerId}.db`);
		writeModelCache(providerId, Date.now(), stale, true, "merge-v3:pre-upgrade", cacheDbPath);
		return (await resolveProviderModels({ ...options, providerId, staticModels, cacheDbPath }, "offline")).models;
	});
}

describe("google-vertex model catalog", () => {
	it("uses the configured Google endpoint and header authentication for discovery", async () => {
		let requestedUrl: URL | undefined;
		let requestedKey: string | null | undefined;
		const credentials = { ["api" + "Key"]: "gateway-key" };
		const options = googleModelManagerOptions({
			...credentials,
			baseUrl: "https://gateway.example/v1beta",
			fetch: async (input, init) => {
				requestedUrl = new URL(String(input));
				requestedKey = new Headers(init?.headers).get("x-goog-api-key");
				return Response.json({
					models: [
						{
							name: "models/gemini-3.5-flash",
							supportedGenerationMethods: ["generateContent"],
						},
					],
				});
			},
		});
		if (!options.fetchDynamicModels) throw new Error("Expected Google discovery");

		const models = await options.fetchDynamicModels();

		expect(requestedUrl?.toString()).toBe("https://gateway.example/v1beta/models?pageSize=100");
		expect(requestedUrl?.searchParams.has("key")).toBe(false);
		expect(requestedKey).toBe("gateway-key");
		expect(models?.map(model => model.id)).toEqual(["gemini-3.5-flash"]);
	});

	it("isolates each redirected built-in provider cache by normalized configured endpoint", () => {
		const scope = (endpointBaseUrl: string) => resolveModelCacheProviderId("anthropic", { endpointBaseUrl });
		const firstGateway = scope("https://gateway.example/v1/");

		expect(scope("https://api.anthropic.com")).toBe("anthropic");
		expect(firstGateway).toMatch(/^anthropic:models-v1:/);
		expect(scope(" https://gateway.example/v1 ")).toBe(firstGateway);
		expect(scope("https://gateway.example/v2")).not.toBe(firstGateway);
	});

	it("scopes only a configured redirect of a generated provider without its own namespace", () => {
		// A URL the catalog rows carry (`baseUrl`) is the provider's own, not a redirect.
		expect(resolveModelCacheProviderId("anthropic", { baseUrl: "https://gateway.example/v1" })).toBe("anthropic");
		// A non-generated provider (a local server) keeps its bare id at any
		// endpoint, so its own manager's cache write is read back at restart.
		expect(resolveModelCacheProviderId("lm-studio", { endpointBaseUrl: "https://gpu.example/v1" })).toBe("lm-studio");
		// A provider that pins its own namespace keeps it, not the redirected-vendor one.
		expect(
			resolveModelCacheProviderId("openrouter", {
				baseUrl: "https://custom.example/v1",
				endpointBaseUrl: "https://custom.example/v1",
			}),
		).toMatch(/^openrouter:pseudo-api:/);
		// typesafe's rows are re-based to its own URL by design: one namespace at any endpoint,
		// as its manager writes.
		expect(resolveModelCacheProviderId("typesafe", { endpointBaseUrl: "https://ts.example/v1" })).toBe("typesafe");
		expect(typesafeModelManagerOptions({ baseUrl: "https://ts.example/v1" }).cacheProviderId).toBe("typesafe");
	});

	it("reads at a redirect the namespace each manager that pins an endpoint-free id writes", () => {
		// A manager pinning an id that ignores the endpoint keeps writing that id when
		// the provider is redirected, so the redirected startup read must name it too.
		const gateway = "https://gateway.example/v1";
		const checked: string[] = [];
		const split: string[] = [];
		for (const descriptor of PROVIDER_DESCRIPTORS) {
			const provider = descriptor.providerId;
			const pinned = descriptor.createModelManagerOptions({ baseUrl: gateway }).cacheProviderId;
			if (pinned === undefined || pinned !== resolveModelCacheProviderId(provider, { baseUrl: gateway })) continue;
			checked.push(provider);
			const startup = resolveModelCacheProviderId(provider, { baseUrl: gateway, endpointBaseUrl: gateway });
			if (startup !== pinned) split.push(provider);
		}
		expect(checked).toEqual(expect.arrayContaining(["local", "web", "cloudflare-workers-ai", "liquid", "nace"]));
		expect(split).toEqual([]);
	});

	it("maps the stencil.so Vertex catalog onto per-publisher endpoints", () => {
		const tool = (npm: string, extra = {}) => ({ tool_call: true, provider: { npm }, ...extra });
		const payload = {
			"google-vertex": {
				models: {
					"gemini-3.5-flash": tool("@ai-sdk/google-vertex", { modalities: { input: ["text", "image", "pdf"] } }),
					"deepseek-ai/deepseek-v3.2-maas": tool("@ai-sdk/openai-compatible"),
					"claude-sonnet-4@20250514": tool("@ai-sdk/google-vertex/anthropic", { reasoning: true }),
					"mistral-small-2503": tool("@ai-sdk/mistral"),
					"gemini-embedding-001": { tool_call: false, provider: { npm: "@ai-sdk/google-vertex" } },
				},
			},
		};
		const models = mapModelsDevToModels(payload, MODELS_DEV_PROVIDER_DESCRIPTORS).filter(
			m => m.provider === "google-vertex",
		);

		expect(models.map(model => [model.id, model.api, model.baseUrl])).toEqual([
			["gemini-3.5-flash", "google-vertex", VERTEX],
			["deepseek-ai/deepseek-v3.2-maas", "openai-completions", `${PROJECT}/endpoints/openapi`],
			[
				"claude-sonnet-4@20250514",
				"anthropic-messages",
				`${PROJECT}/publishers/anthropic/models/claude-sonnet-4@20250514:streamRawPredict`,
			],
			// Partner Mistral rides the mistralai publisher raw-predict endpoint with the OpenAI wire shape (#19010).
			[
				"mistral-small-2503",
				"openai-completions",
				`${PROJECT}/publishers/mistralai/models/mistral-small-2503:streamRawPredict`,
			],
		]);
		expect(models[0]?.input).toEqual(["text", "image"]);
		expect(models[2]?.reasoning).toBe(true);
	});

	it("uses the bundled Vertex catalog without ADC project discovery", async () => {
		const options = googleVertexModelManagerOptions({
			project: "vertex-project",
			location: "global",
			fetch: async () => new Response("unexpected", { status: 500 }),
		});
		expect(options.fetchDynamicModels).toBeUndefined();
		expect(options.staticModels).toBeUndefined();

		const result = await resolveProviderModels({ ...options, cacheDbPath: ":memory:" }, "offline");
		expect(result.stale).toBe(false);
		const ids = result.models.map(model => model.id);
		expect(result.models.some(model => model.id.endsWith("-maas") && model.api === "openai-completions")).toBe(true);
		expect(ids).toContain("gemini-3.5-flash");
		expect(ids).not.toContain("gemini-1.5-pro");
	});

	it("invalidates cached Gemini 3.7/3.8 Flash effort metadata on upgrade (#10543)", async () => {
		for (const [providerId, api, options] of [
			["google", "google-generative-ai", googleModelManagerOptions()],
			["google-vertex", "google-vertex", googleVertexModelManagerOptions()],
		] as const) {
			const current = ["gemini-3.7-flash", "gemini-3.8-flash"].map(id => gemini(providerId, api, id));
			const stale = current.map(model => ({
				...model,
				thinking: { ...model.thinking!, efforts: [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High] },
			}));
			const models = await resolveOverStaleCache(providerId, options, current, stale);
			for (const { id } of current) {
				expect(models.find(model => model.id === id)?.thinking?.efforts).toEqual([
					Effort.Low,
					Effort.Medium,
					Effort.High,
				]);
			}
		}
	});

	it("clamps Gemini 2.5 Flash Lite output cap to 65535 on Vertex and drops stale caches", async () => {
		// Vertex rejects maxOutputTokens=65536 for the 2.5 Lite line only (google-vertex limits-patch rule);
		// the public-API host keeps the documented value until verified there.
		const vertexLite = gemini("google-vertex", "google-vertex", "gemini-2.5-flash-lite");
		expect(vertexLite.maxTokens).toBe(65_535);
		expect(gemini("google-vertex", "google-vertex", "gemini-2.5-flash").maxTokens).toBe(65_536);
		expect(gemini("google-vertex", "google-vertex", "gemini-2.5-pro").maxTokens).toBe(65_536);
		expect(gemini("google", "google-generative-ai", "gemini-2.5-flash-lite").maxTokens).toBe(65_536);

		const models = await resolveOverStaleCache(
			"google-vertex",
			googleVertexModelManagerOptions(),
			[vertexLite],
			[{ ...vertexLite, maxTokens: 65_536 }],
		);
		expect(models.find(model => model.id === "gemini-2.5-flash-lite")?.maxTokens).toBe(65_535);
	});
});
