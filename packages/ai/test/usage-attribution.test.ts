import { describe, expect, it } from "bun:test";
import { applyAnthropicUsageExtras } from "@oh-my-pi/pi-ai/providers/anthropic";
import { parseChunkUsage } from "@oh-my-pi/pi-ai/providers/openai-completions";
import {
	calculateOpenAIUsageAccounting,
	populateResponsesUsageFromResponse,
} from "@oh-my-pi/pi-ai/providers/openai-shared";
import type { Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { assistant, emptyUsage } from "./helpers/uai5";

const OPENAI_MODEL: Model<"openai-completions"> = buildModel({
	id: "gpt-5",
	name: "GPT-5",
	api: "openai-completions",
	provider: "openai",
	baseUrl: "https://api.openai.com",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 8_192,
});

const OPENROUTER_MODEL: Model<"openai-completions"> = buildModel({
	id: "deepseek/deepseek-v4-flash",
	name: "DeepSeek V4 Flash",
	api: "openai-completions",
	provider: "openrouter",
	baseUrl: "https://openrouter.ai/api/v1",
	reasoning: true,
	input: ["text"],
	cost: { input: 0.098, output: 0.196, cacheRead: 0.02, cacheWrite: 0 },
	contextWindow: 1_048_576,
	maxTokens: 384_000,
});

describe("OpenAI-compatible usage attribution", () => {
	it("counts reasoning as a subset of completion tokens", () => {
		const usage = parseChunkUsage(
			{
				prompt_tokens: 1_000,
				completion_tokens: 100,
				prompt_tokens_details: { cached_tokens: 200 },
				completion_tokens_details: { reasoning_tokens: 40 },
			},
			OPENAI_MODEL,
			undefined,
		);
		expect(usage).toMatchObject({ output: 100, input: 800, cacheRead: 200, totalTokens: 1_100, reasoningTokens: 40 });
	});

	it.each([
		[0, 5_500, 500],
		[5_800, 0, 200],
		[200, 5_000, 800],
	] as const)("attributes OpenRouter reads=%s and writes=%s separately from input", (cacheRead, cacheWrite, input) => {
		const usage = parseChunkUsage(
			{
				prompt_tokens: 6_000,
				completion_tokens: 250,
				prompt_tokens_details: { cached_tokens: cacheRead, cache_write_tokens: cacheWrite },
			},
			OPENAI_MODEL,
			undefined,
		);
		expect(usage).toMatchObject({ input, cacheRead, cacheWrite, totalTokens: 6_250 });
	});

	it.each([
		[150, 100, 50, 350],
		[100, 100, 0, 300],
		[100, 0, 100, 300],
	] as const)(
		"counts native DeepSeek cache misses as billed input (prompt=%s hit=%s miss=%s)",
		(prompt_tokens, prompt_cache_hit_tokens, prompt_cache_miss_tokens, totalTokens) => {
			const usage = parseChunkUsage(
				{
					prompt_tokens,
					prompt_cache_hit_tokens,
					prompt_cache_miss_tokens,
					completion_tokens: 200,
				},
				OPENAI_MODEL,
				undefined,
			);
			expect(usage).toMatchObject({
				input: prompt_cache_miss_tokens,
				cacheRead: prompt_cache_hit_tokens,
				cacheWrite: 0,
				output: 200,
				totalTokens,
			});
		},
	);

	it("uses OpenRouter accounting when its usage fields accompany native DeepSeek fields", () => {
		const usage = parseChunkUsage(
			{
				prompt_tokens: 6_000,
				completion_tokens: 250,
				prompt_cache_hit_tokens: 200,
				prompt_cache_miss_tokens: 50,
				prompt_tokens_details: { cached_tokens: 200, cache_write_tokens: 5_000 },
			},
			OPENAI_MODEL,
			undefined,
		);
		expect(usage).toMatchObject({ input: 800, cacheRead: 200, cacheWrite: 5_000, totalTokens: 6_250 });
	});

	it("reads Vertex/Gemini cachedContentTokenCount as a fallback", () => {
		const usage = parseChunkUsage(
			{
				prompt_tokens: 33_006,
				completion_tokens: 110,
				total_tokens: 33_116,
				cachedContentTokenCount: 28_639,
			},
			OPENAI_MODEL,
			undefined,
		);
		expect(usage).toMatchObject({ cacheRead: 28_639, input: 4_367, totalTokens: 33_116 });
	});

	it("omits reasoningTokens when no reasoning_tokens are reported", () => {
		const usage = parseChunkUsage({ prompt_tokens: 50, completion_tokens: 25 }, OPENAI_MODEL, undefined);
		expect(usage.reasoningTokens).toBeUndefined();
	});

	it("uses OpenRouter's reported account charge instead of the catalog estimate", () => {
		const usage = parseChunkUsage(
			{
				prompt_tokens: 1_000_000,
				completion_tokens: 100_000,
				cost: 0.42,
			},
			OPENROUTER_MODEL,
			undefined,
		);

		expect(usage.cost.total).toBe(0.42);
		expect(usage.cost.input + usage.cost.output + usage.cost.cacheRead + usage.cost.cacheWrite).toBeCloseTo(0.42);
	});

	it("treats zero provider cache-write as present when native fields pass through", () => {
		const usage = calculateOpenAIUsageAccounting({
			promptTokens: 150,
			outputTokens: 25,
			cachedTokens: 100,
			reasoningTokens: 0,
			cacheWriteOpenRouter: 0,
			cacheWriteDeepSeek: 50,
			hasDeepSeekCacheHitAndMiss: true,
		});

		expect(usage).toMatchObject({ input: 50, cacheRead: 100, cacheWrite: 0, totalTokens: 175 });
	});
});

describe("openai-responses usage attribution", () => {
	it("separates Responses orchestration tokens from conversation usage", () => {
		const output = assistant([], {
			api: "openai-responses",
			provider: "sakana",
			model: "fugu-ultra",
			stopReason: "stop",
		});

		populateResponsesUsageFromResponse(output, {
			input_tokens: 120,
			output_tokens: 80,
			total_tokens: 270,
			input_tokens_details: {
				cached_tokens: 10,
				orchestration_input_tokens: 30,
				orchestration_input_cached_tokens: 5,
			},
			output_tokens_details: {
				orchestration_output_tokens: 40,
			},
		});

		expect(output.usage).toMatchObject({
			input: 110,
			cacheRead: 10,
			output: 80,
			orchestration: { input: 25, cacheRead: 5, output: 40 },
			totalTokens: 270,
		});
	});

	it("does not label Codex orchestration input as an uncached prompt miss when primary totals include it", () => {
		const output = assistant([], {
			api: "openai-codex-responses",
			provider: "openai-codex",
			model: "gpt-5.5",
			stopReason: "toolUse",
		});

		populateResponsesUsageFromResponse(output, {
			input_tokens: 185_853,
			output_tokens: 29,
			total_tokens: 185_882,
			input_tokens_details: {
				cached_tokens: 180_224,
				orchestration_input_tokens: 5_629,
				orchestration_input_cached_tokens: 0,
			},
		});

		expect(output.usage).toMatchObject({
			input: 0,
			cacheRead: 180_224,
			output: 29,
			orchestration: { input: 5_629 },
			totalTokens: 185_882,
		});
	});

	it("attributes Codex cache_write_tokens_details TTL buckets to cacheWrite", () => {
		const output: AssistantMessage = {
			role: "assistant",
			content: [],
			api: "openai-codex-responses",
			provider: "openai-codex",
			model: "gpt-6-sol",
			usage: emptyUsage(),
			stopReason: "stop",
			timestamp: 0,
		};

		populateResponsesUsageFromResponse(output, {
			input_tokens: 200,
			output_tokens: 50,
			total_tokens: 300,
			input_tokens_details: {
				cached_tokens: 100,
			},
			cache_write_tokens_details: {
				ttl_30m_tokens: 60,
				ttl_12h_tokens: 40,
			},
		});

		expect(output.usage.cacheWrite).toBe(100);
		expect(output.usage.cacheRead).toBe(100);
		expect(output.usage.input).toBe(0);
		expect(output.usage.output).toBe(50);
	});

	it("keeps scalar cache_write_tokens authoritative over the TTL breakdown", () => {
		const output: AssistantMessage = {
			role: "assistant",
			content: [],
			api: "openai-codex-responses",
			provider: "openai-codex",
			model: "gpt-6-sol",
			usage: emptyUsage(),
			stopReason: "stop",
			timestamp: 0,
		};

		populateResponsesUsageFromResponse(output, {
			input_tokens: 200,
			output_tokens: 50,
			total_tokens: 300,
			input_tokens_details: {
				cached_tokens: 100,
				cache_write_tokens: 70,
			},
			cache_write_tokens_details: {
				ttl_30m_tokens: 60,
				ttl_12h_tokens: 40,
			},
		});

		expect(output.usage.cacheWrite).toBe(70);
	});

	it("attributes documented nested input_tokens_details.cache_write_tokens_details to cacheWrite", () => {
		const output: AssistantMessage = {
			role: "assistant",
			content: [],
			api: "openai-responses",
			provider: "openai",
			model: "gpt-5.1",
			usage: emptyUsage(),
			stopReason: "stop",
			timestamp: 0,
		};

		populateResponsesUsageFromResponse(output, {
			input_tokens: 200,
			output_tokens: 50,
			total_tokens: 300,
			input_tokens_details: {
				cached_tokens: 100,
				cache_write_tokens_details: {
					ttl_30m_tokens: 60,
					ttl_12h_tokens: 40,
				},
			},
		});

		expect(output.usage.cacheWrite).toBe(100);
		expect(output.usage.cacheRead).toBe(100);
		expect(output.usage.input).toBe(0);
		expect(output.usage.output).toBe(50);
	});

	it("prefers nested cache_write_tokens_details over a top-level breakdown", () => {
		const output: AssistantMessage = {
			role: "assistant",
			content: [],
			api: "openai-responses",
			provider: "openai",
			model: "gpt-5.1",
			usage: emptyUsage(),
			stopReason: "stop",
			timestamp: 0,
		};

		populateResponsesUsageFromResponse(output, {
			input_tokens: 200,
			output_tokens: 50,
			total_tokens: 300,
			input_tokens_details: {
				cached_tokens: 100,
				cache_write_tokens_details: {
					ttl_30m_tokens: 25,
					ttl_12h_tokens: 15,
				},
			},
			cache_write_tokens_details: {
				ttl_30m_tokens: 60,
				ttl_12h_tokens: 40,
			},
		});

		expect(output.usage.cacheWrite).toBe(40);
	});
});

describe("Anthropic usage extras", () => {
	it.each([
		[1200, 800, { ephemeral5m: 1200, ephemeral1h: 800 }],
		[50, 0, { ephemeral5m: 50 }],
	] as const)(
		"omits empty cache TTL buckets (%s / %s)",
		(ephemeral_5m_input_tokens, ephemeral_1h_input_tokens, expected) => {
			const usage = emptyUsage();
			applyAnthropicUsageExtras(usage, { cache_creation: { ephemeral_5m_input_tokens, ephemeral_1h_input_tokens } });
			expect(usage.cttl).toEqual(expected);
		},
	);

	it.each([
		[3, 1, { webSearch: 3, webFetch: 1 }],
		[0, 0, undefined],
	] as const)("omits empty server tool counters (%s / %s)", (web_search_requests, web_fetch_requests, expected) => {
		const usage = emptyUsage();
		applyAnthropicUsageExtras(usage, { server_tool_use: { web_search_requests, web_fetch_requests } });
		expect(usage.server).toEqual(expected);
	});

	it("does not clobber a previously-populated breakdown when called with no cache_creation field (message_delta case)", () => {
		// message_start populated the 5m/1h split; message_delta lacks cache_creation
		// but reports cumulative server_tool_use. The helper must not erase the breakdown
		// already on the usage object.
		const usage = emptyUsage();
		usage.cttl = { ephemeral5m: 100, ephemeral1h: 200 };

		applyAnthropicUsageExtras(usage, {
			server_tool_use: { web_search_requests: 2, web_fetch_requests: 0 },
		});

		expect(usage.cttl).toEqual({ ephemeral5m: 100, ephemeral1h: 200 });
		expect(usage.server).toEqual({ webSearch: 2 });
	});

	it("treats null SDK fields as absent (cache_creation: null skips breakdown)", () => {
		const usage = emptyUsage();
		applyAnthropicUsageExtras(usage, {
			cache_creation: null,
			server_tool_use: null,
		});

		expect(usage.cttl).toBeUndefined();
		expect(usage.server).toBeUndefined();
	});
});
