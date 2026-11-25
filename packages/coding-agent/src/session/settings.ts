import * as path from "node:path";
import type { CacheRetention } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import { CACHE_RETENTION_SETTING_VALUES } from "../config/cache-retention";
import { combine, effect, register, type ScopeLike, type Setting, type SettingValueOf } from "../config/registry";
import {
	buildServiceTierByFamily,
	SERVICE_TIER_ANTHROPIC_OPTIONS,
	SERVICE_TIER_ANTHROPIC_VALUES,
	SERVICE_TIER_DEVIN_OPTIONS,
	SERVICE_TIER_DEVIN_VALUES,
	SERVICE_TIER_GOOGLE_OPTIONS,
	SERVICE_TIER_GOOGLE_VALUES,
	SERVICE_TIER_INHERIT_OPTIONS,
	SERVICE_TIER_INHERIT_SETTING_VALUES,
	SERVICE_TIER_OPENAI_OPTIONS,
	SERVICE_TIER_OPENAI_VALUES,
} from "../config/service-tier";
import { installDaemonProviderSlotBroker } from "../daemon/modules/provider-slots";
import {
	TINY_MODEL_DEVICE_DEFAULT,
	TINY_MODEL_DEVICE_SETTING_OPTIONS,
	TINY_MODEL_DEVICE_SETTING_VALUES,
} from "../tiny/device";
import {
	TINY_MODEL_DTYPE_DEFAULT,
	TINY_MODEL_DTYPE_SETTING_OPTIONS,
	TINY_MODEL_DTYPE_SETTING_VALUES,
} from "../tiny/dtype";
import { DEFAULT_WEB_SEARCH_TIMEOUT_SECONDS, MAX_WEB_SEARCH_TIMEOUT_SECONDS } from "../web/search/types";
import { compileModelPatterns } from "../utils/model-patterns";
import { DEFAULT_USAGE_RESERVE_PCT } from "@oh-my-pi/pi-ai/auth-storage";
import { configureAgyConversationSweep } from "@oh-my-pi/pi-ai/providers/antigravity-cli/conversation-store";
import { configureProviderStoreResponses } from "@oh-my-pi/pi-ai/providers/openai-responses-state";
import { configureCodexAccessPrograms } from "@oh-my-pi/pi-ai/providers/openai-codex/access-programs";
import { configureProviderMaxInFlightRequests } from "@oh-my-pi/pi-ai/stream";
import { THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { formatKeyHint } from "../ui/keys/hints";
import { AUTO_THINKING, getConfiguredThinkingLevelMetadata, getThinkingLevelMetadata } from "../thinking/levels";

const EMPTY_NUMBER_RECORD: Record<string, number> = {};
const EMPTY_STRING_ARRAYS_RECORD: Record<string, string[]> = {};
const EMPTY_STRING_RECORD: Record<string, string> = {};
const DEFAULT_TOOL_CALL_LOOP_EXEMPT_TOOLS: string[] = ["wait", "vibe_wait"];

/** Scope of the resume picker's current-folder list. */
export const cfgSessionWorktreeScope = register({
	id: "session.worktreeScope",
	type: "enum",
	values: ["directory", "repo"] as const,
	default: "repo",
	ui: {
		tab: "interaction",
		group: "Startup & Updates",
		label: "Resume Worktree Scope",
		description:
			"Choose whether the resume picker's current folder includes sessions from other repository worktrees",
		options: [
			{ value: "directory", label: "This Directory", description: "Only sessions saved for this directory" },
			{ value: "repo", label: "Repository Worktrees", description: "Also include sessions from sibling worktrees" },
		],
	},
});

export const cfgStallRemindersEnabled = register({
	id: "stallReminders.enabled",
	type: "boolean",
	default: false,
	ui: {
		tab: "interaction",
		group: "Agent",
		label: "Stall Assessment Reminders",
		description: "Periodically ask the main agent to assess progress. Reports never cancel or revive work.",
	},
});

function validateStallReminderInterval(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
		throw new Error("stallReminders.intervalMinutes must be a positive finite number");
	}
	return value;
}

export const cfgStallRemindersIntervalMinutes = register({
	id: "stallReminders.intervalMinutes",
	type: "number",
	default: 60,
	validate: value => {
		if (value !== undefined) validateStallReminderInterval(value);
	},
	normalize: validateStallReminderInterval,
	ui: {
		tab: "interaction",
		group: "Agent",
		label: "Stall Reminder Interval",
		description: "Minutes between assessments. Any positive finite interval is configurable through config.",
		options: [
			{ value: "15", label: "15 minutes" },
			{ value: "30", label: "30 minutes" },
			{ value: "60", label: "60 minutes" },
			{ value: "120", label: "120 minutes" },
		],
	},
});

export const cfgStallRemindersPolicy = register({
	id: "stallReminders.policy",
	type: "enum",
	values: ["always", "unfinished-only"] as const,
	default: "always",
	ui: {
		tab: "interaction",
		group: "Agent",
		label: "Stall Reminder Wake Policy",
		description: "Always includes fully idle sessions; unfinished-only skips reports without unfinished work.",
		options: [
			{ value: "always", label: "Always" },
			{ value: "unfinished-only", label: "Unfinished Work Only" },
		],
	},
});

export const cfgStallReminders = combine({
	enabled: cfgStallRemindersEnabled,
	intervalMinutes: cfgStallRemindersIntervalMinutes,
	policy: cfgStallRemindersPolicy,
});

export type StallReminderSettings = SettingValueOf<typeof cfgStallReminders>;

// Power assertions: macOS IOKit, Linux login1/ScreenSaver, Windows execution state.
export const cfgPowerSleepPrevention = register({
	id: "power.sleepPrevention",
	type: "enum",
	values: ["off", "idle", "display", "system"] as const,
	default: "idle",
	ui: {
		tab: "interaction",
		group: "Power",
		label: "Sleep Prevention",
		description:
			"Prevent the system sleeping while the agent is running a turn; an idle session, including one waiting on background jobs, does not hold it. Each level is cumulative — it adds the flags of all lower levels.",
		options: [
			{
				value: "off",
				label: "Off",
				description: "Do not prevent any sleep",
			},
			{
				value: "idle",
				label: "Prevent Idle Sleep",
				description: "Keep the system awake while the agent is running a turn (macOS `caffeinate -i`)",
			},
			{
				value: "display",
				label: "Prevent Display Sleep",
				description: "Also keep the display from idle-sleeping (macOS `caffeinate -i -d`)",
			},
			{
				value: "system",
				label: "Prevent System Sleep",
				description:
					"Also block all system sleep on AC and declare the user active (macOS `caffeinate -i -d -s -u`)",
			},
		],
	},
});

export const cfgPrewalkEnabled = register({
	id: "prewalk.enabled",
	type: "boolean",
	default: false,
	ui: {
		tab: "model",
		group: "Prewalk",
		label: "Enable Prewalk",
		description:
			"Start on the active model, then switch to a fast/cheap model (default the 'smol' role) at the first edit/write after the plan nudge's todo list exists — the strong model plans, commits the todos, and starts the implementation before handing off. Overridable per session with --prewalk / --no-prewalk.",
	},
});

export const cfgPrewalkFrom = register({
	id: "prewalk.from",
	type: "string",
	default: "@default",
	ui: {
		tab: "model",
		group: "Prewalk",
		label: "Prewalk planning model",
		description:
			"Model or role (default '@default') to plan on: /prewalk restart returns to it, and Auto Prewalk's Escalate mode moves a front-loaded task to it before planning.",
	},
});

export const cfgPrewalkInto = register({
	id: "prewalk.into",
	type: "string",
	default: "@smol",
	ui: {
		tab: "model",
		group: "Prewalk",
		label: "Prewalk target",
		description:
			"Model or role (default '@smol') that prewalk hands off to at the first edit/write: /prewalk, /prewalk restart, Enable Prewalk, and --prewalk. Auto-prewalk uses its own target.",
	},
});

export const cfgPrewalkAuto = register({
	id: "prewalk.auto",
	type: "enum",
	values: ["off", "suggest", "on", "escalate"] as const,
	default: "off",
	ui: {
		tab: "model",
		group: "Prewalk",
		label: "Auto Prewalk",
		description:
			"Ask the native judge resolved through the 'judge' role whether each new top-level user task front-loads its hard reasoning. Needs a native judge; without one nothing is classified. Independent of Enable Prewalk.",
		options: [
			{ value: "off", label: "Off", description: "Never classify prompts for prewalk" },
			{
				value: "suggest",
				label: "Suggest",
				description:
					"Classify each task and report the decision, and whether Escalate would plan on another model, without arming prewalk",
			},
			{
				value: "on",
				label: "On",
				description:
					"For confidently front-loaded tasks, arm a handoff from the active model to the auto target; the next task starts back on the planning model",
			},
			{
				value: "escalate",
				label: "Escalate",
				description:
					"Like On, but plan on the Prewalk planning model (prewalk.from) first: a confidently front-loaded task moves there before setup and hands off from it; the next task starts back where this one started. When the planning model is already active, this is On, except that '@initial' then has nothing to hand back to",
			},
		],
	},
});

