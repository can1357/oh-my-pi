import { afterEach, describe, expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import { providerEntry } from "@oh-my-pi/pi-catalog/compat/providers";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getModelPricingStatus } from "@oh-my-pi/pi-catalog/models";
import { stencilModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/stencil";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import {
	STENCIL_SEARCH_URL_ENV,
	STENCIL_SPOTLIGHT_URL_ENV,
	stencilCloudTunnelUrl,
	stencilCloudUrl,
} from "@oh-my-pi/pi-catalog/wire/stencil-cloud";

const ENV_NAMES = ["STENCIL_CLOUD_URL", STENCIL_SPOTLIGHT_URL_ENV, STENCIL_SEARCH_URL_ENV] as const;
const savedEnv = Object.fromEntries(ENV_NAMES.map(name => [name, Bun.env[name]]));

function setEnv(values: Partial<Record<(typeof ENV_NAMES)[number], string>>): void {
	for (const name of ENV_NAMES) {
		const value = values[name];
		if (value === undefined) delete Bun.env[name];
		else Bun.env[name] = value;
	}
}

afterEach(() => {
	for (const name of ENV_NAMES) {
		const value = savedEnv[name];
		if (value === undefined) delete Bun.env[name];
		else Bun.env[name] = value;
	}
});

describe("Stencil Cloud endpoint resolution", () => {
	test("an endpoint's own env wins over STENCIL_CLOUD_URL, which wins over the production default", () => {
		setEnv({});
		expect(stencilCloudUrl("/v1/search", STENCIL_SEARCH_URL_ENV)).toBe("https://cloud.stencil.so/v1/search");

		setEnv({ STENCIL_CLOUD_URL: "https://cloud.example.test/" });
		expect(stencilCloudUrl("/v1/search", STENCIL_SEARCH_URL_ENV)).toBe("https://cloud.example.test/v1/search");
		expect(stencilCloudUrl("/v1/spotlight", STENCIL_SPOTLIGHT_URL_ENV)).toBe(
			"https://cloud.example.test/v1/spotlight",
		);

		setEnv({ STENCIL_CLOUD_URL: "https://cloud.example.test", STENCIL_SEARCH_URL: "https://search.example.test/q" });
		expect(stencilCloudUrl("/v1/search", STENCIL_SEARCH_URL_ENV)).toBe("https://search.example.test/q");
		// One endpoint's override never moves another.
		expect(stencilCloudUrl("/v1/spotlight", STENCIL_SPOTLIGHT_URL_ENV)).toBe(
			"https://cloud.example.test/v1/spotlight",
		);
	});
});

describe("Stencil Cloud delta tunnel", () => {
	test("the tunnel is on the origin a row's requests reach, else on STENCIL_CLOUD_URL", () => {
		setEnv({});
		expect(stencilCloudTunnelUrl()).toBe("https://cloud.stencil.so/v1/tunnel");
		setEnv({ STENCIL_CLOUD_URL: "https://cloud.example.test/v1/" });
		expect(stencilCloudTunnelUrl()).toBe("https://cloud.example.test/v1/tunnel");
		// Rows carry the origin (Messages) or `<origin>/v1` (OpenAI wires) they were discovered on.
		expect(stencilCloudTunnelUrl("https://staging.example.test")).toBe("https://staging.example.test/v1/tunnel");
		expect(stencilCloudTunnelUrl("https://staging.example.test/v1")).toBe("https://staging.example.test/v1/tunnel");
	});

	test("every inference wire of the provider is marked as tunneled", () => {
		for (const api of ["anthropic-messages", "openai-responses", "openai-completions"] as const) {
			const model = buildModel({
				id: "vendor/model",
				name: "model",
				provider: "stencil",
				api,
				baseUrl: "https://cloud.stencil.so/v1",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 8192,
				maxTokens: 128,
			});
			expect(resolveCatalogPolicy(model).supportsDeltaTunnel).toBe(true);
		}
	});
});

