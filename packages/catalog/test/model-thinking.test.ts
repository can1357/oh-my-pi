import { describe, expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	clampThinkingLevelForModel,
	defaultSupportedEffort,
	getSupportedEfforts,
	mapEffortToAnthropicAdaptiveEffort,
	mapEffortToGoogleThinkingLevel,
	minimumSupportedEffort,
	requireSupportedEffort,
	resolveServedEffortForModel,
} from "@oh-my-pi/pi-catalog/model-thinking";
import type { Api, Model, ModelSpec, Provider, ThinkingConfig, ThinkingControlMode } from "@oh-my-pi/pi-catalog/types";

type Extra = Partial<Pick<ModelSpec<Api>, "name" | "baseUrl" | "reasoning" | "compat" | "thinking" | "requestModelId">>;

const FIREWORKS = "https://api.fireworks.ai/inference/v1";
const OPENROUTER = "https://openrouter.ai/api/v1";
const GO = "https://opencode.ai/zen/go/v1";
const ZEN = "https://opencode.ai/zen/v1";
const OLLAMA = "https://ollama.com";
const XAI = "https://api.x.ai/v1";
const VLLM = "http://127.0.0.1:8000/v1";
const MIN_TO_XHIGH = "minimal low medium high xhigh";
const LOW_TO_MAX = "low medium high xhigh max";
const STENCIL = "https://cloud.stencil.so/v1";
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function mk(id: string, api: Api, provider: Provider, extra: Extra = {}): Model<Api> {
	return buildModel({
		id,
		name: id,
		api,
		provider,
		baseUrl: "",
		reasoning: true,
		input: ["text"],
		cost: ZERO_COST,
		contextWindow: 200000,
		maxTokens: 32000,
		...extra,
	});
}

const claude = (id: string, provider: Provider = "anthropic") => mk(id, "anthropic-messages", provider);
const vertexClaude = (id: string) => claude(`${id}@default`, "google-vertex");
const bedrock = (id: string) => mk(id, "bedrock-converse-stream", "amazon-bedrock");
const completions = (id: string, provider: Provider, baseUrl: string, extra: Extra = {}) =>
	mk(id, "openai-completions", provider, { baseUrl, ...extra });
const openRouter = (id: string, extra: Extra = {}) =>
	mk(id, "openrouter", "openrouter", { baseUrl: OPENROUTER, ...extra });
const efforts = (tiers: string) => tiers.split(" ") as Effort[];
const th = (mode: ThinkingControlMode, tiers: string, extra: Partial<ThinkingConfig> = {}): ThinkingConfig => ({
	mode,
	efforts: efforts(tiers),
	...extra,
});
const stale = (extra: Partial<ThinkingConfig> = {}) => th("effort", MIN_TO_XHIGH, extra);
const label = (model: Model<Api>) => `${model.provider}/${model.id} via ${model.api}`;

const MIMO_MAP = { minimal: "low", xhigh: "high" };
const staleMimo = completions("mimo-v2.5-pro", "nanogpt", "https://nano-gpt.com/api/v1", {
	compat: { reasoningEffortMap: {} },
	thinking: stale({ effortMap: MIMO_MAP }),
});
const mimo = completions("mimo-v2.5-pro", "opencode-go", GO);
const openRouterMimo = openRouter("xiaomi/mimo-v2.5-pro");
const oxAlpha = completions("ox-alpha-free", "opencode-go", GO);
const qwenLlamaCpp = completions("qwen3.8-27b", "llama.cpp", "http://127.0.0.1:8080/v1");
const qwen36 = completions("qwen-3.6-27b", "llama.cpp", "http://localhost:8080/v1");
const customAdaptive = mk("claude-opus-5", "anthropic-messages", "ccs", {
	baseUrl: "https://ccs.example/anthropic",
	thinking: th("anthropic-adaptive", MIN_TO_XHIGH),
});
const customReasoner = mk("custom-reasoner", "openai-codex-responses", "custom", {
	baseUrl: "https://example.com",
	thinking: th("effort", "medium high"),
});