export const cfgPrewalkAutoTarget = register({
	id: "prewalk.autoTarget",
	type: "string",
	default: "@smol",
	ui: {
		tab: "model",
		group: "Prewalk",
		label: "Auto-prewalk target",
		description:
			"Model or role (default '@smol') auto-prewalk hands off to at the first edit/write. '@initial' (Escalate only) hands back to the model and thinking level the task started on.",
	},
});

/** `escalate` judge budget: every routed task waits for the judge before setup (measured p50 194 ms, p95 240 ms). */
export const cfgPrewalkEscalateTimeoutMs = register({
	id: "prewalk.escalateTimeoutMs",
	type: "number",
	default: 1_000,
	validate: raw => {
		if (raw === undefined || raw === null) return;
		if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw <= 0) {
			throw new Error("prewalk.escalateTimeoutMs must be a positive safe integer");
		}
	},
	ui: {
		tab: "model",
		group: "Prewalk",
		label: "Escalate judge timeout",
		description:
			"Milliseconds (default 1000) Auto Prewalk's Escalate mode waits for the judge before setup; a slower answer leaves the task on the active model. Raise it for a judge that routinely answers in more than a second.",
	},
});

/** `prewalk.autoTarget` value that hands an `escalate` task back to the model and effort it started on. */
export const PREWALK_INITIAL_TARGET = "@initial";

function isPositiveLimit(limit: unknown): limit is number {
	return typeof limit === "number" && Number.isFinite(limit) && limit > 0;
}

/** Per-provider request limits floored to whole numbers ≥ 1; non-positive or non-numeric entries are dropped. */
export function normalizeProviderMaxInFlightRequests(value: unknown): Record<string, number> {
	const normalized: Record<string, number> = {};
	if (!isRecord(value)) return normalized;
	for (const provider in value) {
		const limit = value[provider];
		if (isPositiveLimit(limit)) normalized[provider] = Math.max(1, Math.floor(limit));
	}
	return normalized;
}

/**
 * Per-provider request limits floored to whole numbers ≥ 1.
 *
 * @throws Error naming every provider whose limit is not a positive number.
 */
export function validateProviderMaxInFlightRequests(value: unknown): Record<string, number> {
	if (isRecord(value)) {
		const invalidProviders: string[] = [];
		for (const provider in value) if (!isPositiveLimit(value[provider])) invalidProviders.push(provider);
		if (invalidProviders.length > 0) {
			throw new Error(`Provider request limits must be positive numbers: ${invalidProviders.join(", ")}`);
		}
	}
	return normalizeProviderMaxInFlightRequests(value);
}

export const cfgProvidersMaxInFlightRequests = register({
	id: "providers.maxInFlightRequests",
	type: "record",
	default: EMPTY_NUMBER_RECORD,
	validate: validateProviderMaxInFlightRequests,
	normalize: validateProviderMaxInFlightRequests,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Max In-Flight Requests",
		description:
			'Maximum concurrent LLM requests per provider id (for example "openai" or "anthropic"), shared across local OMP processes with this config root. Omitted providers use their auth rule\'s cap, if any, and are otherwise unlimited; an entry may lower that cap but never raise it.',
	},
});
effect(cfgProvidersMaxInFlightRequests, limits =>
	configureProviderMaxInFlightRequests(normalizeProviderMaxInFlightRequests(limits)),
);
// The limits bind every omp process of this config root, through the daemon.
// Subprocess entrypoints install explicitly; this covers hosts embedded
// through the session/settings graph.
installDaemonProviderSlotBroker();

export const cfgImagesDescribeForTextModels = register({
	id: "images.describeForTextModels",
	type: "boolean",
	default: true,
	ui: {
		tab: "model",
		group: "Vision",
		label: "Describe Images for Text Models",
		description:
			"When an image is attached to a model without vision support, save it under local:// and inject a description from a vision-capable model instead of dropping it",
	},
});

// ────────────────────────────────────────────────────────────────────────
// Model
// ────────────────────────────────────────────────────────────────────────

// Reasoning and prompts
export const cfgDefaultThinkingLevel = register({
	id: "defaultThinkingLevel",
	type: "enum",
	values: [...THINKING_EFFORTS, AUTO_THINKING],
	default: "high",
	ui: {
		tab: "model",
		group: "Thinking",
		label: "Thinking Level",
		description: "Reasoning depth or mode for thinking-capable models",
		options: [getConfiguredThinkingLevelMetadata(AUTO_THINKING), ...THINKING_EFFORTS.map(getThinkingLevelMetadata)],
	},
});

export const cfgHideThinkingBlock = register({
	id: "hideThinkingBlock",
	type: "boolean",
	default: false,
	ui: {
		tab: "model",
		group: "Thinking",
		label: "Hide Thinking Blocks",
		description: "Hide thinking blocks in assistant responses",
	},
});

export const cfgExpandThinkingBlocks = register({
	id: "expandThinkingBlocks",
	type: "boolean",
	default: false,
	ui: {
		tab: "model",
		group: "Thinking",
		label: "Expand Thinking Blocks",
		description: "Keep finished thinking blocks expanded instead of collapsing them when the turn ends",
		condition: "nativeRendering",
	},
});

export const cfgProseOnlyThinking = register({
	id: "proseOnlyThinking",
	type: "boolean",
	default: true,
	ui: {
		tab: "model",
		group: "Thinking",
		label: "Prose Only Thinking",
		description: "Omit code blocks from thinking summaries and replace them with an ellipsis",
	},
});

export const cfgOmitThinking = register({
	id: "omitThinking",
	type: "boolean",
	default: false,
	ui: {
		tab: "model",
		group: "Thinking",
		label: "Omit Thinking summaries",
		description: "Instruct upstream providers to completely omit thinking summaries from responses (where supported)",
	},
});

export const cfgThinkingProgressUpdates = register({
	id: "thinkingProgressUpdates",
	type: "boolean",
	default: false,
	ui: {
		tab: "model",
		group: "Thinking",
		label: "Progress updates instead of summaries",
		description:
			"Show the short progress notes a model writes between tool calls instead of thinking summaries (Claude Fable 5, Mythos 5.1+, Opus 5.5, Sonnet 5.5)",
	},
});

export const cfgThinkingTitles = register({
	id: "thinkingTitles",
	type: "boolean",
	default: false,
	ui: {
		tab: "model",
		group: "Thinking",
		label: "Thinking titles instead of summaries",
		description:
			"Show short live titles of what the model is working on instead of thinking summaries (Claude 4 and later on the Anthropic API; beta, rejected for HIPAA-enabled organizations)",
	},
});

export const cfgExternalThinking = register({
	id: "externalThinking",
	type: "boolean",
	default: false,
	ui: {
		tab: "model",
		group: "Thinking",
		label: "External Thinking",
		description: "Private scratchpad; not shown to user. Disables supported GPT, Claude, and Gemini reasoning",
		warning: "At your own risk: providers have flagged this request shape as abuse, up to account-level enforcement",
	},
});

export const cfgModelLoopGuardEnabled = register({
	id: "model.loopGuard.enabled",
	type: "boolean",
	default: true,
	// Kill switch shared with pi-ai's stream-level guard (`utils/thinking-loop.ts`); only `1` disables.
	env: { name: "PI_NO_THINKING_LOOP_GUARD", parse: raw => (raw === "1" ? false : undefined) },
	ui: {
		tab: "model",
		group: "Thinking",
		label: "Loop Guard",
		description: "Enable automatic stream loop detection for model reasoning and prose",
	},
});

export const cfgModelLoopGuardCheckAssistantContent = register({
	id: "model.loopGuard.checkAssistantContent",
	type: "boolean",
	default: true,
	ui: {
		tab: "model",
		group: "Thinking",
		label: "Loop Guard Scan Prose",
		description: "Apply loop guard to assistant prose messages in addition to thinking logs",
	},
});

export const cfgModelLoopGuardToolCallReminder = register({
	id: "model.loopGuard.toolCallReminder",
	type: "boolean",
	default: true,
	ui: {
		tab: "model",
		group: "Thinking",
		label: "Loop Guard Tool-Call Reminder",
		description:
			"When a Gemini reasoning stream emits many consecutive planning headers without calling a tool, cut the reasoning and continue with a reminder to issue a tool call (requires Loop Guard)",
	},
});

export const cfgModelToolCallLoopGuardEnabled = register({
	id: "model.toolCallLoopGuard.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "model",
		group: "Thinking",
		label: "Tool-Call Loop Guard",
		description: "Detect repeated tool-call patterns across turns and inject a corrective steer",
	},
});

export const cfgModelToolCallLoopGuardThreshold = register({
	id: "model.toolCallLoopGuard.threshold",
	type: "number",
	default: 5,
	ui: {
		tab: "model",
		group: "Thinking",
		label: "Tool-Call Loop Threshold",
		description: "Consecutive repeated tool-call patterns required before the corrective steer is injected",
	},
});

