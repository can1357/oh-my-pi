import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { authPolicyFor } from "@oh-my-pi/pi-catalog/compat/auth";
import { providerEntry } from "@oh-my-pi/pi-catalog/compat/providers";
import { carriesReasoning } from "@oh-my-pi/pi-catalog/compat/reasoning-carry";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { clampThinkingLevelForModel } from "@oh-my-pi/pi-catalog/model-thinking";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { uncensoredlabsModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl, Model } from "@oh-my-pi/pi-catalog/types";

const BASE_URL = "https://uncensoredlabs.dev/v1";

/** Rows mirror `GET https://uncensoredlabs.dev/v1/models` (2026-12-06). */
const DEEPSEEK_ABLITERATED_ROW = {
	id: "deepseek-v4.1-flash-1017-abliterated",
	object: "model",
	owned_by: "DeepSeek",
	name: "DeepSeek V4.1 Flash 1017 Abliterated",
	classification: "abliterated",
	context_length: 1048576,
	max_output_tokens: 131072,
	pricing: {
		input_nano_per_million: "120000000",
		cached_nano_per_million: "19000000",
		output_nano_per_million: "450000000",
	},
	capabilities: ["text", "streaming", "tools", "images"],
	reasoning_efforts: ["none", "low", "high", "max"],
	status: "available",
};

const GLM_ABLITERATED_ROW = {
	id: "glm-5.3-abliterated",
	object: "model",
	owned_by: "Zhipu AI",
	name: "GLM-5.3 Abliterated",
	classification: "abliterated",
	context_length: 1048576,
	max_output_tokens: 131072,
	pricing: {
		input_nano_per_million: "1000000000",
		cached_nano_per_million: "150000000",
		output_nano_per_million: "2000000000",
	},
	capabilities: ["text", "streaming", "tools"],
	reasoning_efforts: ["low", "high", "max"],
	status: "available",
};

const MINIMAX_ROW = {
	id: "minimax-m3.1-flash",
	object: "model",
	owned_by: "MiniMax",
	name: "MiniMax M3.1 Flash",
	classification: "standard",
	context_length: 1048576,
	max_output_tokens: 512000,
	pricing: {
		input_nano_per_million: "20000000",
		cached_nano_per_million: "2000000",
		output_nano_per_million: "80000000",
	},
	capabilities: ["text", "streaming", "tools", "images"],
	reasoning_efforts: ["low", "high", "max"],
	status: "available",
};

const QWEN_ABLITERATED_ROW = {
	id: "qwen4-35b-a3b-abliterated",
	object: "model",
	owned_by: "Qwen",
	name: "Qwen4 35B A3B Abliterated",
	classification: "abliterated",
	context_length: 1048576,
	max_output_tokens: 131072,
	pricing: {
		input_nano_per_million: "30000000",
		cached_nano_per_million: "3000000",
		output_nano_per_million: "120000000",
	},
	capabilities: ["text", "streaming", "tools", "images"],
	reasoning_efforts: ["low", "high", "max"],
	status: "available",
};

function catalogFetch(
	data: Record<string, unknown>[],
	requests?: { url: string; authorization: string | null }[],
): FetchImpl {
	return (async (input: string | URL | Request, init?: RequestInit) => {
		requests?.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
		return Response.json({ object: "list", data });
	}) as FetchImpl;
}

async function discover(data: Record<string, unknown>[], apiKey?: string) {
	const requests: { url: string; authorization: string | null }[] = [];
	const specs = await uncensoredlabsModelManagerOptions({
		...(apiKey !== undefined && { apiKey }),
		fetch: catalogFetch(data, requests),
	}).fetchDynamicModels?.();
	return { requests, models: (specs ?? []).map(spec => buildModel(spec)) };
}