describe("derived thinking metadata", () => {
	type Row = [Model<Api>, ThinkingConfig | undefined];
	const each = (ids: string[], build: (id: string) => Model<Api>, expected: ThinkingConfig): Row[] =>
		ids.map(id => [build(id), expected]);
	const adaptiveMap = { low: "adaptive", medium: "adaptive", high: "adaptive" };
	const staleMinimaxMap = { minimal: "none", xhigh: "max" };
	const shiftedMap = { minimal: "low", low: "medium", medium: "high", high: "xhigh", xhigh: "max" };
	const oxAlphaThinking = th("effort", "low high max", { requiresEffort: true });
	const rows: Row[] = [
		[mk("gpt-5.1-codex-mini", "openai-codex-responses", "openai-codex"), th("effort", "medium high")],
		// MiniMax M2 is reasoning-first: thinking-off clamps.
		[completions("minimax-m2.7", "fireworks", FIREWORKS), th("effort", "low medium high", { requiresEffort: true })],
		[completions("gpt-oss-120b", "fireworks", FIREWORKS), th("effort", "low medium high")],
		[mimo, th("effort", "low medium high")],
		[openRouterMimo, th("effort", "low medium high")],
		// Explicit (cached) metadata stays authoritative; identity facts only fill omitted fields.
		[staleMimo, stale({ effortMap: MIMO_MAP })],
		[
			completions("minimax-m2.7", "fireworks", FIREWORKS, { thinking: stale({ effortMap: staleMinimaxMap }) }),
			stale({ effortMap: staleMinimaxMap, requiresEffort: true }),
		],
		[
			completions("gpt-oss-120b", "fireworks", FIREWORKS, { thinking: stale() }),
			stale({ effortMap: { minimal: "none" } }),
		],
		[
			openRouter("openai/gpt-5.6-terra", { thinking: stale({ effortMap: shiftedMap }) }),
			stale({ effortMap: shiftedMap }),
		],
		// Authored partial ladders win; rules backfill the omitted display fact.
		[
			mk("claude-opus-4-8", "anthropic-messages", "anthropic", { thinking: th("anthropic-adaptive", "low high") }),
			th("anthropic-adaptive", "low high", { supportsDisplay: true }),
		],
		// The `-reasoner` pair token backfills mandatory thinking onto an explicit ladder.
		[customReasoner, th("effort", "medium high", { requiresEffort: true })],
		// SAP hai-proxy version-first Claude ids.
		[
			claude("anthropic--claude-4.8-opus", "custom"),
			th("anthropic-adaptive", MIN_TO_XHIGH, { supportsDisplay: true }),
		],
		[claude("anthropic--claude-4.6-opus", "custom"), th("anthropic-adaptive", MIN_TO_XHIGH)],
		// #9349: the OpenCode gateway only takes low/high/max for ox-alpha; Zen's aliased id matches by display name.
		[oxAlpha, oxAlphaThinking],
		[completions("x-preview-f-free", "opencode-zen", ZEN, { name: "Ox Alpha Free (Unlimited)" }), oxAlphaThinking],
		// No ox-alpha signal (other Zen ids, other hosts, a name sharing only the prefix): shipped ladder untouched.
		[completions("hy3-preview-free", "opencode-zen", ZEN, { thinking: stale() }), stale()],
		[completions("stealth/ox-alpha", "kilo", "https://api.kilo.ai/api/gateway", { thinking: stale() }), stale()],
		[completions("hy3-preview-free", "opencode-zen", ZEN, { name: "Ox Alphabet", thinking: stale() }), stale()],
		[
			mk("gemini-3-pro-preview", "google-generative-ai", "google"),
			th("google-level", "low high", { requiresEffort: true }),
		],
		// No Gemini 4 Pro ships yet; a future one keeps the Pro ladder rather than Argon's.
		[mk("gemini-4-pro", "google-vertex", "google-vertex"), th("google-level", "low high", { requiresEffort: true })],
		[
			claude("MiniMax-M2.7", "minimax"),
			th("anthropic-adaptive", "low medium high", { effortMap: adaptiveMap, requiresEffort: true }),
		],
		[claude("MiniMax-M3", "minimax"), th("anthropic-adaptive", "low medium high", { effortMap: adaptiveMap })],
		// Z.ai's Anthropic proxy needs budget-effort so the encoder emits output_config.effort.
		[
			mk("glm-5.2", "anthropic-messages", "zai", { baseUrl: "https://api.z.ai/api/anthropic" }),
			th("anthropic-budget-effort", "high max"),
		],
		[
			completions("glm-5.2", "zhipu-coding-plan", "https://open.bigmodel.cn/api/coding/paas/v4", {
				compat: { thinkingFormat: "zai" },
			}),
			th("effort", "high max"),
		],
		[mk("glm-5.2", "ollama-chat", "ollama-cloud", { baseUrl: OLLAMA }), th("effort", "high max")],
		// The rule-authored GLM budget ladder survives a sparse compat override.
		[
			completions("glm-4.7", "zai", "https://api.z.ai/v1", { compat: { thinkingFormat: "zai" } }),
			th("budget", MIN_TO_XHIGH),
		],
		// Binary-thinking fallback derives from resolved compat, not the partial override.
		[
			completions("qwen/qwen3-32b", "openrouter", OPENROUTER, { compat: { supportsToolChoice: true } }),
			th("effort", "minimal low medium high"),
		],
		// Regression: dotted Bedrock Grok ids inherited budget + minimal..high.
		...each(["us.xai.grok-4.6", "xai.grok-4.6"], bedrock, th("effort", "low medium high xhigh")),
		// Bedrock Opus 5.5 gets the first-party xhigh/max ladder.
		[
			bedrock("us.anthropic.claude-opus-5-5"),
			th("anthropic-adaptive", LOW_TO_MAX, { supportsDisplay: true, prefixBinding: true }),
		],
		[mk("gpt-5.6-sol", "openai-codex-responses", "openai-codex"), th("effort", LOW_TO_MAX)],
		[mk("gpt-5.5", "openai-responses", "openai"), th("effort", "low medium high xhigh")],
		// Reasoners without an effort dial carry no ladder.
		[mk("grok-build", "openai-responses", "xai-oauth", { compat: { supportsReasoningEffort: false } }), undefined],
		[completions("longcat-2.5-preview-free", "opencode-go", GO), undefined],
		// Non-reasoning models drop authored thinking; empty or mode-only explicit metadata re-derives.
		[
			mk("plain-model", "openai-responses", "custom", { reasoning: false, thinking: th("effort", "high") }),
			undefined,
		],
		[
			mk("gpt-5.2-codex", "openai-codex-responses", "openai-codex", { thinking: { mode: "effort", efforts: [] } }),
			th("effort", "low medium high xhigh"),
		],
		[
			mk("gpt-5", "openai-completions", "openai", { thinking: { mode: "effort" } as ThinkingConfig }),
			th("effort", "minimal low medium high"),
		],
		// Official Qwen 3.8 template: exactly low/medium/xhigh, and `enable_thinking: false` raises.
		[qwenLlamaCpp, th("effort", "low medium xhigh", { requiresEffort: true })],
		[
			completions("qwen3.8-27b", "vllm", VLLM, { thinking: th("effort", "minimal low medium high") }),
			th("effort", "minimal low medium high", { requiresEffort: true }),
		],
		// Qwen4 template: low/high/xhigh, and `medium` raises (#22030).
		...(["lm-studio", "vllm"] satisfies Provider[]).map((provider): Row => [
			completions("Qwen4-35B-A3B-Q4_K_M.gguf", provider, VLLM),
			th("effort", "low high xhigh", { requiresEffort: true }),
		]),
		// llama.cpp's Qwen4 template accepts off (#23180).
		[completions("Qwen4-35B-A3B-Q4_K_M.gguf", "llama.cpp", VLLM), th("effort", "low high xhigh")],
	];
	for (const [model, expected] of rows) it(label(model), () => expect(model.thinking).toEqual(expected));
});