export const cfgModelToolCallLoopGuardExemptTools = register({
	id: "model.toolCallLoopGuard.exemptTools",
	type: "array",
	default: DEFAULT_TOOL_CALL_LOOP_EXEMPT_TOOLS,
	ui: {
		tab: "model",
		group: "Thinking",
		label: "Tool-Call Loop Exempt Tools",
		description:
			"Tool names, including tools run as commands through bash (for example mcp__peers_wait), that may repeat consecutively without triggering the cross-turn loop guard",
	},
});

export const cfgInlineToolDescriptors = register({
	id: "inlineToolDescriptors",
	type: "enum",
	values: ["auto", "on", "off"] as const,
	default: "auto",
	ui: {
		tab: "model",
		group: "Prompt",
		label: "Inline Tool Descriptors",
		description:
			"Render full tool descriptors in the system prompt and strip top-level/nested descriptions from provider tool schemas so descriptor text is sent once. Auto enables this for Gemini models and disables it otherwise",
		options: [
			{
				value: "auto",
				label: "Auto",
				description: "Inline descriptors for Gemini models; keep them in tool schemas otherwise",
			},
			{ value: "on", label: "On", description: "Always inline descriptors in the system prompt" },
			{ value: "off", label: "Off", description: "Keep descriptors in provider tool schemas only" },
		],
	},
});

export const cfgIncludeModelInPrompt = register({
	id: "includeModelInPrompt",
	type: "boolean",
	default: true,
	ui: {
		tab: "model",
		group: "Prompt",
		label: "Include Model in Prompt",
		description: "Surface the active model identifier in the system prompt so the agent knows which model it is",
	},
});

/** Template paths must not depend on the session cwd: absolute, or under the user's home via `~`. */
function isUserTemplatePath(templatePath: unknown): templatePath is string {
	if (typeof templatePath !== "string") return false;
	return templatePath.startsWith("~/") || templatePath.startsWith("~\\") || path.isAbsolute(templatePath);
}

/**
 * `systemPromptTemplates` entries, unchanged.
 *
 * @throws Error naming every blank model pattern (use SYSTEM.md / APPEND_SYSTEM.md for all models)
 * and every pattern whose template path is not absolute or `~/`-relative.
 */
export function validateSystemPromptTemplates(value: unknown): Record<string, string> {
	if (!isRecord(value)) return EMPTY_STRING_RECORD;
	const blankPatterns: string[] = [];
	const invalidPaths: string[] = [];
	for (const pattern in value) {
		if (!pattern.trim()) blankPatterns.push(JSON.stringify(pattern));
		else if (!isUserTemplatePath(value[pattern])) invalidPaths.push(pattern);
	}
	const problems: string[] = [];
	if (blankPatterns.length > 0) {
		problems.push(
			`model patterns must not be blank (use SYSTEM.md or APPEND_SYSTEM.md for every model): ${blankPatterns.join(", ")}`,
		);
	}
	if (invalidPaths.length > 0) {
		problems.push(`template paths must be absolute or start with ~/: ${invalidPaths.join(", ")}`);
	}
	if (problems.length > 0) throw new Error(`systemPromptTemplates ${problems.join("; ")}`);
	return value as Record<string, string>;
}

/**
 * Per-model system prompt: model-selector substring (case-insensitive) → template path. Config-file only.
 * Templates should be copies of the bundled `src/prompts/system/system-prompt.md`; see docs/system-prompt-customization.md.
 */
export const cfgSystemPromptTemplates = register({
	id: "systemPromptTemplates",
	type: "record",
	default: EMPTY_STRING_RECORD,
	validate: validateSystemPromptTemplates,
	normalize: validateSystemPromptTemplates,
});

/** {@link cfgSystemPromptTemplates} compiled for `matchModelPattern`. */
export const systemPromptTemplatePatterns = cfgSystemPromptTemplates.map(templates =>
	compileModelPatterns(templates, (templatePath: string) => templatePath),
);

export const cfgIncludeWorkspaceTree = register({
	id: "includeWorkspaceTree",
	type: "boolean",
	default: false,
	ui: {
		tab: "model",
		group: "Prompt",
		label: "Include Workspace Tree",
		description:
			"Render the workspace directory tree in the system prompt. WARNING: This can bust prompt caching across sessions when files are modified.",
	},
});

export const cfgSkillful = register({
	id: "skillful",
	type: "boolean",
	default: true,
	ui: {
		tab: "model",
		group: "Prompt",
		label: "List Skills in Prompt",
		description:
			"List available skills in the system prompt; disable to save context and toggle per-session with /skillful",
	},
});

/** Personality preset. */
export type Personality = SettingValueOf<typeof cfgPersonality>;

export const cfgPersonality = register({
	id: "personality",
	type: "enum",
	values: ["default", "friendly", "pragmatic", "none"] as const,
	default: "default",
	ui: {
		tab: "model",
		group: "Prompt",
		label: "Personality",
		description: "Communication style rendered into the system prompt's personality block",
		options: [
			{
				value: "default",
				label: "Default",
				description: "Terse, evidence-first engineer; dense, action-oriented replies",
			},
			{
				value: "friendly",
				label: "Friendly",
				description: "Warm, encouraging collaborator focused on momentum and morale",
			},
			{
				value: "pragmatic",
				label: "Pragmatic",
				description: "Direct, efficient engineer focused on clarity and rigor",
			},
			{ value: "none", label: "None", description: "Omit the personality block entirely" },
		],
	},
});

// Sampling
export const cfgTemperature = register({
	id: "temperature",
	type: "number",
	default: -1,
	ui: {
		tab: "model",
		group: "Sampling",
		label: "Temperature",
		description: "Sampling temperature (0 = deterministic, 1 = creative, -1 = provider default)",
		options: [
			{ value: "-1", label: "Default", description: "Use provider default" },
			{ value: "0", label: "0", description: "Deterministic" },
			{ value: "0.2", label: "0.2", description: "Focused" },
			{ value: "0.5", label: "0.5", description: "Balanced" },
			{ value: "0.7", label: "0.7", description: "Creative" },
			{ value: "1", label: "1", description: "Maximum variety" },
		],
	},
});

export const cfgTopP = register({
	id: "topP",
	type: "number",
	default: -1,
	ui: {
		tab: "model",
		group: "Sampling",
		label: "Top P",
		description: "Nucleus sampling cutoff (0-1, -1 = provider default)",
		options: [
			{ value: "-1", label: "Default", description: "Use provider default" },
			{ value: "0.1", label: "0.1", description: "Very focused" },
			{ value: "0.3", label: "0.3", description: "Focused" },
			{ value: "0.5", label: "0.5", description: "Balanced" },
			{ value: "0.9", label: "0.9", description: "Broad" },
			{ value: "1", label: "1", description: "No nucleus filtering" },
		],
	},
});

export const cfgTopK = register({
	id: "topK",
	type: "number",
	default: -1,
	ui: {
		tab: "model",
		group: "Sampling",
		label: "Top K",
		description: "Sample from top-K tokens (-1 = provider default)",
		options: [
			{ value: "-1", label: "Default", description: "Use provider default" },
			{ value: "1", label: "1", description: "Greedy top token" },
			{ value: "20", label: "20", description: "Focused" },
			{ value: "40", label: "40", description: "Balanced" },
			{ value: "100", label: "100", description: "Broad" },
		],
	},
});

export const cfgMinP = register({
	id: "minP",
	type: "number",
	default: -1,
	ui: {
		tab: "model",
		group: "Sampling",
		label: "Min P",
		description: "Minimum probability threshold (0-1, -1 = provider default)",
		options: [
			{ value: "-1", label: "Default", description: "Use provider default" },
			{ value: "0.01", label: "0.01", description: "Very permissive" },
			{ value: "0.05", label: "0.05", description: "Balanced" },
			{ value: "0.1", label: "0.1", description: "Strict" },
		],
	},
});

export const cfgPresencePenalty = register({
	id: "presencePenalty",
	type: "number",
	default: -1,
	ui: {
		tab: "model",
		group: "Sampling",
		label: "Presence Penalty",
		description: "Penalty for introducing already-present tokens (-1 = provider default)",
		options: [
			{ value: "-1", label: "Default", description: "Use provider default" },
			{ value: "0", label: "0", description: "No penalty" },
			{ value: "0.5", label: "0.5", description: "Mild novelty" },
			{ value: "1", label: "1", description: "Encourage novelty" },
			{ value: "2", label: "2", description: "Strong novelty" },
		],
	},
});

export const cfgRepetitionPenalty = register({
	id: "repetitionPenalty",
	type: "number",
	default: -1,
	ui: {
		tab: "model",
		group: "Sampling",
		label: "Repetition Penalty",
		description: "Penalty for repeated tokens (-1 = provider default)",
		options: [
			{ value: "-1", label: "Default", description: "Use provider default" },
			{ value: "0.8", label: "0.8", description: "Allow repetition" },
			{ value: "1", label: "1", description: "No penalty" },
			{ value: "1.1", label: "1.1", description: "Mild penalty" },
			{ value: "1.2", label: "1.2", description: "Balanced" },
			{ value: "1.5", label: "1.5", description: "Strong penalty" },
		],
	},
});