async function captureWireBody(
	model: Model<"openai-completions">,
	options: { reasoning?: Effort; disableReasoning?: boolean },
): Promise<Record<string, unknown>> {
	let body: string | undefined;
	const fetch: FetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
		body = String(init?.body ?? "");
		const chunk = JSON.stringify({
			id: "chatcmpl-test",
			object: "chat.completion.chunk",
			created: 0,
			model: model.id,
			choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
		});
		return new Response(`data: ${chunk}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
	}) as FetchImpl;
	const context = { messages: [{ role: "user" as const, content: "hi", timestamp: Date.now() }] };
	for await (const _ of streamOpenAICompletions(model, context, { apiKey: "ul_test", ...options, fetch })) {
		// drain
	}
	return JSON.parse(body ?? "{}") as Record<string, unknown>;
}

let tempDir: string | undefined;

afterEach(async () => {
	if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
	tempDir = undefined;
});

describe("UncensoredLabs provider", () => {
	test("maps nano-USD pricing, capabilities, limits, and effort ladders for keyed and anonymous discovery", async () => {
		const { requests, models } = await discover(
			[
				DEEPSEEK_ABLITERATED_ROW,
				GLM_ABLITERATED_ROW,
				MINIMAX_ROW,
				{
					...GLM_ABLITERATED_ROW,
					id: "free-text-only",
					name: "Free Text Only",
					pricing: {
						input_nano_per_million: "0",
						cached_nano_per_million: "0",
						output_nano_per_million: "0",
					},
					capabilities: ["text", "streaming"],
					reasoning_efforts: ["none"],
				},
				{
					id: "non-text-model",
					object: "model",
					capabilities: ["images"],
				},
			],
			"ul_test_key",
		);

		expect(requests).toEqual([{ url: `${BASE_URL}/models`, authorization: "Bearer ul_test_key" }]);
		expect(models.map(model => model.id)).not.toContain("non-text-model");

		expect(models.find(model => model.id === DEEPSEEK_ABLITERATED_ROW.id)).toMatchObject({
			name: "DeepSeek V4.1 Flash 1017 Abliterated",
			input: ["text", "image"],
			supportsTools: true,
			contextWindow: 1048576,
			maxTokens: 131072,
			cost: { input: 0.12, output: 0.45, cacheRead: 0.019, cacheWrite: 0 },
			thinking: { efforts: [Effort.Low, Effort.High, Effort.Max], requiresEffort: false },
			compat: { thinkingFormat: "openai", reasoningDisableMode: "none-effort", stripImageInput: false },
		});

		expect(models.find(model => model.id === GLM_ABLITERATED_ROW.id)).toMatchObject({
			name: "GLM-5.3 Abliterated",
			input: ["text"],
			supportsTools: true,
			contextWindow: 1048576,
			maxTokens: 131072,
			cost: { input: 1, output: 2, cacheRead: 0.15, cacheWrite: 0 },
			thinking: { efforts: [Effort.Low, Effort.High, Effort.Max], requiresEffort: true },
			compat: { thinkingFormat: "openai", reasoningDisableMode: "lowest-effort" },
		});

		expect(models.find(model => model.id === MINIMAX_ROW.id)).toMatchObject({
			maxTokens: 512000,
			cost: { input: 0.02, output: 0.08, cacheRead: 0.002, cacheWrite: 0 },
			thinking: { efforts: [Effort.Low, Effort.High, Effort.Max], requiresEffort: true },
		});

		expect(models.find(model => model.id === "free-text-only")).toMatchObject({
			reasoning: false,
			thinking: undefined,
			input: ["text"],
			supportsTools: false,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		});

		const anon = await discover([DEEPSEEK_ABLITERATED_ROW]);
		expect(anon.requests).toEqual([{ url: `${BASE_URL}/models`, authorization: null }]);
		expect(anon.models).toHaveLength(1);
	});

	test("a sparse row omitting optional fields inherits its seeded values", async () => {
		const { models } = await discover([{ id: "glm-5.3-flash-abliterated", object: "model" }]);

		expect(models[0]).toMatchObject({
			name: "GLM-5.3 Flash Abliterated",
			input: ["text", "image"],
			contextWindow: 1048576,
			maxTokens: 131072,
			cost: { input: 0.12, output: 0.5, cacheRead: 0.025, cacheWrite: 0 },
			thinking: { efforts: [Effort.Low, Effort.High, Effort.Max], requiresEffort: true },
		});
	});

	test("rows offering no effort levels do not reason even under a known class id", async () => {
		const { models } = await discover([
			{ ...DEEPSEEK_ABLITERATED_ROW, id: "deepseek-v4.1-flash-plain", reasoning_efforts: ["none"] },
			{ ...GLM_ABLITERATED_ROW, id: "uncensoredlabs-test/plain", reasoning_efforts: [] },
		]);

		for (const model of models) {
			expect(model.reasoning).toBe(false);
			expect(model.thinking).toBeUndefined();
		}
	});

	test("unserved medium and xhigh step up to high and max, and minimal clamps to low", async () => {
		const { models } = await discover([DEEPSEEK_ABLITERATED_ROW, GLM_ABLITERATED_ROW]);
		const deepseek = models.find(model => model.id === DEEPSEEK_ABLITERATED_ROW.id)!;
		const glm = models.find(model => model.id === GLM_ABLITERATED_ROW.id)!;

		for (const model of [glm, deepseek]) {
			expect(clampThinkingLevelForModel(model, Effort.Minimal)).toBe(Effort.Low);
			expect(clampThinkingLevelForModel(model, Effort.Medium)).toBe(Effort.High);
			expect(clampThinkingLevelForModel(model, Effort.XHigh)).toBe(Effort.Max);
		}
	});

	test("Qwen emits OpenAI reasoning_effort on the wire and DeepSeek disables with none", async () => {
		const { models } = await discover([QWEN_ABLITERATED_ROW, DEEPSEEK_ABLITERATED_ROW]);
		const qwen = models.find(model => model.id === QWEN_ABLITERATED_ROW.id)!;
		const deepseek = models.find(model => model.id === DEEPSEEK_ABLITERATED_ROW.id)!;

		const qwenHigh = await captureWireBody(qwen, { reasoning: Effort.High });
		const qwenOff = await captureWireBody(qwen, { disableReasoning: true });
		for (const body of [qwenHigh, qwenOff]) {
			expect(body.enable_thinking).toBeUndefined();
			expect(body.chat_template_kwargs).toBeUndefined();
		}
		expect(qwenHigh.reasoning_effort).toBe("high");
		expect(qwenOff.reasoning_effort).toBe("low");

		const deepseekOff = await captureWireBody(deepseek, { disableReasoning: true });
		expect(deepseekOff.reasoning_effort).toBe("none");
	});

	test("abliterated reasoning does not carry to base-weight hosts while standard weights do", () => {
		const source = (model: string) => ({ provider: "uncensoredlabs", api: "openai-completions", model });

		expect(
			carriesReasoning(source("deepseek-v4.1-flash-fast"), {
				provider: "deepseek",
				api: "openai-completions",
				id: "deepseek-v4.1-flash",
			}),
		).toBe(true);
		expect(
			carriesReasoning(source("deepseek-v4.1-flash-1017-abliterated"), {
				provider: "deepseek",
				api: "openai-completions",
				id: "deepseek-v4.1-flash",
			}),
		).toBe(false);
		expect(
			carriesReasoning(source("kimi-k3.1-pro"), {
				provider: "moonshot",
				api: "openai-completions",
				id: "kimi-k3.1-pro",
			}),
		).toBe(true);
		expect(
			carriesReasoning(source("kimi-k3.1-pro-abliterated"), {
				provider: "moonshot",
				api: "openai-completions",
				id: "kimi-k3.1-pro",
			}),
		).toBe(false);
		expect(
			carriesReasoning(source("glm-5.3-abliterated"), {
				provider: "zai",
				api: "openai-completions",
				id: "glm-5.3",
			}),
		).toBe(false);
	});

	test("per-key model allowlists are isolated in the model cache", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-uncensoredlabs-"));
		const cacheDbPath = path.join(tempDir, "shared.db");

		const keyA = await resolveProviderModels(
			{
				...uncensoredlabsModelManagerOptions({
					apiKey: "ul_key_a",
					fetch: catalogFetch([DEEPSEEK_ABLITERATED_ROW]),
				}),
				cacheDbPath,
			},
			"online",
		);
		expect(keyA.models.map(model => model.id)).toEqual([DEEPSEEK_ABLITERATED_ROW.id]);

		const calls: { url: string; authorization: string | null }[] = [];
		const keyB = await resolveProviderModels(
			{
				...uncensoredlabsModelManagerOptions({
					apiKey: "ul_key_b",
					fetch: catalogFetch([GLM_ABLITERATED_ROW], calls),
				}),
				cacheDbPath,
			},
			"online-if-uncached",
		);
		expect(calls).toEqual([{ url: `${BASE_URL}/models`, authorization: "Bearer ul_key_b" }]);
		expect(keyB.models.map(model => model.id)).toEqual([GLM_ABLITERATED_ROW.id]);
	});

	test("bundled catalog, provider metadata, and /login auth descriptor match the UncensoredLabs API", () => {
		const bundled = getBundledModels("uncensoredlabs");
		expect(bundled).toHaveLength(9);
		expect(providerEntry("uncensoredlabs")).toMatchObject({
			defaultModel: "deepseek-v4.1-flash-1017-abliterated",
			envVars: ["UNCENSOREDLABS_API_KEY"],
			baseUrl: BASE_URL,
			dynamicModelsAuthoritative: true,
		});
		expect(authPolicyFor("uncensoredlabs")).toMatchObject({
			name: "UncensoredLabs",
			login: {
				kind: "api-key",
				authUrl: "https://uncensoredlabs.dev/dashboard/keys",
				validate: { kind: "models-endpoint", url: `${BASE_URL}/models` },
			},
		});
	});
});
