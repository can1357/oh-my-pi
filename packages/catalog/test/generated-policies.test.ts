import { describe, expect, it } from "bun:test";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { calculateCost } from "@oh-my-pi/pi-catalog/models";
import type { Api, Model, ModelSpec, Provider, Usage } from "@oh-my-pi/pi-catalog/types";
import {
	applyCatalogScores,
	applyGeneratedModelPolicies,
	applyOllamaCloudOutputCap,
	applyPricingPeerFallback,
	linkOpenAIPromotionTargets,
} from "../scripts/generated-policies";
import { buildModel } from "../src/build";
import { carriesReasoning, portableReasoningIdentity } from "../src/compat/reasoning-carry";
import { resolveProviderModels } from "../src/model-manager";
import { cursorModelManagerOptions } from "../src/provider-models/special";
import { card, modelSpec } from "./helpers/tcatalog2";

const [Minimal, Low, Medium, High, XHigh, Max] = [
	Effort.Minimal,
	Effort.Low,
	Effort.Medium,
	Effort.High,
	Effort.XHigh,
	Effort.Max,
];

const spec = (id: string, api: Api, provider: Provider, overrides: Partial<ModelSpec<Api>> = {}) =>
	modelSpec(id, api, provider, { contextWindow: 200_000, maxTokens: 32_000, ...overrides });

const tier = (inputThreshold: number, input: number, output: number, cacheRead: number, cacheWrite = 0) => ({
	inputThreshold,
	...card(input, output, cacheRead, cacheWrite),
});
const cursor = (id: string, overrides?: Partial<ModelSpec<Api>>) => spec(id, "cursor-agent", "cursor", overrides);
const codex = (id: string, overrides?: Partial<ModelSpec<Api>>) =>
	spec(id, "openai-codex-responses", "openai-codex", overrides);

/** Production generation seam: apply the generated policies, then build. */
function buildGenerated(model: ModelSpec<Api>): Model<Api> {
	const specs = [model];
	applyGeneratedModelPolicies(specs);
	return buildModel(specs[0]);
}

/** Asserts each dotted field path of `value` equals its expected value. */
function expectFields(value: unknown, fields: Record<string, unknown>) {
	for (const field in fields) {
		const actual = field
			.split(".")
			.reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], value);
		expect(actual, field).toEqual(fields[field]);
	}
}

function pricedUsage(model: Model<Api>, input: number, cacheRead: number): Usage["cost"] {
	return calculateCost(model, {
		input,
		output: 10_000,
		cacheRead,
		cacheWrite: 0,
		totalTokens: input + cacheRead + 10_000,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	});
}

const glm53Ladder = {
	"thinking.efforts": [Low, High, Max],
	"thinking.requiresEffort": true,
	"thinking.defaultLevel": Max,
};
const longTier = (input: number, output: number) => ({
	"cost.longContext.inputThreshold": 272_000,
	"cost.longContext.input": input,
	"cost.longContext.output": output,
});
const xaiLadder = { thinking: { mode: "effort", efforts: [Minimal, Low, Medium, High] } } as const;