const providerDefaultWhenNegative = (value: number): number | undefined => (value >= 0 ? value : undefined);

/** Agent sampling options; a negative sampling setting means "provider default" (`undefined`). */
export const cfgSampling = combine(
	{
		temperature: cfgTemperature,
		topP: cfgTopP,
		topK: cfgTopK,
		minP: cfgMinP,
		presencePenalty: cfgPresencePenalty,
		repetitionPenalty: cfgRepetitionPenalty,
		hideThinkingSummary: cfgOmitThinking,
	},
	values => ({
		temperature: providerDefaultWhenNegative(values.temperature),
		topP: providerDefaultWhenNegative(values.topP),
		topK: providerDefaultWhenNegative(values.topK),
		minP: providerDefaultWhenNegative(values.minP),
		presencePenalty: providerDefaultWhenNegative(values.presencePenalty),
		repetitionPenalty: providerDefaultWhenNegative(values.repetitionPenalty),
		hideThinkingSummary: values.hideThinkingSummary,
	}),
);

export const cfgTextVerbosity = register({
	id: "textVerbosity",
	type: "enum",
	values: ["low", "medium", "high"] as const,
	default: "low",
	ui: {
		tab: "model",
		group: "Sampling",
		label: "Text Verbosity",
		description: "OpenAI Responses and Codex response verbosity (low, medium, or high)",
		options: [
			{ value: "low", label: "Low", description: "Prefer concise responses (default)" },
			{ value: "medium", label: "Medium", description: "Balance brevity and detail" },
			{ value: "high", label: "High", description: "Prefer detailed responses" },
		],
	},
});

export const cfgTierOpenai = register({
	id: "tier.openai",
	type: "enum",
	values: SERVICE_TIER_OPENAI_VALUES,
	default: "none",
	ui: {
		tab: "model",
		group: "Sampling",
		label: "Service Tier — OpenAI",
		description:
			"Processing tier for OpenAI / OpenAI-Codex requests, and OpenAI-family models routed via OpenRouter (none = omit). Sent as `service_tier`.",
		options: SERVICE_TIER_OPENAI_OPTIONS,
	},
});

export const cfgTierAnthropic = register({
	id: "tier.anthropic",
	type: "enum",
	values: SERVICE_TIER_ANTHROPIC_VALUES,
	default: "none",
	ui: {
		tab: "model",
		group: "Sampling",
		label: "Service Tier — Anthropic",
		description:
			'Processing tier for Claude requests. `priority` realizes fast mode (`speed: "fast"`) on supported direct Anthropic models; ignored on Bedrock/Vertex Claude and via OpenRouter.',
		options: SERVICE_TIER_ANTHROPIC_OPTIONS,
	},
});

export const cfgTierGoogle = register({
	id: "tier.google",
	type: "enum",
	values: SERVICE_TIER_GOOGLE_VALUES,
	default: "none",
	ui: {
		tab: "model",
		group: "Sampling",
		label: "Service Tier — Google",
		description:
			"Processing tier for Gemini (Google AI Studio + Vertex) requests, and Google-family models routed via OpenRouter (none = omit). Sent as the top-level `serviceTier` field.",
		options: SERVICE_TIER_GOOGLE_OPTIONS,
	},
});

export const cfgTierDevin = register({
	id: "tier.devin",
	type: "enum",
	values: SERVICE_TIER_DEVIN_VALUES,
	default: "none",
	ui: {
		tab: "model",
		group: "Sampling",
		label: "Service Tier — Devin",
		description:
			"Processing tier for Devin requests. `priority` sends a model's fast lane (`-fast`, `-priority`, `-lightning` wire ids) where it has one; the same switch as `/fast` on a Devin model.",
		options: SERVICE_TIER_DEVIN_OPTIONS,
	},
});

/** Per-family service tiers configured by the `tier.<family>` settings; the starting `/fast` state of a fresh session. */
export const cfgTiers = combine(
	{ openai: cfgTierOpenai, anthropic: cfgTierAnthropic, google: cfgTierGoogle, devin: cfgTierDevin },
	buildServiceTierByFamily,
);

export const cfgTierSubagent = register({
	id: "tier.subagent",
	type: "enum",
	values: SERVICE_TIER_INHERIT_SETTING_VALUES,
	default: "inherit",
	ui: {
		tab: "model",
		group: "Sampling",
		label: "Service Tier — Subagent",
		description:
			"Service Tier for spawned task/eval subagents. Inherit = match the main agent's live per-family tiers (tracks /fast); pick a value to apply it to whichever family the subagent's model belongs to.",
		options: SERVICE_TIER_INHERIT_OPTIONS,
	},
});

export const cfgTierAdvisor = register({
	id: "tier.advisor",
	protocolDefault: ["rpc", "acp"],
	type: "enum",
	values: SERVICE_TIER_INHERIT_SETTING_VALUES,
	default: "none",
	ui: {
		tab: "model",
		group: "Sampling",
		label: "Service Tier — Advisor",
		description:
			"Service Tier for the advisor model. None = standard processing; Inherit = match the main agent's live per-family tiers; pick a value to apply it to the advisor model's family.",
		options: SERVICE_TIER_INHERIT_OPTIONS,
		condition: "advisorEnabled",
	},
});

// Retries
export const cfgRetryEnabled = register({ id: "retry.enabled", type: "boolean", default: true });

export const cfgRetryMaxRetries = register({
	id: "retry.maxRetries",
	type: "number",
	default: 10,
	ui: {
		tab: "model",
		group: "Retry & Fallback",
		label: "Retry Attempts",
		description: "Maximum retry attempts on API errors",
		options: [
			{ value: "1", label: "1 retry" },
			{ value: "2", label: "2 retries" },
			{ value: "3", label: "3 retries" },
			{ value: "5", label: "5 retries" },
			{ value: "10", label: "10 retries" },
		],
	},
});

export const cfgRetryBaseDelayMs = register({ id: "retry.baseDelayMs", type: "number", default: 500 });

export const cfgRetryMaxDelayMs = register({
	id: "retry.maxDelayMs",
	type: "number",
	default: 5 * 60 * 1000,
	ui: {
		tab: "model",
		group: "Retry & Fallback",
		label: "Max Retry Delay",
		description:
			"Maximum wait between retries, in ms. When the retry would wait longer and no credential or model fallback succeeds, the request fails fast instead of sleeping (e.g. 3-hour Anthropic rate-limit windows). 0 disables the ceiling.",
	},
});

export const cfgRetryWaitForUsageReset = register({
	id: "retry.waitForUsageReset",
	type: "boolean",
	default: false,
	ui: {
		tab: "model",
		group: "Retry & Fallback",
		label: "Wait For Usage Reset",
		get description() {
			return `Usage-limit waits within retry.maxDelayMs are already allowed. Enable this to also wait past that cap when the provider reports a reset time, such as a 5-hour or weekly quota window. Waits are abortable (${formatKeyHint("escape")}) but also hold subagents, so leave off for unattended runs.`;
		},
	},
});

export const cfgRetryModelFallback = register({
	id: "retry.modelFallback",
	type: "boolean",
	default: true,
	ui: {
		tab: "model",
		group: "Retry & Fallback",
		label: "Retry Model Fallback",
		description:
			"Allow retry recovery to switch to models in retry.fallbackChains after provider errors. Independent of Auto-Promote Context",
	},
});

export const cfgRetryFallbackOn = register({
	id: "retry.fallbackOn",
	type: "enum",
	values: ["any", "usage-limit", "except-usage-limit"] as const,
	default: "any",
	ui: {
		tab: "model",
		group: "Retry & Fallback",
		label: "Fallback Trigger",
		description: "Which failed requests may switch to a configured fallback model",
		options: [
			{ value: "any", label: "Any error", description: "Every provider error may switch models" },
			{
				value: "usage-limit",
				label: "Usage limits only",
				description: "Switch only on a usage limit; retry other errors on the same model, then surface them",
			},
			{
				value: "except-usage-limit",
				label: "All but usage limits",
				description: "Wait out or surface a usage limit; switch on other errors",
			},
		],
	},
});

export const cfgRetryRateLimitWalksChain = register({
	id: "retry.rateLimitWalksChain",
	type: "boolean",
	default: false,
	ui: {
		tab: "model",
		group: "Retry & Fallback",
		label: "Rate Limit Walks Chain",
		description:
			"On a rate limit, do not hold the retry.fallbackChains walk for a turn whose thinking is signed by the failing model. Off (the default), such a turn keeps retrying the rate-limited model until retry.maxRetries is spent before the chain is reached.",
	},
});

export const cfgRetryUsageAwareFallback = register({
	id: "retry.usageAwareFallback",
	type: "boolean",
	default: false,
	ui: {
		tab: "model",
		group: "Retry & Fallback",
		label: "Usage-Aware Fallback",
		description:
			"Use reliable coding-plan quota reports to prefer same-provider accounts, then configured fallback models, before a hard usage limit. Ordinary configured API keys are excluded.",
	},
});

