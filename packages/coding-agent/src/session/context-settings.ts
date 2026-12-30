import { isRecord } from "@oh-my-pi/pi-utils";
import {
	type AgentCompactionThresholdOverride,
	validateModelCompactionThresholds,
} from "../config/compaction-threshold";
import { modelSelectorKeyError } from "../config/model-selector";
import { combine, register, type SettingValueOf } from "../config/registry";
import {
	COMPACTION_METHOD_CHOICES,
	DEFAULT_COMPACTION_METHOD_ORDER,
	DEFAULT_IDLE_COMPACTION_METHOD_ORDER,
} from "./compaction/registry";
import { SHAPE_VARIANT_NAMES } from "@oh-my-pi/snapcompact";

const EMPTY_STRING_ARRAY: string[] = [];
const EMPTY_MODEL_COMPACTION_THRESHOLDS: Record<string, AgentCompactionThresholdOverride> = {};
const EMPTY_IDLE_MODEL_OVERRIDES: Record<string, boolean | null> = {};

export const cfgWorkspaceAdditionalDirectories = register({
	id: "workspace.additionalDirectories",
	type: "array",
	default: EMPTY_STRING_ARRAY,
	ui: {
		tab: "context",
		group: "General",
		label: "Additional Workspace Dirs",
		description:
			"Extra workspace directories added to every session as additional roots (multi-root workspace). Managed live via /add-dir and /remove-dir. Paths resolve relative to cwd; absolute paths recommended. The agent is told these roots exist and can read/grep/glob them.",
	},
});

/** Built-in context filenames. Listing them in `contextFiles.extra` would load a second copy or bypass one-per-depth shadowing. */
const BUILTIN_CONTEXT_FILE_NAMES: Record<string, true> = {
	"agents.md": true,
	"claude.md": true,
};

/** Why `entry` is not a valid `contextFiles.extra` name; undefined for a plain, non-built-in file name. */
function contextFileNameError(entry: unknown): string | undefined {
	if (typeof entry !== "string") return `contextFiles.extra entries must be strings (${String(entry)})`;
	const name = entry.trim();
	if (name === "") return "contextFiles.extra entries must not be empty";
	if (BUILTIN_CONTEXT_FILE_NAMES[name.toLowerCase()] === true) {
		return `contextFiles.extra cannot list a built-in context file (${name})`;
	}
	if (name === "." || name === ".." || name.includes("/") || name.includes("\\") || name.includes("\0")) {
		return `contextFiles.extra entries must be file names, not paths (${name})`;
	}
	return undefined;
}

/** Extra instruction filenames discovered in addition to AGENTS.md / CLAUDE.md. */
export const cfgContextFilesExtra = register({
	id: "contextFiles.extra",
	type: "array",
	default: EMPTY_STRING_ARRAY,
	ui: {
		tab: "context",
		group: "General",
		label: "Extra Context Files",
		editor: "json",
		description:
			'Extra instruction filenames loaded beside AGENTS.md. Use a JSON list of names, not paths, e.g. ["AGENTS.local.md"]; [] disables extras. Start a new session to load them.',
		condition: "contextFilesExtraNotProject",
	},
	validate: raw => {
		if (raw === undefined) return;
		if (!Array.isArray(raw)) throw new Error("contextFiles.extra must be a list of file names");
		for (const entry of raw) {
			const error = contextFileNameError(entry);
			if (error !== undefined) throw new Error(error);
		}
	},
});

// ────────────────────────────────────────────────────────────────────────
// Context
// ────────────────────────────────────────────────────────────────────────

export const cfgApplyToolChangesImmediately = register({
	id: "context.applyToolChangesImmediately",
	type: "boolean",
	default: false,
	ui: {
		tab: "context",
		group: "General",
		label: "Apply Tool Changes Immediately",
		description:
			"Enabling, disabling or connecting tools and MCP servers reaches the model at once. Each change rewrites the cached prompt prefix, so the next request pays full input price (a prompt cache break). Off holds changes while the cache is warm and tells the model what changed; they apply at the next refresh, compaction, or /reload. Models whose prompt cache does not expire apply changes immediately either way.",
	},
});