describe("effort ladder and wire map", () => {
	type Row = [Model<Api>, string, Record<string, string>?];
	const each = (
		ids: string[],
		build: (id: string) => Model<Api>,
		tiers: string,
		map?: Record<string, string>,
	): Row[] => ids.map(id => [build(id), tiers, map]);
	const deepseekV4 = { mode: "effort" as const, efforts: efforts("low high max") };
	// DeepSeek V4 folds the unserved medium/xhigh into high instead of clamping down.
	const deepseekFold = { medium: "high", xhigh: "high" };
	const rows: Row[] = [
		[completions("glm-5.1", "fireworks", FIREWORKS), MIN_TO_XHIGH, { minimal: "none" }],
		[completions("qwen/qwen3-32b", "groq", "https://api.groq.com/openai/v1"), "low medium high"],
		// Explicit compat overrides win over identity-derived wire values.
		[
			completions("deepseek-v4-flash", "deepseek", "https://api.deepseek.com/v1", {
				compat: { reasoningEffortMap: { max: "max-plus" } },
			}),
			"low high max",
			{ max: "max-plus", ...deepseekFold },
		],
		// OpenRouter-hosted Anthropic models carry wire-exact adaptive ladders.
		[completions("anthropic/claude-opus-4.7", "openrouter", OPENROUTER), LOW_TO_MAX],
		[mk("anthropic/claude-opus-4.6", "openai-completions", "openrouter"), "low medium high max"],
		[mk("anthropic/claude-sonnet-4.6", "openai-completions", "openrouter"), "minimal low medium high"],
		[mk("anthropic/claude-sonnet-5", "openai-completions", "openrouter"), LOW_TO_MAX],
		// GLM-5.2 per host: Z.ai only does none/high/max; Fireworks keeps lower tiers plus a real max;
		// OpenRouter rejects max and treats xhigh as its top tier.
		[completions("glm-5.2", "zai", "https://api.z.ai/api/paas/v4"), "high max"],
		[completions("glm-5.2", "fireworks", FIREWORKS), "minimal low medium high max", { minimal: "none" }],
		[openRouter("z-ai/glm-5.2"), MIN_TO_XHIGH],
		// #8334: Ollama Cloud keeps the DeepSeek contract; V3.x reasoners top out at high/max.
		...each(
			["deepseek-v4-flash", "deepseek-v4-flash:0731", "deepseek-v4-pro"],
			id => mk(id, "ollama-chat", "ollama-cloud", { baseUrl: OLLAMA }),
			"low high max",
			deepseekFold,
		),
		[mk("deepseek-v3.2", "ollama-chat", "ollama-cloud", { baseUrl: OLLAMA }), "high max"],
		// #9134: the ladder is a model property, also on the Responses transport.
		[mk("deepseek-v4-flash", "openai-responses", "opencode-go", { baseUrl: GO }), "low high max", deepseekFold],
		[completions("deepseek-v4-pro", "opencode-go", GO), "low high max", deepseekFold],
		[completions("space-bunny-free", "opencode-go", GO), LOW_TO_MAX],
		// #8517: the discovered dated SKU keeps its ladder (route suffix too); the undated route stays high-only.
		[openRouter("deepseek/deepseek-v4-pro-0813", { thinking: deepseekV4 }), "low high max", deepseekFold],
		[openRouter("deepseek/deepseek-v4-pro-0813:nitro", { thinking: deepseekV4 }), "low high max", deepseekFold],
		[openRouter("deepseek/deepseek-v4-pro"), "high", deepseekFold],
		// The fold only aliases: a host that publishes medium keeps sending it.
		[
			openRouter("deepseek/deepseek-v4-flash", { thinking: th("effort", "minimal low medium high xhigh") }),
			"minimal low medium high xhigh",
		],
		// #10543: Gemini 3.7+ Flash drops minimal only on direct google-level transports.
		[mk("gemini-3.7-flash", "google-vertex", "google-vertex"), "low medium high"],
		[mk("gemini-3.8-flash", "google-generative-ai", "google"), "low medium high"],
		[mk("gemini-3.6-flash", "google-vertex", "google-vertex"), "minimal low medium high"],
		[
			completions("google/gemini-3.7-flash", "deepinfra", "https://api.deepinfra.com/v1/openai"),
			"minimal low medium high",
		],
		// Opus 4.6 has no xhigh; 4.7+ takes the five-tier scale; Bedrock Converse stays four-tier; Sonnet 4.6 tops at high.
		[claude("claude-opus-4.6"), "low medium high max"],
		[claude("claude-opus-4.7"), LOW_TO_MAX],
		[bedrock("us.anthropic.claude-opus-4-7"), "low medium high max"],
		[claude("claude-sonnet-4.6"), "low medium high"],
		...each(["global.anthropic.claude-fable-5-1", "us-gov.anthropic.claude-fable-5-1"], bedrock, LOW_TO_MAX),
		[bedrock("global.anthropic.claude-fable-5"), "low medium high max"],
		// A custom anthropic-messages provider may declare minimal (#10994).
		[customAdaptive, MIN_TO_XHIGH],
		// First-party Grok: 4.5 has no xhigh; 4.6 and multi-agent expose it unremapped.
		[mk("grok-4.5", "openai-responses", "xai", { baseUrl: XAI }), "minimal low medium high", { minimal: "low" }],
		[mk("grok-4.6", "openai-responses", "xai-oauth", { baseUrl: XAI }), MIN_TO_XHIGH, { minimal: "low" }],
		...each(
			["grok-4.20-multi-agent-beta-latest", "grok-4.20-multi-agent-0309"],
			id => mk(id, "openai-responses", "xai", { baseUrl: XAI }),
			MIN_TO_XHIGH,
			{ minimal: "low" },
		),
		// Grok 5 tops out at max and has no xhigh; xAI's model list does not flag it as reasoning.
		[
			mk("grok-5-beta", "openai-responses", "xai", { baseUrl: XAI, reasoning: undefined }),
			"minimal low medium high max",
			{ minimal: "low" },
		],
		[completions("xai/grok-5-beta", "stencil", STENCIL), "minimal low medium high max", { minimal: "low" }],
		// Hosted Qwen keeps the generic ladder; pre-3.8 templates only toggle thinking (#13454);
		// local Ollama renders its own templates.
		[completions("qwen3.8-27b", "nanogpt", "https://nano-gpt.com/api/v1"), "minimal low medium high"],
		[qwen36, "high"],
		[completions("qwen3.8-27b", "ollama", "http://127.0.0.1:11434/v1"), "low medium high max"],
		// Devin routes effort to sibling ids, never a wire field: no effort map may attach.
		[
			mk("gpt-5-6-sol", "devin-agent", "devin", {
				baseUrl: "https://server.codeium.com",
				thinking: th("effort", LOW_TO_MAX, {
					effortRouting: { off: "gpt-5-6-sol-none", max: "gpt-5-6-sol-max" },
				}),
			}),
			LOW_TO_MAX,
		],
	];
	for (const [model, tiers, effortMap] of rows) {
		it(label(model), () => {
			expect({ efforts: getSupportedEfforts(model), effortMap: model.thinking?.effortMap }).toEqual({
				efforts: efforts(tiers),
				effortMap,
			});
		});
	}
});