export const cfgRetryUsageReservePct = register({
	id: "retry.usageReservePct",
	type: "number",
	default: DEFAULT_USAGE_RESERVE_PCT,
	ui: {
		tab: "model",
		group: "Retry & Fallback",
		label: "Reserve Margin",
		description:
			"Treat a coding-plan model as near its limit below this remaining percentage. Unknown or unmapped usage keeps the primary model.",
		condition: "usageAwareFallbackEnabled",
		options: [
			{ value: "5", label: "5%", description: "Act only when nearly exhausted" },
			{ value: "10", label: "10%", description: "Balanced safety margin" },
			{ value: "15", label: "15%", description: "Conservative" },
			{ value: "20", label: "20%", description: "Early protection" },
			{ value: "25", label: "25%", description: "Very conservative" },
		],
	},
});

export const cfgRetryUsageReservePolicy = register({
	id: "retry.usageReservePolicy",
	type: "enum",
	values: ["confirm", "auto", "fail-closed"] as const,
	default: "confirm",
	ui: {
		tab: "model",
		group: "Retry & Fallback",
		label: "Reserve Policy",
		description: "What to do when every same-provider coding-plan account is inside the reserve margin.",
		condition: "usageAwareFallbackEnabled",
		options: [
			{
				value: "confirm",
				label: "Confirm interactively",
				description: "Keep interactive sessions on the primary until confirmed; background agents auto-fallback",
			},
			{
				value: "auto",
				label: "Auto-fallback",
				description: "Always select the next eligible configured fallback",
			},
			{
				value: "fail-closed",
				label: "Fail closed",
				description: "Do not spend reserve quota or select a fallback",
			},
		],
	},
});

export const cfgRetryFallbackChains = register({
	id: "retry.fallbackChains",
	type: "record",
	default: EMPTY_STRING_ARRAYS_RECORD,
	ui: {
		tab: "model",
		group: "Retry & Fallback",
		label: "Retry Fallback Chains",
		description:
			'JSON object mapping model roles, model selectors ("provider/model-id"), or provider wildcards ("provider/*") to ordered fallback selectors, e.g. {"default":["openai/gpt-4o-mini"],"google/*":["google-vertex/*"]}. Model-oriented keys apply whenever that model/provider is active, regardless of role; a "provider/*" entry keeps the failing model\'s id and swaps the provider. An id-prefixed wildcard ("openrouter/google/*") re-prefixes the failing model\'s bare id (google/gemini-x -> openrouter/google/gemini-x) and, used as a key, matches only that provider\'s ids under the prefix. A fallback entry may carry an explicit thinking suffix ("provider/model:low", ":high", ":max", ":off"); a bare entry inherits the failing turn\'s effort, and "provider/*" entries always inherit.',
	},
});

export const cfgRetryFallbackRevertPolicy = register({
	id: "retry.fallbackRevertPolicy",
	type: "enum",
	values: ["cooldown-expiry", "never"] as const,
	default: "cooldown-expiry",
	ui: {
		tab: "model",
		group: "Retry & Fallback",
		label: "Fallback Revert Policy",
		description: "When to return to the primary model after a fallback",
		options: [
			{
				value: "cooldown-expiry",
				label: "Cooldown expiry",
				description:
					"Return to the primary model after its suppression window ends, or once its usage recovers after a usage fallback",
			},
			{ value: "never", label: "Never", description: "Stay on the fallback model until manually changed" },
		],
	},
});

/** Retry/backoff and usage-aware fallback policy (`retry.*` except fallback chains/revert policy). */
export const cfgRetry = combine({
	enabled: cfgRetryEnabled,
	maxRetries: cfgRetryMaxRetries,
	baseDelayMs: cfgRetryBaseDelayMs,
	maxDelayMs: cfgRetryMaxDelayMs,
	waitForUsageReset: cfgRetryWaitForUsageReset,
	modelFallback: cfgRetryModelFallback,
	fallbackOn: cfgRetryFallbackOn,
	rateLimitWalksChain: cfgRetryRateLimitWalksChain,
	usageAwareFallback: cfgRetryUsageAwareFallback,
	usageReservePct: cfgRetryUsageReservePct,
	usageReservePolicy: cfgRetryUsageReservePolicy,
});

/** Retry/backoff policy ({@link cfgRetry}). */
export type RetrySettings = SettingValueOf<typeof cfgRetry>;

export const cfgProvidersAnthropicServerSideFallback = register({
	id: "providers.anthropic.serverSideFallback",
	type: "boolean",
	default: false,
	ui: {
		tab: "model",
		group: "Retry & Fallback",
		label: "Anthropic Server-Side Fallback (Fable 5)",
		description:
			"When a Claude Fable 5 / Mythos 5 request is blocked by Anthropic's safety classifier, retry it on Claude Opus 5 server-side (Anthropic `server-side-fallback-2026-06-01` beta). Opt-in — leaving this off preserves the pre-fallback behavior for every request.",
	},
});

export const cfgProvidersAnthropicDumpRefusals = register({
	id: "providers.anthropic.dumpRefusals",
	type: "boolean",
	default: false,
	ui: {
		tab: "providers",
		group: "Privacy",
		label: "Save Refused Requests",
		description:
			"When Claude refuses a request, save the request and the reply streamed before the refusal to ~/.omp/logs/http-400-requests/ (kept 7 days, 64 MB total); the error names the file",
	},
});

export const cfgProvidersAnthropicCacheKeepalive = register({
	id: "providers.anthropic.cacheKeepalive",
	type: "boolean",
	default: true,
	ui: {
		tab: "model",
		group: "Retry & Fallback",
		label: "Anthropic Cache Keepalive",
		description:
			"Keep a Claude subscription session's 1-hour prompt cache warm while you are active, renewing it every 30 seconds (Anthropic `cache-keepalive-2026-09-03` beta, when your account offers it). While renewed, the cache expires about 5 minutes after the last renewal instead of 1 hour after the last request.",
	},
});

/**
 * Anthropic subscription slow mode (`off` | `auto`). Deliberately has no
 * `/settings` UI: `/slow on|off` on an Anthropic model is the only switch.
 * `auto` switches to low priority automatically when a Claude subscription
 * hits its 5-hour limit and Anthropic offers it. Wrap-up allowance tracking
 * runs either way; this only gates the low-priority lane.
 */
export const cfgProvidersAnthropicSlowMode = register({
	id: "providers.anthropic.slowMode",
	type: "enum",
	values: ["off", "auto"] as const,
	default: "off" as const,
});

// Provider selection
export const cfgProvidersOllamaCloudMaxConcurrency = register({
	id: "providers.ollama-cloud.maxConcurrency",
	type: "number",
	default: 3,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Ollama Cloud Max Concurrency",
		description: "Maximum concurrent Ollama Cloud subagent runs per process; 0 disables the provider-specific limit",
	},
});

export const cfgProvidersWebSearchTimeoutSeconds = register({
	id: "providers.webSearchTimeoutSeconds",
	type: "number",
	default: DEFAULT_WEB_SEARCH_TIMEOUT_SECONDS,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Web Search Timeout",
		description: `Hard timeout for each provider's search transport before web_search advances to the next fallback, in seconds (maximum ${MAX_WEB_SEARCH_TIMEOUT_SECONDS})`,
		options: [
			{ value: "30", label: "30 seconds" },
			{ value: "60", label: "1 minute" },
			{ value: "120", label: "2 minutes" },
			{ value: "180", label: "3 minutes" },
			{ value: "300", label: "5 minutes" },
		],
	},
});

/**
 * Whether OpenAI API web search may fetch live pages. Off sends
 * `external_web_access: false`, so search reads only OpenAI's cached index;
 * healthcare configurations then search only their clinical index.
 */
export const cfgProvidersOpenaiExternalWebAccess = register({
	id: "providers.openaiExternalWebAccess",
	type: "boolean",
	default: true,
	ui: {
		tab: "providers",
		group: "Services",
		label: "OpenAI Live Web Search",
		description:
			"Let OpenAI API web search fetch live pages. Off, it searches only OpenAI's cached index; healthcare models search only their clinical index.",
	},
});

export const cfgProvidersFireworksTier = register({
	id: "providers.fireworksTier",
	type: "enum",
	values: ["standard", "priority"] as const,
	default: "standard",
	ui: {
		tab: "providers",
		group: "Fireworks",
		label: "Fireworks Tier",
		description:
			'Serving path for Fireworks and Fireworks Nexus requests. Priority sends `service_tier: "priority"` for higher reliability during peak traffic at a higher price; Standard omits it. Fast (`-fast`), Ultrafast, Flex, and router models without a Priority lane ignore this.',
		options: [
			{ value: "standard", label: "Standard", description: "Default serving path (no service_tier)" },
			{
				value: "priority",
				label: "Priority",
				description: "Priority serving path: higher reliability, premium per-token pricing",
			},
		],
	},
});

