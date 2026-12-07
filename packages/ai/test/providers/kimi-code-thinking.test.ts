import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { kimiCodeModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import type { MessageCreateParamsStreaming } from "../../src/providers/anthropic-wire";
import { type KimiOptions, streamKimi } from "../../src/providers/kimi";
import { streamOpenAIAnthropicShim } from "../../src/providers/openai-anthropic-shim";
import {
	applyChatCompletionsCompatPolicy,
	type OpenAICompletionsParams,
	resolveOpenAICompatPolicy,
} from "../../src/providers/openai-shared";
import * as kimiOauth from "../../src/registry/oauth/kimi";
import { streamSimple } from "../../src/stream";
import type { Context, FetchImpl, Model } from "../../src/types";

const BASE_CHAT_COMPLETIONS_PARAMS: OpenAICompletionsParams = { messages: [], model: "unused", stream: true };
const KIMI_HEADERS = Object.freeze({
	"User-Agent": "KimiCLI/test",
	"X-Msh-Platform": "kimi_cli",
	"X-Msh-Version": "test",
	"X-Msh-Device-Name": "test",
	"X-Msh-Device-Model": "test",
	"X-Msh-Os-Version": "test",
	"X-Msh-Device-Id": "test",
});
const TITLE_CONTEXT: Context = {
	systemPrompt: ["Generate a title."],
	messages: [{ role: "user", content: "Explain the login failure", timestamp: 0 }],
	tools: [
		{
			name: "set_title",
			description: "Set title",
			parameters: {
				type: "object",
				properties: { title: { type: "string" } },
				required: ["title"],
				additionalProperties: false,
			},
		},
	],
};

const K3_MODEL = buildModel({
	id: "kimi-k3",
	name: "K3",
	api: "openai-completions",
	provider: "kimi-code",
	baseUrl: "https://api.kimi.com/coding/v1",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_048_576,
	maxTokens: 32_000,
	thinking: {
		mode: "effort",
		efforts: [Effort.Low, Effort.High, Effort.Max],
		defaultLevel: Effort.Max,
		requiresEffort: true,
	},
	compat: {
		thinkingFormat: "kimi",
		kimiApiFormat: "openai",
		reasoningContentField: "reasoning_content",
		supportsDeveloperRole: false,
	},
} satisfies ModelSpec<"openai-completions">);

const REPLY_OK: Context = {
	systemPrompt: [],
	messages: [{ role: "user", content: "Reply OK", timestamp: 0 }],
	tools: [],
};
const FORCE_TITLE = { type: "tool", name: "set_title" } as const;
const KIMI_CODING = "https://api.kimi.com/coding";

/** Starts a stream with an `onPayload` that captures the body and aborts, then returns the body. */
async function capturePayload<T = Record<string, unknown>>(
	start: (onPayload: (body: unknown) => never) => { result(): Promise<unknown> },
): Promise<T> {
	let payload: unknown;
	await start(body => {
		payload = body;
		throw new Error("stop after payload capture");
	}).result();
	if (payload === undefined) throw new Error("request payload was not captured");
	return payload as T;
}

const kimiPayload = (
	model: Model<"openai-completions">,
	options: Omit<KimiOptions, "apiKey" | "onPayload">,
	context: Context = REPLY_OK,
) => capturePayload(onPayload => streamKimi(model, context, { ...options, apiKey: "test-key", onPayload }));

/** Anthropic-format shim payload forcing `set_title`, as a title generator sends it. */
const shimPayload = (
	model: Model<"openai-completions">,
	options: Omit<KimiOptions, "apiKey" | "onPayload" | "format"> = {},
	anthropicBaseUrl = KIMI_CODING,
) =>
	capturePayload<MessageCreateParamsStreaming>(onPayload =>
		streamOpenAIAnthropicShim(
			model,
			TITLE_CONTEXT,
			{ apiKey: "test-key", toolChoice: FORCE_TITLE, ...options, onPayload },
			{ anthropicBaseUrl, defaultFormat: "anthropic" },
		),
	);

function disabledChatParams(model: Model<"openai-completions">): Record<string, unknown> {
	const params = { ...BASE_CHAT_COMPLETIONS_PARAMS };
	applyChatCompletionsCompatPolicy(
		params,
		resolveOpenAICompatPolicy(model, { endpoint: "chat-completions", disableReasoning: true }),
	);
	return params as Record<string, unknown>;
}

const stopResponse = (status: number) =>
	new Response(
		JSON.stringify({ type: "error", error: { type: "authentication_error", message: "stop after capture" } }),
		{
			status,
			headers: { "content-type": "application/json" },
		},
	);

beforeEach(() => {
	vi.spyOn(kimiOauth, "getKimiCommonHeaders").mockReturnValue(KIMI_HEADERS);
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("OpenAI/Anthropic compatibility shim cache affinity", () => {
	it("forwards an explicit cache key through its OpenAI-compatible transport", async () => {
		const cacheModel = buildModel({
			id: "shim-cache-model",
			name: "Shim Cache Model",
			api: "openai-completions",
			provider: "synthetic",
			baseUrl: "https://shim-cache.example/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 1024,
			compat: { promptCacheSessionHeader: "x-grok-conv-id" },
		} satisfies ModelSpec<"openai-completions">);
		let requestHeaders: Headers | undefined;
		await streamOpenAIAnthropicShim(
			cacheModel,
			TITLE_CONTEXT,
			{
				apiKey: "test-key",
				format: "openai",
				cacheRetention: "none",
				promptCacheKey: "shared-shim-cache-key",
				fetch: async (_input, init) => {
					requestHeaders = new Headers(init?.headers);
					return stopResponse(400);
				},
			},
			{ anthropicBaseUrl: "https://shim-cache.example", defaultFormat: "openai" },
		).result();

		expect(requestHeaders?.get("x-grok-conv-id")).toBe("shared-shim-cache-key");
	});
});

describe("Kimi Code prompt cache affinity", () => {
	it.each([
		[
			"the explicit cache key",
			{ promptCacheKey: "stable-cache-key", sessionId: "side-channel-session" },
			"stable-cache-key",
		],
		["the provider session as fallback", { sessionId: "stable-session" }, "stable-session"],
	])("sends %s on both supported transports", async (_case, options, expected) => {
		expect((await kimiPayload(K3_MODEL, { ...options, format: "openai" })).prompt_cache_key).toBe(expected);
		expect((await kimiPayload(K3_MODEL, { ...options, format: "anthropic" })).metadata).toEqual({
			user_id: expected,
		});
	});

	it.each([
		["preserves an explicit", "caller-user-id", "caller-user-id"],
		["falls back from an invalid", 0, "automatic-cache-key"],
	])("%s Anthropic metadata user id", async (_case, userId, expected) => {
		const payload = await kimiPayload(K3_MODEL, {
			format: "anthropic",
			metadata: { user_id: userId },
			promptCacheKey: "automatic-cache-key",
		});
		expect(payload.metadata).toEqual({ user_id: expected });
	});

	it("omits automatic affinity when prompt caching is disabled", async () => {
		const options = {
			cacheRetention: "none",
			promptCacheKey: "disabled-cache-key",
			sessionId: "disabled-session",
		} as const;
		expect(await kimiPayload(K3_MODEL, { ...options, format: "openai" })).not.toHaveProperty("prompt_cache_key");
		expect(await kimiPayload(K3_MODEL, { ...options, format: "anthropic" })).not.toHaveProperty("metadata");
	});

	it("dispatches regional KDL models through Kimi headers and shared cache affinity", async () => {
		const requests: Array<{ url: string; headers: Headers; payload: Record<string, unknown> }> = [];
		const fetch: FetchImpl = async (input, init) => {
			const request = input instanceof Request ? input : undefined;
			const headers = new Headers(request?.headers);
			new Headers(init?.headers).forEach((value, key) => headers.set(key, value));
			const body = init?.body ?? (request ? await request.clone().text() : undefined);
			requests.push({ url: request?.url ?? String(input), headers, payload: JSON.parse(String(body)) });
			return stopResponse(401);
		};
		const mainlandModel = getBundledModel<"openai-completions">("kimi-code", "kimi-for-coding");
		const globalModel = { ...mainlandModel, provider: "kimi-code-global", baseUrl: "https://api.kimi.ai/coding/v1" };

		for (const model of [mainlandModel, globalModel]) {
			await streamSimple(model, REPLY_OK, {
				apiKey: "test-key",
				promptCacheKey: "shared-regional-cache-key",
				fetch,
			}).result();
		}

		expect(requests.map(request => request.url)).toEqual([
			"https://api.kimi.com/coding/v1/messages",
			"https://api.kimi.ai/coding/v1/messages",
		]);
		for (const request of requests) {
			expect(request.payload.metadata).toEqual({ user_id: "shared-regional-cache-key" });
			for (const name in KIMI_HEADERS) {
				expect(request.headers.get(name)).toBe(KIMI_HEADERS[name as keyof typeof KIMI_HEADERS]);
			}
		}
	});
});

describe("Kimi K3 thinking transport", () => {
	it("sends every live named effort through Kimi's native thinking object by default", async () => {
		for (const effort of [Effort.Low, Effort.High, Effort.Max]) {
			const payload = await kimiPayload(K3_MODEL, { reasoning: effort });
			expect(payload).toMatchObject({ thinking: { type: "enabled", effort } });
			expect(payload).not.toHaveProperty("reasoning_effort");
		}
	});

	it("uses adaptive named effort rather than a token budget for an explicit Anthropic override", async () => {
		const payload = await kimiPayload(K3_MODEL, { reasoning: Effort.Max, format: "anthropic" });
		expect(payload).toMatchObject({ thinking: { type: "adaptive" }, output_config: { effort: Effort.Max } });
		expect(payload).not.toHaveProperty("thinking.budget_tokens");
	});

	it("keeps budgeted thinking on the Anthropic transport for models without the native effort contract", async () => {
		// Discovery marks `thinkingFormat: "kimi"` only when `/models` advertises
		// `think_efforts`; legacy rows stay on the budget dialect.
		const model = buildModel({
			...K3_MODEL,
			id: "kimi-for-coding-highspeed",
			name: "Kimi For Coding (highspeed)",
			thinking: { mode: "effort", efforts: [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High] },
			compat: { ...K3_MODEL.compatConfig, thinkingFormat: "zai", kimiApiFormat: "anthropic" },
		} satisfies ModelSpec<"openai-completions">);

		const payload = await kimiPayload(model, { reasoning: Effort.High });

		expect(payload).toMatchObject({ thinking: { type: "enabled" } });
		expect(payload).toHaveProperty("thinking.budget_tokens");
	});

	it("clamps disabled thinking to the lowest effort for a mandatory-thinking K3", async () => {
		const payload = await capturePayload(onPayload =>
			streamSimple(K3_MODEL, REPLY_OK, { apiKey: "test-key", disableReasoning: true, onPayload }),
		);
		expect(payload).toMatchObject({ thinking: { type: "enabled", effort: Effort.Low } });
	});

	it("downgrades named tool choice to required for K3 thinking", async () => {
		expect(K3_MODEL.compat.nativeKimiK3Reasoning).toBe(true);
		const forced = (toolChoice: KimiOptions["toolChoice"], tools = TITLE_CONTEXT.tools) =>
			kimiPayload(K3_MODEL, { format: "openai", reasoning: Effort.Max, toolChoice }, { ...TITLE_CONTEXT, tools });

		for (const toolChoice of [FORCE_TITLE, "required"] as const) {
			expect(await forced(toolChoice)).toMatchObject({
				thinking: { type: "enabled" },
				tool_choice: "required",
				tools: [{ type: "function", function: { name: "set_title" } }],
			});
		}
		expect((await forced({ type: "tool", name: "missing_tool" }, [])).tool_choice).toBeUndefined();
	});

	it.each([false, true])(
		"honors forced tool use on bundled and discovered K3 transports (disableReasoning=%p)",
		async disableReasoning => {
			const ids = ["k3", "k3-256k", "k3.1-pro", "k3.1-pro-highspeed"];
			const fetchDynamicModels = kimiCodeModelManagerOptions({
				apiKey: "test-key",
				fetch: async () =>
					Response.json({
						data: ids.map(id => ({
							id,
							display_name: id,
							context_length: id === "k3-256k" ? 262_144 : 1_048_576,
							supports_reasoning: true,
							supports_thinking_type: "only",
							think_efforts: { support: true, valid_efforts: ["low", "high", "max"], default_effort: "max" },
							protocol: null,
						})),
					}),
			}).fetchDynamicModels;
			if (!fetchDynamicModels) throw new Error("Kimi Code dynamic discovery is not configured");
			const discovered =
				(await fetchDynamicModels())?.map(spec => buildModel(spec as ModelSpec<"openai-completions">)) ?? [];
			expect(discovered.map(model => model.id)).toEqual(ids);

			for (const model of [
				...ids.map(id => getBundledModel<"openai-completions">("kimi-code", id)),
				...discovered,
			]) {
				expect(model.identity).toMatchObject({ class: "kimi", family: "k3" });
				const options = { reasoning: Effort.Max, disableReasoning, toolChoice: FORCE_TITLE };
				const openai = await kimiPayload(model, { ...options, format: "openai" }, TITLE_CONTEXT);
				expect(openai.tool_choice).toEqual(
					disableReasoning ? { type: "function", function: { name: "set_title" } } : "required",
				);
				expect(openai.thinking).toEqual(
					disableReasoning ? { type: "disabled" } : { type: "enabled", effort: Effort.Max },
				);
				// Forced Anthropic choices omit thinking; native K3 keeps its mandatory default.
				const anthropic = await kimiPayload(model, { ...options, format: "anthropic" }, TITLE_CONTEXT);
				expect(anthropic.tool_choice).toEqual(FORCE_TITLE);
				expect(anthropic.thinking).toBeUndefined();
			}
		},
	);

	it.each([
		["moonshot", "https://api.moonshot.ai/v1", true],
		["synthetic", "https://api.moonshot.ai/v1", false],
		["synthetic", "https://shim.example/v1", true],
	])(
		"honors native Moonshot K3 forced choice without relaxing other Anthropic hosts (%s @ %s)",
		async (provider, baseUrl, forced) => {
			const model = buildModel({
				...K3_MODEL,
				provider,
				baseUrl,
				compat: K3_MODEL.compatConfig,
			} satisfies ModelSpec<"openai-completions">);
			const payload = await shimPayload(model, { reasoning: Effort.Max }, baseUrl);

			expect(payload.tool_choice).toEqual(forced ? FORCE_TITLE : { type: "auto" });
			if (forced) expect(payload.thinking).toBeUndefined();
			else expect(payload.thinking).toMatchObject({ type: "enabled" });
		},
	);
});

describe("Kimi K2.7 Code thinking policy", () => {
	const kimiForCoding = () => getBundledModel<"openai-completions">("kimi-code", "kimi-for-coding");

	it("expresses disabled thinking explicitly and yields it to a forced tool choice", async () => {
		// Kimi's native hosts speak the z.ai binary thinking field.
		expect(disabledChatParams(kimiForCoding()).thinking).toEqual({ type: "disabled" });
		// Thinking yields to a forced tool choice (#5758 review) instead of downgrading the choice.
		expect(kimiForCoding().compat.supportsForcedToolChoice).toBe(true);
		expect(kimiForCoding().compat.disableReasoningOnForcedToolChoice).toBe(true);
		const payload = await shimPayload(kimiForCoding(), { maxTokens: 1024, disableReasoning: true });
		expect(payload.tool_choice).toEqual(FORCE_TITLE);
		expect(payload.thinking).toBeUndefined();
	});

	it.each(["k3.1-pro", "k3.1-pro-highspeed", "k3", "kimi-for-coding", "kimi-for-coding-highspeed"])(
		"preserves forced tool choice for the reviewed Kimi Code alias %s",
		async id => {
			const payload = await shimPayload(getBundledModel<"openai-completions">("kimi-code", id), { maxTokens: 1024 });
			expect(payload.tool_choice).toEqual(FORCE_TITLE);
		},
	);

	it("uses the configured Kimi base URL for Anthropic requests", async () => {
		let requestedUrl: string | undefined;
		await streamKimi({ ...kimiForCoding(), baseUrl: "https://gateway.example.com/v1" }, REPLY_OK, {
			format: "anthropic",
			apiKey: "gateway-key",
			fetch: async input => {
				requestedUrl = String(input);
				return stopResponse(401);
			},
		}).result();

		expect(requestedUrl).toBe("https://gateway.example.com/v1/messages");
	});

	it("omits disabled thinking for native Moonshot Kimi K2.7 Code variants, keeps it for K2.6", () => {
		for (const modelId of ["kimi-k2.7-code", "kimi-k2.7-code-highspeed"]) {
			const model = getBundledModel<"openai-completions">("moonshot", modelId);
			expect("thinking" in disabledChatParams(model)).toBe(false);
			expect(model.compat.supportsForcedToolChoice).toBe(false);
		}
		expect(disabledChatParams(getBundledModel<"openai-completions">("moonshot", "kimi-k2.6")).thinking).toEqual({
			type: "disabled",
		});
	});

	it("keeps the openai disable shape for non-native Kimi K2.7 Code aliases", () => {
		for (const [provider, id] of [
			["fireworks", "kimi-k2.7-code"],
			["openrouter", "moonshotai/kimi-k2.7-code"],
		] as const) {
			const model = getBundledModel<"openai-completions">(provider, id);
			expect(model.compat.supportsForcedToolChoice).toBe(true);
			expect(model.compat.reasoningDisableMode).not.toBe("omit");
		}
	});
});