// Context promotion
export const cfgContextPromotionEnabled = register({
	id: "contextPromotion.enabled",
	type: "boolean",
	default: false,
	ui: {
		tab: "context",
		group: "General",
		label: "Auto-Promote Context",
		description:
			"Promote to the model's contextPromotionTarget on context overflow instead of compacting. Retry fallback switches are controlled by Retry Model Fallback",
	},
});

// Opt in to advertised maximum context windows and premium long-context
// tiers. Off preserves default windows and caps premium models before
// requests cross into their higher pricing tier.
export const cfgExtendedContext = register({
	id: "extendedContext",
	type: "boolean",
	default: false,
	ui: {
		tab: "context",
		group: "General",
		label: "Extended Context",
		description:
			"Use larger context windows where supported; may incur premium pricing. Off keeps default or standard-pricing windows",
	},
});

// Compaction
export const cfgCompactionEnabled = register({
	id: "compaction.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "context",
		group: "Compaction",
		label: "Auto-Compact",
		description: "Automatically compact context when it gets too large",
	},
});

export const cfgCompactionExperimentalContextManagement = register({
	id: "compaction.experimentalContextManagement",
	type: "boolean",
	default: false,
	ui: {
		tab: "context",
		group: "Compaction",
		label: "Notes-backed context windows (experimental)",
		description: "Keep persistent notes and searchable raw history across context windows.",
	},
});

export const cfgCompactionMidTurnEnabled = register({
	id: "compaction.midTurnEnabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "context",
		group: "Compaction",
		label: "Mid-Turn Compaction",
		description:
			"Check thresholds at safe mid-turn tool-loop boundaries before the next provider request; subagents always check, since their whole assignment is one turn",
	},
});

export const cfgCompactionMethodOrder = register({
	id: "compaction.methodOrder",
	type: "array",
	default: [...DEFAULT_COMPACTION_METHOD_ORDER],
	ui: {
		tab: "context",
		group: "Compaction",
		label: "Compaction Method Order",
		description:
			"Preferred fallback order for automatic context maintenance; unavailable or failed methods advance to the next choice",
		options: COMPACTION_METHOD_CHOICES,
		ordered: true,
	},
});

export const cfgCompactionThresholdPercent = register({
	id: "compaction.thresholdPercent",
	type: "number",
	default: -1,
	ui: {
		tab: "context",
		group: "Compaction",
		label: "Compaction Threshold",
		description: "Percent threshold for context maintenance; set to Default to use legacy reserve-based behavior",
		options: [
			{ value: "default", label: "Default", description: "Window less its reserve, at most 690K tokens" },
			{ value: "10", label: "10%", description: "Extremely early maintenance" },
			{ value: "20", label: "20%", description: "Very early maintenance" },
			{ value: "30", label: "30%", description: "Early maintenance" },
			{ value: "40", label: "40%", description: "Moderately early maintenance" },
			{ value: "50", label: "50%", description: "Halfway point" },
			{ value: "60", label: "60%", description: "Moderate context usage" },
			{ value: "70", label: "70%", description: "Balanced" },
			{ value: "75", label: "75%", description: "Slightly aggressive" },
			{ value: "80", label: "80%", description: "Typical threshold" },
			{ value: "85", label: "85%", description: "Aggressive context usage" },
			{ value: "90", label: "90%", description: "Very aggressive" },
			{ value: "95", label: "95%", description: "Near context limit" },
		],
	},
});