export const cfgProvidersTinyModelDevice = register({
	id: "providers.tinyModelDevice",
	type: "enum",
	values: TINY_MODEL_DEVICE_SETTING_VALUES,
	default: TINY_MODEL_DEVICE_DEFAULT,
	env: {
		name: "PI_TINY_DEVICE",
		parse: raw => TINY_MODEL_DEVICE_SETTING_VALUES.find(value => value === raw.trim().toLowerCase()),
	},
	ui: {
		tab: "providers",
		group: "Tiny Model",
		label: "Tiny Model Device",
		description:
			"Inference backend for local tiny models (titles + memory): an ONNX execution provider, or `mlx` to download MLX weights and run them through mlx-lm on Apple silicon. Default uses CPU-only ONNX. The PI_TINY_DEVICE env var overrides this.",
		options: TINY_MODEL_DEVICE_SETTING_OPTIONS,
	},
});

export const cfgProvidersTinyModelDtype = register({
	id: "providers.tinyModelDtype",
	type: "enum",
	values: TINY_MODEL_DTYPE_SETTING_VALUES,
	default: TINY_MODEL_DTYPE_DEFAULT,
	env: {
		name: "PI_TINY_DTYPE",
		parse: raw => TINY_MODEL_DTYPE_SETTING_VALUES.find(value => value === raw.trim().toLowerCase()),
	},
	ui: {
		tab: "providers",
		group: "Tiny Model",
		label: "Tiny Model Precision",
		description:
			"ONNX quantization/precision for local tiny models. Default uses each model's shipped dtype (q4); lower precision is faster, higher is more faithful. Ignored by the MLX backend (its repos are pre-quantized 4-bit). The PI_TINY_DTYPE env var overrides this.",
		options: TINY_MODEL_DTYPE_SETTING_OPTIONS,
	},
});

export const cfgProvidersAutoThinkingMaxEffort = register({
	id: "providers.autoThinkingMaxEffort",
	type: "enum",
	values: ["xhigh", "max"] as const,
	default: "xhigh",
	ui: {
		tab: "model",
		group: "Thinking",
		label: "Auto Thinking Ceiling",
		description:
			"Highest effort the `auto` classifier may resolve. `xhigh` keeps the classifier one tier below the top, so only an explicit `ultrathink` reaches `max`; `max` lets a turn the classifier judges exceptional bill the top tier on models that expose it.",
		condition: "autoThinkingActive",
		options: [
			{ value: "xhigh", label: "xhigh", description: "Classifier stops at xhigh (default)" },
			{ value: "max", label: "max", description: "Classifier may resolve max where the model supports it" },
		],
	},
});

export const cfgFeaturesUnexpectedStopDetection = register({
	id: "features.unexpectedStopDetection",
	type: "enum",
	values: ["none", "mechanical", "smart"] as const,
	default: "mechanical",
	ui: {
		tab: "interaction",
		group: "Agent",
		label: "Unexpected Stops",
		description:
			"Automatically recover when the assistant stops without a visible message. Smart also classifies text-only stops with a small model.",
		options: [
			{ value: "none", label: "None", description: "Disabled" },
			{
				value: "mechanical",
				label: "Mechanical",
				description: "Retry stops with no visible assistant message; tool calls are excluded (default)",
			},
			{
				value: "smart",
				label: "Smart",
				description: "Mechanical + small-model classification of text-only stops",
			},
		],
	},
});

export const cfgProvidersKimiApiFormat = register({
	id: "providers.kimiApiFormat",
	type: "enum",
	values: ["auto", "openai", "anthropic"] as const,
	default: "auto",
	ui: {
		tab: "providers",
		group: "Protocol",
		label: "Kimi API Format",
		description: "API format for Kimi Code provider (auto follows live model metadata)",
		options: [
			{ value: "auto", label: "Auto", description: "Use the model's server-declared protocol" },
			{ value: "openai", label: "OpenAI", description: "api.kimi.com" },
			{ value: "anthropic", label: "Anthropic", description: "api.moonshot.ai" },
		],
	},
});

export const cfgProvidersOpenaiWebsockets = register({
	id: "providers.openaiWebsockets",
	type: "enum",
	values: ["auto", "off", "on"] as const,
	default: "auto",
	ui: {
		tab: "providers",
		group: "Protocol",
		label: "OpenAI Codex WebSockets",
		description: "WebSocket policy for OpenAI Codex models only",
		options: [
			{ value: "auto", label: "Auto", description: "Use Codex model defaults" },
			{ value: "off", label: "Off", description: "Disable WebSockets for OpenAI Codex models" },
			{ value: "on", label: "On", description: "Force websockets for OpenAI Codex models" },
		],
	},
});

export const cfgProvidersOpenaiResponsesWebsockets = register({
	id: "providers.openaiResponsesWebsockets",
	type: "boolean",
	default: false,
	ui: {
		tab: "providers",
		group: "Protocol",
		label: "OpenAI Responses WebSockets",
		description: "Opt in for catalog-supported standard Responses models; model or request false disables it",
	},
});

/**
 * Whether omp pass (`stencil` provider) and auth-gateway (`transport: pi-native`) session turns go
 * through the WebSocket delta tunnel; a refused upgrade falls back to HTTP.
 */
export const cfgProvidersDeltaTunnel = register({
	id: "providers.deltaTunnel",
	type: "boolean",
	default: true,
	ui: {
		tab: "providers",
		group: "Protocol",
		label: "Delta Tunnel",
		description:
			"Send omp pass and auth-gateway requests over one WebSocket per session, uploading only what changed since the previous request; falls back to HTTP when the server refuses it",
	},
});

export const cfgProvidersOpenaiLiveSteering = register({
	id: "providers.openaiLiveSteering",
	type: "boolean",
	default: false,
	ui: {
		tab: "providers",
		group: "Protocol",
		label: "OpenAI Live Steering",
		description:
			"Deliver messages typed while a GPT-6 response streams into that response over the Codex WebSocket, instead of waiting for the next tool boundary",
	},
});

export const cfgProvidersGeminiStreamToolArguments = register({
	id: "providers.geminiStreamToolArguments",
	type: "boolean",
	default: false,
	ui: {
		tab: "providers",
		group: "Protocol",
		label: "Gemini Streamed Tool Arguments",
		description:
			"Stream Gemini 3+ tool-call arguments as they are generated (Vertex AI, Google AI Ultra). Long calls show progress instead of a silent stream, but fail as malformed far more often",
	},
});

export const cfgProvidersMuseCodeStoreResponses = register({
	id: "providers.muse-code.storeResponses",
	type: "boolean",
	default: false,
	env: "PI_MUSE_STORE_RESPONSES",
	ui: {
		tab: "providers",
		group: "Protocol",
		label: "Muse Code Stored Responses",
		description:
			"Store Muse Code results on Meta's servers so a turn whose connection drops is recovered instead of re-run. Stored runs keep prompts and outputs on Meta's side.",
	},
});
// Process-wide too, so side requests that call `completeSimple`/`streamSimple`
// directly (titles, commit messages, memories) follow the setting.
effect(cfgProvidersMuseCodeStoreResponses, enabled => configureProviderStoreResponses({ "muse-code": enabled }));

/** Config-file only: daily deletion of agy conversations untouched for 14 days. */
export const cfgProvidersAntigravityCliConversationSweep = register({
	id: "providers.antigravity-cli.conversationSweep",
	type: "boolean",
	default: true,
});
effect(cfgProvidersAntigravityCliConversationSweep, enabled => configureAgyConversationSweep(enabled));

export const cfgProvidersOpenaiCodexDaybreak = register({
	id: "providers.openai-codex.daybreak",
	type: "boolean",
	default: true,
	ui: {
		tab: "providers",
		group: "Protocol",
		label: "Codex Daybreak Blue",
		description:
			"Automatically request the Daybreak Blue cyber access program on ChatGPT accounts eligible for it. OpenAI may use content from Daybreak Blue sessions to improve its models. Does not cover dedicated Daybreak Blue models (gpt-daybreak-blue-*), which may still run as Daybreak sessions.",
	},
});
// Sessions pass their own value per request; this process-wide default covers
// callers without a session stream function (titles, commit messages, memories).
effect(cfgProvidersOpenaiCodexDaybreak, enabled => configureCodexAccessPrograms(enabled));

export const cfgProvidersCacheRetention = register({
	id: "providers.cacheRetention",
	type: "enum",
	values: CACHE_RETENTION_SETTING_VALUES,
	default: "auto",
	ui: {
		tab: "providers",
		group: "Protocol",
		label: "Prompt Cache Retention",
		description:
			"Prompt-cache retention forwarded to providers that support it (Anthropic, Bedrock, OpenRouter, OpenAI)",
		options: [
			{
				value: "auto",
				label: "Auto",
				description:
					"Provider default — Anthropic OAuth subscriber sessions default to 1h, API keys use 5m; PI_CACHE_RETENTION still applies",
			},
			{
				value: "short",
				label: "Short (5m)",
				description: "Cheapest cache writes; pair with cache warming to keep short entries alive while idle",
			},
			{
				value: "long",
				label: "Long (1h+)",
				description:
					"Longer TTL where supported (Anthropic/Bedrock 1h, OpenAI GPT-5.6+ Responses 12h); pricier writes, only warmed during active runs",
			},
			{ value: "none", label: "Off", description: "Disable prompt caching and cache-affinity routing" },
		],
	},
});