describe("thinking transport mode", () => {
	const rows: [Model<Api>, ThinkingControlMode][] = [
		// Opus 4.5 takes output_config.effort with budget_tokens; Sonnet/Haiku 4.5 reject it (#3497).
		[claude("claude-opus-4-5"), "anthropic-budget-effort"],
		[bedrock("us.anthropic.claude-opus-4-5-20251101"), "anthropic-budget-effort"],
		[claude("claude-sonnet-4-5"), "budget"],
		[claude("claude-haiku-4-5"), "budget"],
		[bedrock("us.anthropic.claude-sonnet-4-5-20250929"), "budget"],
		[claude("claude-opus-4.6"), "anthropic-adaptive"],
		[claude("claude-sonnet-5"), "anthropic-adaptive"],
		[bedrock("global.anthropic.claude-sonnet-5"), "anthropic-adaptive"],
		[bedrock("global.anthropic.claude-mythos-5"), "anthropic-adaptive"],
		// Bedrock serves GPT-5.x through OpenAI's schema, which rejects Anthropic's budget block;
		// gpt-oss is not a `gpt-<digits>` id and keeps budget, as does Grok 4.3.
		[bedrock("global.openai.gpt-5.6-luna"), "effort"],
		[bedrock("openai.gpt-oss-120b"), "budget"],
		[bedrock("xai.grok-4.3"), "budget"],
	];
	for (const [model, mode] of rows) it(label(model), () => expect(model.thinking?.mode).toBe(mode));
});