export const cfgCompactionThresholdTokens = register({
	id: "compaction.thresholdTokens",
	type: "number",
	default: -1,
	ui: {
		tab: "context",
		group: "Compaction",
		label: "Compaction Token Limit",
		description: "Fixed token limit for context maintenance; overrides percentage if set",
		options: [
			{ value: "default", label: "Default", description: "Use percentage-based threshold" },
			{ value: "25000", label: "25K tokens", description: "1/8 of a 200K window" },
			{ value: "50000", label: "50K tokens", description: "1/4 of a 200K window" },
			{ value: "100000", label: "100K tokens", description: "1/2 of a 200K window" },
			{ value: "150000", label: "150K tokens", description: "3/4 of a 200K window" },
			{ value: "200000", label: "200K tokens", description: "Full standard context window" },
			{ value: "300000", label: "300K tokens", description: "Large context window" },
			{ value: "500000", label: "500K tokens", description: "Very large context window" },
		],
	},
});

/**
 * Per-model compaction limits for the models they match: `provider/model-id`
 * exactly, else the longest `…*` prefix. A token entry is the base the
 * threshold policy scales in place of the window (see
 * `applyModelCompactionThreshold`); a percentage entry replaces both
 * `compaction.threshold*` fields. Edited from the /models hub; a per-agent
 * `task.agentCompactionThresholdOverrides` entry still wins. A token base past a
 * model's standard window opts that model into its extended window
 * (`ModelRegistry.contextWindowTiers`).
 */
export const cfgCompactionModelThresholds = register({
	id: "compaction.modelThresholds",
	type: "record",
	default: EMPTY_MODEL_COMPACTION_THRESHOLDS,
	validate: validateModelCompactionThresholds,
});

/**
 * Whether `compaction.modelThresholds` applies. Subagent spawn turns it off for an
 * agent whose `task.agentCompactionThresholdOverrides` entry applies, so that entry
 * outranks every model entry, including ones added while the agent runs.
 */
export const cfgCompactionModelThresholdsEnabled = register({
	id: "compaction.modelThresholdsEnabled",
	type: "boolean",
	default: true,
});

export const cfgCompactionHandoffSaveToDisk = register({
	id: "compaction.handoffSaveToDisk",
	type: "boolean",
	default: false,
	ui: {
		tab: "context",
		group: "Compaction",
		label: "Save Handoff Docs",
		description: "Save generated handoff documents to markdown files for the auto-handoff flow",
	},
});

/**
 * Wall-clock limit on one handoff generation. Off by default: a slow local
 * model can legitimately take many minutes, and the output cap already ends a
 * runaway stream. On expiry the handoff fails (not cancels), so automatic
 * maintenance tries its next method and `/handoff` reports the timeout.
 */
export const cfgCompactionHandoffTimeoutSeconds = register({
	id: "compaction.handoffTimeoutSeconds",
	type: "number",
	default: 0,
	ui: {
		tab: "context",
		group: "Compaction",
		label: "Handoff Timeout",
		description:
			"Seconds a handoff document may take to generate before it fails and automatic compaction tries the next method; 0 disables the limit",
		options: [
			{ value: "0", label: "Off", description: "No time limit" },
			{ value: "300", label: "5 minutes" },
			{ value: "600", label: "10 minutes" },
			{ value: "1800", label: "30 minutes" },
		],
	},
});

export const cfgCompactionSnapcompactReminder = register({
	id: "compaction.snapcompactReminder",
	type: "boolean",
	default: false,
	ui: {
		tab: "context",
		group: "Compaction",
		label: "Snapcompact Recovery Reminder",
		description:
			"After SnapCompact, remind the model that it can grep and read earlier tool calls and output at history://current/archive",
	},
});

export const cfgCompactionRemoteStreamingV2Enabled = register({
	id: "compaction.remoteStreamingV2Enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "context",
		group: "Compaction",
		label: "Remote Compaction V2",
		description: "Use Responses streaming compaction for compatible remote compaction models",
	},
});

export const cfgCompactionAsyncEnabled = register({
	id: "compaction.asyncEnabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "context",
		group: "Compaction",
		label: "Async Compaction",
		description:
			"Speculatively summarize in the background as context nears the compaction threshold, then splice the ready result in when the threshold is crossed",
	},
});

// No default: an unset reserve tells the compaction layer the user never
// chose one, so small-window recovery may swap in the proportional reserve
// (see resolveBudgetReserveTokens). A materialized 16384 here would make
// every session look explicitly configured.
export const cfgCompactionReserveTokens = register({
	id: "compaction.reserveTokens",
	type: "number",
	default: undefined,
});