/**
 * `providers.cacheRetention` as a request's `cacheRetention`. `auto` leaves it
 * unset so provider defaults and the `PI_CACHE_RETENTION` override keep working.
 */
export function configuredCacheRetention(scope: ScopeLike): CacheRetention | undefined {
	const retention = cfgProvidersCacheRetention.get(scope);
	return retention === "auto" ? undefined : retention;
}

export const cfgProvidersCacheWarming = register({
	id: "providers.cacheWarming",
	type: "enum",
	values: ["off", "streaming", "idle"] as const,
	default: "idle",
	ui: {
		tab: "providers",
		group: "Protocol",
		label: "Cache Warming",
		description:
			"Refresh the last request's prompt-cache entry shortly before it expires (Anthropic max_tokens 0 pre-warm, else a capped replay)",
		options: [
			{ value: "off", label: "Off", description: "Disable cache warming" },
			{
				value: "streaming",
				label: "Streaming",
				description: "Protect expensive prefixes during long tool executions; stops when the agent settles",
			},
			{
				value: "idle",
				label: "Idle",
				description:
					"Also refresh 5-minute entries between runs while the expected savings stay above the cost floor",
			},
		],
	},
});

export const cfgProvidersCacheWarmingStrategy = register({
	id: "providers.cacheWarmingStrategy",
	type: "enum",
	values: ["auto", "keepalive", "compact"] as const,
	default: "auto",
	ui: {
		tab: "providers",
		group: "Protocol",
		label: "Cache Warming Strategy",
		description:
			"How a long tool call is bridged once refreshing stops paying: compact the history before the cache expires, or let it expire",
		options: [
			{
				value: "auto",
				label: "Auto",
				description:
					"Refresh while the refresh spend stays within the cheaper buy-out, then compact large prompts or let the entry expire",
			},
			{ value: "keepalive", label: "Keep Alive", description: "Never compact; refresh until it stops paying" },
			{
				value: "compact",
				label: "Compact",
				description: "Compact at the first decision once the prompt reaches the bridge-compaction threshold",
			},
		],
	},
});

export const cfgProvidersCacheWarmingCompactPercent = register({
	id: "providers.cacheWarmingCompactPercent",
	type: "number",
	default: 60,
	ui: {
		tab: "providers",
		group: "Protocol",
		label: "Cache Bridge Compaction Percent",
		description:
			"Share of the context window a prompt must reach before a long tool call may be bridged with compaction; the lower of this and the token limit applies",
		options: [
			{ value: "40", label: "40%" },
			{ value: "50", label: "50%" },
			{ value: "60", label: "60%" },
			{ value: "70", label: "70%" },
			{ value: "80", label: "80%" },
		],
	},
});

export const cfgProvidersCacheWarmingCompactTokens = register({
	id: "providers.cacheWarmingCompactTokens",
	type: "number",
	default: 150_000,
	ui: {
		tab: "providers",
		group: "Protocol",
		label: "Cache Bridge Compaction Tokens",
		description:
			"Prompt tokens from which a long tool call may be bridged with compaction; the lower of this and the window percent applies",
		options: [
			{ value: "50000", label: "50K tokens" },
			{ value: "100000", label: "100K tokens" },
			{ value: "150000", label: "150K tokens" },
			{ value: "200000", label: "200K tokens" },
			{ value: "300000", label: "300K tokens" },
		],
	},
});

export const cfgProvidersStreamFirstEventTimeoutSeconds = register({
	id: "providers.streamFirstEventTimeoutSeconds",
	type: "number",
	default: -1,
	ui: {
		tab: "providers",
		group: "Timeouts",
		label: "Stream First Event Timeout",
		description:
			"Seconds to wait for the first model stream event; -1 uses provider/env defaults, 0 disables the watchdog",
		options: [
			{ value: "-1", label: "Auto", description: "Use provider defaults and PI_* timeout env vars" },
			{ value: "0", label: "Off", description: "Disable first-event timeout" },
			{ value: "300", label: "5 minutes" },
			{ value: "600", label: "10 minutes" },
			{ value: "1800", label: "30 minutes" },
		],
	},
});

export const cfgProvidersStreamIdleTimeoutSeconds = register({
	id: "providers.streamIdleTimeoutSeconds",
	type: "number",
	default: -1,
	ui: {
		tab: "providers",
		group: "Timeouts",
		label: "Stream Idle Timeout",
		description:
			"Seconds a model stream may stay silent between events; -1 uses provider/env defaults, 0 disables the watchdog",
		options: [
			{ value: "-1", label: "Auto", description: "Use provider defaults and PI_* timeout env vars" },
			{ value: "0", label: "Off", description: "Disable idle timeout" },
			{ value: "300", label: "5 minutes" },
			{ value: "600", label: "10 minutes" },
			{ value: "1800", label: "30 minutes" },
		],
	},
});

export const cfgProvidersOpenrouterVariant = register({
	id: "providers.openrouterVariant",
	type: "enum",
	values: ["default", "nitro", "floor", "online", "exacto"] as const,
	default: "default",
	ui: {
		tab: "providers",
		group: "Protocol",
		label: "OpenRouter Routing",
		description:
			"Default routing-variant suffix appended to OpenRouter model IDs (overridden when the selector already names a variant)",
		options: [
			{ value: "default", label: "Default", description: "No suffix; use OpenRouter's default routing" },
			{ value: "nitro", label: ":nitro", description: "Prioritize throughput / lowest latency" },
			{ value: "floor", label: ":floor", description: "Prioritize cheapest available provider" },
			{ value: "online", label: ":online", description: "Enable OpenRouter's web-search plugin" },
			{
				value: "exacto",
				label: ":exacto",
				description: "Cherry-picked high-quality providers (only defined for select models)",
			},
		],
	},
});

export const cfgProvidersFetch = register({
	id: "providers.fetch",
	type: "enum",
	values: ["auto", "local", "parallel", "firecrawl", "jina"] as const,
	default: "auto",
	ui: {
		tab: "providers",
		group: "Services",
		label: "Fetch Provider",
		description: "Reader backend priority for the fetch/read URL tool",
		options: [
			{
				value: "auto",
				label: "Auto",
				description: "Priority: local > parallel > firecrawl > jina",
			},
			{ value: "local", label: "Local", description: "In-process reader engine (always available)" },
			{ value: "parallel", label: "Parallel", description: "Requires PARALLEL_API_KEY" },
			{ value: "firecrawl", label: "Firecrawl", description: "Requires FIRECRAWL_API_KEY" },
			{ value: "jina", label: "Jina", description: "Uses r.jina.ai reader (JINA_API_KEY optional)" },
		],
	},
});

/**
 * Whether `web_search` offers the model a per-request `provider` argument. Its
 * choices are the search families of the configured `web` chain; a named family
 * runs only its own chain entries and never falls back to another engine.
 */
export const cfgProvidersWebSearchProviderChoice = register({
	id: "providers.webSearchProviderChoice",
	type: "boolean",
	default: false,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Model Picks Search Engine",
		description:
			"Let the model pick one engine from your web search chain per request. A picked engine does not fall back to the rest of the chain.",
	},
});

/**
 * Whether `web_search` and the URL reader may use third-party services the user
 * holds no credential for. Off, they stick to configured services; a per-request
 * `omp q --model` selector still runs.
 */
export const cfgProvidersWebKeyless = register({
	id: "providers.webKeyless",
	type: "boolean",
	default: true,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Keyless Web Services",
		description:
			"Let web search and URL reading use third-party services without your credential: keyless Parallel, Exa, Firecrawl, Keenable, and Perplexity, the Jina reader, and scraped engines (Startpage, DuckDuckGo, Ecosia, Google, Mojeek, Hacker News). Off, only services you configured run.",
	},
});

/** A saved-reset window with its own auto-redeem consent. */
export type ResetWindow = "5h" | "weekly" | "fable";

function resetWindowSetting<const Id extends string>(id: Id, label: string, description: string) {
	return register({
		id,
		type: "enum",
		values: ["unset", "yes", "no"] as const,
		default: "unset" as const,
		ui: {
			tab: "providers",
			group: "Services",
			label,
			description: `${description} unset asks before spending and never spends without a prompt; yes spends without asking; no never spends.`,
			options: [
				{ value: "unset", label: "Unset", description: "Ask before spending; never spend without a prompt." },
				{ value: "yes", label: "Yes", description: "Spend eligible saved resets without asking." },
				{ value: "no", label: "No", description: "Never spend saved resets for this window." },
			],
		},
	});
}

// Codex saved rate-limit resets (auto-redeem)
export const cfgCodexResetsAutoRedeem5h = resetWindowSetting(
	"codexResets.autoRedeem5h",
	"Codex Auto-Redeem Saved Resets (5h)",
	"Spend saved Codex resets on 5-hour-only blocks and on expiring credits whose fullest chat window is 5h.",
);