describe("thinking wire flags", () => {
	type Flag = "requiresEffort" | "supportsDisplay" | "prefixBinding";
	const pro31 = (extra: Partial<ThinkingConfig> = {}) =>
		mk("gemini-3.1-pro-preview", "google-generative-ai", "google", {
			thinking: th("google-level", "low high", extra),
		});
	const rows: [Model<Api>, Flag, boolean | undefined][] = [
		// Gemini 3.x needs reasoning on any provider; explicit pre-flag metadata is backfilled, explicit false wins.
		[completions("google/gemini-3.5-flash", "openrouter", OPENROUTER), "requiresEffort", true],
		[mk("gemini-2.5-flash", "google-generative-ai", "google"), "requiresEffort", undefined],
		[pro31(), "requiresEffort", true],
		[pro31({ requiresEffort: false }), "requiresEffort", false],
		// Reasoning-only families and thinking-variant orphans; negated tokens name the non-thinking SKU.
		[completions("openai/o3-mini", "openrouter", OPENROUTER), "requiresEffort", true],
		[mk("kimi-k2-thinking", "openai-completions", "venice"), "requiresEffort", true],
		[mk("deepseek-reasoner", "openai-completions", "deepseek"), "requiresEffort", true],
		[mk("deepseek-non-thinking-v3.2-exp", "openai-completions", "aimlapi"), "requiresEffort", undefined],
		// Gemini 2.5 Pro floors thinkingBudget at 128; Flash keeps the off switch.
		[mk("gemini-2.5-pro", "google-generative-ai", "google"), "requiresEffort", true],
		// Adaptive display: Opus 4.7+ (dotted or dashed), Sonnet 5+, Fable/Mythos 5; dated ids stay Opus 4.0.
		[claude("claude-opus-4.6"), "supportsDisplay", undefined],
		[claude("claude-opus-4-7"), "supportsDisplay", true],
		[claude("claude-opus-4.7"), "supportsDisplay", true],
		[claude("claude-opus-4-20250514"), "supportsDisplay", undefined],
		[claude("claude-fable-5"), "supportsDisplay", true],
		[bedrock("global.anthropic.claude-fable-5"), "supportsDisplay", true],
		[claude("claude-sonnet-5"), "supportsDisplay", true],
		[claude("claude-fable-5-1"), "prefixBinding", true],
		[claude("claude-fable-5-1", "google-vertex"), "prefixBinding", true],
		[bedrock("global.anthropic.claude-fable-5-1-v1:0"), "prefixBinding", true],
	];
	for (const [model, flag, value] of rows)
		it(`${label(model)}: ${flag}`, () => expect(model.thinking?.[flag]).toBe(value));

	it("keeps explicit wire facts, including false, when the authored ladder matches the wire truth", () => {
		const pinned = mk("claude-opus-4-8", "anthropic-messages", "anthropic", {
			thinking: th("anthropic-adaptive", LOW_TO_MAX, { effortMap: { max: "ultra" }, supportsDisplay: false }),
		});
		expect(pinned.thinking?.effortMap).toEqual({ max: "ultra" });
		expect(pinned.thinking?.supportsDisplay).toBe(false);
	});
});