describe("generated model policies", () => {
	it.each<[string, ModelSpec<Api>, Record<string, unknown>]>([
		[
			"fills unpublished Anthropic Opus 5.6 discovery metadata",
			spec("claude-opus-5-6", "anthropic-messages", "anthropic", { reasoning: false }),
			{
				cost: card(4, 20, 0.2, 5),
				input: ["text", "image"],
				contextWindow: 1_000_000,
				maxTokens: 128_000,
				"thinking.efforts": [Low, Medium, High, XHigh, Max],
				"thinking.defaultLevel": Medium,
			},
		],
		[
			"fills unpublished Anthropic Sonnet 5.6 discovery metadata",
			spec("claude-sonnet-5-6", "anthropic-messages", "anthropic", { reasoning: false }),
			{
				cost: card(2, 10, 0.1, 2.5),
				input: ["text", "image"],
				contextWindow: 1_000_000,
				maxTokens: 128_000,
				"thinking.efforts": [Low, Medium, High, XHigh, Max],
				"thinking.defaultLevel": Medium,
			},
		],
		// Stale baked thinking metadata is replaced by the deriver's output; parsed catalog corrections apply.
		[
			"re-bakes Anthropic thinking",
			spec("claude-opus-4-5", "anthropic-messages", "anthropic", {
				thinking: { mode: "budget", efforts: [High] },
				cost: card(0, 0, 1.5, 18.75),
				contextWindow: 1_000_000,
			}),
			{
				thinking: { mode: "anthropic-budget-effort", efforts: [Minimal, Low, Medium, High, XHigh] },
				"cost.cacheRead": 0.5,
				"cost.cacheWrite": 6.25,
			},
		],
		[
			"re-bakes Bedrock adaptive thinking",
			spec("anthropic.claude-opus-4-6-v1:0", "bedrock-converse-stream", "amazon-bedrock", {
				cost: card(0, 0, 1.5, 18.75),
				contextWindow: 1_000_000,
			}),
			{
				thinking: { mode: "anthropic-adaptive", efforts: [Low, Medium, High, Max] },
				"cost.cacheRead": 0.5,
				"cost.cacheWrite": 6.25,
				contextWindow: 1_000_000,
			},
		],
		["caps Codex gpt-5.2-codex", codex("gpt-5.2-codex", { contextWindow: 400_000 }), { contextWindow: 272_000 }],
		[
			"corrects Codex gpt-5.4-mini priority",
			codex("gpt-5.4-mini", { contextWindow: 400_000, priority: 2 }),
			{ contextWindow: 272_000, priority: 1 },
		],
		["marks Cursor's default router as variably priced", cursor("default"), { pricingStatus: "variable" }],
		// GPT-5.6 off and long-context pricing, through request-model aliases too.
		[
			"GPT-5.6 none-effort and long tier",
			spec("gpt-5.6", "openai-responses", "openai"),
			{ "compat.reasoningDisableMode": "none-effort", ...longTier(8, 30) },
		],
		[
			"GPT-5.6 Luna long tier",
			spec("gpt-5.6-luna", "openai-responses", "openai"),
			{ "compat.reasoningDisableMode": "none-effort", ...longTier(0.4, 1.8) },
		],
		[
			"GPT-5.6 Sol alias long tier",
			spec("gpt-5.6-sol-pro", "openai-responses", "openai", { requestModelId: "gpt-5.6-sol" }),
			{ "compat.reasoningDisableMode": "none-effort", ...longTier(8, 30) },
		],
		[
			"GPT-5.6 Terra alias long tier",
			spec("gpt-5.6-terra-pro", "openai-responses", "openai", { requestModelId: "gpt-5.6-terra" }),
			{ "compat.reasoningDisableMode": "none-effort", ...longTier(4, 18) },
		],
		[
			"no GPT-5.6 policy on OpenRouter",
			spec("gpt-5.6", "openai-responses", "openrouter"),
			{ "compat.reasoningDisableMode": "openrouter-enabled-false", "cost.longContext": undefined },
		],
		// GPT-5.6 Codex-transport windows floor at 1M (openai/codex#38917); the registry's 272K Daybreak alias and the API entry stay.
		...["gpt-5.6-luna", "gpt-5.6-sol", "gpt-5.6-terra"].map(
			id =>
				[`floors Codex ${id} at 1M`, codex(id, { contextWindow: 272_000 }), { contextWindow: 1_000_000 }] as [
					string,
					ModelSpec<Api>,
					Record<string, unknown>,
				],
		),
		[
			"keeps the first-party GPT-5.6 Sol window",
			spec("gpt-5.6-sol", "openai-responses", "openai", { contextWindow: 1_050_000 }),
			{ contextWindow: 1_050_000 },
		],
		[
			"keeps the Codex Daybreak window",
			codex("gpt-daybreak-blue-latest", { contextWindow: 272_000 }),
			{ contextWindow: 272_000 },
		],
		// GPT-5.6 long-context pricing on Codex-transport SKUs (openai/codex#32486): Sol's $4/$20 card at 2x input/cache, 1.5x output (#16742).
		["Codex GPT-5.6 Sol long tier", codex("gpt-5.6-sol"), { "cost.longContext": tier(272_000, 8, 30, 0.8, 10) }],
		["Codex GPT-5.6 Luna long tier", codex("gpt-5.6-luna"), longTier(0.4, 1.8)],
		[
			"no tier for third-party GPT-5.6 Sol",
			spec("gpt-5.6-sol", "openai-completions", "openrouter"),
			{ "cost.longContext": undefined },
		],
		// Astra API bills long context above 272K; the subscription route stays exempt.
		[
			"Astra API long tier",
			spec("gpt-6-astra", "openai-responses", "openai"),
			{ "cost.longContext": tier(272_000, 20, 75, 2, 25) },
		],
		["Astra Codex exempt", codex("gpt-6-astra"), { "cost.longContext": undefined, "cost.cacheWrite": 0 }],
		// Healthcare configurations bill 2x input/cache and 1.5x output above 272K, derived from their own card.
		[
			"Sol Healthcare API long tier",
			spec("gpt-6.2-sol-healthcare", "openai-responses", "openai", { cost: card(2, 10, 0.1, 2.5) }),
			{ "cost.longContext": tier(272_000, 4, 15, 0.2, 5) },
		],
		[
			"Astra Healthcare keeps its card's missing cache-write rate above 272K",
			spec("gpt-6-astra-healthcare", "openai-responses", "openai", { cost: card(10, 50, 1) }),
			{ "cost.longContext": tier(272_000, 20, 75, 2, 0) },
		],
		[
			"no tier for third-party Astra",
			spec("gpt-6-astra", "openai-completions", "openrouter"),
			{ "cost.longContext": undefined },
		],
		[
			"pins Claude Mythos 5 first-party metadata",
			spec("claude-mythos-5", "anthropic-messages", "anthropic", { baseUrl: "https://api.anthropic.com" }),
			{
				contextWindow: 1_000_000,
				maxTokens: 128_000,
				cost: card(10, 50, 1, 12.5),
				thinking: { mode: "anthropic-adaptive", efforts: [Low, Medium, High, XHigh, Max], supportsDisplay: true },
			},
		],
		// Claude Haiku 5.5 bands at 100K on non-Anthropic hosts from their own list price.
		[
			"Bedrock Haiku 5.5 band",
			spec("anthropic.claude-haiku-5-5", "bedrock-converse-stream", "amazon-bedrock", {
				contextWindow: 1_000_000,
				cost: card(0.2, 1, 0.02, 0.25),
			}),
			{ "cost.longContext": tier(100_000, 1, 5, 0.1, 1.25) },
		],
		// Zero-priced subscription rows have no band, so no 100K window cap.
		[
			"no Copilot Haiku 5.5 band",
			spec("claude-haiku-5.5", "anthropic-messages", "github-copilot"),
			{ "cost.longContext": undefined },
		],
		[
			"pins zai glm-5.2 to 1M",
			spec("glm-5.2", "anthropic-messages", "zai", { maxTokens: 8192 }),
			{ contextWindow: 1_000_000, maxTokens: 131_072 },
		],
		// GLM-5.3: 1M on both coding-plan hosts, a uniform wire-exact low/high/max ladder, mandatory reasoning, default max.
		...(
			[
				["anthropic-messages", "zai"],
				["openai-completions", "zhipu-coding-plan"],
			] as const
		).flatMap(
			([api, provider]) =>
				[
					[
						`pins ${provider} glm-5.3`,
						spec("glm-5.3", api, provider, { maxTokens: 8192 }),
						{ contextWindow: 1_000_000, maxTokens: 131_072, ...glm53Ladder },
					],
					// Natively multimodal despite the missing `v` marker.
					[
						`pins ${provider} glm-5.3-flash`,
						spec("glm-5.3-flash", api, provider, { maxTokens: 8192 }),
						{ contextWindow: 1_000_000, maxTokens: 131_072, input: ["text", "image"], ...glm53Ladder },
					],
				] as [string, ModelSpec<Api>, Record<string, unknown>][],
		),
		// Fast serves the same weights faster, so it keeps the base mandatory-thinking ladder on every host.
		["glm-5.3-fast on Fireworks", spec("glm-5.3-fast", "openai-completions", "fireworks"), glm53Ladder],
		["GLM-5.3-Fast on Baseten", spec("zai-org/GLM-5.3-Fast", "openai-completions", "baseten"), glm53Ladder],
		["glm-5.3-fast on Vercel", spec("zai/glm-5.3-fast", "anthropic-messages", "vercel-ai-gateway"), glm53Ladder],
		// Z.AI's native completions route: list price (not the launch promotion), max_tokens clamped to the 131K cap.
		[
			"Z.AI native glm-5.3-flash",
			spec("glm-5.3-flash", "openai-completions", "zai", {
				baseUrl: "https://api.z.ai/api/coding/paas/v4",
				cost: card(0.075, 0.25, 0.015),
			}),
			{ cost: card(0.15, 0.5, 0.03), "compat.clampOutputToModelMax": true },
		],
		// Cerebras bills cache reads at the live input rate, tracking list-price changes; other hosts keep theirs.
		[
			"Cerebras cache reads",
			spec("qwen-3.8-27b", "openai-completions", "cerebras", { cost: card(0.99, 1.49, 0) }),
			{ "cost.cacheRead": 0.99 },
		],
		[
			"Cerebras repriced cache reads",
			spec("gpt-oss-120b", "openai-completions", "cerebras", { cost: card(0.35, 1.49, 0) }),
			{ "cost.cacheRead": 0.35 },
		],
		[
			"Groq cache reads",
			spec("qwen-3.8-27b", "openai-completions", "groq", { cost: card(0.99, 1.49, 0) }),
			{ "cost.cacheRead": 0 },
		],
		...(["minimax", "minimax-cn", "minimax-code", "minimax-code-cn"] as const).map(
			provider =>
				[
					`pins ${provider} MiniMax-M3 to 1M`,
					spec("MiniMax-M3", provider.includes("code") ? "openai-completions" : "anthropic-messages", provider, {
						contextWindow: 512_000,
						maxTokens: 128_000,
					}),
					{ contextWindow: 1_000_000, maxTokens: 128_000 },
				] as [string, ModelSpec<Api>, Record<string, unknown>],
		),
		...(["minimax", "minimax-cn", "minimax-code", "minimax-code-cn"] as const).map(
			provider =>
				[
					`pins ${provider} MiniMax-M4 limits, image input, effort ladder, and Anthropic compat`,
					spec("MiniMax-M4", "anthropic-messages", provider, {
						input: ["text"],
						contextWindow: 512_000,
						maxTokens: 524_288,
					}),
					{
						input: ["text", "image"],
						contextWindow: 1_000_000,
						maxTokens: 262_144,
						"thinking.mode": "anthropic-adaptive",
						"thinking.defaultLevel": "max",
						"thinking.requiresEffort": true,
						"compat.supportsContextManagement": false,
						"compat.supportsForcedToolChoice": false,
						"compat.supportsNoneToolChoice": false,
						"compat.supportsSamplingParams": false,
						"compat.maxImagePayloadBytes": 10_485_760,
					},
				] as [string, ModelSpec<Api>, Record<string, unknown>],
		),
		[
			"keeps MiniMax-M4 thinking mandatory on third-party gateways",
			spec("minimax/minimax-m4", "openai-completions", "openrouter", { reasoning: true }),
			{ "thinking.requiresEffort": true },
		],
		[
			"omits Ollama Cloud max output tokens",
			spec("deepseek-v4-flash", "ollama-chat", "ollama-cloud", { contextWindow: 1_048_576, maxTokens: 1_048_576 }),
			{ omitMaxOutputTokens: true },
		],
		[
			"keeps local Ollama max output tokens",
			spec("deepseek-v4-flash", "ollama-chat", "ollama", { contextWindow: 1_048_576, maxTokens: 1_048_576 }),
			{ omitMaxOutputTokens: undefined },
		],
		[
			"OpenCode Go MiMo has no tool_choice",
			spec("mimo-v2.5-pro", "openai-completions", "opencode-go"),
			{ "compat.supportsToolChoice": false },
		],
		[
			"OpenCode Go DeepSeek V4 Responses tool-call compat",
			spec("deepseek-v4-flash", "openai-responses", "opencode-go"),
			{
				"compat.supportsToolChoice": false,
				"compat.reasoningContentField": "reasoning_content",
				"compat.requiresReasoningContentForToolCalls": true,
			},
		],
		[
			"OpenCode Go DeepSeek V4 completions tool-call compat",
			spec("deepseek-v4-pro", "openai-completions", "opencode-go"),
			{
				"compat.supportsToolChoice": false,
				"compat.reasoningContentField": "reasoning_content",
				"compat.requiresReasoningContentForToolCalls": true,
				"compat.maxTokensField": "max_tokens",
			},
		],
		[
			"OpenCode Go Kimi K2.7 Code has no forced tool_choice",
			spec("kimi-k2.7-code", "openai-completions", "opencode-go"),
			{ "compat.supportsForcedToolChoice": false },
		],
		[
			"freeform apply_patch on first-party GPT-5",
			spec("gpt-5.4", "openai-responses", "openai"),
			{ applyPatchToolType: "freeform" },
		],
		["freeform apply_patch on Codex Spark", codex("gpt-5.3-codex-spark"), { applyPatchToolType: "freeform" }],
		// Grok effort dials are lineage: stripped for dial-less reasoners on every host.
		[
			"strips xAI grok-code-fast-1 effort",
			spec("grok-code-fast-1", "openai-responses", "xai", xaiLadder),
			{ thinking: undefined, "compat.supportsReasoningEffort": false, "compat.omitReasoningEffort": true },
		],
		[
			"keeps xAI grok-4.5 effort",
			spec("grok-4.5", "openai-responses", "xai", xaiLadder),
			{ "thinking.efforts": [Minimal, Low, Medium, High], "compat.supportsReasoningEffort": true },
		],
		[
			"strips OpenRouter grok-code-fast-1 effort",
			spec("grok-code-fast-1", "openai-responses", "openrouter", xaiLadder),
			{ thinking: undefined, "compat.supportsReasoningEffort": false, "compat.omitReasoningEffort": true },
		],
	])("%s", (_label, model, fields) => {
		expectFields(buildGenerated(model), fields);
	});

	it.each([
		[
			"OpenRouter mandatory",
			"mandatory-model",
			"openrouter",
			"openrouter",
			{ mode: "effort", efforts: [Low, High, Max], defaultLevel: Max, requiresEffort: true },
		],
		[
			"generic chat-template",
			"deepseek-flash-v4",
			"openai-completions",
			"yolo-auto",
			{
				mode: "effort",
				efforts: [Minimal, Low, Medium, High, XHigh, Max],
				effortMap: {
					[Minimal]: "low",
					[Low]: "low",
					[Medium]: "high",
					[High]: "high",
					[XHigh]: "max",
					[Max]: "max",
				},
			},
		],
		[
			"QwenCloud qwen3.8 preview",
			"qwen3.8-max-preview",
			"openai-completions",
			"alibaba-token-plan",
			{ mode: "effort", efforts: [Low, High, XHigh], requiresEffort: true },
		],
		[
			"QwenCloud qwen3.8",
			"qwen3.8-max",
			"openai-completions",
			"alibaba-token-plan",
			{ mode: "effort", efforts: [Low, Medium, XHigh], defaultLevel: XHigh },
		],
	] as const)("preserves the %s provider-authored effort ladder", (_label, id, api, provider, thinking) => {
		const compat =
			provider === "yolo-auto"
				? { thinkingFormat: "chat-template" as const, supportsReasoningEffort: true }
				: undefined;
		const models = [
			spec(id, api, provider, { thinking: structuredClone(thinking) as ModelSpec<Api>["thinking"], compat }),
		];
		applyGeneratedModelPolicies(models);
		expect(models[0].thinking).toEqual(thinking);
	});

	it("projects Cursor tool schemas only for Anthropic Fable variants", () => {
		const fable = ["high", "low", "max", "medium", "xhigh"].map(effort =>
			buildGenerated(cursor(`claude-fable-5-${effort}`)),
		);
		for (const model of fable) expect(model.requiresCursorToolSchemaProjection).toBe(true);
		expect(buildGenerated(cursor("cursor-grok-4.6")).requiresCursorToolSchemaProjection).toBeUndefined();
		expect(buildGenerated(cursor("claude-opus-4-7-high")).requiresCursorToolSchemaProjection).toBeUndefined();
		expect(
			buildModel({ ...fable[0], id: "cursor-grok-4.6", name: "cursor-grok-4.6" }).requiresCursorToolSchemaProjection,
		).toBeUndefined();
	});

	it("bakes verified Cursor image families and documented context-window floors", () => {
		// Rule-owned (`providers/cursor.kdl` input-modalities and context-window-floor), baked at build time
		// over the 200k discovery fallback.
		const image: ("text" | "image")[] = ["text", "image"];
		const cases: [string, ("text" | "image")[] | undefined, number][] = [
			["kimi-k3-high", image, 1_000_000],
			["kimi-k3-low", image, 1_000_000],
			["kimi-k3-max", image, 1_000_000],
			["cursor-grok-4.5", image, 256_000],
			["cursor-grok-4.5-fast", image, 256_000],
			["cursor-grok-4.6", image, 256_000],
			["cursor-grok-4.6-fast", image, 256_000],
			["composer-2.5", image, 200_000],
			["composer-2.5-fast", image, 200_000],
			["cursor-grok-5", ["text"], 200_000],
			["composer-2.50", ["text"], 200_000],
			["k3-256k", ["text"], 200_000],
			["default", undefined, 256_000],
			["kimi-k2.7-code", undefined, 262_000],
			["claude-opus-5-preview", undefined, 300_000],
			["claude-fable-5-preview", undefined, 300_000],
			["gpt-5.6-sol-fast", undefined, 272_000],
		];
		for (const [id, input, contextWindow] of cases) {
			const model = buildGenerated(cursor(id));
			expect(model.contextWindow, id).toBe(contextWindow);
			if (input) expect(model.input, id).toEqual(input);
		}
		expect(buildGenerated(cursor("cursor-grok-4.6", { contextWindow: 1_000_000 })).contextWindow).toBe(1_000_000);
	});

	it("resolves documented Cursor context windows offline", async () => {
		const resolved = await resolveProviderModels(
			{ ...cursorModelManagerOptions(), cacheDbPath: ":memory:" },
			"offline",
		);
		const windows = Object.fromEntries(resolved.models.map(model => [model.id, model.contextWindow]));
		expect(windows).toMatchObject({
			"cursor-grok-4.5": 256_000,
			"cursor-grok-4.6": 256_000,
			default: 256_000,
			"kimi-k2.7-code": 262_000,
			"gpt-5.6-sol-fast": 272_000,
		});
	});

	it("prices GPT-6 Sol and Luna API requests above 272K without charging Codex subscriptions", () => {
		for (const [id, shortInput, longInput, longOutput, longRead] of [
			["gpt-6-sol", 2, 4, 15, 0.4],
			["gpt-6-luna", 0.1, 0.2, 0.75, 0.02],
		] as const) {
			const api = buildGenerated(
				spec(id, "openai-responses", "openai", {
					cost: card(shortInput, longOutput / 1.5, longRead / 2, shortInput * 1.25),
				}),
			);
			expect(pricedUsage(api, 72_000, 200_000).input).toBeCloseTo((shortInput * 72_000) / 1e6);
			const over = pricedUsage(api, 72_001, 200_000);
			expect(over.input).toBeCloseTo((longInput * 72_001) / 1e6);
			expect(over.output).toBeCloseTo((longOutput * 10_000) / 1e6);
			expect(over.cacheRead).toBeCloseTo((longRead * 200_000) / 1e6);
			expect(api.cost.longContext?.cacheWrite).toBe(shortInput * 2.5);
			expect(pricedUsage(buildGenerated(codex(id)), 72_001, 200_000).input).toBeCloseTo((shortInput * 72_001) / 1e6);
		}
	});

	it("prices MiniMax-M3's whole request at the doubled standard rate above 512K on its own hosts", () => {
		for (const provider of ["minimax", "minimax-cn", "minimax-code", "minimax-code-cn"] as const) {
			const model = buildGenerated(
				spec("MiniMax-M3", "anthropic-messages", provider, { cost: card(0.3, 1.2, 0.06) }),
			);
			expect(pricedUsage(model, 312_000, 200_000).input).toBeCloseTo((0.3 * 312_000) / 1e6);
			const over = pricedUsage(model, 312_001, 200_000);
			expect(over.input).toBeCloseTo((0.6 * 312_001) / 1e6);
			expect(over.output).toBeCloseTo((2.4 * 10_000) / 1e6);
			expect(over.cacheRead).toBeCloseTo((0.12 * 200_000) / 1e6);
		}
	});

	it("normalizes Copilot generated fallback limits", () => {
		const models = [
			spec("claude-opus-4.6", "anthropic-messages", "github-copilot", { contextWindow: 144_000, maxTokens: 64_000 }),
			spec("gpt-5.2", "openai-responses", "github-copilot", { contextWindow: 400_000, maxTokens: 128_000 }),
			spec("grok-code-fast-1", "openai-completions", "github-copilot", {
				contextWindow: 128_000,
				maxTokens: 64_000,
			}),
		];
		applyGeneratedModelPolicies(models);
		expect(models.map(model => [model.contextWindow, model.maxTokens])).toEqual([
			[168_000, 32_000],
			[272_000, 128_000],
			[192_000, 64_000],
		]);
	});

	it("links spark variants and gpt-5.5 to their context promotion targets", () => {
		const models = ["gpt-5.3-codex-spark", "gpt-5.5", "gpt-5.4"].map(id => codex(id));
		linkOpenAIPromotionTargets(models);
		expect(models.map(model => model.contextPromotionTarget)).toEqual([
			"openai-codex/gpt-5.5",
			"openai-codex/gpt-5.4",
			undefined,
		]);
	});

	it("links every gpt-5.5 flavor to its gpt-5.4 sibling across namespaced and dated provider ids", () => {
		const models = [
			// Namespaced provider ids (id carries an `openai/` prefix).
			...["openai/gpt-5.5", "openai/gpt-5.5-pro", "openai/gpt-5.4", "openai/gpt-5.4-pro", "openai/gpt-5.4-mini"].map(
				id => spec(id, "openai-responses", "openrouter"),
			),
			// Dated snapshot ids on a provider with no plain `gpt-5.4`.
			spec("gpt-5.5-2026-04-23", "openai-responses", "aimlapi"),
			spec("gpt-5.4-2026-03-05", "openai-responses", "aimlapi"),
			// Dotted namespace (amazon-bedrock `openai.gpt-5.x`).
			spec("openai.gpt-5.5", "openai-responses", "amazon-bedrock"),
			spec("openai.gpt-5.4", "openai-responses", "amazon-bedrock"),
		];
		linkOpenAIPromotionTargets(models);
		// Base and pro promote to the plainest same-provider gpt-5.4, and the namespaced target round-trips
		// through parseModelString; gpt-5.4 rows get no target; dated and dotted siblings resolve by version.
		expect(models.map(model => model.contextPromotionTarget)).toEqual([
			"openrouter/openai/gpt-5.4",
			"openrouter/openai/gpt-5.4",
			undefined,
			undefined,
			undefined,
			"aimlapi/gpt-5.4-2026-03-05",
			undefined,
			"amazon-bedrock/openai.gpt-5.4",
			undefined,
		]);
	});
});

