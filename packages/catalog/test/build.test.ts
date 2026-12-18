import { Database } from "bun:sqlite";
import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { buildDiscoveredModel, buildModel } from "@oh-my-pi/pi-catalog/build";
import { isOfficialAnthropicApiUrl } from "@oh-my-pi/pi-catalog/compat/anthropic";
import { resolveModelPolicy } from "@oh-my-pi/pi-catalog/compat/resolve";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { defaultSupportedEffort } from "@oh-my-pi/pi-catalog/model-thinking";
import { readModelCache, writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { fingerprintStaticModels, resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import * as bundled from "@oh-my-pi/pi-catalog/models";
import { toModelSpec } from "@oh-my-pi/pi-catalog/provider-models/bundled-references";
import {
	deepinfraModelManagerOptions,
	openrouterModelManagerOptions,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { Api, Model, ModelSpec } from "@oh-my-pi/pi-catalog/types";

const { getBundledModel, getBundledModels, getBundledModelSlice } = bundled;

function spec<TApi extends Api>(api: TApi, overrides: Partial<ModelSpec<TApi>> = {}): ModelSpec<TApi> {
	return {
		id: "some-model",
		name: "Some Model",
		api,
		provider: "custom",
		baseUrl: "https://api.example.com/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8_192,
		...overrides,
	} as ModelSpec<TApi>;
}

const chatSpec = (overrides: Partial<ModelSpec<"openai-completions">> = {}) => spec("openai-completions", overrides);
const respSpec = (overrides: Partial<ModelSpec<"openai-responses">> = {}) => spec("openai-responses", overrides);

const hosts = {
	openai: { provider: "openai", baseUrl: "https://api.openai.com/v1" },
	openrouter: { provider: "openrouter", baseUrl: "https://openrouter.ai/api/v1" },
	fireworks: { provider: "fireworks", baseUrl: "https://api.fireworks.ai/inference/v1" },
	nvidia: { provider: "nvidia", baseUrl: "https://integrate.api.nvidia.com/v1" },
	moonshot: { provider: "moonshot", baseUrl: "https://api.moonshot.ai/v1" },
	zen: { provider: "opencode-zen", baseUrl: "https://opencode.ai/zen/v1" },
};
const vision: { input: Array<"text" | "image"> } = { input: ["text", "image"] };
const GATEWAY = "https://gateway.example/v1";

const routerSpec = (overrides: Partial<ModelSpec<"openrouter">> = {}) =>
	spec("openrouter", {
		id: "anthropic/claude-sonnet-4",
		...hosts.openrouter,
		reasoning: true,
		...vision,
		...overrides,
	});

/** Exact equality on just the listed fields (missing fields compare as undefined). */
function expectFields(actual: object | undefined, expected: Record<string, unknown>): void {
	const source = (actual ?? {}) as Record<string, unknown>;
	const picked: Record<string, unknown> = {};
	for (const key in expected) picked[key] = source[key];
	expect(picked).toEqual(expected);
}

const grok = (id: string, provider: "xai" | "xai-oauth" = "xai-oauth") =>
	respSpec({ id, name: id, provider, baseUrl: "https://api.x.ai/v1", reasoning: true });
const byId = <T extends { id: string }>(models: readonly T[], id: string) => models.find(model => model.id === id);

/** Rebuild a built model on another route, as a provider override would. */
function reroute(model: Model<"openai-responses">, target: Partial<ModelSpec<"openai-responses">>) {
	return buildModel({ ...model, ...target, compat: model.compatConfig } as ModelSpec<"openai-responses">)
		.supportsComputerUse;
}

describe("buildModel", () => {
	it("routes built-in and aliased llama discovery through the same persisted Qwen policy", () => {
		const raw = respSpec({ id: "qwen3.8-27b", provider: "llama.cpp", baseUrl: "http://llama-box.local:8080" });
		const builtIn = buildDiscoveredModel(raw, "llama.cpp");
		const aliased = buildDiscoveredModel({ ...raw, provider: "workbench" }, "llama.cpp");

		expect(aliased).toMatchObject({
			api: "openai-completions",
			provider: "workbench",
			providerType: "llama.cpp",
			reasoning: true,
			thinking: { mode: "effort", efforts: [Effort.Low, Effort.Medium, Effort.XHigh], requiresEffort: true },
			compat: {
				supportsStore: false,
				supportsDeveloperRole: false,
				supportsReasoningEffort: true,
				supportsReasoningParams: true,
				thinkingFormat: "qwen",
				reasoningDisableMode: "qwen-enable-thinking-false",
				qwenPreserveThinking: true,
				qwenTemplateReasoningEffort: true,
			},
		});
		expect(buildModel(toModelSpec(aliased))).toEqual(aliased);
		expectFields(builtIn, { api: aliased.api, thinking: aliased.thinking, compat: aliased.compat });
	});

	it("keeps non-Qwen llama discovery neutral and lets explicit compat override backend policy", () => {
		const discover = (overrides: Partial<ModelSpec<"openai-responses">>) =>
			buildDiscoveredModel(
				respSpec({ provider: "workbench", baseUrl: "https://llama.internal", ...overrides }),
				"llama.cpp",
			);
		expectFields(discover({ id: "plain-model" }), { api: "openai-responses", reasoning: false, thinking: undefined });
		expectFields(discover({ id: "qwen3.8-27b", compat: { supportsStore: true } }).compat, { supportsStore: true });
	});

	it("lets sparse overrides win over detection and keeps the verbatim config", () => {
		expect(buildModel(chatSpec()).compatConfig).toBeUndefined();
		const sparse = { supportsDeveloperRole: true } as const;
		const model = buildModel(
			chatSpec({ provider: "groq", baseUrl: "https://api.groq.com/openai/v1", compat: sparse }),
		);
		// Detection would say false for a non-OpenAI host; the override wins.
		expect(model.compat.supportsDeveloperRole).toBe(true);
		expect(model.compatConfig).toBe(sparse);
	});

	it("built models survive a JSON roundtrip, so generator-materialized rows need no rebuild", () => {
		// models.ts consumes models.json rows verbatim; this holds only if buildModel output is pure JSON.
		for (const model of [buildModel(chatSpec({ reasoning: true })), buildModel(routerSpec())]) {
			expect(JSON.parse(JSON.stringify(model)) as Model<Api>).toEqual(model);
		}
	});

	it("materializes the opencode whenThinking variant without mutating the base view", () => {
		expect(buildModel(chatSpec({ ...hosts.zen, reasoning: true })).compat).toMatchObject({
			requiresReasoningContentForToolCalls: false,
			allowsSyntheticReasoningContentForToolCalls: true,
			whenThinking: {
				requiresReasoningContentForToolCalls: true,
				allowsSyntheticReasoningContentForToolCalls: false,
			},
		});
		expect(buildModel(chatSpec({ reasoning: true })).compat.whenThinking).toBeUndefined();
	});

	it("builds OpenRouter pseudo-API models, bundled ones included, with shared chat and Responses compat", () => {
		const routing = { only: ["anthropic"], order: ["anthropic"] };
		expectFields(buildModel(routerSpec({ compat: { openRouterRouting: routing } })).compat, {
			isOpenRouterHost: true,
			thinkingFormat: "openrouter",
			supportsStrictMode: true,
			strictResponsesPairing: false,
			openRouterRouting: routing,
		});
		expectFields(getBundledModel<"openrouter">("openrouter", "anthropic/claude-sonnet-4.6").compat, {
			isOpenRouterHost: true,
			supportsStrictMode: true,
		});
	});

	it("materializes glyph-tokenization eligibility from the Claude id on any wire", () => {
		const anthropicWire = (id: string) => spec("anthropic-messages", { id, provider: "anthropic-compatible" });
		expect(buildModel(anthropicWire("claude-opus-4-8")).requiresGlyphTokenization).toBe(true);
		expect(buildModel(anthropicWire("other-model")).requiresGlyphTokenization).toBe(false);
		expect(buildModel(chatSpec({ id: "claude-opus-4-8" })).requiresGlyphTokenization).toBe(true);
		expect(buildModel(chatSpec()).requiresGlyphTokenization).toBe(false);
		expect(getBundledModel("anthropic", "claude-opus-4-8").requiresGlyphTokenization).toBe(true);
	});

	it.each([
		["Anthropic: Claude Opus 4.6 (Fast) ($$$$)", "Claude Opus 4.6 (Fast)"],
		["Claude Opus 4.5 (latest)", "Claude Opus 4.5"],
		["Stealth: Claude Opus 4.6 (20% off)", "Claude Opus 4.6"],
		["NousResearch: Hermes 2 Pro (retires Jun 5)", "Hermes 2 Pro"],
		["Z.ai: GLM 5", "GLM 5"],
		// Brand casing is canonical whatever the upstream spelling; letters on either side block it.
		["Glm 5.3", "GLM 5.3"],
		["zai-org/glm-4.6v", "zai-org/GLM-4.6v"],
		["Glmx 1", "Glmx 1"],
		["Minimax M2.5", "MiniMax M2.5"],
		// Variant tags that map to distinct wire ids stay.
		["Trinity Large Preview (free)", "Trinity Large Preview (free)"],
		["Grok 4.1 Fast (Non-Reasoning)", "Grok 4.1 Fast (Non-Reasoning)"],
		["GPT-4o (2024-08-06)", "GPT-4o (2024-08-06)"],
		["Claude Haiku 3.5 (EU)", "Claude Haiku 3.5 (EU)"],
		["Llama-3.3+(3.1v3.3)-70B-Hanami-x1", "Llama-3.3+(3.1v3.3)-70B-Hanami-x1"],
	])("cleans display name %s", (raw, cleaned) => {
		expect(buildModel(chatSpec({ name: raw })).name).toBe(cleaned);
	});

	it("limits inferred GA computer capability to first-party Responses transports", () => {
		const terra = { id: "gpt-5.6-terra", name: "GPT-5.6 Terra", reasoning: true, ...vision };
		const direct = respSpec({ ...terra, ...hosts.openai });
		const codexHost = { provider: "openai-codex", baseUrl: "https://chatgpt.com/backend-api" };
		const codex = spec("openai-codex-responses", { ...terra, ...codexHost });
		const azure = spec("azure-openai-responses", { ...terra, provider: "azure", baseUrl: "" });
		const cases: Array<[ModelSpec, boolean]> = [
			[direct, true],
			[{ ...direct, baseUrl: GATEWAY }, false],
			[{ ...direct, provider: "gpt-proxy" }, false],
			...["gpt-5.3-codex-spark", "gpt-5.6-luna", "gpt-5.6-terra", "gpt-5.6-sol"].map((id): [ModelSpec, boolean] => [
				{ ...codex, id, name: id },
				false,
			]),
			[{ ...codex, supportsComputerUse: true }, true],
			[azure, true],
			[{ ...azure, provider: "azure-openai" }, true],
			[{ ...azure, provider: "custom-azure-proxy" }, false],
			[{ ...azure, baseUrl: "https://gateway.example/openai/v1" }, false],
		];
		for (const [model, expected] of cases) expect(buildModel(model).supportsComputerUse).toBe(expected);
	});

	it("recomputes inferred computer capability on reroute while preserving explicit metadata", () => {
		const direct = respSpec({ id: "gpt-5.4", name: "GPT-5.4", reasoning: true, ...vision, ...hosts.openai });
		expect(reroute(buildModel(direct), { baseUrl: GATEWAY })).toBe(false);
		expect(reroute(buildModel(direct), { provider: "gpt-proxy" })).toBe(false);
		expect(reroute(buildModel({ ...direct, supportsComputerUse: true }), { baseUrl: GATEWAY })).toBe(true);
		expect(reroute(buildModel({ ...direct, supportsComputerUse: false }), {})).toBe(false);
	});

	it.each<[string, string, Array<"text" | "image">]>([
		["jev-latest", "typesafe", ["text", "image"]],
		["jev-1.14.0", "typesafe", ["text", "image"]],
		["jev-1.16.0", "typesafe", ["text", "image"]],
		["jev-fast", "typesafe", ["text"]],
		["jev-1.13", "typesafe", ["text"]],
		["jev-latest", "unrelated-provider", ["text"]],
	])("exposes TypeSafe image input only for confirmed direct ids: %s on %s", (id, provider, input) => {
		expect(buildModel(spec("typesafe", { id, provider, baseUrl: "https://api.typesafe.ai" })).input).toEqual(input);
	});

	it("prices Copilot Haiku 5.5 cache legs and gives its -1m row no second long-context tier", () => {
		// `billing.token_prices` carries no cache prices for Haiku 5.5, so discovery yields $0 cache legs.
		const copilot = (id: string, cost: ModelSpec["cost"]) =>
			buildModel(chatSpec({ id, provider: "github-copilot", cost }));
		const card = { input: 0.1, output: 0.5, cacheRead: 0, cacheWrite: 0 };
		expect(copilot("claude-haiku-5.5", card).cost).toEqual({ ...card, cacheRead: 0.01, cacheWrite: 0.125 });
		// The `-1m` sibling is the long tier itself; a nested tier would charge it 5x twice.
		const long = copilot("claude-haiku-5.5-1m", { input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 });
		expect(long.cost.longContext).toBeUndefined();
	});

	it("inherits rule effort budgets for explicit thinking ladders without replacing explicit budgets", () => {
		const gemini = spec("google-generative-ai", {
			id: "gemini-2.5-pro",
			provider: "google",
			reasoning: true,
			thinking: { mode: "budget", efforts: [Effort.Low, Effort.High] },
		});
		const inherited = resolveModelPolicy(gemini).thinking?.effortBudgets;
		expect(inherited?.low).toBeNumber();
		expect(inherited?.high).toBeNumber();
		const explicit = { mode: "budget", efforts: [Effort.Low, Effort.High], effortBudgets: { high: 1234 } } as const;
		expect(resolveModelPolicy({ ...gemini, thinking: explicit }).thinking?.effortBudgets).toEqual({ high: 1234 });
	});

	it("lifts the reported Gemini 4 per-segment output cap on the Gemini API and Vertex", () => {
		// A request capped at the reported limit ends with MAX_TOKENS instead of a continuation token.
		const surfaces = [
			["google-generative-ai", "google", 32_768],
			["google-vertex", "google-vertex", 65_536],
		] as const;
		for (const id of ["gemini-4-argon", "gemini-4-carbon", "gemini-4-hydrogen", "gemini-helium", "gemini-4-helium"]) {
			for (const [api, provider, maxTokens] of surfaces) {
				expect(buildModel(spec(api, { id, provider, maxTokens, baseUrl: "" })).maxTokens).toBe(262_144);
			}
		}
	});
});

describe("Responses native-resolution image compatibility", () => {
	it.each([
		["custom loopback", "custom", "openai-responses", "http://127.0.0.1:8080/v1", false],
		["OpenAI via custom host", "openai", "openai-responses", "https://proxy.example/v1", false],
		["official OpenAI", "openai", "openai-responses", "https://api.openai.com/v1", true],
		["OpenAI host, custom provider", "custom", "openai-responses", "https://api.openai.com/v1", true],
		["Codex subscription", "openai-codex", "openai-codex-responses", "https://chatgpt.com/backend-api", true],
		["Codex legacy backend", "openai-codex", "openai-codex-responses", "https://chat.openai.com/backend-api", true],
		["Codex via custom host", "openai-codex", "openai-codex-responses", "http://127.0.0.1:8080/v1", false],
		["custom Codex proxy", "cc-switch", "openai-codex-responses", "http://127.0.0.1:8080/v1", false],
		["Azure runtime endpoint", "azure", "azure-openai-responses", "", true],
		["Azure host", "custom", "openai-responses", "https://resource.openai.azure.com/openai/v1", true],
		["Azure via custom host", "azure", "azure-openai-responses", "http://127.0.0.1:8080/v1", false],
		["Copilot", "github-copilot", "openai-responses", "https://api.githubcopilot.com", false],
		["xAI", "xai", "openai-responses", "https://api.x.ai/v1", false],
	] as const)("uses only supported image detail on %s", (_label, provider, api, baseUrl, supported) => {
		const model = buildModel(spec(api, { provider, baseUrl, ...vision }));
		expect(model.compat.supportsImageDetailOriginal).toBe(supported);
	});

	it.each([
		["custom opt-in", "custom", "openai-responses", "http://127.0.0.1:8080/v1", true],
		["OpenAI opt-out", "openai", "openai-responses", "https://api.openai.com/v1", false],
		["xAI wire-rule opt-in", "xai-oauth", "openai-responses", "https://api.x.ai/v1", true],
	] as const)("lets explicit image-detail compat win: %s", (_label, provider, api, baseUrl, supported) => {
		const compat = { supportsImageDetailOriginal: supported };
		const model = buildModel(spec(api, { id: "grok-4.3", provider, baseUrl, ...vision, compat }));
		expect(model.compat.supportsImageDetailOriginal).toBe(supported);
	});
});

describe("xAI Responses reasoning effort", () => {
	const ladder = [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High, Effort.XHigh];
	const effortOn = {
		supportsReasoningEffort: true,
		omitReasoningEffort: false,
		reasoningEffortMap: { minimal: "low" },
	};

	it.each([
		["grok-4.6 on xai-oauth", grok("grok-4.6")],
		["grok-4.7 on xai-oauth", grok("grok-4.7")],
		["grok-4.7 on paid xai", grok("grok-4.7", "xai")],
		["grok-4.6 with a stale cached omit flag", { ...grok("grok-4.6"), compat: { omitReasoningEffort: true } }],
	])("exposes the minimal..xhigh ladder without max: %s", (_label, grokSpec) => {
		const model = buildModel(grokSpec);
		// xhigh is native on 4.6+ (docs.x.ai reasoning): only minimal clamps to low.
		expectFields(model.compat, effortOn);
		expect(model.thinking?.efforts).toEqual(ladder);
	});

	it("drops the thinking ladder for models off the effort allowlist", () => {
		expect(buildModel(grok("grok-build")).thinking).toBeUndefined();
		expect(buildModel(grok("grok-code-fast-1", "xai")).thinking).toBeUndefined();
	});

	it("prices paid grok-4.7 at the 2x long-context tier", () => {
		const cost = { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 0 };
		const tier = { inputThreshold: 200_000, inputThresholdInclusive: true, input: 4, output: 12, cacheRead: 1 };
		expect(buildModel({ ...grok("grok-4.7", "xai"), cost }).cost.longContext).toEqual({ ...tier, cacheWrite: 0 });
	});
});

describe("resolved compat detection", () => {
	const visionOn = (provider: string, id: string) => chatSpec({ provider, id, ...vision });
	const kimi = (id: string) => chatSpec({ ...hosts.moonshot, id, reasoning: true });
	const goMuse = (id: string) =>
		respSpec({ id, provider: "opencode-go", baseUrl: "https://opencode.ai/inference/go/v1", reasoning: true });
	const dsReasoner = { id: "deepseek-v4-flash", reasoning: true };
	const loopback = "http://127.0.0.1:8080/v1";
	const litellm = { provider: "litellm", baseUrl: "http://127.0.0.1:4000/v1" };
	const dsml = { streamMarkupHealingPattern: "dsml" };
	const thinkingHealer = { streamMarkupHealingPattern: "thinking" };
	const clamp = { clampOutputToModelMax: true };
	const noClamp = { clampOutputToModelMax: false };
	const localStreams = { ...clamp, streamFirstEventTimeoutMs: undefined, streamIdleTimeoutMs: 300_000 };
	const localQwen = { replayReasoningContent: true, qwenPreserveThinking: true, toolSchemaFlavor: "grammar" };
	const qwenTemplate = {
		id: "qwen3.8-27b",
		reasoning: true,
		compat: { thinkingFormat: "qwen-chat-template" },
	} as const;
	const cache30m = { supportsPromptCacheBreakpoints: true, promptCacheBreakpointTtl: "30m" } as const;
	const noCache = { supportsPromptCacheBreakpoints: false };
	const replay = { includeEncryptedReasoning: true, filterReasoningHistory: false };
	const effortOmitted = { supportsReasoningEffort: false, omitReasoningEffort: true };
	const grokDialect = {
		promptCacheSessionHeader: "x-grok-conv-id",
		includeEncryptedReasoning: true,
		filterReasoningHistory: false,
		supportsImageDetailOriginal: false,
		supportsReasoningEffort: true,
		reasoningEffortMap: { minimal: "low", xhigh: "high", max: "high" },
		supportsPenaltyAndStopParams: false,
		supportsReasoningSummary: false,
	};

	const cases: Array<[ModelSpec, Record<string, unknown>]> = [
		[
			chatSpec(),
			{
				maxTokensField: "max_completion_tokens",
				thinkingFormat: "openai",
				isOpenRouterHost: false,
				wireModelIdMode: "raw",
				promptCacheSessionHeader: undefined,
				requiresAssistantAfterToolResult: false,
				reasoningDeltasMayBeCumulative: false,
				emptyLengthFinishIsContextError: false,
				usesOpenAIToolCallIdLimit: false,
				dropThinkingWhenReasoningEffort: false,
				...noClamp,
			},
		],
		[
			chatSpec({ ...hosts.openai, id: "gpt-5" }),
			{
				requiresAssistantAfterToolResult: false,
				usesOpenAIToolCallIdLimit: true,
				streamMarkupHealingPattern: undefined,
				...noClamp,
			},
		],
		[respSpec(), { promptCacheSessionHeader: undefined }],
		[
			chatSpec({ provider: "firepass", id: "kimi-k3-fast", reasoning: true }),
			{
				wireModelIdMode: "firepass",
				supportsPromptCacheKey: true,
				replayReasoningContent: true,
				requiresAssistantContentForToolCalls: false,
				requiresReasoningContentForToolCalls: false,
			},
		],
		[
			chatSpec(hosts.fireworks),
			{
				wireModelIdMode: "fireworks",
				dropThinkingWhenReasoningEffort: true,
				supportsPromptCacheKey: true,
				replayReasoningContent: true,
			},
		],
		// Fireworks "Fast" variants route through the router namespace (like Fire Pass).
		[
			chatSpec({ ...hosts.fireworks, id: "kimi-k2.6-fast", reasoning: true }),
			{
				wireModelIdMode: "firepass",
				requiresAssistantContentForToolCalls: false,
				requiresReasoningContentForToolCalls: false,
				replayReasoningContent: true,
			},
		],
		[chatSpec(hosts.openrouter), { wireModelIdMode: "openrouter", ...thinkingHealer }],
		// DeepSeek V4.1 Flash is image-text-to-text although its id carries no `vision` token.
		[visionOn("vllm", "deepseek-v4.1-flash"), { stripImageInput: false }],
		[chatSpec({ ...hosts.openrouter, id: "deepseek/deepseek-v4.1-flash", ...vision }), { stripImageInput: false }],
		[visionOn("vllm", "deepseek-v4-flash"), { stripImageInput: true }],
		[visionOn("vllm", "deepseek-v4.1-flash-0731"), { stripImageInput: false }],
		// Mistral spells the release with a hyphen and serves the same multimodal weights (#18405).
		[visionOn("mistral", "deepseek-v4-1-flash-1017"), { stripImageInput: false }],
		// Matches both exceptions at equal rank; explicit priority avoids AmbiguousOverlapError.
		[visionOn("vllm", "deepseek-v4.1-flash-vision-exp"), { stripImageInput: false }],
		[visionOn("vllm", "deepseek-v4.1-pro"), { stripImageInput: true }],
		[chatSpec({ ...hosts.zen, ...dsReasoner }), { supportsForcedToolChoice: false }],
		[chatSpec({ ...dsReasoner, baseUrl: "https://opencode.ai/zen/go/v1" }), { supportsForcedToolChoice: false }],
		[chatSpec({ ...hosts.nvidia, ...dsReasoner }), { supportsForcedToolChoice: true }],
		[chatSpec({ ...hosts.zen, id: "deepseek-v4-flash" }), { supportsForcedToolChoice: true }],
		[respSpec({ ...hosts.zen, id: "muse-spark-1.2" }), { supportsForcedToolChoice: false }],
		[respSpec({ ...hosts.openai, id: "gpt-5" }), { supportsForcedToolChoice: true, supportsObfuscationOptOut: true }],
		// Tested OpenCode Go Muse Spark revisions replay encrypted reasoning; Zen policy is unchanged.
		[goMuse("muse-spark-1.2-contributor"), { ...replay, supportsForcedToolChoice: false }],
		[goMuse("muse-spark-1.3-contributor"), replay],
		[
			respSpec({ ...hosts.zen, id: "muse-spark-1.3", reasoning: true }),
			{ includeEncryptedReasoning: false, filterReasoningHistory: true },
		],
		[respSpec({ ...hosts.zen, id: "big-pickle", reasoning: true }), replay],
		// Mistral rejects a user message directly after a tool result; the chat builder bridges it.
		[
			chatSpec({ provider: "mistral", baseUrl: "https://api.mistral.ai/v1" }),
			{ requiresAssistantAfterToolResult: true },
		],
		[chatSpec({ baseUrl: "https://proxy.example/mistral.ai/v1" }), { requiresAssistantAfterToolResult: true }],
		// Gemini 4 answers user text after a function response with MALFORMED_RESPONSE; 3.x does not.
		// OpenRouter's Gemini translator fuzzy-parses raw string tool outputs unless wrapped as JSON objects;
		// Gemma and non-Gemini OpenRouter models, and non-OpenRouter Gemini hosts, stay unwrapped.
		[
			routerSpec({ id: "google/gemini-4-neon" }),
			{ foldUserAfterToolResult: true, wrapToolResultJson: true, reasoningOpaqueReplay: false },
		],
		[
			chatSpec({ provider: "github-copilot", id: "gemini-4-neon", baseUrl: "https://api.githubcopilot.com" }),
			{ foldUserAfterToolResult: true, wrapToolResultJson: false, reasoningOpaqueReplay: true },
		],
		[
			respSpec({ id: "gemini-4-neon", baseUrl: "https://proxy.example/v1" }),
			{ foldUserAfterToolResult: true, wrapToolResultJson: false },
		],
		[routerSpec({ id: "google/gemini-3.1-pro" }), { foldUserAfterToolResult: false, wrapToolResultJson: true }],
		[
			chatSpec({
				provider: "openrouter",
				id: "google/gemini-2.5-flash-lite",
				baseUrl: "https://openrouter.ai/api/v1",
			}),
			{ wrapToolResultJson: true },
		],
		[routerSpec({ id: "google/gemma-3-12b-it" }), { wrapToolResultJson: false }],
		[routerSpec({ id: "openai/gpt-5" }), { wrapToolResultJson: false }],
		// vLLM's Llama 3 templates reject multi-call assistant turns; Llama 4 takes parallel calls.
		[routerSpec({ id: "meta-llama/llama-3.1-8b-instruct" }), { splitToolCalls: true }],
		[chatSpec({ id: "llama3.3:70b", baseUrl: "http://localhost:8000/v1" }), { splitToolCalls: true }],
		[routerSpec({ id: "meta-llama/llama-4-maverick" }), { splitToolCalls: false }],
		[chatSpec({ provider: "minimax" }), { reasoningDeltasMayBeCumulative: true }],
		[chatSpec({ id: "MiniMax-M2" }), { reasoningDeltasMayBeCumulative: true }],
		[kimi("kimi-k2.6"), { streamIdleTimeoutMs: 300_000 }],
		[kimi("kimi-k2.7-code"), { streamIdleTimeoutMs: 300_000 }],
		[chatSpec({ id: "kimi-k2.7-code", reasoning: true }), { streamIdleTimeoutMs: undefined }],
		[chatSpec({ id: "some-reasoner", reasoning: true }), { streamIdleTimeoutMs: undefined }],
		// #4786: the litellm proxy carve-out keeps replay off but must keep the local stream floor.
		[
			chatSpec({ ...litellm, id: "qwen3" }),
			{ streamIdleTimeoutMs: 300_000, replayReasoningContent: false, ...noClamp },
		],
		[
			chatSpec({ provider: "litellm", id: "qwen3", baseUrl: "https://litellm.example.com/v1" }),
			{ streamIdleTimeoutMs: undefined, replayReasoningContent: false },
		],
		[
			chatSpec({ provider: "llama.cpp", id: "qwen3", baseUrl: loopback }),
			{ streamIdleTimeoutMs: 300_000, replayReasoningContent: true, ...clamp },
		],
		// Official OpenAI never leaks markup; other hosts keep the healer. DeepSeek and Kimi K2 get their own
		// grammar on any host: hosted gateways and first-party APIs leak it too.
		[chatSpec({ provider: "openai", baseUrl: "https://api.openai.com.evil/v1" }), thinkingHealer],
		[chatSpec({ ...hosts.moonshot, id: "kimi-k2" }), { streamMarkupHealingPattern: "kimi" }],
		// Moonshot and Ollama's own API serve the K2 template for every Kimi model, not only K2 ids.
		[chatSpec({ ...hosts.moonshot, id: "kimi-k3" }), { streamMarkupHealingPattern: "kimi" }],
		[
			spec("ollama-chat", { provider: "ollama", id: "kimi-k3", baseUrl: loopback }),
			{ streamMarkupHealingPattern: "kimi" },
		],
		[chatSpec({ ...hosts.openrouter, id: "moonshotai/kimi-k3" }), thinkingHealer],
		[chatSpec({ provider: "deepseek", id: "deepseek-chat" }), dsml],
		[chatSpec({ ...litellm, id: "deepseek/deepseek-chat" }), dsml],
		[chatSpec({ provider: "llama.cpp", id: "deepseek-v4-flash", baseUrl: "http://192.168.1.20:8080/v1" }), dsml],
		[chatSpec({ id: "deepseek-v4-pro" }), dsml],
		[chatSpec({ provider: "llama.cpp", id: "qwen3-coder", baseUrl: loopback }), thinkingHealer],
		// Qwen's text calls are Ollama's template: its own API under any provider id, no other endpoint.
		[
			spec("ollama-chat", { provider: "my-ollama", id: "qwen3-coder:30b", baseUrl: loopback }),
			{ streamMarkupHealingPattern: "qwen" },
		],
		[spec("ollama-chat", { provider: "my-ollama", id: "deepseek-r1:14b", baseUrl: loopback }), dsml],
		[
			spec("ollama-chat", { provider: "my-ollama", id: "kimi-k2", baseUrl: loopback }),
			{ streamMarkupHealingPattern: "kimi" },
		],
		// Azure mirrors the Responses schema but is not the OpenAI host.
		[spec("azure-openai-responses", { provider: "azure", baseUrl: "" }), { supportsObfuscationOptOut: false }],
		[
			respSpec({ ...hosts.openrouter, id: "anthropic/claude-sonnet-4" }),
			{ supportsObfuscationOptOut: false, wireModelIdMode: "openrouter" },
		],
		[
			chatSpec({ provider: "ollama", baseUrl: "http://127.0.0.1:11434/v1" }),
			{ emptyLengthFinishIsContextError: true, ...clamp },
		],
		[chatSpec({ provider: "vllm", baseUrl: "https://vllm.example.com/v1" }), clamp],
		[chatSpec({ baseUrl: loopback }), clamp],
		[chatSpec({ baseUrl: "http://192.168.1.10:8080/v1" }), clamp],
		[chatSpec({ baseUrl: "http://box.local:8080/v1" }), clamp],
		[chatSpec({ baseUrl: "https://api.example.com./v1" }), noClamp],
		[chatSpec({ ...qwenTemplate, baseUrl: "http://box.local.:8133/v1" }), { ...localStreams, ...localQwen }],
		[chatSpec({ ...qwenTemplate, baseUrl: "http://localhost.:8133/v1" }), { ...localStreams, ...localQwen }],
		[respSpec({ provider: "llama.cpp", baseUrl: loopback }), clamp],
		[respSpec({ baseUrl: "http://10.0.0.8:8080/v1" }), clamp],
		[respSpec({ baseUrl: "http://box.local.:8133/v1" }), localStreams],
		[respSpec({ provider: "workbench", providerType: "llama.cpp", baseUrl: "https://vllm.example.com/v1" }), clamp],
		[respSpec({ ...litellm, provider: "workbench", providerType: "litellm" }), noClamp],
		[respSpec(litellm), noClamp],
		// Explicit prompt-cache breakpoints: GPT-5.6+ on the official API only, opt-in elsewhere.
		[chatSpec({ ...hosts.openai, id: "gpt-5.6" }), cache30m],
		[respSpec({ ...hosts.openai, id: "gpt-5.6-mini" }), cache30m],
		[respSpec({ ...hosts.openai, id: "gpt-6.1-mini" }), cache30m],
		[chatSpec({ ...hosts.openai, id: "gpt-5.5" }), noCache],
		[respSpec({ ...hosts.openai, id: "gpt-4.1" }), noCache],
		[respSpec({ ...hosts.openrouter, id: "gpt-5.6" }), noCache],
		[respSpec({ provider: "openai", id: "gpt-5.6", baseUrl: "https://api.openai.com.evil/v1" }), noCache],
		[chatSpec({ id: "gpt-5.6", compat: cache30m }), cache30m],
		// xAI Responses: paid and OAuth share one dialect; effort is allowlisted per Grok model.
		[grok("grok-4.3", "xai"), grokDialect],
		[grok("grok-4.3"), grokDialect],
		[grok("grok-4.20-multi-agent-0309", "xai"), { reasoningEffortMap: { minimal: "low" } }],
		[{ ...grok("grok-2", "xai"), reasoning: false }, { supportsPenaltyAndStopParams: false }],
		[grok("grok-build"), effortOmitted],
		[grok("grok-code-fast-1", "xai"), effortOmitted],
		[{ ...grok("grok-build"), compat: { supportsReasoningEffort: true } }, { supportsReasoningEffort: true }],
		// The dial is Grok lineage: a relay or custom gateway inherits it.
		[{ ...grok("grok-code-fast-1"), ...hosts.openrouter }, effortOmitted],
		[
			{ ...grok("x-ai/grok-4.6"), provider: "my-gateway", baseUrl: GATEWAY },
			{ reasoningEffortMap: { minimal: "low" } },
		],
	];

	const label = ({ api, provider, id, baseUrl, reasoning, compat }: ModelSpec) =>
		`${api} ${provider}/${id}${reasoning ? " reasoning" : ""}${compat ? " +compat" : ""} @ ${baseUrl}`;
	it.each(cases.map(([modelSpec, expected]) => [label(modelSpec), modelSpec, expected] as const))(
		"%s",
		(_label, modelSpec, expected) => {
			expectFields(resolveModelPolicy(modelSpec).compat, expected);
		},
	);

	it("omits reasoningOpaqueReplay on Copilot responses specs", () => {
		expect(
			"reasoningOpaqueReplay" in
				resolveModelPolicy(
					respSpec({ provider: "github-copilot", id: "gemini-4-neon", baseUrl: "https://api.githubcopilot.com" }),
				).compat,
		).toBe(false);
	});

	it("turns configuration_update on for GPT-6 on any host except OpenRouter, with spec overrides last", () => {
		const proxy = { provider: "astra-proxy", baseUrl: "https://proxy.example.com/v1", reasoning: true };
		const astra = (overrides: Partial<ModelSpec<"openai-responses">>) =>
			buildModel(respSpec({ ...proxy, ...overrides })).compat.supportsConfigurationUpdate;
		for (const id of ["gpt-6-astra", "gpt-6-sol", "gpt-6.1-sol", "gpt-6-luna"]) {
			expect(astra({ id })).toBe(true);
		}
		expect(astra({ id: "gpt-5.6-sol" })).toBe(false);
		expect(astra({ id: "openai/gpt-6-sol", ...hosts.openrouter })).toBe(false);
		expect(astra({ id: "gpt-6-astra", compat: { supportsConfigurationUpdate: false } })).toBe(false);
	});

	it("enables deepseek-system mid-turn effort for local/template DeepSeek-V4.1 Flash without affecting Qwen or hosted hosts", () => {
		const studioDeepseek = buildModel(
			chatSpec({
				id: "DeepSeek-V4.1-Flash-1214-Sushi-STQ-2.7bpw",
				provider: "studio",
				baseUrl: "http://studio.tail13013.ts.net:11234/v1",
				reasoning: true,
				compat: { qwenTemplateReasoningEffort: true },
			}),
		);
		expect(studioDeepseek.compat.midTurnEffortFormat).toBe("deepseek-system");

		const loopbackDeepseek = buildModel(
			chatSpec({
				id: "DeepSeek-V4.1-Flash-1214-Sushi-STQ-2.7bpw",
				provider: "local-mlx",
				baseUrl: "http://127.0.0.1:8080/v1",
				reasoning: true,
			}),
		);
		expect(loopbackDeepseek.compat.midTurnEffortFormat).toBe("deepseek-system");

		const studioQwen = buildModel(
			chatSpec({
				id: "Qwen4-35B-A3B-oQ4e-mtp",
				provider: "studio",
				baseUrl: "http://studio.tail13013.ts.net:11234/v1",
				reasoning: true,
				compat: { qwenTemplateReasoningEffort: true },
			}),
		);
		expect(studioQwen.compat.midTurnEffortFormat).toBeUndefined();

		const hostedDeepseek = buildModel(
			chatSpec({
				id: "deepseek/deepseek-v4.1-flash-1214",
				...hosts.openrouter,
				reasoning: true,
			}),
		);
		expect(hostedDeepseek.compat.midTurnEffortFormat).toBeUndefined();

		const optedOut = buildModel(
			chatSpec({
				id: "DeepSeek-V4.1-Flash-1214-Sushi-STQ-2.7bpw",
				provider: "studio",
				baseUrl: "http://studio.tail13013.ts.net:11234/v1",
				reasoning: true,
				compat: { qwenTemplateReasoningEffort: true, midTurnEffortFormat: "none" },
			}),
		);
		expect(optedOut.compat.midTurnEffortFormat).toBe("none");

		// Revision upper bound (<4.2): future V4.2 Flash must not inherit V4.1's template directive blindly.
		const v42Deepseek = buildModel(
			chatSpec({
				id: "DeepSeek-V4.2-Flash",
				provider: "studio",
				baseUrl: "http://studio.tail13013.ts.net:11234/v1",
				reasoning: true,
				compat: { qwenTemplateReasoningEffort: true },
			}),
		);
		expect(v42Deepseek.compat.midTurnEffortFormat).toBeUndefined();

		// Non-Sushi llama.cpp DS4.1 Flash keeps top-level reasoning_effort but does not auto-enable
		// Sushi's mid-turn ladder; Sushi builds auto-enable unless multiple system messages are disabled.
		const llamaDeepseek = buildModel(
			chatSpec({
				id: "DeepSeek-V4.1-Flash-1214",
				provider: "llama.cpp",
				baseUrl: "http://127.0.0.1:8080/v1",
				reasoning: true,
			}),
		);
		expect(llamaDeepseek.compat.supportsReasoningEffort).toBe(true);
		expect(llamaDeepseek.compat.omitReasoningEffort).toBe(false);
		expect(llamaDeepseek.compat.midTurnEffortFormat).toBeUndefined();

		const llamaSushi = buildModel(
			chatSpec({
				id: "DeepSeek-V4.1-Flash-1214-Sushi-STQ-2.7bpw",
				provider: "llama.cpp",
				baseUrl: "http://127.0.0.1:8080/v1",
				reasoning: true,
			}),
		);
		expect(llamaSushi.compat.midTurnEffortFormat).toBe("deepseek-system");

		const llamaSushiNoMultiSys = buildModel(
			chatSpec({
				id: "DeepSeek-V4.1-Flash-1214-Sushi-STQ-2.7bpw",
				provider: "llama.cpp",
				baseUrl: "http://127.0.0.1:8080/v1",
				reasoning: true,
				compat: { supportsMultipleSystemMessages: false },
			}),
		);
		expect(llamaSushiNoMultiSys.compat.midTurnEffortFormat).toBeUndefined();

		// Loopback qwen dialect without qwenTemplateReasoningEffort omits top-level effort -> no mid-turn pinning.
		const qwenWithoutTemplateEffort = buildModel(
			chatSpec({
				id: "DeepSeek-V4.1-Flash-1214",
				provider: "local-mlx",
				baseUrl: "http://127.0.0.1:8080/v1",
				reasoning: true,
				compat: { thinkingFormat: "qwen", qwenTemplateReasoningEffort: false },
			}),
		);
		expect(qwenWithoutTemplateEffort.compat.midTurnEffortFormat).toBeUndefined();
	});
});

describe("isOfficialAnthropicApiUrl", () => {
	it.each([
		[undefined, true],
		["https://api.anthropic.com/v1", true],
		["http://api.anthropic.com", false],
		["https://api.anthropic.com.evil.com", false],
	])("%s → %s", (baseUrl, official) => {
		expect(isOfficialAnthropicApiUrl(baseUrl)).toBe(official);
	});
});

async function discoverOpenRouter(rows: object[]) {
	const options = openrouterModelManagerOptions({
		fetch: async url => Response.json({ data: String(url) === "https://openrouter.ai/api/v1/models" ? rows : [] }),
	});
	const specs = (await options.fetchDynamicModels?.()) ?? [];
	const model = (id: string) => {
		const found = specs.find(candidate => candidate.id === id);
		if (!found) throw new Error(`Expected discovered ${id}`);
		return buildModel(found);
	};
	return { options, specs, model };
}

/** `it` with a fresh, private model-cache database. */
function cacheTest(name: string, run: (dbPath: string) => Promise<void>): void {
	it(name, async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-catalog-build-test-"));
		try {
			await run(path.join(dir, "models.db"));
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
}

function withDb<T>(dbPath: string, use: (db: Database) => T): T {
	const db = new Database(dbPath);
	try {
		return use(db);
	} finally {
		db.close();
	}
}

const PROVIDER = "cache-test";
function cacheColumn(dbPath: string, column: string, providerId = PROVIDER): unknown {
	const sql = `SELECT ${column} AS value FROM model_cache WHERE provider_id = ?`;
	return withDb(dbPath, db => db.query<{ value: unknown }, [string]>(sql).get(providerId)?.value);
}
const cacheRowCount = (dbPath: string) =>
	withDb(dbPath, db => db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM model_cache").get()?.count);
const cachedCount = (dbPath: string, providerId: string) =>
	readModelCache(providerId, Infinity, Date.now, dbPath)?.models.length;
const persistedModels = <T>(dbPath: string) => JSON.parse(String(cacheColumn(dbPath, "models") ?? "[]")) as T[];

/** A dynamic discovery stub whose result tests swap between calls. */
function discovery<T>(result: T) {
	const source = {
		result,
		fetches: 0,
		fetch: async () => {
			source.fetches++;
			return source.result;
		},
	};
	return source;
}

/** Options for an authoritative discovery-only provider with a controllable clock. */
function authoritative<T>(cacheDbPath: string, source: { fetch: () => Promise<T> }, now = () => 1_000_000) {
	const fetchDynamicModels = source.fetch;
	return {
		providerId: PROVIDER,
		staticModels: [],
		dynamicModelsAuthoritative: true,
		cacheDbPath,
		now,
		fetchDynamicModels,
	};
}

const ids = (models: readonly { id: string }[]) => models.map(model => model.id);
const RETRY_MS = 5 * 60 * 1_000;

describe("OpenRouter model discovery", () => {
	cacheTest("keeps refreshed OpenRouter models on the OpenRouter pseudo API", async cacheDbPath => {
		const routing = { only: ["anthropic"], order: ["anthropic"] };
		const staticModel = routerSpec({ compat: { openRouterRouting: routing } });
		const { options, specs } = await discoverOpenRouter([
			{
				id: staticModel.id,
				supported_parameters: ["tools", "tool_choice", "reasoning"],
				architecture: { modality: "text+image" },
			},
		]);
		expect(specs[0]?.api).toBe("openrouter");
		const online = await resolveProviderModels({ ...options, staticModels: [staticModel], cacheDbPath }, "online");
		expect(byId(online.models, staticModel.id)).toMatchObject({
			api: "openrouter",
			provider: "openrouter",
			input: ["text", "image"],
			compat: { isOpenRouterHost: true, openRouterRouting: routing },
		});
	});

	it("maps OpenRouter's advertised reasoning effort ladder, default, and mandatory state", async () => {
		const { model } = await discoverOpenRouter([
			{
				id: "deepseek/deepseek-v4-flash-0731",
				supported_parameters: ["tools", "reasoning", "reasoning_effort"],
				reasoning: { supported_efforts: ["max", "high", "low"], default_effort: "high", mandatory: true },
			},
		]);
		expect(model("deepseek/deepseek-v4-flash-0731").thinking).toEqual({
			mode: "effort",
			efforts: [Effort.Low, Effort.High, Effort.Max],
			effortMap: { [Effort.Medium]: Effort.High, [Effort.XHigh]: Effort.High },
			defaultLevel: Effort.High,
			requiresEffort: true,
		});
	});

	it("clamps thinking-off on mandatory OpenRouter rows that publish no effort ladder", async () => {
		// Without `requiresEffort`, disabled reasoning goes out as `enabled: false` and OpenRouter answers 400.
		const rowIds = ["liquid/lfm-3-1.7b", "acme/unbundled-reasoner"];
		const { model } = await discoverOpenRouter(
			rowIds.map(id => ({ id, supported_parameters: ["tools", "reasoning"], reasoning: { mandatory: true } })),
		);
		for (const id of rowIds) {
			expect(model(id).thinking?.requiresEffort).toBe(true);
			expect(defaultSupportedEffort(model(id))).toBe(Effort.Minimal);
		}
	});

	it("bills discovered Haiku 5.5 rows at 5x their own rates above 100K input", async () => {
		const haiku = (id: string, prompt: string, completion: string, cacheRead: string, cacheWrite: string) => ({
			id,
			supported_parameters: ["tools", "reasoning"],
			pricing: { prompt, completion, input_cache_read: cacheRead, input_cache_write: cacheWrite },
			context_length: 1_000_000,
		});
		// Live OpenRouter wire prices (USD per token) for the standard and batch rows.
		const { model } = await discoverOpenRouter([
			haiku("anthropic/claude-haiku-5.5", "0.0000001", "0.0000005", "0.00000001", "0.000000125"),
			haiku("anthropic/claude-haiku-5.5:batch", "0.00000005", "0.00000025", "0.000000005", "0.0000000625"),
		]);
		const near = (value: number) => expect.closeTo(value, 10);
		expect(model("anthropic/claude-haiku-5.5").cost.longContext).toMatchObject({
			inputThreshold: 100_000,
			input: near(0.5),
			output: near(2.5),
			cacheRead: near(0.05),
			cacheWrite: near(0.625),
		});
		// The batch row bills half price, so its tier must scale from its own card.
		const batch = model("anthropic/claude-haiku-5.5:batch").cost.longContext;
		expect(batch).toMatchObject({ input: near(0.25), output: near(1.25) });
	});

	cacheTest("ignores legacy OpenRouter chat-completions cache rows", async cacheDbPath => {
		const legacy = buildModel(chatSpec({ ...hosts.openrouter, id: "anthropic/claude-sonnet-4", reasoning: true }));
		writeModelCache("openrouter", Date.now(), [legacy], true, "", cacheDbPath);
		const options = { ...openrouterModelManagerOptions(), staticModels: [], cacheDbPath };
		expect((await resolveProviderModels(options, "offline")).models).toEqual([]);
	});
});

describe("model cache materialized round trip", () => {
	const imageRunner = { kind: "image", api: "openai-images", supportsTools: false } as const;
	it("fingerprints current static content without mutating caller arrays", () => {
		for (const models of [[chatSpec()], Object.freeze([chatSpec()])]) {
			const initial = fingerprintStaticModels(models);
			models[0]!.name = "Changed in place";
			expect(fingerprintStaticModels(models)).not.toBe(initial);
		}
	});

	it("preserves bundled content and policy identities across shared slice lookups", () => {
		const shared = getBundledModelSlice("anthropic");
		const copy = getBundledModels("anthropic");
		expect(getBundledModelSlice("anthropic")).toBe(shared);
		expect(Object.isFrozen(shared)).toBe(true);
		for (const policy of [{}, { additive: true }, { authoritative: true }, { authoritative: true, additive: true }]) {
			expect(fingerprintStaticModels(shared, policy)).toBe(fingerprintStaticModels(copy, policy));
		}
	});

	cacheTest("skips bundled rows for a matching scoped cache unless headers need restoring", async cacheDbPath => {
		const rows = getBundledModels("github-copilot");
		const model = rows.find(row => row.headers)!;
		const fingerprint = fingerprintStaticModels(rows, { authoritative: true, additive: true });
		const options = {
			providerId: "github-copilot",
			cacheProviderId: PROVIDER,
			cacheDbPath,
			now: () => 1_000,
			dynamicModelsAuthoritative: true,
			modelsDev: { additiveOnly: true, fetch: async () => [], map: () => [] },
		};
		const slice = spyOn(bundled, "getBundledModelSlice");
		try {
			writeModelCache(PROVIDER, 1_000, [{ ...model, headers: undefined }], true, fingerprint, cacheDbPath);
			const headerless = await resolveProviderModels(options, "offline");
			expect(headerless).toMatchObject({ source: "cache", models: [{ id: model.id }] });
			expect(headerless.models[0]?.headers).toBeUndefined();
			expect(slice).not.toHaveBeenCalled();

			writeModelCache(PROVIDER, 1_000, [model], true, fingerprint, cacheDbPath, rows);
			const restored = await resolveProviderModels(options, "offline");
			expect(restored.models).toMatchObject([{ id: model.id, headers: model.headers }]);
			expect(slice).toHaveBeenCalledWith("github-copilot");
		} finally {
			slice.mockRestore();
		}
	});

	cacheTest("uses generator-materialized bundled rows without rebuilding them", async cacheDbPath => {
		const row = getBundledModel("anthropic", "claude-fable-5-1");
		const offline = await resolveProviderModels({ providerId: "anthropic", cacheDbPath }, "offline");
		expect(byId(offline.models, row.id)).toBe(row);
	});

	cacheTest("persists and directly restores fully resolved models with their sparse provenance", async cacheDbPath => {
		const sparse = { supportsDeveloperRole: true } as const;
		const modelSpec = chatSpec({ provider: PROVIDER, compat: sparse });
		const options = { providerId: PROVIDER, staticModels: [], cacheDbPath };
		const online = await resolveProviderModels({ ...options, fetchDynamicModels: async () => [modelSpec] }, "online");
		const [persisted] = persistedModels<Model<"openai-completions">>(cacheDbPath);
		expectFields(persisted, { compatConfig: sparse, identity: online.models[0]!.identity });
		expectFields(persisted!.compat, { supportsDeveloperRole: true, isOpenRouterHost: false });

		// A compatible materialized row is trusted rather than sent back through buildModel.
		persisted!.compat.supportsDeveloperRole = false;
		const models = JSON.stringify([persisted]);
		withDb(cacheDbPath, db => db.run("UPDATE model_cache SET models = ?", [models]));
		const model = byId((await resolveProviderModels<"openai-completions">(options, "offline")).models, modelSpec.id);
		expect(model?.compat.supportsDeveloperRole).toBe(false);
		expect(model?.compatConfig).toEqual(sparse);
	});

	cacheTest("keeps bundled runner models when authoritative chat discovery collides or empties", async cacheDbPath => {
		const image: ModelSpec = { ...chatSpec({ id: "collision", provider: PROVIDER }), ...imageRunner };
		const speech: ModelSpec = { ...image, id: "tts-only", kind: "tts", api: "openai-speech" };
		const source = discovery<ModelSpec[]>([
			chatSpec({ id: image.id, provider: PROVIDER }),
			chatSpec({ id: "live-chat", provider: PROVIDER }),
			{ ...image, id: "live-image" },
		]);
		const options = {
			...authoritative(cacheDbPath, source),
			staticModels: [image, speech, chatSpec({ id: "retired-chat", provider: PROVIDER })],
		};
		const refreshed = await resolveProviderModels(options, "online");
		expect(ids(refreshed.models).sort()).toEqual(["collision", "live-chat", "live-image", "tts-only"]);
		expect(byId(refreshed.models, image.id)).toMatchObject(imageRunner);
		expect(byId((await resolveProviderModels(options, "offline")).models, image.id)?.api).toBe("openai-images");

		const refreshedImage = { name: "Refreshed Image", api: "openrouter-images", contextWindow: 32_000 };
		source.result = [{ ...image, ...refreshedImage }];
		const explicit = await resolveProviderModels(options, "online");
		expect(byId(explicit.models, image.id)).toMatchObject({ ...refreshedImage, kind: "image" });

		source.result = [];
		const emptied = await resolveProviderModels(options, "online");
		expect(ids(emptied.models).sort()).toEqual([image.id, speech.id]);
	});

	cacheTest("keeps a DeepInfra image runner when the chat roster repeats its id", async cacheDbPath => {
		const id = "black-forest-labs/FLUX-2-pro";
		const metadata = { tags: ["chat"], context_length: 32_000, pricing: { input_tokens: 1, output_tokens: 2 } };
		const options = deepinfraModelManagerOptions({ fetch: async () => Response.json({ data: [{ id, metadata }] }) });
		const resolved = await resolveProviderModels({ ...options, cacheDbPath }, "online");
		expect(byId(resolved.models, id)).toMatchObject(imageRunner);
	});

	cacheTest("preserves static long-context pricing through dynamic refresh and cache restore", async cacheDbPath => {
		const longContext = { inputThreshold: 272_000, input: 2, output: 3, cacheRead: 0.2, cacheWrite: 2.5 };
		const cost = { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.25, longContext };
		const staticModel = chatSpec({ provider: PROVIDER, cost });
		const dynamicCost = { input: 3, output: 4, cacheRead: 0.3, cacheWrite: 3.75 };
		const options = { providerId: PROVIDER, staticModels: [staticModel], cacheDbPath };
		const fetchDynamicModels = async () => [{ ...staticModel, cost: dynamicCost }];
		const online = await resolveProviderModels({ ...options, fetchDynamicModels }, "online");
		expect(online.models[0]?.cost).toEqual({ ...dynamicCost, longContext });
		const offline = await resolveProviderModels(options, "offline");
		expect(offline.models[0]?.cost.longContext).toEqual(longContext);
	});

	cacheTest("keeps rows materialized under another build or rules policy beside this build's row", async dbPath => {
		const model = buildModel(chatSpec({ provider: PROVIDER }));
		writeModelCache("stale-policy", Date.now(), [model], true, "", dbPath);
		writeModelCache("other-policy", Date.now(), [model], true, "", dbPath);
		withDb(dbPath, db => db.run("UPDATE model_cache SET materialization_policy = 'stale-builder:stale-rules'"));

		// Another app version's rows read as absent and are not mass-deleted on
		// open; this build's next write adds its own row instead of replacing theirs.
		expect(cachedCount(dbPath, "stale-policy")).toBeUndefined();
		expect(cacheRowCount(dbPath)).toBe(2);
		writeModelCache("stale-policy", Date.now(), [model], true, "", dbPath);
		expect([cachedCount(dbPath, "stale-policy"), cachedCount(dbPath, "other-policy")]).toEqual([1, undefined]);
		expect(cacheRowCount(dbPath)).toBe(3);
	});

	cacheTest("invalidates schema-v10 rows that predate computer-use capability provenance", async dbPath => {
		writeModelCache(PROVIDER, Date.now(), [buildModel(respSpec({ ...hosts.openai, ...vision }))], true, "", dbPath);
		withDb(dbPath, db => db.run("UPDATE model_cache SET version = 10"));
		expect(cachedCount(dbPath, PROVIDER)).toBeUndefined();
		expect(cacheRowCount(dbPath)).toBe(0);
	});

	cacheTest("keeps header-free v11/v12 rows until their own provider is rewritten", async dbPath => {
		const model = buildModel(chatSpec({ provider: PROVIDER }));
		const providers = ["current", "v11", "v12"];
		for (const providerId of providers) writeModelCache(providerId, Date.now(), [model], true, "", dbPath);
		withDb(dbPath, db => {
			db.run("UPDATE model_cache SET version = 11 WHERE provider_id = 'v11'");
			db.run("UPDATE model_cache SET version = 12 WHERE provider_id = 'v12'");
		});
		const versions = () => providers.map(id => cacheColumn(dbPath, "version", id));
		const [current] = versions();

		// Opening the cache for an unrelated provider must not purge them.
		expect([cachedCount(dbPath, "current"), cachedCount(dbPath, "v12")]).toEqual([1, undefined]);
		expect(versions()).toEqual([current, 11, 12]);
		writeModelCache("v12", Date.now(), [model], true, "", dbPath);
		expect(cachedCount(dbPath, "v12")).toBe(1);
		expect(versions()).toEqual([current, 11, current]);
	});

	cacheTest("preserves computer-use provenance across cache restarts and endpoint reroutes", async cacheDbPath => {
		const common = { name: "GPT-5.4", requestModelId: "gpt-5.4", reasoning: true, ...vision };
		const direct = respSpec({ ...common, id: "inferred-direct", ...hosts.openai });
		const proxy = respSpec({ ...common, id: "inferred-proxy", provider: "gpt-proxy", baseUrl: GATEWAY });
		const explicitTrue = { ...direct, id: "explicit-true", supportsComputerUse: true };
		const explicitFalse = { ...proxy, id: "explicit-false", supportsComputerUse: false };
		const specs = [direct, proxy, explicitTrue, explicitFalse];
		const options = { providerId: PROVIDER, staticModels: [], cacheDbPath };
		await resolveProviderModels({ ...options, fetchDynamicModels: async () => specs }, "online");
		const rows = persistedModels<{ id: string; supportsComputerUseConfig: unknown }>(cacheDbPath);
		expect(specs.map(({ id }) => byId(rows, id)?.supportsComputerUseConfig)).toEqual([null, null, true, false]);

		const offline = await resolveProviderModels<"openai-responses">(options, "offline");
		const cached = specs.map(({ id }) => byId(offline.models, id)!);
		expect(cached.map(model => model.supportsComputerUseConfig)).toEqual([undefined, undefined, true, false]);
		const toProxy = { provider: "gpt-proxy", baseUrl: GATEWAY };
		const targets = [toProxy, hosts.openai, toProxy, hosts.openai];
		expect(cached.map((model, i) => reroute(model, targets[i]!))).toEqual([false, true, true, false]);
	});

	cacheTest("uses current static limits for same-id cache rows after a fingerprint change", async cacheDbPath => {
		const limits = (id: string, contextWindow: number, maxTokens: number) =>
			chatSpec({ id, provider: PROVIDER, contextWindow, maxTokens });
		const cachedRows = [limits("catalog-updated", 64_000, 4_000), limits("cache-only", 96_000, 6_000)];
		writeModelCache(PROVIDER, Date.now(), cachedRows.map(buildModel), true, "stale-static-catalog", cacheDbPath);
		const staticModels = [limits("catalog-updated", 256_000, 32_000)];
		const offline = await resolveProviderModels({ providerId: PROVIDER, staticModels, cacheDbPath }, "offline");
		expect(byId(offline.models, "catalog-updated")).toMatchObject({ contextWindow: 256_000, maxTokens: 32_000 });
		expect(byId(offline.models, "cache-only")).toMatchObject({ contextWindow: 96_000, maxTokens: 6_000 });
	});

	cacheTest("prunes an emptied catalog, retries after the short interval, caches recovery", async dbPath => {
		const model = chatSpec({ id: "going-away", provider: PROVIDER });
		const source = discovery<ModelSpec[]>([model]);
		let currentTime = 1_000_000;
		const options = authoritative(dbPath, source, () => currentTime);
		expect(ids((await resolveProviderModels(options, "online")).models)).toEqual([model.id]);

		source.result = [];
		const empty = await resolveProviderModels(options, "online");
		expect(empty.models).toEqual([]);
		// Authoritative for the cycle (ModelRegistry prunes removed models) yet not
		// pinned into the cache as authoritative (keeps the short retry interval).
		expect(empty.stale).toBe(false);
		expect(cacheColumn(dbPath, "authoritative")).toBe(0);

		source.result = [model];
		currentTime += RETRY_MS - 1;
		expect((await resolveProviderModels(options, "online-if-uncached")).models).toEqual([]);
		expect(source.fetches).toBe(2);

		for (const expectedFetches of [3, 3]) {
			currentTime++;
			const result = await resolveProviderModels(options, "online-if-uncached");
			expect(ids(result.models)).toEqual([model.id]);
			expect(result.stale).toBe(false);
			expect(source.fetches).toBe(expectedFetches);
		}
	});

	cacheTest("refreshes an existing empty cache row when discovery fails to preserve retry backoff", async dbPath => {
		const recovered = chatSpec({ id: "recovered-model", provider: PROVIDER });
		const source = discovery<ModelSpec[] | null>([]);
		let currentTime = 1_000_000;
		const options = authoritative(dbPath, source, () => currentTime);
		const resolve = async () => ids((await resolveProviderModels(options, "online-if-uncached")).models);
		expect(await resolveProviderModels(options, "online")).toMatchObject({ models: [], stale: false });

		currentTime += RETRY_MS;
		source.result = null;
		expect(await resolve()).toEqual([]);
		expect(source.fetches).toBe(2);

		// The failed refresh advances the existing empty row's timestamp, so
		// another launch waits for the normal backoff instead of retrying now.
		source.result = [recovered];
		expect(await resolve()).toEqual([]);
		expect(source.fetches).toBe(2);

		currentTime += RETRY_MS;
		expect(await resolve()).toEqual([recovered.id]);
		expect(source.fetches).toBe(3);
	});

	cacheTest("caches no empty row on failed discovery so the next launch retries (#10964)", async dbPath => {
		const recovered = chatSpec({ id: "vendor-7/model-7", provider: PROVIDER });
		// A timeout/network failure surfaces to the manager as null, distinct from a cached empty [] catalog.
		const source = discovery<ModelSpec[] | null>(null);
		const options = authoritative(dbPath, source);
		expect((await resolveProviderModels(options, "online")).models).toEqual([]);

		// The clock does not advance, so a retry proves no empty snapshot was persisted.
		source.result = [recovered];
		const result = await resolveProviderModels(options, "online-if-uncached");
		expect(ids(result.models)).toEqual([recovered.id]);
		expect(result.stale).toBe(false);
		expect(source.fetches).toBe(2);
	});

	cacheTest("keeps a header-bearing catalog after a failed refresh for refetch (#18227)", async dbPath => {
		// Live headers with no static source: the cache omits them and the row cannot be restored offline.
		const model = chatSpec({ id: "tenant-model", provider: PROVIDER, headers: { "X-Tenant": "tenant-a" } });
		const source = discovery<ModelSpec[] | null>([model]);
		const options = authoritative(dbPath, source);
		expect(ids((await resolveProviderModels(options, "online")).models)).toEqual([model.id]);
		source.result = null;
		await resolveProviderModels(options, "online");

		// The clock does not advance: a rewritten empty snapshot would read back fresh and skip this fetch.
		source.result = [model];
		expect(ids((await resolveProviderModels(options, "online-if-uncached")).models)).toEqual([model.id]);
		expect(source.fetches).toBe(3);
	});

	cacheTest("restores static model headers on fresh cache reads", async cacheDbPath => {
		const headers = { "X-Project-Id": "project-42" };
		const source = discovery<ModelSpec[]>([]);
		const staticModels = [chatSpec({ provider: PROVIDER, headers })];
		const options = { providerId: PROVIDER, staticModels, cacheDbPath, fetchDynamicModels: source.fetch };
		for (const strategy of ["online", "offline", "online-if-uncached"] as const) {
			expect((await resolveProviderModels(options, strategy)).models[0]?.headers).toEqual(headers);
			expect(source.fetches).toBe(1);
		}
	});

	cacheTest("keeps restored headers private across cold, shared and concurrent reads", async cacheDbPath => {
		const model = buildModel(chatSpec({ provider: PROVIDER, headers: { "X-Route": "seed" } }));
		const routeFor = async (route: string) => {
			const restoreCachedHeaders = () => ({ headers: { "X-Route": route } });
			const options = { providerId: PROVIDER, cacheDbPath, staticModels: [], restoreCachedHeaders };
			return byId((await resolveProviderModels(options, "offline")).models, model.id)?.headers?.["X-Route"];
		};
		writeModelCache(PROVIDER, Date.now(), [model], true, "", cacheDbPath);
		const first = await routeFor("tenant-a");
		const raw = readModelCache(PROVIDER, 60_000, Date.now, cacheDbPath);
		const [second, third] = await Promise.all([routeFor("tenant-b"), routeFor("tenant-c")]);
		expect([first, second, third]).toEqual(["tenant-a", "tenant-b", "tenant-c"]);
		expect(raw?.models.map(row => row.headers)).toEqual([undefined]);
	});

	cacheTest("refetches dynamic-only models whose headers cannot be restored", async dbPath => {
		const headers = { "X-Required-Route": "route-42" };
		const source = discovery([chatSpec({ provider: PROVIDER, headers })]);
		const options = authoritative(dbPath, source);
		expect((await resolveProviderModels(options, "online")).models[0]?.headers).toEqual(headers);
		expect((await resolveProviderModels(options, "online-if-uncached")).models[0]?.headers).toEqual(headers);
		expect(source.fetches).toBe(2);

		const offline = await resolveProviderModels(options, "offline");
		expect(offline.models).toEqual([]);
		expect(offline.stale).toBe(true);
		expect(source.fetches).toBe(2);
	});

	cacheTest("restores variant headers from the static base, legacy rows too (#6037/#6284)", async cacheDbPath => {
		// Copilot `-1m` variants omit headers from the cache but recover them from the base's static headers.
		const headers = { "X-GitHub-Api-Version": "2026-06-01" };
		const base = chatSpec({ id: "sol", provider: PROVIDER, headers });
		const variant = chatSpec({ ...base, id: "sol-1m", requestModelId: "sol", contextWindow: 1_000_000 });
		const options = { providerId: PROVIDER, staticModels: [base], cacheDbPath };
		const offlineHeaders = async () => {
			const { models } = await resolveProviderModels(
				{ ...options, fetchDynamicModels: async () => null },
				"offline",
			);
			return [byId(models, "sol-1m")?.headers, byId(models, "sol")?.headers];
		};
		await resolveProviderModels({ ...options, fetchDynamicModels: async () => [base, variant] }, "online");
		expect(await offlineHeaders()).toEqual([headers, headers]);

		// The legacy id-only writer flagged the variant unrestorable; requestModelId must still recover it.
		writeModelCache(PROVIDER, Date.now(), [buildModel(variant)], true, "", cacheDbPath);
		withDb(cacheDbPath, db => db.run("UPDATE model_cache SET header_restore_version = 0"));
		expect((await offlineHeaders())[0]).toEqual(headers);
	});

	cacheTest("refetches a current request-model alias whose headers differ from its static base", async cacheDbPath => {
		const base = chatSpec({ id: "base", provider: PROVIDER, headers: { "X-Route": "static" } });
		const headers = { "X-Route": "tenant-specific" };
		const aliasSpec = chatSpec({ id: "custom-alias", provider: PROVIDER, requestModelId: "base", headers });
		const source = discovery([aliasSpec]);
		const options = { providerId: PROVIDER, staticModels: [base], cacheDbPath, fetchDynamicModels: source.fetch };
		writeModelCache(PROVIDER, Date.now(), [buildModel(aliasSpec)], true, "", cacheDbPath, [buildModel(base)]);

		const refreshed = await resolveProviderModels(options, "online-if-uncached");
		expect(source.fetches).toBe(1);
		expect(byId(refreshed.models, aliasSpec.id)?.headers).toEqual(headers);
		expect(byId((await resolveProviderModels(options, "offline")).models, aliasSpec.id)).toBeUndefined();
	});
});