describe("thinking-related compat", () => {
	type Row = [Model<Api>, Record<string, unknown>];
	const compaction = (value: boolean, models: Model<Api>[]): Row[] =>
		models.map(model => [model, { supportsServerCompaction: value }]);
	const rows: Row[] = [
		[mimo, { reasoningEffortMap: MIMO_MAP }],
		[openRouterMimo, { reasoningEffortMap: MIMO_MAP }],
		[staleMimo, { reasoningEffortMap: MIMO_MAP }],
		[mk("grok-4.6", "openai-responses", "xai", { baseUrl: XAI }), { reasoningEffortMap: { minimal: "low" } }],
		// Grok hosts drop the effort unless the revision takes the dial; no map entry may lower Grok 5's max.
		...[
			mk("grok-5-beta", "openai-responses", "xai", { baseUrl: XAI }),
			completions("xai/grok-5-beta", "stencil", STENCIL),
			completions("grok-5-beta", "custom-gateway", "https://gateway.example/v1"),
		].map((model): Row => [
			model,
			{
				supportsReasoningEffort: true,
				omitReasoningEffort: false,
				reasoningEffortMap: { minimal: "low", xhigh: "high" },
			},
		]),
		[
			claude("claude-fable-5-1"),
			{
				supportsThinkingBindingControls: true,
				supportsMidConversationToolChanges: true,
				supportsPerMessageEffort: true,
				supportsTurnScopedSystem: true,
			},
		],
		[bedrock("global.anthropic.claude-fable-5-1-v1:0"), { supportsThinkingBindingControls: true }],
		// Vertex rejects binding controls and per-message effort for lines the Claude API accepts them on.
		...["claude-sonnet-5-5", "claude-fable-5-1"].flatMap((id): Row[] => [
			[claude(id), { supportsThinkingBindingControls: true, supportsPerMessageEffort: true }],
			[vertexClaude(id), { supportsThinkingBindingControls: false, supportsPerMessageEffort: false }],
		]),
		// Stencil Cloud passes the controls' betas on, except the one for tools defined inside a message.
		...["fable-5-2", "haiku-5-5", "opus-5-5", "opus-5-6", "sonnet-5-5", "sonnet-5-6"].map((id): Row => [
			claude(`anthropic/claude-${id}`, "stencil"),
			{
				supportsThinkingBindingControls: true,
				supportsMidConversationSystem: true,
				supportsTurnScopedSystem: true,
				supportsMidConversationToolChanges: true,
				supportsPerMessageEffort: true,
				supportsThinkingDisplayTitles: true,
				toolRedefinition: undefined,
			},
		]),
		[claude("claude-opus-5"), { supportsPerMessageEffort: true }],
		[vertexClaude("claude-opus-5"), { supportsPerMessageEffort: false }],
		// Vertex rejects tool_removal but accepts mid-conversation system.
		...["claude-opus-4-8", "claude-fable-5"].flatMap((id): Row[] => [
			[claude(id), { supportsMidConversationToolChanges: true }],
			[vertexClaude(id), { supportsMidConversationToolChanges: false, supportsMidConversationSystem: true }],
		]),
		[claude("claude-sonnet-5"), { supportsMidConversationSystem: false }],
		[claude("claude-opus-4-8"), { supportsMidConversationSystem: true }],
		[claude("claude-sonnet-4-5"), { supportsSamplingParams: true }],
		[claude("claude-opus-4.7"), { supportsSamplingParams: false }],
		[claude("claude-fable-5"), { supportsSamplingParams: false }],
		// #5606: OpenAI reasoning models reject sampling params (Copilot gpt-5.6 was the reported failure).
		[
			mk("gpt-5.6-luna", "openai-responses", "github-copilot", { baseUrl: "https://api.githubcopilot.com" }),
			{ supportsSamplingParams: false },
		],
		[mk("gpt-5-mini", "openai-completions", "openai"), { supportsSamplingParams: false }],
		[mk("gpt-5-chat-latest", "openai-responses", "openai"), { supportsSamplingParams: false }],
		[mk("o3-mini", "openai-responses", "openai"), { supportsSamplingParams: false }],
		[mk("gpt-4o", "openai-responses", "openai", { reasoning: false }), { supportsSamplingParams: true }],
		[mk("kimi-k2.6", "openai-completions", "moonshot"), { supportsSamplingParams: true }],
		...compaction(
			true,
			["claude-opus-4-6", "claude-sonnet-4-6", "claude-sonnet-5", "claude-fable-5", "claude-mythos-5"].map(id =>
				claude(id),
			),
		),
		...compaction(
			false,
			["claude-haiku-4-5", "claude-sonnet-4-5", "claude-opus-4-5", "claude-opus-4-1"].map(id => claude(id)),
		),
		// Vertex/Bedrock Messages deployments share the policy; Bedrock Converse's Haiku 4.5 case must not leak to Messages.
		...compaction(true, [
			...["google-vertex", "amazon-bedrock", "bedrock-mantle"].map(provider =>
				claude("claude-sonnet-4-6", provider),
			),
			...["claude-fable-5", "claude-mythos-5", "claude-mythos-preview"].map(id => claude(id, "amazon-bedrock")),
		]),
		...compaction(false, [claude("claude-sonnet-4-6", "opencode-zen"), claude("claude-haiku-4-5", "amazon-bedrock")]),
		// Bedrock Runtime: model-card-supported revisions only, explicit compat winning.
		...compaction(
			true,
			[
				"global.anthropic.claude-haiku-4-5-20251001-v1:0",
				"global.anthropic.claude-haiku-5-5",
				"global.anthropic.claude-sonnet-5",
				"global.anthropic.claude-opus-4-7",
				"global.anthropic.claude-opus-5-5",
			].map(bedrock),
		),
		...compaction(
			false,
			[
				"global.anthropic.claude-opus-4-6-v1",
				"global.anthropic.claude-haiku-4-6",
				"global.anthropic.claude-sonnet-4-6",
				"global.anthropic.claude-sonnet-4-5-20250929-v1:0",
				"global.anthropic.claude-opus-5-1",
				"global.anthropic.claude-fable-5",
				"global.anthropic.claude-mythos-5",
				"global.anthropic.claude-mythos-preview",
				"global.amazon.nova-pro-v1:0",
			].map(bedrock),
		),
		[
			mk("global.anthropic.claude-opus-5-5", "bedrock-converse-stream", "amazon-bedrock", {
				compat: { supportsServerCompaction: false },
			}),
			{ supportsServerCompaction: false },
		],
		// Generic chat-template dialect derives its thinking-off wire mode.
		[
			completions("deepseek-flash-v4", "yolo-auto", "https://yolo-auto.com/v1", {
				compat: { supportsReasoningEffort: true, thinkingFormat: "chat-template" },
				thinking: th("effort", "minimal low medium high xhigh max"),
			}),
			{ thinkingFormat: "chat-template", reasoningDisableMode: "chat-template-thinking-false" },
		],
		// Qwen 3.8 template ladder: local llama.cpp/vLLM only; vLLM keeps its engine chat-template dialect.
		[qwenLlamaCpp, { qwenTemplateReasoningEffort: true }],
		[
			completions("qwen3.8-27b", "vllm", VLLM),
			{
				thinkingFormat: "chat-template",
				reasoningDisableMode: "chat-template-thinking-false",
				qwenTemplateReasoningEffort: true,
			},
		],
		[completions("qwen3.8-27b", "nanogpt", "https://nano-gpt.com/api/v1"), { qwenTemplateReasoningEffort: false }],
		[qwen36, { qwenTemplateReasoningEffort: false }],
		[completions("qwen3.8-27b", "ollama", "http://127.0.0.1:11434/v1"), { qwenTemplateReasoningEffort: false }],
	];
	for (const [model, expected] of rows) {
		it(`${label(model)}: ${Object.keys(expected).join(", ")}`, () => {
			const compat: Record<string, unknown> = { ...model.compat };
			const actual: Record<string, unknown> = {};
			for (const key in expected) actual[key] = compat[key];
			expect(actual).toEqual(expected);
		});
	}
});

