import { isRecord } from "@oh-my-pi/pi-utils";
import {
	type AgentCompactionThresholdOverride,
	validateModelCompactionThresholds,
} from "../config/compaction-threshold";
import { combine, register, type SettingValueOf } from "../config/registry";
import {
	COMPACTION_METHOD_CHOICES,
	DEFAULT_COMPACTION_METHOD_ORDER,
	DEFAULT_IDLE_ACCOUNT_METHOD_ORDER,
	DEFAULT_IDLE_COMPACTION_METHOD_ORDER,
	requiresWarmPrefix,
} from "./compaction/registry";
import { SHAPE_VARIANT_NAMES } from "@oh-my-pi/snapcompact";

const EMPTY_STRING_ARRAY: string[] = [];
const EMPTY_NUMBER_RECORD: Record<string, number> = {};
const EMPTY_MODEL_COMPACTION_THRESHOLDS: Record<string, AgentCompactionThresholdOverride> = {};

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

function validateCompactionInteger(id: string, raw: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): void {
	if (raw === undefined) return;
	if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < min || raw > max) {
		throw new Error(`compaction.${id} must be an integer from ${min} to ${max}`);
	}
}

export const cfgCompactionHandoffAboveTokens = register({
	id: "compaction.handoffAboveTokens",
	type: "number",
	default: 0,
	validate: raw => validateCompactionInteger("handoffAboveTokens", raw),
	ui: {
		tab: "context",
		group: "Compaction",
		label: "Fresh Handoff Above",
		description:
			"Start a fresh handoff if automatic compaction leaves more tokens than this or repeatedly saves too little. Off disables both triggers.",
		options: [
			{ value: "0", label: "Off" },
			{ value: "64000", label: "64K tokens" },
			{ value: "80000", label: "80K tokens" },
			{ value: "96000", label: "96K tokens" },
			{ value: "100000", label: "100K tokens" },
			{ value: "120000", label: "120K tokens" },
			{ value: "128000", label: "128K tokens" },
			{ value: "140000", label: "140K tokens" },
			{ value: "150000", label: "150K tokens" },
			{ value: "200000", label: "200K tokens" },
			{ value: "300000", label: "300K tokens" },
			{ value: "500000", label: "500K tokens" },
		],
	},
});

export const cfgCompactionHandoffKeepRecentTokens = register({
	id: "compaction.handoffKeepRecentTokens",
	type: "number",
	default: 20000,
	validate: raw => validateCompactionInteger("handoffKeepRecentTokens", raw, 1),
	ui: {
		tab: "context",
		group: "Compaction",
		label: "Fresh Handoff History",
		description: "Target token budget for recent messages kept in full alongside a fresh handoff",
		options: [
			{ value: "1", label: "Newest group only" },
			{ value: "5000", label: "5K tokens" },
			{ value: "10000", label: "10K tokens" },
			{ value: "20000", label: "20K tokens" },
			{ value: "32000", label: "32K tokens" },
			{ value: "64000", label: "64K tokens" },
		],
	},
});

export const cfgCompactionHandoffWeakReductionPercent = register({
	id: "compaction.handoffWeakReductionPercent",
	type: "number",
	default: 20,
	validate: raw => validateCompactionInteger("handoffWeakReductionPercent", raw, 0, 100),
	ui: {
		tab: "context",
		group: "Compaction",
		label: "Weak Reduction Threshold",
		description: "Count an automatic compaction as weak only if it saves less than this percentage of context tokens",
		options: [
			{ value: "5", label: "5%" },
			{ value: "10", label: "10%" },
			{ value: "15", label: "15%" },
			{ value: "20", label: "20%" },
			{ value: "25", label: "25%" },
			{ value: "30", label: "30%" },
			{ value: "50", label: "50%" },
		],
	},
});