describe("Stencil Cloud model discovery", () => {
	const capabilities = ["streaming", "tools", "vision", "reasoning"];
	const roster = {
		object: "list",
		data: [
			{
				id: "anthropic/claude-sonnet-5-5",
				name: "Claude Sonnet 5.5",
				contextWindow: 1_000_000,
				capabilities,
				listPrice: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
			},
			{
				id: "openai/gpt-6.3-astra",
				name: "GPT-6.3 Astra",
				contextWindow: 1_050_000,
				capabilities: [...capabilities, "audio"],
			},
			{
				id: "deepseek/deepseek-v4.1-flash",
				name: "DeepSeek V4.1 Flash",
				contextWindow: 131_072,
				capabilities: ["streaming", "tools", "reasoning"],
			},
			{ id: "google/gemini-4-neon", name: "Gemini 4 Neon", contextWindow: 1_048_576, capabilities },
			// Spotlight's ranker is served by /v1/spotlight, not the inference routes.
			{ id: "stencil/whiskers-1.0.0", name: "Whiskers", contextWindow: 65_536, capabilities: ["text"] },
			{ id: "openai/gpt-6-luna", name: "GPT-6 Luna", contextWindow: 1_050_000, capabilities, available: false },
		],
	};

	test("resolves the pass default, native chat wires and System One offline on an alternate deployment", async () => {
		const origin = "https://pass.example.test";
		const options = stencilModelManagerOptions({ baseUrl: `${origin}/v1` });
		const { models } = await resolveProviderModels({ ...options, cacheDbPath: ":memory:" }, "offline", new Map());
		const byId = new Map(models.map(model => [model.id, model]));
		const defaultModel = providerEntry("stencil")?.defaultModel;
		expect(defaultModel && byId.get(defaultModel)).toMatchObject({
			id: "deepseek/deepseek-v4.1-flash",
			api: "openai-completions",
			baseUrl: `${origin}/v1`,
		});
		expect(byId.get("anthropic/claude-opus-5-5")).toMatchObject({ api: "anthropic-messages", baseUrl: origin });
		expect(byId.get("openai/gpt-6.2-sol")).toMatchObject({ api: "openai-responses", baseUrl: `${origin}/v1` });
		expect(byId.get("openai/gpt-6.3-astra")?.input).toEqual(["text", "image", "audio"]);
		for (const id of ["jev-latest", "gemini-decision-2"])
			expect(byId.get(id)).toMatchObject({ api: "stencil-systemone", kind: "judge", baseUrl: origin });
		expect(byId.get("xai/grok-imagine-image-2.0")).toMatchObject({
			api: "openai-images",
			kind: "image",
			baseUrl: `${origin}/v1`,
		});
	});

	test("the live pool overrides bundled prices in both directions, independently of list price", async () => {
		const glimmer = "meta/muse-glimmer-1.5";
		const flash = "deepseek/deepseek-v4.1-flash";
		const options = stencilModelManagerOptions({
			fetch: async () =>
				Response.json({
					data: [
						{ id: flash, capabilities, poolTier: "free", listPrice: roster.data[0].listPrice },
						{ id: glimmer, capabilities, listPrice: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
					],
				}),
		});
		const { models } = await resolveProviderModels({ ...options, cacheDbPath: ":memory:" }, "online", new Map());
		const byId = new Map(models.map(model => [model.id, model]));
		expect(getModelPricingStatus(byId.get(flash)!)).toBe("free");
		expect(getModelPricingStatus(byId.get(glimmer)!)).toBe("included");
		expect(byId.get("jev-latest")?.kind).toBe("judge");
	});

	test("the unlisted image models survive a roster without pass models, and System One does not", async () => {
		const options = stencilModelManagerOptions({
			fetch: async () => Response.json({ data: [{ id: "meta/muse-glimmer-1.5", capabilities, poolTier: "free" }] }),
		});
		const { models } = await resolveProviderModels({ ...options, cacheDbPath: ":memory:" }, "online");
		expect(models.map(model => [model.id, model.kind ?? "chat", model.baseUrl]).sort()).toEqual([
			["meta/muse-glimmer-1.5", "chat", "https://cloud.stencil.so/v1"],
			["xai/grok-imagine-image", "image", "https://cloud.stencil.so/v1"],
			["xai/grok-imagine-image-2.0", "image", "https://cloud.stencil.so/v1"],
		]);
	});

	test("an empty roster is not passed off as a complete one by the image models", async () => {
		const options = stencilModelManagerOptions({ fetch: async () => Response.json({ data: [] }) });
		expect(await options.fetchDynamicModels?.()).toEqual([]);
	});

	test("a fresh roster replaces every speed on the previous row, including when none remain", async () => {
		const id = "openai/gpt-6.2-sol";
		let speeds: string[] = ["fast", "ultrafast"];
		const options = stencilModelManagerOptions({
			baseUrl: "https://pass.example.test",
			fetch: async () => Response.json({ data: [{ id, capabilities: ["streaming", ...speeds] }] }),
		});
		const resolve = (staticModels = options.staticModels) =>
			resolveProviderModels({ ...options, staticModels, cacheDbPath: ":memory:" }, "online", new Map());
		expect(options.staticModels?.find(model => model.id === id)?.serviceTiers).toBeUndefined();
		const full = await resolve();
		expect(full.models.find(model => model.id === id)?.serviceTiers).toEqual(["priority", "ultrafast"]);
		speeds = ["fast"];
		const fast = await resolve(full.models);
		expect(fast.models.find(model => model.id === id)?.serviceTiers).toEqual(["priority"]);
		speeds = [];
		const revoked = await resolve(fast.models);
		expect(revoked.models.find(model => model.id === id)?.serviceTiers).toEqual([]);
	});

	test("the compaction capability opens each vendor's native lane, and a roster without it closes it", async () => {
		const ids = ["anthropic/claude-sonnet-5-5", "openai/gpt-6.3-astra", "google/gemini-4-neon"];
		let capabilities = ["streaming", "compaction"];
		const options = stencilModelManagerOptions({
			baseUrl: "https://pass.example.test",
			fetch: async () => Response.json({ data: ids.map(id => ({ id, capabilities })) }),
		});
		const resolve = (staticModels = options.staticModels) =>
			resolveProviderModels({ ...options, staticModels, cacheDbPath: ":memory:" }, "online", new Map());
		const compaction = (models: { id: string; remoteCompaction?: unknown }[]) =>
			Object.fromEntries(models.filter(model => ids.includes(model.id)).map(m => [m.id, m.remoteCompaction]));

		const listed = await resolve();
		expect(compaction(listed.models)).toEqual({
			"anthropic/claude-sonnet-5-5": { api: "anthropic-messages", enabled: true },
			"openai/gpt-6.3-astra": { enabled: true, v2StreamingEnabled: true },
			// Chat Completions has no native compaction wire.
			"google/gemini-4-neon": { enabled: false },
		});
		capabilities = ["streaming"];
		const dropped = await resolve(listed.models);
		expect(compaction(dropped.models)).toEqual({
			"anthropic/claude-sonnet-5-5": { enabled: false },
			"openai/gpt-6.3-astra": { enabled: false },
			"google/gemini-4-neon": { enabled: false },
		});
	});

	test("routes each vendor to its native wire under the configured origin and keeps the judges", async () => {
		setEnv({ STENCIL_CLOUD_URL: "https://cloud.example.test" });
		const requests: { url: string; authorization: string | null }[] = [];
		const fetch: FetchImpl = async (input, init) => {
			requests.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
			return Response.json(roster);
		};
		const options = stencilModelManagerOptions({ apiKey: "sk-omp-test", fetch });
		const { models } = await resolveProviderModels({ ...options, cacheDbPath: ":memory:" }, "online");

		expect(requests).toEqual([{ url: "https://cloud.example.test/v1/models", authorization: "Bearer sk-omp-test" }]);
		const byId = new Map(models.map(model => [model.id, model]));
		const chat = models.filter(model => model.kind !== "judge").map(model => model.id);
		expect(chat.sort()).toEqual([
			"anthropic/claude-sonnet-5-5",
			"deepseek/deepseek-v4.1-flash",
			"google/gemini-4-neon",
			"openai/gpt-6.3-astra",
			"xai/grok-imagine-image",
			"xai/grok-imagine-image-2.0",
		]);
		expect(byId.get("xai/grok-imagine-image-2.0")).toMatchObject({
			api: "openai-images",
			kind: "image",
			baseUrl: "https://cloud.example.test/v1",
		});
		expect(byId.get("anthropic/claude-sonnet-5-5")).toMatchObject({
			api: "anthropic-messages",
			baseUrl: "https://cloud.example.test",
			cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
		});
		expect(byId.get("openai/gpt-6.3-astra")).toMatchObject({
			api: "openai-responses",
			baseUrl: "https://cloud.example.test/v1",
			input: ["text", "image", "audio"],
		});
		expect(byId.get("google/gemini-4-neon")).toMatchObject({
			api: "openai-completions",
			baseUrl: "https://cloud.example.test/v1",
			input: ["text", "image"],
		});
		const deepseek = byId.get("deepseek/deepseek-v4.1-flash");
		expect(deepseek).toMatchObject({ api: "openai-completions", contextWindow: 131_072, input: ["text"] });
		// The vendor's output budget never exceeds the window Cloud admits.
		expect(deepseek?.maxTokens ?? 0).toBeLessThanOrEqual(131_072);
		expect(byId.get("jev-latest")).toMatchObject({ api: "stencil-systemone", baseUrl: "https://cloud.example.test" });
	});
});