describe("Gemini 4", () => {
	it("drives every line with its thinkingLevel ladder on direct Google transports, whatever discovery says", () => {
		// Google documents LOW/MEDIUM/HIGH for Argon/Carbon, xhigh for Hydrogen, and minimal..xhigh for Helium.
		const expectedLadders = {
			"gemini-4-argon": "low medium high",
			"gemini-4-argon-cyber-permissive": "low medium high",
			"gemini-4-hydrogen": "low medium high xhigh",
			"gemini-helium": MIN_TO_XHIGH,
			"gemini-4-helium": MIN_TO_XHIGH,
		} as const;
		for (const id in expectedLadders) {
			const ladder = expectedLadders[id as keyof typeof expectedLadders];
			for (const [provider, api] of [
				["google-vertex", "google-vertex"],
				["google", "google-generative-ai"],
			] as const) {
				// `reasoning: false` mirrors Gemini API discovery, which infers non-reasoning from the id.
				for (const reasoning of [true, false]) {
					const model = mk(id, api, provider, { reasoning });
					expect(model.reasoning).toBe(true);
					expect(model.thinking?.mode).toBe("google-level");
					expect(getSupportedEfforts(model)).toEqual(efforts(ladder));
					expect(mapEffortToGoogleThinkingLevel(Effort.Medium, model)).toBe("MEDIUM");
				}
			}
		}
	});

	it("relies on the KDL effort list for Command Code, which carries no reasoning metadata", () => {
		for (const id of ["google/gemini-4-argon", "google/gemini-4-carbon"]) {
			const model = completions(id, "commandcode", "https://api.commandcode.ai/provider/v1", { reasoning: false });
			expect(model.reasoning).toBe(true);
			expect(getSupportedEfforts(model)).toEqual(efforts("low medium high"));
		}
	});
});

describe("Claude Haiku 5.5 discovery", () => {
	it("materializes a bare /v1/models row as adaptive and priced", () => {
		const haiku55 = buildModel({
			id: "claude-haiku-5-5",
			name: "claude-haiku-5-5",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com/v1",
			reasoning: false,
			input: ["text"],
			cost: ZERO_COST,
			contextWindow: null,
			maxTokens: null,
		});

		expect(haiku55.reasoning).toBe(true);
		expect(haiku55.thinking).toEqual(
			th("anthropic-adaptive", LOW_TO_MAX, { supportsDisplay: true, prefixBinding: true }),
		);
		expect(mapEffortToAnthropicAdaptiveEffort(haiku55, Effort.Max)).toBe("max");
		expect(haiku55.compat).toMatchObject({
			supportsSamplingParams: false,
			supportsForcedToolChoice: true,
			supportsBetweenToolsThinking: false,
		});
		expect(haiku55.input).toEqual(["text", "image"]);
		expect(haiku55.contextWindow).toBe(1_000_000);
		expect(haiku55.maxTokens).toBe(128_000);
		expect(haiku55.cost).toMatchObject({
			input: 0.1,
			output: 0.5,
			longContext: { inputThreshold: 100_000, input: 0.5, output: 2.5 },
		});
	});
});

