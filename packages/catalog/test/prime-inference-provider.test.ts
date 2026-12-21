import { afterEach, describe, expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import {
	isCredentialScopedModelCacheProvider,
	resolveModelCacheProviderId,
} from "@oh-my-pi/pi-catalog/provider-models/cache-provider-id";
import { primeInferenceModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";

const BASE_URL = "https://api.pinference.ai/api/v1";
const API_KEY = "pit_test_key";
const ORIGINAL_TEAM_ID = Bun.env.PRIME_TEAM_ID;

function row(id: string, overrides: Record<string, unknown> = {}) {
	return { id, object: "model", ...overrides };
}

async function discover(...data: Record<string, unknown>[]) {
	const calls: { url: string; authorization: string | null; teamId: string | null }[] = [];
	const fetch: FetchImpl = async (input, init) => {
		const headers = new Headers(init?.headers);
		calls.push({
			url: String(input),
			authorization: headers.get("authorization"),
			teamId: headers.get("x-prime-team-id"),
		});
		return Response.json({ data });
	};
	const models = await primeInferenceModelManagerOptions({ apiKey: API_KEY, fetch }).fetchDynamicModels?.();
	return { calls, models };
}

describe("Prime Inference provider discovery", () => {
	afterEach(() => {
		if (ORIGINAL_TEAM_ID === undefined) {
			delete Bun.env.PRIME_TEAM_ID;
		} else {
			Bun.env.PRIME_TEAM_ID = ORIGINAL_TEAM_ID;
		}
	});

	test("bundles only the reviewed INTELLECT-4 seed rows", () => {
		const ids = getBundledModels("prime-inference")
			.map(model => model.id)
			.sort();
		expect(ids).toEqual(["PrimeIntellect/INTELLECT-4", "PrimeIntellect/INTELLECT-4-free"]);
	});

	test("authenticates discovery and forwards X-Prime-Team-ID from PRIME_TEAM_ID", async () => {
		Bun.env.PRIME_TEAM_ID = "team-42";
		const { calls } = await discover(row("PrimeIntellect/INTELLECT-4-free"));
		expect(calls).toEqual([
			{
				url: `${BASE_URL}/models`,
				authorization: `Bearer ${API_KEY}`,
				teamId: "team-42",
			},
		]);
	});

	test("maps hosted rows: pricing, zero-cost free rows, limits, tools, modalities, and reasoning", async () => {
		const { models } = await discover(
			row("PrimeIntellect/INTELLECT-4", {
				display_name: "INTELLECT-4",
				context_window: 1_048_576,
				max_output_tokens: 131_072,
				input_modalities: ["text"],
				output_modalities: ["text"],
				supported_parameters: ["max_tokens", "temperature", "top_p", "tools", "tool_choice", "reasoning_effort"],
				supported_features: ["reasoning"],
				pricing: {
					input_usd_per_mtok: 0.1,
					output_usd_per_mtok: 0.4,
					cache_read_usd_per_mtok: 0.01,
					cache_write_usd_per_mtok: 0.1,
				},
				specs: {
					context_window: 1_048_576,
					max_output_tokens: 131_072,
					modalities: { input: ["text"], output: ["text"] },
					supports_reasoning: true,
				},
				reasoning: { supported_efforts: ["low", "high", "max"], default_effort: "max" },
			}),
			row("PrimeIntellect/INTELLECT-4-free", {
				display_name: "INTELLECT-4 (free, non ZDR)",
				context_window: 1_048_576,
				max_output_tokens: 131_072,
				input_modalities: ["text"],
				output_modalities: ["text"],
				supported_parameters: ["max_tokens", "tools", "tool_choice", "reasoning_effort"],
				supported_features: ["reasoning"],
				pricing: {
					input_usd_per_mtok: 0,
					output_usd_per_mtok: 0,
					cache_read_usd_per_mtok: 0,
					cache_write_usd_per_mtok: 0,
				},
				specs: {
					context_window: 1_048_576,
					max_output_tokens: 131_072,
					modalities: { input: ["text"], output: ["text"] },
					supports_reasoning: true,
				},
				reasoning: { supported_efforts: ["low", "high", "max"], default_effort: "max" },
			}),
			row("deepseek/deepseek-v4.1-flash-1214", {
				display_name: "DeepSeek V4.1 Flash 1214",
				context_window: 1_048_576,
				max_output_tokens: 131_072,
				input_modalities: ["text", "image"],
				output_modalities: ["text"],
				supported_parameters: ["max_tokens", "tools", "reasoning_effort"],
				supported_features: ["reasoning"],
				pricing: {
					input_usd_per_mtok: 0.12,
					output_usd_per_mtok: 0.48,
					cache_read_usd_per_mtok: 0.0024,
					cache_write_usd_per_mtok: 0.12,
				},
				specs: {
					context_window: 1_048_576,
					max_output_tokens: 131_072,
					modalities: { input: ["text", "image"], output: ["text"] },
					supports_reasoning: true,
				},
				reasoning: {
					supported_efforts: ["none", "low", "high", "max"],
					default_effort: "high",
					mandatory: false,
				},
			}),
		);

		const paid = models?.find(model => model.id === "PrimeIntellect/INTELLECT-4");
		if (!paid) throw new Error("PrimeIntellect/INTELLECT-4 was not discovered");
		expect(paid.reasoning).toBe(true);
		expect(paid.supportsTools).toBe(true);
		expect(paid.cost).toEqual({ input: 0.1, output: 0.4, cacheRead: 0.01, cacheWrite: 0.1 });
		expect(paid.contextWindow).toBe(1_048_576);
		expect(paid.maxTokens).toBe(131_072);
		expect(paid.input).toEqual(["text"]);
		expect(buildModel(paid).thinking).toMatchObject({
			mode: "effort",
			efforts: [Effort.Low, Effort.High, Effort.Max],
			defaultLevel: Effort.Max,
		});

		const free = models?.find(model => model.id === "PrimeIntellect/INTELLECT-4-free");
		if (!free) throw new Error("PrimeIntellect/INTELLECT-4-free was not discovered");
		expect(free.name).toBe("INTELLECT-4 (free, non ZDR)");
		expect(free.supportsTools).toBe(true);
		expect(free.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

		const deepseek = models?.find(model => model.id === "deepseek/deepseek-v4.1-flash-1214");
		if (!deepseek) throw new Error("deepseek/deepseek-v4.1-flash-1214 was not discovered");
		expect(deepseek.input).toEqual(["text", "image"]);
		expect(deepseek.compat?.reasoningDisableMode).toBe("none-effort");
		expect(buildModel(deepseek).thinking).toMatchObject({
			mode: "effort",
			efforts: [Effort.Low, Effort.High, Effort.Max],
			defaultLevel: Effort.High,
			requiresEffort: false,
		});
	});

	test("drops non-chat rows whose output_modalities omit text", async () => {
		const { models } = await discover(
			row("PrimeIntellect/INTELLECT-4-free", { output_modalities: ["text"] }),
			row("openai/whisper-large-v3-turbo", { input_modalities: ["audio"], output_modalities: ["transcription"] }),
			row("qwen/qwen3-embedding-8b", { input_modalities: ["text"], output_modalities: ["embeddings"] }),
			row("qwen/qwen3-reranker-8b", { input_modalities: ["text"], output_modalities: ["rerank"] }),
			row("typesafe-ai/jev", {
				specs: { modalities: { input: ["text"], output: ["decisions"] }, supports_reasoning: false },
			}),
		);
		expect(models?.map(model => model.id)).toEqual(["PrimeIntellect/INTELLECT-4-free"]);
	});

	test("drops spec-less gateway rows and maps gateway rows that publish specs", async () => {
		const { models } = await discover(
			row("openai/gpt-6.2-astra", {
				display_name: null,
				serving: "gateway",
				specs: null,
				context_window: null,
				max_output_tokens: null,
				pricing: {
					input_usd_per_mtok: 8,
					output_usd_per_mtok: 40,
					cache_read_usd_per_mtok: null,
					cache_write_usd_per_mtok: null,
				},
			}),
			row("openai/gpt-4.1", {
				display_name: "GPT-4.1",
				serving: "gateway",
				specs: {
					context_window: 1_047_576,
					max_output_tokens: 32_768,
					modalities: { input: ["text", "image"], output: ["text"] },
					supports_reasoning: false,
				},
				pricing: {
					input_usd_per_mtok: 2,
					output_usd_per_mtok: 8,
					cache_read_usd_per_mtok: null,
					cache_write_usd_per_mtok: null,
				},
			}),
		);
		expect(models?.map(model => model.id)).toEqual(["openai/gpt-4.1"]);
		const model = models?.[0];
		if (!model) throw new Error("openai/gpt-4.1 was not discovered");
		expect(model.cost).toEqual({ input: 2, output: 8, cacheRead: 0, cacheWrite: 0 });
		expect(model.contextWindow).toBe(1_047_576);
		expect(model.maxTokens).toBe(32_768);
	});

	test("scopes model cache namespace by key, team, and base URL", () => {
		expect(isCredentialScopedModelCacheProvider("prime-inference")).toBe(true);
		delete Bun.env.PRIME_TEAM_ID;
		const personalA = resolveModelCacheProviderId("prime-inference", { apiKey: "pit_a", baseUrl: BASE_URL });
		const personalB = resolveModelCacheProviderId("prime-inference", { apiKey: "pit_b", baseUrl: BASE_URL });
		Bun.env.PRIME_TEAM_ID = "team-1";
		const teamOne = resolveModelCacheProviderId("prime-inference", { apiKey: "pit_a", baseUrl: BASE_URL });
		const customUrl = resolveModelCacheProviderId("prime-inference", {
			apiKey: "pit_a",
			baseUrl: "https://proxy.example/v1",
		});

		expect(personalA).not.toBe(personalB);
		expect(personalA).not.toBe(teamOne);
		expect(teamOne).not.toBe(customUrl);
	});
});