describe("applyOllamaCloudOutputCap", () => {
	it.each([
		// DeepSeek V4 Pro/Flash and their tag variants pin to the enforced ceiling (#7266).
		["deepseek-v4-flash", "ollama-cloud", 1_048_576, 1_048_576, 65_536],
		["deepseek-v4-flash:0731", "ollama-cloud", 1_048_576, 8192, 65_536],
		["deepseek-v4-pro", "ollama-cloud", 1_048_576, 1_048_576, 65_536],
		// A window below the ceiling caps by the window.
		["deepseek-v4-flash", "ollama-cloud", 32_768, 32_768, 32_768],
		// Other Ollama Cloud models and other providers keep their discovered limits.
		["kimi-k2.5", "ollama-cloud", 262_144, 262_144, 262_144],
		["deepseek-v3.1:671b", "ollama-cloud", 163_840, 163_840, 163_840],
		["deepseek-v4-flash", "deepseek", 1_048_576, 1_048_576, 1_048_576],
	] as const)("%s on %s (window %d, max %d) -> %d", (id, provider, contextWindow, maxTokens, expected) => {
		const models = [
			spec(id, provider === "deepseek" ? "openai-completions" : "ollama-chat", provider, {
				contextWindow,
				maxTokens,
			}),
		];
		applyOllamaCloudOutputCap(models);
		expect(models[0].maxTokens).toBe(expected);
	});
});