// No default: unset keeps the summary budget at min(0.8 × reserve, 16384),
// the ceiling that keeps large-window summaries compressing (#7008).
export const cfgCompactionSummaryMaxTokens = register({
	id: "compaction.summaryMaxTokens",
	type: "number",
	default: undefined,
});

export const cfgCompactionKeepRecentTokens = register({
	id: "compaction.keepRecentTokens",
	type: "number",
	default: 20000,
});

export const cfgCompactionAutoContinue = register({ id: "compaction.autoContinue", type: "boolean", default: true });

export const cfgCompactionRemoteEndpoint = register({
	id: "compaction.remoteEndpoint",
	type: "string",
	default: undefined,
});

export const cfgCompactionV2RetainedMessageBudget = register({
	id: "compaction.v2RetainedMessageBudget",
	type: "number",
	default: 64000,
});

// Idle compaction
export const cfgCompactionIdleEnabled = register({
	id: "compaction.idleEnabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "context",
		group: "Compaction",
		label: "Idle Compaction",
		description:
			"Allow compaction on idle or resume. Self-hosted engines and persistent caches are skipped by default, not local proxies for hosted models. Override with compaction.idleModelOverrides.",
	},
});

export const cfgCompactionIdleModelOverrides = register({
	id: "compaction.idleModelOverrides",
	type: "record",
	default: EMPTY_IDLE_MODEL_OVERRIDES,
	validate: raw => {
		if (raw == null) return;
		if (!isRecord(raw)) throw new Error("compaction.idleModelOverrides must be a map of model selectors to booleans");
		for (const [key, value] of Object.entries(raw)) {
			const error = modelSelectorKeyError(key);
			if (error) throw new Error(`Invalid compaction.idleModelOverrides key "${key}": ${error}`);
			if (value !== null && typeof value !== "boolean")
				throw new Error(`compaction.idleModelOverrides.${key} must be true, false, or null`);
		}
	},
});

export const cfgCompactionIdleMethodOrder = register({
	id: "compaction.idleMethodOrder",
	type: "array",
	default: [...DEFAULT_IDLE_COMPACTION_METHOD_ORDER],
	ui: {
		tab: "context",
		group: "Compaction",
		label: "Idle Compaction Method Order",
		description:
			"Preferred fallback order for idle compaction; prefix-free methods (such as shake, smolscan, snapcompact) defer to cold resumption while warm-prefix methods (remote, handoff, soft) run on the idle timer",
		options: COMPACTION_METHOD_CHOICES,
		ordered: true,
	},
});

export const cfgCompactionIdleThresholdTokens = register({
	id: "compaction.idleThresholdTokens",
	type: "number",
	default: 200000,
	ui: {
		tab: "context",
		group: "Compaction",
		label: "Idle Compaction Threshold",
		description: "Token count above which idle compaction triggers",
		options: [
			{ value: "100000", label: "100K tokens" },
			{ value: "200000", label: "200K tokens" },
			{ value: "300000", label: "300K tokens" },
			{ value: "400000", label: "400K tokens" },
			{ value: "500000", label: "500K tokens" },
			{ value: "600000", label: "600K tokens" },
			{ value: "700000", label: "700K tokens" },
			{ value: "800000", label: "800K tokens" },
			{ value: "900000", label: "900K tokens" },
		],
	},
});

export const cfgCompactionIdleTimeoutSeconds = register({
	id: "compaction.idleTimeoutSeconds",
	type: "number",
	default: 0,
	ui: {
		tab: "context",
		group: "Compaction",
		label: "Idle Compaction Delay",
		description:
			"Automatic follows the prompt cache lifetime (5 minutes if unknown). Manual delays override short-tier timing; live long-tier caches still set their own deadline.",
		options: [
			{ value: "0", label: "Automatic" },
			{ value: "60", label: "1 minute" },
			{ value: "120", label: "2 minutes" },
			{ value: "300", label: "5 minutes" },
			{ value: "600", label: "10 minutes" },
			{ value: "1800", label: "30 minutes" },
			{ value: "3600", label: "1 hour" },
		],
	},
});