describe("model thinking runtime helpers", () => {
	const gateway = (tiers: string, effortMap: Record<string, string>) =>
		mk("example-route", "openai-completions", "example-gateway", { thinking: th("effort", tiers, { effortMap }) });

	const clampRows: [string, Model<Api>, Effort, Effort | undefined][] = [
		["climbs down to the nearest served tier", mimo, Effort.XHigh, Effort.High],
		["floors below-ladder requests at the lowest tier", mimo, Effort.Minimal, Effort.Low],
		[
			"keeps a served tier",
			openRouter("deepseek/deepseek-v4-pro-0813:nitro", { thinking: th("effort", "low high max") }),
			Effort.Max,
			Effort.Max,
		],
		["climbs down past a missing tier", oxAlpha, Effort.Medium, Effort.Low],
		["climbs down from xhigh on a gapped ladder", oxAlpha, Effort.XHigh, Effort.High],
		["clamps max onto xhigh", bedrock("xai.grok-4.6"), Effort.Max, Effort.XHigh],
		["never ranks persistent above max", gateway("low high max", {}), Effort.Persistent, undefined],
		[
			"uses the declared default when persistent is unavailable",
			completions("example", "example", VLLM, {
				thinking: th("effort", "low high max", { defaultLevel: Effort.High }),
			}),
			Effort.Persistent,
			Effort.High,
		],
		["clamps from explicit metadata instead of the id", customReasoner, Effort.Minimal, Effort.Medium],
		// Qwen 3.8: xhigh is a deliberate opt-in, so high floors to medium.
		["keeps xhigh opt-in on the Qwen 3.8 ladder", qwenLlamaCpp, Effort.High, Effort.Medium],
		["collapses every selection onto a single on-rung", qwen36, Effort.Low, Effort.High],
		[
			"returns undefined without an effort dial",
			completions("longcat-2.5-preview-free", "opencode-go", GO),
			Effort.High,
			undefined,
		],
		[
			"forces off for non-reasoning models",
			mk("plain-model", "openai-responses", "openai", { reasoning: false }),
			Effort.High,
			undefined,
		],
		[
			"follows an effortMap alias to a served tier",
			gateway("low high max", { medium: "high" }),
			Effort.Medium,
			Effort.High,
		],
		[
			"folds medium into high on the bundled DeepSeek V4 ladder",
			getBundledModel("stencil", "deepseek/deepseek-v4.1-flash"),
			Effort.Medium,
			Effort.High,
		],
		[
			"climbs down when the alias names an unserved tier",
			gateway("low high", { medium: "max" }),
			Effort.Medium,
			Effort.Low,
		],
		// Honouring `medium → high` would serialize `max` because the map sends `high` on.
		[
			"climbs down when the map remaps the alias target again",
			gateway("low high max", { medium: "high", high: "max" }),
			Effort.Medium,
			Effort.Low,
		],
	];
	for (const [name, model, requested, expected] of clampRows) {
		it(`clampThinkingLevelForModel ${name}`, () =>
			expect(clampThinkingLevelForModel(model, requested)).toBe(expected));
	}

	it("does not copy Codex persistent mode to another Responses provider", () => {
		const model = mk("gpt-6.3-astra", "openai-responses", "openai", {
			thinking: th("effort", "low high persistent", { effortMap: { persistent: "disabled" } }),
		});
		expect(getSupportedEfforts(model)).toEqual([Effort.Low, Effort.High]);
		expect(model.thinking?.effortMap).toBeUndefined();
	});

	it("resolves effort aliases to served tiers without clamping unsupported levels", () => {
		const model = gateway("low high max", { medium: "high", xhigh: "max" });
		expect(resolveServedEffortForModel(model, Effort.XHigh)).toBe(Effort.Max);
		expect(resolveServedEffortForModel(model, Effort.Medium)).toBe(Effort.High);
		expect(resolveServedEffortForModel(model, Effort.Max)).toBe(Effort.Max);
		expect(resolveServedEffortForModel(model, Effort.Minimal)).toBeUndefined();
	});

	it("requireSupportedEffort returns served tiers and names the ladder when rejecting", () => {
		const codexMini = mk("gpt-5.1-codex-mini", "openai-codex-responses", "openai-codex");
		expect(requireSupportedEffort(completions("space-bunny-free", "opencode-go", GO), Effort.Max)).toBe(Effort.Max);
		expect(() => requireSupportedEffort(codexMini, Effort.Low)).toThrow(/Supported efforts: medium, high/);
		// Un-built reasoning specs carry no ladder.
		const spec = { id: "broken-reasoner", provider: "custom", reasoning: true } as ModelSpec<"openai-responses">;
		expect(() => requireSupportedEffort(spec, Effort.High)).toThrow(/not supported/);
	});

	it("picks the floor in canonical order and defaults to the tier routed to requestModelId (#9478)", () => {
		expect(minimumSupportedEffort(completions("google/gemini-3.5-flash", "openrouter", OPENROUTER))).toBe(
			Effort.Minimal,
		);
		expect(minimumSupportedEffort(qwenLlamaCpp)).toBe(Effort.Low);
		const grok = mk("cursor-grok-4.6", "cursor-agent", "cursor", {
			requestModelId: "cursor-grok-4.6-medium",
			thinking: th("effort", "low medium high xhigh", {
				requiresEffort: true,
				effortRouting: { low: "cursor-grok-4.6-low", medium: "cursor-grok-4.6-medium" },
			}),
		});
		expect(defaultSupportedEffort(grok)).toBe(Effort.Medium);
		expect(minimumSupportedEffort(grok)).toBe(Effort.Low);
		expect(defaultSupportedEffort(customReasoner)).toBe(Effort.Medium);
	});

	it("maps efforts to Google thinkingLevel, sending LOW for minimal when a collapsed family aliases it onto -low", () => {
		const collapsed = mk("gemini-3.7-flash", "google-generative-ai", "google", {
			thinking: th("google-level", "minimal low medium high", {
				effortRouting: { minimal: "gemini-3.7-flash-low", low: "gemini-3.7-flash-low" },
			}),
		});
		expect(mapEffortToGoogleThinkingLevel(Effort.Low)).toBe("LOW");
		expect(mapEffortToGoogleThinkingLevel(Effort.High)).toBe("HIGH");
		expect(mapEffortToGoogleThinkingLevel(Effort.Minimal)).toBe("MINIMAL");
		expect(mapEffortToGoogleThinkingLevel(Effort.Minimal, collapsed)).toBe("LOW");
		expect(mapEffortToGoogleThinkingLevel(Effort.Low, collapsed)).toBe("LOW");
	});

	// `null` = rejected as not supported.
	const adaptiveRows: [Model<Api>, Effort, string | null][] = [
		[claude("MiniMax-M3", "minimax"), Effort.High, "adaptive"],
		[claude("claude-opus-4.6"), Effort.XHigh, null],
		[claude("claude-mythos-5"), Effort.XHigh, "xhigh"],
		[claude("claude-sonnet-4.6"), Effort.Max, null],
		[bedrock("us.anthropic.claude-fable-5-1"), Effort.Minimal, null],
		[bedrock("us.anthropic.claude-fable-5-1"), Effort.XHigh, "xhigh"],
		[bedrock("us.anthropic.claude-fable-5-1"), Effort.Max, "max"],
		[bedrock("global.anthropic.claude-fable-5"), Effort.XHigh, null],
		// #10994: the adaptive wire has no minimal tier, so a custom ladder's minimal clamps to low.
		[customAdaptive, Effort.Minimal, "low"],
		[customAdaptive, Effort.High, "high"],
	];
	for (const [model, effort, expected] of adaptiveRows) {
		it(`mapEffortToAnthropicAdaptiveEffort ${label(model)}: ${effort}`, () => {
			if (expected === null)
				expect(() => mapEffortToAnthropicAdaptiveEffort(model, effort)).toThrow(/not supported/);
			else expect(mapEffortToAnthropicAdaptiveEffort(model, effort) as string).toBe(expected);
		});
	}
});