describe("applyPricingPeerFallback", () => {
	it("prices MiniMax Token Plan rows at pay-as-you-go peers", () => {
		const m27Cost = card(0.3, 1.2, 0.06, 0.375);
		const flashCost = card(0.15, 0.6, 0.015);
		const m4Cost = card(0.8, 3.1, 0.05);
		const m4CnCost = card(0.747, 2.988, 0.0448);
		const minimax = (id: string, provider: Provider, cost?: ModelSpec<Api>["cost"]) =>
			spec(id, "anthropic-messages", provider, cost ? { cost } : {});
		const result = applyPricingPeerFallback([
			minimax("MiniMax-M3", "minimax", card(0.3, 1.2, 0.06)),
			minimax("MiniMax-M2.7", "minimax", m27Cost),
			minimax("MiniMax-M3.1-Flash", "minimax", flashCost),
			minimax("MiniMax-M4", "minimax", m4Cost),
			minimax("MiniMax-M4", "minimax-cn", m4CnCost),
			minimax("MiniMax-M3.1-Flash", "minimax-code"),
			minimax("MiniMax-M4", "minimax-code"),
			minimax("MiniMax-M4", "minimax-code-cn"),
			minimax("MiniMax-M2.7", "minimax-code"),
			minimax("MiniMax-M2.1-lightning", "minimax-code"),
			// No minimax-cn row: the China plan falls back to the international peer.
			minimax("MiniMax-M3.1-Flash", "minimax-code-cn"),
		]);
		expect(result.slice(5).map(model => model.cost)).toEqual([
			flashCost,
			m4Cost,
			m4CnCost,
			m27Cost,
			card(0, 0, 0),
			flashCost,
		]);
	});

	it("prices Antigravity CLI rows at the list price of the API serving each model", () => {
		const neonCost = card(3, 15, 0.15);
		const opusCost = card(4, 20, 0.2, 5);
		const gptOssCost = card(0.09, 0.36, 0);
		const plan = (id: string) => spec(id, "antigravity-acp", "antigravity-cli");
		const result = applyPricingPeerFallback([
			spec("gemini-4-neon", "google-generative-ai", "google", { cost: neonCost }),
			spec("claude-opus-5-5", "anthropic-messages", "anthropic", { cost: opusCost }),
			spec("openai/gpt-oss-120b-maas", "openai-completions", "google-vertex", { cost: gptOssCost }),
			plan("gemini-4-neon"),
			plan("claude-opus-5-5"),
			plan("gpt-oss-120b-medium"),
		]);
		expect(result.slice(3).map(model => model.cost)).toEqual([neonCost, opusCost, gptOssCost]);
	});
	it("prices Google AI Ultra plan rows at Gemini API list prices", () => {
		const neonCost = card(3, 15, 0.15);
		const [, plan] = applyPricingPeerFallback([
			spec("gemini-4-neon", "google-generative-ai", "google", { cost: neonCost }),
			spec("gemini-4-neon", "google-interactions", "google-ai-ultra"),
		]);
		expect(plan.cost).toEqual(neonCost);
	});
});