export const cfgCompactionHandoffWeakReductionCount = register({
	id: "compaction.handoffWeakReductionCount",
	type: "number",
	default: 2,
	validate: raw => validateCompactionInteger("handoffWeakReductionCount", raw),
	ui: {
		tab: "context",
		group: "Compaction",
		label: "Weak Reductions Before Handoff",
		description:
			"Consecutive weak reductions that trigger a fresh handoff even below the token cutoff. Requires Fresh Handoff Above.",
		options: [
			{ value: "0", label: "Off" },
			{ value: "1", label: "1 reduction" },
			{ value: "2", label: "2 reductions" },
			{ value: "3", label: "3 reductions" },
			{ value: "4", label: "4 reductions" },
			{ value: "5", label: "5 reductions" },
		],
	},
});

export const cfgCompactionHandoffRecentInstructions = register({
	id: "compaction.handoffRecentInstructions",
	type: "number",
	default: 3,
	validate: raw => validateCompactionInteger("handoffRecentInstructions", raw),
	ui: {
		tab: "context",
		group: "Compaction",
		label: "Fresh Handoff Instructions",
		description:
			"Quote up to this many recent user prompts from summarized history in a fresh handoff, space permitting",
		options: [
			{ value: "0", label: "Off" },
			{ value: "1", label: "1 prompt" },
			{ value: "2", label: "2 prompts" },
			{ value: "3", label: "3 prompts" },
			{ value: "5", label: "5 prompts" },
			{ value: "10", label: "10 prompts" },
		],
	},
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
			"Compact context when idle exceeds threshold (warm-prefix methods run on the idle timer; prefix-free methods run on cold resumption)",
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

export const cfgCompactionIdleOnAccountChange = register({
	id: "compaction.idleOnAccountChange",
	type: "boolean",
	default: false,
	ui: {
		tab: "context",
		group: "Compaction",
		label: "Compact on Account Change",
		description:
			"Run idle compaction when the active account changes, even if the previous account's prompt cache is warm",
	},
});

export const cfgCompactionIdleAccountMethodOrder = register({
	id: "compaction.idleAccountMethodOrder",
	type: "array",
	default: [...DEFAULT_IDLE_ACCOUNT_METHOD_ORDER],
	ui: {
		tab: "context",
		group: "Compaction",
		label: "Account Change Method Order",
		description: "Methods to try after an account switch, in order. Only methods that need no warm prefix can run.",
		options: COMPACTION_METHOD_CHOICES.filter(choice => !requiresWarmPrefix(choice.value)),
		ordered: true,
	},
});

export const cfgCompactionIdleBeforeRequest = register({
	id: "compaction.idleBeforeRequest",
	type: "boolean",
	default: false,
	ui: {
		tab: "context",
		group: "Compaction",
		label: "Check Cache Before Each Request",
		description:
			"Also check for cache expiry, missed refreshes and enabled account changes between tool calls, without waiting for a user turn",
	},
});

export const cfgCompactionIdleCacheTtlSeconds = register({
	id: "compaction.idleCacheTtlSeconds",
	type: "record",
	default: EMPTY_NUMBER_RECORD,
	validate: raw => {
		if (raw === undefined) return;
		if (!isRecord(raw)) throw new Error("compaction.idleCacheTtlSeconds must map provider IDs to seconds");
		for (const provider in raw) {
			if (!provider.trim() || provider !== provider.trim())
				throw new Error(`Invalid compaction.idleCacheTtlSeconds provider ID: "${provider}"`);
			const seconds = raw[provider];
			if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0)
				throw new Error(`compaction.idleCacheTtlSeconds.${provider} must be a positive number of seconds`);
		}
	},
	ui: {
		tab: "context",
		group: "Compaction",
		label: "Idle Cache TTL by Provider",
		description:
			'Seconds since the last cache touch before idle compaction treats a provider as cold, even on persistent caches. Enter JSON, e.g. {"openai-codex":3600} for one hour, or {} for provider defaults.',
	},
});

export const cfgCompactionIdleMinSavingsPercent = register({
	id: "compaction.idleMinSavingsPercent",
	type: "number",
	default: 0,
	validate: raw => validateCompactionInteger("idleMinSavingsPercent", raw, 0, 100),
	ui: {
		tab: "context",
		group: "Compaction",
		label: "Minimum Idle Savings (%)",
		description: "Skip idle rewrites below this share of the context. Both enabled savings limits must be met.",
		options: [
			{ value: "0", label: "Off" },
			{ value: "5", label: "5%" },
			{ value: "10", label: "10%" },
			{ value: "15", label: "15%" },
			{ value: "20", label: "20%" },
			{ value: "25", label: "25%" },
			{ value: "30", label: "30%" },
			{ value: "50", label: "50%" },
		],
	},
});

export const cfgCompactionIdleMinSavingsTokens = register({
	id: "compaction.idleMinSavingsTokens",
	type: "number",
	default: 0,
	validate: raw => validateCompactionInteger("idleMinSavingsTokens", raw),
	ui: {
		tab: "context",
		group: "Compaction",
		label: "Minimum Idle Savings (Tokens)",
		description:
			"Skip idle rewrites that would save fewer tokens. Normal threshold and overflow recovery are unaffected.",
		options: [
			{ value: "0", label: "Off" },
			{ value: "5000", label: "5K tokens" },
			{ value: "10000", label: "10K tokens" },
			{ value: "15000", label: "15K tokens" },
			{ value: "20000", label: "20K tokens" },
			{ value: "30000", label: "30K tokens" },
			{ value: "50000", label: "50K tokens" },
		],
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
	default: 300,
	ui: {
		tab: "context",
		group: "Compaction",
		label: "Idle Compaction Delay",
		description:
			"Seconds to wait while idle before compacting; with a 1-hour prompt cache, compaction instead runs just before the cache expires",
		options: [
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
	handoffAboveTokens: cfgCompactionHandoffAboveTokens,
	handoffKeepRecentTokens: cfgCompactionHandoffKeepRecentTokens,
	handoffWeakReductionPercent: cfgCompactionHandoffWeakReductionPercent,
	handoffWeakReductionCount: cfgCompactionHandoffWeakReductionCount,
	handoffRecentInstructions: cfgCompactionHandoffRecentInstructions,
	handoffSaveToDisk: cfgCompactionHandoffSaveToDisk,
	handoffTimeoutSeconds: cfgCompactionHandoffTimeoutSeconds,
	autoContinue: cfgCompactionAutoContinue,
	remoteEndpoint: cfgCompactionRemoteEndpoint,
	remoteStreamingV2Enabled: cfgCompactionRemoteStreamingV2Enabled,
	v2RetainedMessageBudget: cfgCompactionV2RetainedMessageBudget,
	idleEnabled: cfgCompactionIdleEnabled,
	idleMethodOrder: cfgCompactionIdleMethodOrder,
	idleOnAccountChange: cfgCompactionIdleOnAccountChange,
	idleAccountMethodOrder: cfgCompactionIdleAccountMethodOrder,
	idleBeforeRequest: cfgCompactionIdleBeforeRequest,
	idleCacheTtlSeconds: cfgCompactionIdleCacheTtlSeconds,
	idleMinSavingsPercent: cfgCompactionIdleMinSavingsPercent,
	idleMinSavingsTokens: cfgCompactionIdleMinSavingsTokens,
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

export const cfgToolsTextToolCalls = register({
	id: "tools.textToolCalls",
	type: "boolean",
	default: true,
	ui: {
		tab: "context",
		group: "Experimental",
		label: "Run Tool Calls Written As Text",
		description:
			"Recover tool calls a model writes as text instead of calling the tool: DeepSeek, Kimi K2 and Qwen-on-Ollama calls, tool calling for models without tool support (see Tool Calling Mode), and edit payloads written in a reply. Warning: this recovery is not sound. A call the model repeats from a file, a web page or an image cannot always be told from one it meant, and may run. Turn it off to have such calls reported as failed instead; only the models above are affected",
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