export const cfgCompactionSupersedeReads = register({
	id: "compaction.supersedeReads",
	type: "boolean",
	default: true,
	ui: {
		tab: "context",
		group: "Compaction",
		label: "Supersede Stale Reads",
		description: "Prune older read results when the same file is read again (cache-aware, runs every turn)",
	},
});

export const cfgCompactionDropUseless = register({
	id: "compaction.dropUseless",
	type: "boolean",
	default: true,
	ui: {
		tab: "context",
		group: "Compaction",
		label: "Elide Uneventful Results",
		description:
			"Prune tool results flagged contextually useless (no matches, timed-out waits) once consumed (cache-aware)",
	},
});

export const cfgCompactionSpotlightTargetTokens = register({
	id: "compaction.spotlightTargetTokens",
	type: "number",
	default: 64000,
	ui: {
		tab: "context",
		group: "Compaction",
		label: "Spotlight Target Tokens",
		description: "Target token budget for Spotlight contextual compaction and progressive trimming",
		condition: "spotlightEnabled",
		options: [
			{ value: "32000", label: "32K tokens" },
			{ value: "48000", label: "48K tokens" },
			{ value: "64000", label: "64K tokens" },
			{ value: "96000", label: "96K tokens" },
			{ value: "128000", label: "128K tokens" },
		],
	},
});

/** Every `compaction.*` setting as one memoized snapshot (the configured compaction policy). */
export const cfgCompaction = combine({
	enabled: cfgCompactionEnabled,
	experimentalContextManagement: cfgCompactionExperimentalContextManagement,
	methodOrder: cfgCompactionMethodOrder,
	thresholdPercent: cfgCompactionThresholdPercent,
	thresholdTokens: cfgCompactionThresholdTokens,
	reserveTokens: cfgCompactionReserveTokens,
	summaryMaxTokens: cfgCompactionSummaryMaxTokens,
	keepRecentTokens: cfgCompactionKeepRecentTokens,
	midTurnEnabled: cfgCompactionMidTurnEnabled,
	asyncEnabled: cfgCompactionAsyncEnabled,
	handoffSaveToDisk: cfgCompactionHandoffSaveToDisk,
	handoffTimeoutSeconds: cfgCompactionHandoffTimeoutSeconds,
	autoContinue: cfgCompactionAutoContinue,
	remoteEndpoint: cfgCompactionRemoteEndpoint,
	remoteStreamingV2Enabled: cfgCompactionRemoteStreamingV2Enabled,
	v2RetainedMessageBudget: cfgCompactionV2RetainedMessageBudget,
	idleEnabled: cfgCompactionIdleEnabled,
	idleModelOverrides: cfgCompactionIdleModelOverrides,
	idleMethodOrder: cfgCompactionIdleMethodOrder,
	idleThresholdTokens: cfgCompactionIdleThresholdTokens,
	idleTimeoutSeconds: cfgCompactionIdleTimeoutSeconds,
	supersedeReads: cfgCompactionSupersedeReads,
	dropUseless: cfgCompactionDropUseless,
	spotlightTargetTokens: cfgCompactionSpotlightTargetTokens,
});

/**
 * Configured compaction policy ({@link cfgCompaction}). `baseWindowTokens` is
 * never configured directly: a `compaction.modelThresholds` token entry sets it
 * for its model (see `applyModelCompactionThreshold`).
 */
export type CompactionSettings = SettingValueOf<typeof cfgCompaction> & { baseWindowTokens?: number };

