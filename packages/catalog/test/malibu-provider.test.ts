import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models/cache-provider-id";
import { malibuModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";

const BASE_URL = "https://api.malibu.tech/v1";

interface RecordedRequest {
	url: string;
	authorization: string | null;
}

function mockMalibuFetch(options: {
	modelsPayload: unknown;
	modelsStatus?: number;
	rateCardPayload?: unknown;
	rateCardStatus?: number;
	calls?: RecordedRequest[];
}): FetchImpl {
	return (async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		options.calls?.push({
			url,
			authorization: new Headers(init?.headers).get("authorization"),
		});
		if (url.endsWith("/rate-card")) {
			return new Response(JSON.stringify(options.rateCardPayload ?? {}), {
				status: options.rateCardStatus ?? 200,
				headers: { "Content-Type": "application/json" },
			});
		}
		return new Response(JSON.stringify(options.modelsPayload), {
			status: options.modelsStatus ?? 200,
			headers: { "Content-Type": "application/json" },
		});
	}) as FetchImpl;
}

let tempDir: string | undefined;

afterEach(async () => {
	if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
	tempDir = undefined;
});

describe("Malibu provider support", () => {
	test("maps live /v1/models capabilities, /v1/rate-card alias pricing, and effort modes", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-malibu-"));
		const calls: RecordedRequest[] = [];
		const fetch = mockMalibuFetch({
			calls,
			modelsPayload: {
				object: "list",
				data: [
					{
						id: "Solstice-AI/GLM-5.3-Flash-UNCENSORED-mlx-oQ4e-DFlash2",
						aliases: ["glm-5.3-flash-uncensored", "zai-org/glm-5.3-flash-uncensored"],
						available: true,
						capabilities: {
							context_length: 200000,
							max_output_tokens: 65536,
							reasoning: true,
							supported_reasoning_efforts: ["none", "low", "medium", "high", "max"],
							tools: true,
							vision: false,
						},
					},
					{
						id: "deepseek/deepseek-v4.1-flash",
						available: true,
						capabilities: {
							context_length: 1048576,
							max_output_tokens: 131072,
							reasoning: true,
							supported_reasoning_efforts: ["low", "medium", "high"],
							tools: true,
							vision: true,
						},
					},
					{
						id: "cognitivecomputations/dolphin-mistral-24b-venice-edition",
						available: true,
						capabilities: {
							context_length: 128000,
							max_output_tokens: 8192,
							reasoning: false,
							tools: false,
							vision: false,
						},
					},
					{
						id: "offline/retired-model",
						available: false,
						capabilities: {
							context_length: 131072,
							max_output_tokens: 32768,
							reasoning: false,
							tools: true,
							vision: false,
						},
					},
				],
			},
			rateCardPayload: {
				usd_per_million_credits: 1,
				rows: {
					"zai-org/glm-5.3-flash-uncensored": {
						prompt_rate_per_mtok: 96000,
						completion_rate_per_mtok: 320000,
						prompt_cache_hit_rate_per_mtok: 24000,
					},
					"deepseek/deepseek-v4.1-flash": {
						prompt_rate_per_mtok: 20000,
						completion_rate_per_mtok: 120000,
						prompt_cache_hit_rate_per_mtok: 4000,
					},
				},
			},
		});

		const { models } = await resolveProviderModels(
			{
				...malibuModelManagerOptions({ apiKey: "mp_test_key", fetch }),
				cacheDbPath: path.join(tempDir, "models.db"),
			},
			"online",
		);

		expect(calls.map(call => call.url).sort()).toEqual([`${BASE_URL}/models`, `${BASE_URL}/rate-card`]);
		expect(calls.every(call => call.authorization === "Bearer mp_test_key")).toBe(true);
		expect(models.map(model => model.id)).toEqual([
			"Solstice-AI/GLM-5.3-Flash-UNCENSORED-mlx-oQ4e-DFlash2",
			"cognitivecomputations/dolphin-mistral-24b-venice-edition",
			"deepseek/deepseek-v4.1-flash",
		]);

		const glm = models.find(model => model.id === "Solstice-AI/GLM-5.3-Flash-UNCENSORED-mlx-oQ4e-DFlash2");
		expect(glm?.cost).toEqual({ input: 0.096, output: 0.32, cacheRead: 0.024, cacheWrite: 0 });
		expect(glm?.thinking?.efforts).toEqual([Effort.Low, Effort.Medium, Effort.High, Effort.Max]);
		expect(glm?.thinking?.requiresEffort).toBe(false);
		expect(glm?.compat?.reasoningDisableMode).toBe("none-effort");
		expect(glm?.input).toEqual(["text"]);

		const deepseek = models.find(model => model.id === "deepseek/deepseek-v4.1-flash");
		expect(deepseek?.cost).toEqual({ input: 0.02, output: 0.12, cacheRead: 0.004, cacheWrite: 0 });
		expect(deepseek?.thinking?.efforts).toEqual([Effort.Low, Effort.Medium, Effort.High]);
		expect(deepseek?.thinking?.requiresEffort).toBe(true);
		expect(deepseek?.compat?.reasoningDisableMode).toBe("lowest-effort");
		expect(deepseek?.input).toEqual(["text", "image"]);

		const dolphin = models.find(model => model.id === "cognitivecomputations/dolphin-mistral-24b-venice-edition");
		expect(dolphin?.reasoning).toBe(false);
		expect(dolphin?.supportsTools).toBe(false);
	});

	test("falls back to bundled costs when /rate-card fails and works unauthenticated", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-malibu-"));
		const calls: RecordedRequest[] = [];
		const fetch = mockMalibuFetch({
			calls,
			rateCardStatus: 503,
			modelsPayload: {
				object: "list",
				data: [
					{
						id: "google/gemini-4-neon",
						available: true,
						capabilities: {
							context_length: 1000000,
							max_output_tokens: 65536,
							reasoning: true,
							supported_reasoning_efforts: ["low", "medium", "high"],
							tools: true,
							vision: true,
						},
					},
				],
			},
		});

		const { models, stale } = await resolveProviderModels(
			{
				...malibuModelManagerOptions({ fetch }),
				cacheDbPath: path.join(tempDir, "models.db"),
			},
			"online",
		);

		expect(stale).toBe(false);
		expect(calls.every(call => call.authorization === null)).toBe(true);
		const bundled = getBundledModels("malibu").find(model => model.id === "google/gemini-4-neon");
		const live = models.find(model => model.id === "google/gemini-4-neon");
		expect(bundled).toBeDefined();
		expect(live?.cost).toEqual(bundled?.cost);
	});

	test("marks discovery stale when /v1/models rejects an invalid API key", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-malibu-"));
		const fetch = mockMalibuFetch({
			modelsStatus: 401,
			modelsPayload: { error: { message: "Unauthorized" } },
		});

		const { stale, models } = await resolveProviderModels(
			{
				...malibuModelManagerOptions({ apiKey: "invalid-key", fetch }),
				cacheDbPath: path.join(tempDir, "models.db"),
			},
			"online",
		);

		expect(stale).toBe(true);
		expect(models.length).toBeGreaterThan(0);
	});

	test("keeps /v1/models roster fresh when /v1/rate-card hangs", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-malibu-"));
		let rateCardAborted = false;
		const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith("/rate-card")) {
				return await new Promise<Response>(() => {
					init?.signal?.addEventListener("abort", () => {
						rateCardAborted = true;
					});
				});
			}
			return new Response(
				JSON.stringify({
					object: "list",
					data: [
						{
							id: "google/gemini-4-neon",
							available: true,
							capabilities: {
								context_length: 1000000,
								max_output_tokens: 65536,
								reasoning: true,
								supported_reasoning_efforts: ["low", "medium", "high"],
								tools: true,
								vision: true,
							},
						},
					],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		}) as FetchImpl;

		const { models, stale } = await resolveProviderModels(
			{
				...malibuModelManagerOptions({ fetch }),
				cacheDbPath: path.join(tempDir, "models.db"),
			},
			"online",
		);

		expect(stale).toBe(false);
		expect(rateCardAborted).toBe(true);
		const bundled = getBundledModels("malibu").find(model => model.id === "google/gemini-4-neon");
		const live = models.find(model => model.id === "google/gemini-4-neon");
		expect(bundled).toBeDefined();
		expect(live?.cost).toEqual(bundled?.cost);
	});

	test("scopes cacheProviderId to the normalized baseUrl", () => {
		const defaultId = resolveModelCacheProviderId("malibu");
		const explicitDefaultId = resolveModelCacheProviderId("malibu", { baseUrl: `${BASE_URL}/` });
		const proxyId = resolveModelCacheProviderId("malibu", { baseUrl: "https://proxy.example.com/v1" });

		expect(explicitDefaultId).toBe(defaultId);
		expect(proxyId).not.toBe(defaultId);
		expect(malibuModelManagerOptions({ baseUrl: "https://proxy.example.com/v1/" }).cacheProviderId).toBe(proxyId);
	});
});