export const cfgCodexResetsAutoRedeemWeekly = resetWindowSetting(
	"codexResets.autoRedeemWeekly",
	"Codex Auto-Redeem Saved Resets (Weekly)",
	"Spend saved Codex resets on weekly blocks and on expiring credits whose fullest chat window is weekly. A block known only from a short 429 wait needs both Codex windows.",
);

export const cfgCodexResetsMinBlockedMinutes = register({
	id: "codexResets.minBlockedMinutes",
	type: "number",
	default: 60,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Codex Auto-Redeem Min Block",
		description:
			"Only auto-redeem when the natural unblock — the latest reset among the exhausted 5h/weekly windows — is at least this many minutes away (don't spend a scarce credit to save a short wait). Raise it (e.g. 360) to ignore 5h-only blocks.",
	},
});

export const cfgCodexResetsKeepCredits = register({
	id: "codexResets.keepCredits",
	type: "number",
	default: 0,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Codex Auto-Redeem Reserve",
		description:
			"Never auto-spend below this many saved resets (0 = the last credit may be spent automatically). Credits about to expire are exempt — a reserved credit that expires preserves nothing.",
	},
});

export const cfgCodexResetsSalvageHorizonHours = register({
	id: "codexResets.salvageHorizonHours",
	type: "number",
	default: 12,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Codex Reset Salvage Horizon",
		description:
			"With auto-redeem enabled, spend a saved Codex reset within this many hours of expiry when either chat window has meaningful usage. 0 disables early salvage; credits expiring within 5 minutes are still attempted regardless of usage.",
	},
});

export const cfgCodexResetsExpirySalvage = register({
	id: "codexResets.expirySalvage",
	type: "boolean",
	default: true,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Codex Reset Expiry Salvage",
		description:
			"Spend saved Codex resets that are about to expire, even when no chat window is exhausted (a full reset forfeits any remaining weekly headroom and restarts the window). Off: auto-redeem only restores an exhausted, blocked account, and expiring credits are left to lapse, including the 5-minute last chance.",
	},
});

/** Codex saved-reset auto-redeem policy (`codexResets.*`). */
export const cfgCodexResets = combine({
	autoRedeem5h: cfgCodexResetsAutoRedeem5h,
	autoRedeemWeekly: cfgCodexResetsAutoRedeemWeekly,
	minBlockedMinutes: cfgCodexResetsMinBlockedMinutes,
	keepCredits: cfgCodexResetsKeepCredits,
	salvageHorizonHours: cfgCodexResetsSalvageHorizonHours,
	expirySalvage: cfgCodexResetsExpirySalvage,
});

/** Whether automatic reset redemption asks first, spends, or remains disabled. */
export type ResetAutoRedeemMode = SettingValueOf<typeof cfgCodexResetsAutoRedeem5h>;

// Claude Cedar/Juniper/Fable rate-limit resets (independent auto-redeem consent)
export const cfgClaudeResetsAutoRedeem5h = resetWindowSetting(
	"claudeResets.autoRedeem5h",
	"Claude Auto-Redeem Saved Resets (5h)",
	"Spend Claude Cedar or Juniper resets on 5-hour-only blocks and on expiring grants whose fullest covered limit is 5h.",
);

export const cfgClaudeResetsAutoRedeemWeekly = resetWindowSetting(
	"claudeResets.autoRedeemWeekly",
	"Claude Auto-Redeem Saved Resets (Weekly)",
	"Spend Claude Cedar resets on weekly or model-scoped blocks and on expiring grants whose fullest covered limit is weekly.",
);

export const cfgClaudeResetsAutoRedeemFable = resetWindowSetting(
	"claudeResets.autoRedeemFable",
	"Claude Auto-Redeem Fable Resets",
	"Spend Claude Fable launch resets, which restore Fable weekly usage plus the 5h window. Only this setting governs them.",
);

export const cfgClaudeResetsMinBlockedMinutes = register({
	id: "claudeResets.minBlockedMinutes",
	type: "number",
	default: 60,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Claude Auto-Redeem Min Block",
		description:
			"Only auto-redeem when the natural unblock — the latest reset among the exhausted covered windows — is at least this many minutes away. A 5-hour-only reset is never used for a weekly or model-scoped block.",
	},
});

export const cfgClaudeResetsKeepCredits = register({
	id: "claudeResets.keepCredits",
	type: "number",
	default: 0,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Claude Auto-Redeem Reserve",
		description:
			"Keep at least this many Claude resets banked (0 allows the last eligible reset to be spent automatically). The reserve applies to early salvage, but not to eligible resets expiring within 5 minutes.",
	},
});

export const cfgClaudeResetsSalvageHorizonHours = register({
	id: "claudeResets.salvageHorizonHours",
	type: "number",
	default: 12,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Claude Reset Salvage Horizon",
		description:
			"With auto-redeem enabled, use a server-selected Cedar reset within this many hours of expiry when its covered windows have meaningful usage. 0 disables early salvage; eligible Cedar or Juniper resets expiring within 5 minutes are still attempted regardless of usage or reserve. Provider limit requirements still apply.",
	},
});

/** Claude reset auto-redeem policy (`claudeResets.*`), independent of {@link cfgCodexResets}. */
export const cfgClaudeResets = combine({
	autoRedeem5h: cfgClaudeResetsAutoRedeem5h,
	autoRedeemWeekly: cfgClaudeResetsAutoRedeemWeekly,
	autoRedeemFable: cfgClaudeResetsAutoRedeemFable,
	minBlockedMinutes: cfgClaudeResetsMinBlockedMinutes,
	keepCredits: cfgClaudeResetsKeepCredits,
	salvageHorizonHours: cfgClaudeResetsSalvageHorizonHours,
});

/** Each provider's saved-reset window settings: the only keys a consent answer is saved to. */
export const resetWindowSettings: Record<
	"openai-codex" | "anthropic",
	Partial<Record<ResetWindow, Setting<ResetAutoRedeemMode>>>
> = {
	"openai-codex": { "5h": cfgCodexResetsAutoRedeem5h, weekly: cfgCodexResetsAutoRedeemWeekly },
	anthropic: {
		"5h": cfgClaudeResetsAutoRedeem5h,
		weekly: cfgClaudeResetsAutoRedeemWeekly,
		fable: cfgClaudeResetsAutoRedeemFable,
	},
};

/** Each saved-reset window's consent; a window a provider lacks reads as `no`. */
export type ResetWindowModes = Partial<Record<ResetWindow, ResetAutoRedeemMode>>;

/** The current consent of every saved-reset window `provider` has. */
export function resetWindowModes(provider: "openai-codex" | "anthropic", scope: ScopeLike): ResetWindowModes {
	const modes: ResetWindowModes = {};
	for (const [window, setting] of Object.entries(resetWindowSettings[provider])) {
		modes[window as ResetWindow] = setting.get(scope);
	}
	return modes;
}

export const cfgThinkingBudgetsMinimal = register({ id: "thinkingBudgets.minimal", type: "number", default: 1024 });

export const cfgThinkingBudgetsLow = register({ id: "thinkingBudgets.low", type: "number", default: 2048 });

export const cfgThinkingBudgetsMedium = register({ id: "thinkingBudgets.medium", type: "number", default: 8192 });

export const cfgThinkingBudgetsHigh = register({ id: "thinkingBudgets.high", type: "number", default: 16384 });

export const cfgThinkingBudgetsXhigh = register({ id: "thinkingBudgets.xhigh", type: "number", default: 32768 });

export const cfgThinkingBudgetsMax = register({ id: "thinkingBudgets.max", type: "number", default: 32768 });

/** Token budget per thinking level (`thinkingBudgets.*`) on transports that accept reasoning token budgets. */
export const cfgThinkingBudgets = combine({
	minimal: cfgThinkingBudgetsMinimal,
	low: cfgThinkingBudgetsLow,
	medium: cfgThinkingBudgetsMedium,
	high: cfgThinkingBudgetsHigh,
	xhigh: cfgThinkingBudgetsXhigh,
	max: cfgThinkingBudgetsMax,
});

/** Rejects a cost threshold that is not a positive USD amount. */
function validateCostThreshold(id: string): (raw: unknown) => void {
	return raw => {
		if (raw === undefined || raw === null || (typeof raw === "number" && Number.isFinite(raw) && raw > 0)) return;
		throw new Error(`Invalid ${id}: expected a positive USD amount, got ${Bun.inspect(raw)}.`);
	};
}

/** Session-tree spend (USD) at which omp warns once; `--warn-cost` overrides it for one run. */
export const cfgSessionWarnCost = register({
	id: "session.warnCost",
	type: "number",
	default: undefined,
	validate: validateCostThreshold("session.warnCost"),
});

/** Session-tree spend (USD) at which omp stops sending model requests; `--max-cost` overrides it for one run. */
export const cfgSessionMaxCost = register({
	id: "session.maxCost",
	type: "number",
	default: undefined,
	validate: validateCostThreshold("session.maxCost"),
});