// Experimental: snapcompact inline imaging (transient, per-request; never persisted)
export const cfgSnapcompactSystemPrompt = register({
	id: "snapcompact.systemPrompt",
	type: "enum",
	values: ["none", "agents-md", "all"] as const,
	default: "none",
	ui: {
		tab: "context",
		group: "Experimental",
		label: "Snapcompact System Prompt",
		description:
			"Experimental: render selected system prompt text as dense PNG image(s) and attach to the first user message (vision models only). Saves tokens; loses prompt caching for imaged text.",
		options: [
			{ value: "none", label: "None", description: "Keep the system prompt as text." },
			{
				value: "agents-md",
				label: "AGENTS.md",
				description: "Only move loaded context-file instructions to images, when that saves tokens.",
			},
			{
				value: "all",
				label: "All",
				description: "Move the full system prompt to images, when that saves tokens.",
			},
		],
	},
});

export const cfgSnapcompactToolResults = register({
	id: "snapcompact.toolResults",
	type: "boolean",
	default: false,
	ui: {
		tab: "context",
		group: "Experimental",
		label: "Snapcompact Tool Results",
		description:
			"Experimental: render large tool results, the newest one included, as dense PNG image(s) instead of text (vision models only). Saves tokens on accumulated search and command output; read results stay text unless the model is known to edit exactly from images.",
	},
});

const EMPTY_TEXT_TOOL_CALL_MODELS: Readonly<Record<string, boolean>> = {};

/** Per `provider/model-id`: whether calls it writes as text run, over `tools.textToolCalls`. Written by the consent prompt. */
export const cfgToolsTextToolCallModels = register({
	id: "tools.textToolCallModels",
	type: "record",
	default: EMPTY_TEXT_TOOL_CALL_MODELS,
});

export const cfgToolsTextToolCalls = register({
	id: "tools.textToolCalls",
	type: "boolean",
	default: false,
	ui: {
		tab: "context",
		group: "Experimental",
		label: "Dangerously Enable In-Band Text Tool Calls",
		condition: "textToolCallsNotProject",
		description:
			"Run tool calls a model writes as text instead of calling the tool: DeepSeek, Kimi K2 and Qwen-on-Ollama calls, tool calling for models without tool support (see Tool Calling Mode), and edit payloads written in a reply. Danger: a file, web page or image can get the model to write out a call, and omp cannot tell it from one the model meant. Off, such calls are reported as failed and the first one asks whether to enable them for that model, unless it has made a regular tool call before; set this to false yourself to never be asked. /text-tools switches the current model. A call without the intent its tool asks for is refused even if this is on. Project settings cannot set this",
	},
});

export const cfgToolsFormat = register({
	id: "tools.format",
	type: "enum",
	values: [
		"auto",
		"native",
		"glm",
		"hermes",
		"kimi",
		"xml",
		"anthropic",
		"deepseek",
		"harmony",
		"qwen3",
		"gemini",
		"gemma",
		"minimax",
	] as const,
	default: "auto",
	ui: {
		tab: "context",
		group: "Experimental",
		label: "Tool Calling Mode",
		description:
			"Controls how tools are exposed to the model. Auto uses provider-native tool calls unless the selected model is marked as not supporting them, then falls back to the GLM owned dialect. Native forces provider-native tools; the other values force the named owned dialect.",
		options: [
			{
				value: "auto",
				label: "Auto",
				description: "Use native tool calls unless the model is known not to support them.",
			},
			{ value: "native", label: "Native", description: "Use provider-native tool calls." },
			{ value: "glm", label: "GLM", description: "Use GLM-style in-band tool calls." },
			{ value: "hermes", label: "Hermes", description: "Use Hermes-style in-band tool calls." },
			{ value: "kimi", label: "Kimi", description: "Use Kimi-style in-band tool calls." },
			{ value: "xml", label: "XML", description: "Use generic XML in-band tool calls." },
			{ value: "anthropic", label: "Anthropic", description: "Use Anthropic-style in-band tool calls." },
			{ value: "deepseek", label: "DeepSeek", description: "Use DeepSeek-style in-band tool calls." },
			{ value: "harmony", label: "Harmony", description: "Use Harmony-style in-band tool calls." },
			{ value: "qwen3", label: "Qwen3", description: "Use the Qwen3 owned dialect." },
			{ value: "gemini", label: "Gemini", description: "Use the Gemini owned dialect." },
			{ value: "gemma", label: "Gemma", description: "Use the Gemma owned dialect." },
			{ value: "minimax", label: "MiniMax", description: "Use the MiniMax owned dialect." },
		],
	},
});