describe("applyCatalogScores", () => {
	const scored = (provider: Provider, id: string, overrides: Partial<ModelSpec<Api>> = {}) =>
		buildModel(spec(id, "openai-completions", provider, overrides));

	it("replaces carried scores with the catalog's and drops the ones it no longer has", () => {
		const catalog = [scored("anthropic", "claude-fable-5-1", { int: 49.3, tps: 89.5 })];
		// Carried from the previous bundle: the catalog has since rescored Fable 5.1 and dropped Opus 4.8.
		const fable = scored("openrouter", "anthropic/claude-fable-5.1", { int: 65.7, tps: 66.4 });
		const opus = scored("openrouter", "anthropic/claude-opus-4.8", { int: 61, tps: 50 });
		applyCatalogScores([fable, opus], catalog);
		expect([fable.int, fable.tps]).toEqual([49.3, 89.5]);
		expect([opus.int, opus.tps]).toEqual([undefined, undefined]);
	});
});

describe("MiniMax-M4 portable reasoning scope", () => {
	it("carries plaintext reasoning across MiniMax's own hosts without opting third-party gateways in", () => {
		expect(
			carriesReasoning(
				{ provider: "minimax", api: "anthropic-messages", model: "MiniMax-M4" },
				{ provider: "minimax-code", api: "anthropic-messages", id: "MiniMax-M4" },
			),
		).toBe(true);
		expect(portableReasoningIdentity("commandcode", "openai-completions", "minimax/minimax-m4")).toBeUndefined();
		expect(
			carriesReasoning(
				{ provider: "minimax", api: "anthropic-messages", model: "MiniMax-M4" },
				{ provider: "commandcode", api: "openai-completions", id: "minimax/minimax-m4" },
			),
		).toBe(false);
	});
});