export const cfgSnapcompactShape = register({
	id: "snapcompact.shape",
	type: "enum",
	values: ["auto", ...SHAPE_VARIANT_NAMES] as const,
	default: "auto",
	ui: {
		tab: "context",
		group: "Experimental",
		label: "Snapcompact Frame Layout",
		description:
			"Grid layout for compaction archives and inline images. Auto picks a layout tuned for the current model. Imaging requires one installed font that covers the text.",
		options: [
			{
				value: "auto",
				label: "Auto",
				description: "Picks a shape tuned for the current model, falling back to its provider family.",
			},
			{
				value: "8x8r-bw",
				label: "8x8 repeated, black",
				description: "Square cells in black ink; each line repeats on a pale highlight band.",
			},
			{
				value: "8x8r-sent",
				label: "8x8 repeated, sentence hues",
				description: "Repeated grid with ink cycling six hues at sentence boundaries.",
			},
			{
				value: "8x8u-bw",
				label: "8x8, black",
				description: "Square cells, single-printed lines, black ink.",
			},
			{
				value: "8x8u-sent",
				label: "8x8, sentence hues",
				description: "Square cells with sentence-hue ink.",
			},
			{
				value: "6x6u-bw",
				label: "6x6 dense, black",
				description: "Dense 6x6 cells fit more characters per frame, in black ink.",
			},
			{
				value: "6x6u-sent",
				label: "6x6 dense, sentence hues",
				description: "Densest cell with sentence-hue ink.",
			},
			{
				value: "5x8-bw",
				label: "5x8 legacy, black",
				description: "Original 5x8 grid on the 2576px frame, black ink.",
			},
			{
				value: "5x8-sent",
				label: "5x8 legacy, sentence hues",
				description: "The original snapcompact shape (pre-shape-table sessions rendered this).",
			},
			{
				value: "6x12-dim",
				label: "6x12, dimmed stopwords",
				description: "6x12 cells, black ink, function words dimmed gray.",
			},
			{
				value: "8x13-bw",
				label: "8x13, black",
				description: "8x13 cells, black ink.",
			},
			{
				value: "8on16-bw",
				label: "8x16, black",
				description: "8x16 cells with extra line spacing, black ink.",
			},
			{
				value: "8on22-bw",
				label: "8x22 with extra leading, black",
				description: "8x22 cells with extra line spacing so rows don't crowd. Default for OpenAI/Google.",
			},
			{
				value: "11on16-bw",
				label: "11x16 with extra tracking, black",
				description: "11x16 cells with extra spacing between characters. Default for Anthropic.",
			},
			{
				value: "cjk16-bw",
				label: "CJK 16x22, black",
				description: "16px-wide cells with extra row spacing. Each wide character uses one cell.",
			},
			{
				value: "doc-8on16-bw",
				label: "Doc 8on16, black",
				description: "Two word-wrapped columns of 8x16 cells, black ink.",
			},
			{
				value: "doc-8on16-sent",
				label: "Doc 8on16, sentence hues",
				description: "Two-column doc layout with sentence-hue ink.",
			},
			{
				value: "doc-8on16-sent-dim",
				label: "Doc 8on16, sentence hues + dimmed stopwords",
				description: "Two-column doc layout, sentence-hue ink, function words dimmed gray.",
			},
		],
	},
});

// Branch summaries
export const cfgBranchSummaryEnabled = register({
	id: "branchSummary.enabled",
	type: "boolean",
	default: false,
	ui: {
		tab: "context",
		group: "General",
		label: "Branch Summaries",
		description: "Prompt to summarize when leaving a branch",
	},
});

export const cfgBranchSummaryReserveTokens = register({
	id: "branchSummary.reserveTokens",
	type: "number",
	default: 16384,
});
