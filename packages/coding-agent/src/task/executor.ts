/**
 * Subagent execution.
 *
 * Runs each subagent on its home thread (a pooled worker when worker mode is on, see
 * `../thread/services/executor`; else the calling thread) and forwards AgentEvents for
 * progress tracking.
 */

import * as fs from "node:fs/promises";
import * as os from "node:os";
import path from "node:path";
import type { AgentEvent, AgentIdentity, AgentMessage, AgentTelemetryConfig } from "@oh-my-pi/pi-agent-core";
import { AgentBusyError, extractIntent, recordHandoff, resolveTelemetry } from "@oh-my-pi/pi-agent-core";
import type { Api, AssistantMessageEvent, Model, ServiceTierByFamily, ToolCall, Usage } from "@oh-my-pi/pi-ai";
import { SERVICE_TIER_FAMILIES } from "@oh-my-pi/pi-ai/types";
import { isCursorExecResolved } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { flattenLine } from "@oh-my-pi/pi-tui/text/sanitize";
import {
	isRecord,
	logger,
	popLoopPhase,
	postmortem,
	prompt,
	pushLoopPhase,
	sanitizeText,
	untilAborted,
} from "@oh-my-pi/pi-utils";
import {
	ASYNC_JOB_MANAGER_SHUTDOWN_REASON,
	AsyncJobError,
	type AsyncJobManagerApi,
	type AsyncJobRunResult,
} from "../async";
import type { Rule } from "../capability/rule";
import type { EffectiveExtensionRoots } from "../capability/types";
import { ModelRegistry } from "../config/model-registry";
import { formatModelSelectorValue } from "../config/model-selector";
import { previewLine, shortenToolArgumentPaths, TRUNCATE_LENGTHS } from "../utils/render-utils";
import { replaceTabs, truncateToWidth } from "../utils/text-width";
import { diffStats, type EditMode, getEditInputPaths } from "../tools/details/edit";
import {
	disabledProviderIds,
	enabledProviderModels,
	formatModelStringWithRouting,
	modelNotFoundMessage,
	resolveAgentAdvisorRolePattern,
	resolveAgentAdvisorSelection,
	resolveAgentPrewalkPattern,
	resolveConfiguredModelPatterns,
	resolveExplicitModelRole,
	resolveModelOverride,
	resolveModelOverrideWithAuthFallback,
	resolveSpawnModelIdentity,
} from "../config/model-resolver";
import type { PromptTemplate } from "../config/prompt-templates";
import {
	isServiceTierForFamily,
	resolveAgentServiceTierOverride,
	resolveSubagentServiceTier,
	type ServiceTierInheritSettingValue,
} from "../config/service-tier";
import type { CompactionThresholdPair } from "../config/compaction-threshold";
import { type OAuthAccountPools, validateAgentAccountPools } from "../config/account-pools";
import { lookup as lookupSetting } from "../config/registry";
import { type OverlayLayers, Settings } from "../config/settings";

import type { EvalToolDescriptor } from "../eval/types";
import type { ToolPathWithSource } from "../extensibility/custom-tools";
import type { CustomTool } from "../extensibility/custom-tools/types";
import type { PreparedExtension } from "../extensibility/extensions/types";
import { buildSkillPromptMessage, type Skill } from "../extensibility/skills";
import type { HindsightSessionStateApi } from "../hindsight/state";
import type { LocalProtocolOptions } from "../internal-urls";
import { IrcBus } from "../irc/bus";
import type { MCPManagerApi, MCPToolGrant, MCPToolScope } from "../mcp/manager";
import type { MnemopiSessionStateApi } from "../mnemopi/state";
import { initializeExtensions } from "../modes/runtime-init";
import subagentAsyncPendingTemplate from "../prompts/system/subagent-async-pending.md" with { type: "text" };
import subagentSystemPromptTemplate from "../prompts/system/subagent-system-prompt.md" with { type: "text" };
import submitReminderTemplate from "../prompts/system/subagent-yield-reminder.md" with { type: "text" };
import {
	AgentIdOwnedError,
	AgentLifecycleManager,
	type AgentReviver,
	freeAgentIdForSpawn,
	releaseLaunchAfter,
} from "../registry/agent-lifecycle";
import { type AgentRef, AgentRegistry, type AgentRegistryApi, MAIN_AGENT_ID } from "../registry/agent-registry";
import { ensurePersistedRoster, isCurrentSessionRosterRef } from "../registry/persisted-agents";
import {
	type CreateAgentSessionOptions,
	type CreateAgentSessionResult,
	createAgentSession,
	discoverAuthStorage,
} from "../sdk";
import {
	type AgentSession,
	type AgentSessionEvent,
	type Prewalk,
	PromptDroppedError,
	type PromptOptions,
} from "../session/agent-session";
import { isLocalAgentSession } from "../session/agent-session-handle";
import type { AgentSessionDisposeOptions } from "../session/agent-session-types";
import { type ArtifactManagerApi, writeArtifact } from "../session/artifacts";
import { ASYNC_RESULT_MESSAGE_TYPE } from "../session/async-job-delivery";
import type { AuthStorage } from "../session/auth-storage";
import { type CostCapRefusal, CostCapError, type CostGateApi } from "../session/cost-gate";
import { type ContinuingSubagents, INTERRUPTED_TURN_ERROR } from "../session/exit-diagnostics";
import { SKILL_PROMPT_MESSAGE_TYPE, usageContextTokens } from "../session/messages";
import type { CompletionJournal } from "../session/model-usage-journal";
import { canArmPrewalkHandoff } from "../session/prewalk";
import { EPHEMERAL_MODEL_CHANGE_ROLE, type PersistedSessionInit } from "../session/session-entries";
import { extractSessionInit, hasConversationalHistory, SessionManager } from "../session/session-manager";
import { truncateTail } from "../tools/streaming-output";
import {
	AUTO_THINKING,
	assertModelFitsTaskEffortCeiling,
	clampThinkingLevelToCeiling,
	effortCeilingFor,
	parseConfiguredThinkingLevel,
	prewalkWouldBeNoop,
	resolveTaskEffortLevel,
	type TaskEffort,
	type ThinkingLevelCeiling,
} from "../thinking/levels";
import { type ConfiguredThinkingLevel } from "../utils/render-utils";
import type { ContextFileEntry, ToolSession } from "../tools";
import { resolveEvalBackends } from "../tools/eval-backends";
import { isIrcEnabled } from "../irc/messaging";
import { LIST_STATUS_ORDER } from "../irc/irc-types";
import { DEFAULT_PEER_ROSTER_LIMIT } from "../irc/irc-types";
import { normalizeSchema } from "../tools/jtd-to-json-schema";
import { buildOutputValidator, summarizeValidationFailure } from "../tools/output-schema-validator";
import { ToolAbortError } from "../tools/tool-errors";
import { resetYieldTurnState } from "../tools/yield";
import { type EventBus, emitSubagentFrame } from "../utils/event-bus";
import { trackLateCleanup } from "../utils/late-cleanup";
import { isMainThread } from "../thread/identity";
import { runFollowUpTurnOnHome, runSubprocessPlaced } from "../thread/executor-routing";
import { existingSubagentWorkerPool, subagentWorkerPool } from "../thread/subagent-worker";
import { buildNamedToolChoice } from "../utils/tool-choice";
import type { WorkspaceTree } from "../workspace-tree";
import { isCompletionProbeEnabled, startCompletionProbe } from "./completion-probe";
import { appendToolResult, createTaskWidgetInputs, TOOLS_SOURCE_LABEL } from "./widget-inputs";
import { TextTap } from "../job-widgets/text-tap";
import { TOOLS_SOURCE_ID } from "../job-widgets/types";
import { attributeSubagentError } from "./error-attribution";
import { evalToolDescriptor } from "../eval/tool-descriptors";
import { generateTaskLabel } from "./label";
import { resolveAgentPrewalkDefault } from "./prewalk";
import { isReadOnlyAgent } from "./read-only-policy";
import { formatTaskResultSummary } from "./result-summary";
import { subprocessToolRegistry } from "./subprocess-tool-registry";
import { unusableModelReason } from "./revive-model";
import { recordStepsSent, type StepProgress, type StepReportRoute, sendStepReport } from "./steps";
import {
	SPAWN_LIVE_INPUT_NAMES,
	SPAWNER_LIVE_INPUT_NAMES,
	type SpawnerLiveInputName,
	type SpawnSpecInputs,
	type SpawnSpecSettings,
	type SubagentSpawnSpec,
	spawnSpecFromSpawn,
	spawnSpecSettings,
} from "./spawn-spec";
import type { WorkPoolYieldItem } from "./workpool-yield";
import {
	type AgentDefinition,
	MAX_OUTPUT_BYTES,
	MAX_OUTPUT_LINES,
	TASK_SUBAGENT_EVENT_CHANNEL,
	type SubagentLifecyclePayload,
	type SubagentRunEnd,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "./types";
import {
	type AgentProgress,
	type AgentStreaming,
	type SingleResult,
	type StructuredSubagentOutput,
	type StructuredSubagentSchemaMode,
	type StructuredSubagentSchemaSource,
	type TaskToolDetails,
	type YieldItem,
} from "./task-details";
import { yieldSectionShapes } from "./yield-assembly";
import { assertPerCallModelApproved, PerCallModelError, type PerCallModelGrants } from "./model-approval";
import { assembleYieldResult } from "./yield-sections";
import {
	cfgTaskPrewalk,
	cfgTaskAgentPrewalk,
	cfgTaskAgentPrewalkAuto,
	cfgTaskSoftRequestBudgetNotice,
	cfgTaskSoftRequestBudget,
	cfgTaskAgentSoftRequestBudget,
	cfgTaskAgentIdleTtlMs,
	cfgTaskMaxRuntimeMs,
	cfgTaskMaxRecursionDepth,
	cfgTaskAgentAdvisor,
	cfgTaskAgentAccountPools,
	cfgTaskEnableLsp,
	taskEffortCeiling,
} from "./settings";
import {
	cfgTierSubagent,
	cfgTiers,
	cfgRetryFallbackChains,
	cfgDefaultThinkingLevel,
	cfgPrewalkAutoTarget,
	PREWALK_INITIAL_TARGET,
} from "../session/settings";
import { type AutoPrewalkDecision, classifyAutoPrewalk } from "../auto-prewalk/classifier";
import { type JudgmentUsage, journalJudgmentUsage, type NativeJudgmentDeps } from "../judgment";
import { cfgDisabledProviders, cfgModelRoles } from "../config/model-settings";
import { cfgOffline } from "../config/auxiliary-model-policy";
import { getRetryFallbackRole, installRetryFallbackRole } from "../session/retry-fallback-chains";
import {
	cfgCompactionModelThresholdsEnabled,
	cfgCompactionThresholdPercent,
	cfgCompactionThresholdTokens,
	cfgWorkspaceAdditionalDirectories,
} from "../session/context-settings";

export type { YieldItem } from "./task-details";

const TASK_ABORT_CLEANUP_GRACE_MS = 10_000;

/**
 * Soft per-agent request budgets (assistant requests per run). Crossing the
 * budget injects a wrap-up steering notice (`task.softRequestBudgetNotice`,
 * on by default). At 1.5x the budget the free-running turn is stopped and the
 * agent is driven to one forced final `yield` so partial findings come back
 * as a real report; only if it still refuses to yield within
 * {@link BUDGET_STOP_GRACE_REQUESTS} more requests is the run hard-aborted.
 * Entries are ceilings, not fixed values: the `default` key applies to agents
 * without an explicit entry, and the `task.softRequestBudget` setting can only
 * lower an agent's budget, never raise it above its bundled entry (0 disables
 * the guard entirely). An agent's `task.agentSoftRequestBudget` entry replaces
 * both.
 */
export const SOFT_REQUEST_BUDGET: Record<string, number> = {
	scout: 100,
	sonic: 100,
	default: 200,
};

/**
 * Resolves the effective soft request budget for an agent. Its exact-name
 * `task.agentSoftRequestBudget` entry wins as given (0 disables its guard).
 * Otherwise the configured `task.softRequestBudget` and the agent's bundled
 * entry are both upper bounds, so the tighter one wins; a configured budget of
 * 0 disables the guard regardless of the bundled entry.
 */
export function resolveSoftRequestBudget(
	agentName: string,
	configuredBudget: number,
	agentBudgets: Readonly<Record<string, number | null>> = {},
): number {
	const agentBudget = agentBudgets[agentName];
	if (typeof agentBudget === "number") return agentBudget;
	const normalized = Math.max(0, Math.trunc(configuredBudget));
	if (normalized === 0) return 0;
	return Math.min(normalized, SOFT_REQUEST_BUDGET[agentName] ?? normalized);
}

/** `agentName`'s soft request budget and notice switch from `settings`: every run, wake, revival and workpool turn. */
export function softRequestBudgetFor(
	agentName: string,
	settings: Settings,
): { softRequestBudget: number; softRequestBudgetNotice: boolean } {
	return {
		softRequestBudget: resolveSoftRequestBudget(
			agentName,
			Number(cfgTaskSoftRequestBudget.get(settings)) || 0,
			cfgTaskAgentSoftRequestBudget.get(settings),
		),
		softRequestBudgetNotice: cfgTaskSoftRequestBudgetNotice.get(settings),
	};
}

/** Extra requests allowed after a budget stop for the forced yield to land before the run is hard-aborted. */
export const BUDGET_STOP_GRACE_REQUESTS = 5;

/** Steering notice injected when a subagent crosses its soft request budget. */
export function buildBudgetNotice(requests: number, budget: number): string {
	return `[budget notice] You have used ${requests} requests in this run (soft budget: ${budget}). Wrap up now: finish the current step and deliver your final report. At ${Math.ceil(budget * 1.5)} requests the run is force-stopped and you will be asked to report whatever you have.`;
}

/** Flatten whitespace and clip salvage text for the cancelled-child summary line. */
function formatSalvageSnippet(text: string, maxLength = 500): string {
	const flattened = text.replace(/\s+/g, " ").trim();
	return flattened.length > maxLength ? `${flattened.slice(0, maxLength - 1)}…` : flattened;
}

/** The model reasons, or writes prose: the stream states without a payload, shared by every snapshot. */
const STREAMING_THINKING: AgentStreaming = { kind: "thinking" };
const STREAMING_TEXT: AgentStreaming = { kind: "text" };

/** Whether two line lists hold the same lines in order. */
function sameLines(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}

/** Whether two flat records hold the same keys with identical values. */
function sameFields(a: object, b: object): boolean {
	const aKeys = Object.keys(a);
	if (aKeys.length !== Object.keys(b).length) return false;
	for (const key of aKeys) {
		if (!Object.hasOwn(b, key) || a[key as keyof typeof a] !== b[key as keyof typeof b]) return false;
	}
	return true;
}

/** Events the run monitor tracks: the core loop events plus the session's `agent_pause`. */
type MonitoredEvent = AgentEvent | Extract<AgentSessionEvent, { type: "agent_pause" }>;

/** Event types the run monitor tracks for progress and output. */
const monitoredEventTypes = new Set<MonitoredEvent["type"]>([
	"agent_start",
	"agent_pause",
	"agent_end",
	"turn_start",
	"turn_end",
	"message_start",
	"message_update",
	"message_end",
	"tool_execution_start",
	"tool_execution_update",
	"tool_execution_end",
]);

const isMonitoredEvent = (event: AgentSessionEvent): event is MonitoredEvent =>
	monitoredEventTypes.has(event.type as MonitoredEvent["type"]);

function normalizeModelPatterns(value: string | string[] | undefined): string[] {
	if (!value) return [];
	if (Array.isArray(value)) {
		return value.map(entry => entry.trim()).filter(Boolean);
	}
	return value
		.split(",")
		.map(entry => entry.trim())
		.filter(Boolean);
}

/** Session-scoped role owning subagent `id`'s retry fallback chain; cold revival reinstalls it under this name. */
export function subagentRetryFallbackRole(id: string): string {
	return `subagent:${id}`;
}

interface SubagentRetryFallbackCandidate {
	model: Model<Api>;
	selector: string;
}

function resolveSubagentRetryFallbackCandidates(
	modelPatterns: string[],
	modelRegistry: ModelRegistry,
	settings: Settings,
): SubagentRetryFallbackCandidate[] {
	const candidates: SubagentRetryFallbackCandidate[] = [];
	const seen = new Set<string>();
	const disabledProviders = new Set(cfgDisabledProviders.get(settings));
	for (const pattern of modelPatterns) {
		const resolved = resolveModelOverride([pattern], modelRegistry, settings);
		if (!resolved.model) continue;
		if (disabledProviders.has(resolved.model.provider)) continue;
		const selector = resolved.explicitThinkingLevel
			? formatModelSelectorValue(formatModelStringWithRouting(resolved.model), resolved.thinkingLevel)
			: formatModelStringWithRouting(resolved.model);
		if (seen.has(selector)) continue;
		seen.add(selector);
		candidates.push({ model: resolved.model, selector });
	}
	return candidates;
}

/**
 * Chain a single-model subagent inherits when its own model patterns supply no
 * fallbacks of their own. The child is pinned to a `subagent:<id>` role whose
 * chain shadows every configured role chain (see
 * {@link installSubagentRetryFallbackChain}), so a role-alias request (`@smol`,
 * the bundled `task` agent's `@task`) MUST inherit that role's chain —
 * otherwise the pin silently re-routes the child onto the `default` role's
 * chain. Explicit model selectors keep inheriting `default`: they carry no role
 * identity, and a role that happens to be assigned the same model must not
 * capture the child's fallback routing.
 *
 * Spawn paths preserve the pre-expansion alias as `modelRole` because their
 * model patterns are already expanded. Direct callers may still supply an
 * unexpanded alias through `modelOverride` or `agent.model`; retain that
 * existing path by deriving the role only when no preserved role was supplied.
 */
function resolveSubagentInheritedRetryFallbackChain(
	settings: Settings,
	modelRegistry: ModelRegistry,
	role: string | undefined,
): string[] | undefined {
	const configuredChains = cfgRetryFallbackChains.get(settings);
	// An explicitly emptied role chain means "no fallbacks", not "inherit
	// default" — mirrors expandDefaultRetryFallbackChains.
	const fallbackChain = (role !== undefined ? configuredChains?.[role] : undefined) ?? configuredChains?.default;
	if (!Array.isArray(fallbackChain) || !fallbackChain.every(entry => typeof entry === "string")) {
		return undefined;
	}
	const disabledProviders = new Set(cfgDisabledProviders.get(settings));
	return fallbackChain.filter(entry => {
		const resolved = resolveModelOverride([entry], modelRegistry, settings);
		return !resolved.model || !disabledProviders.has(resolved.model.provider);
	});
}

function installSubagentRetryFallbackChain(args: {
	settings: Settings;
	id: string;
	candidates: SubagentRetryFallbackCandidate[];
	inheritedFallbackChain: string[] | undefined;
	model: Model<Api> | undefined;
	authFallbackUsed: boolean;
}): string | undefined {
	const { settings, id, candidates, inheritedFallbackChain, model, authFallbackUsed } = args;
	if (!model || authFallbackUsed || candidates.length === 0) return undefined;

	const selectedIndex = candidates.findIndex(
		candidate => candidate.model.provider === model.provider && candidate.model.id === model.id,
	);
	if (selectedIndex < 0) return undefined;
	const fallbackSelectors = candidates.slice(selectedIndex + 1).map(candidate => candidate.selector);
	// A single configured model may reuse its role's (or the default) configured chain, but never an implicit parent fallback.
	const fallbackChain = fallbackSelectors.length > 0 ? fallbackSelectors : inheritedFallbackChain;
	if (!Array.isArray(fallbackChain) || !fallbackChain.every(entry => typeof entry === "string")) {
		return undefined;
	}

	const role = subagentRetryFallbackRole(id);
	installRetryFallbackRole(settings, role, { primary: candidates[selectedIndex].selector, chain: fallbackChain });
	return role;
}

export interface IrcPeerRosterRow {
	id: string;
	displayName: string;
	kind: string;
	status: string;
	activity?: string;
}

export interface IrcPeerRosterData {
	/** Live (running+idle) peer rows, bounded at DEFAULT_PEER_ROSTER_LIMIT. */
	peers: IrcPeerRosterRow[];
	/** Current-root parked refs, counted but never named. */
	parkedCount: number;
	/** Live rows dropped by the bound; the prompt reports them truthfully. */
	omittedCount: number;
}

export function collectIrcPeerRoster(
	registry: AgentRegistryApi,
	selfId: string,
	rootSessionFile?: string,
): IrcPeerRosterData {
	// Running before idle, then newest activity
	// first — so the cap keeps the newest relevant siblings, not an
	// insertion-order prefix.
	const live = registry
		.listVisibleTo(selfId)
		.sort(
			(a, b) =>
				(LIST_STATUS_ORDER[a.status] ?? 9) - (LIST_STATUS_ORDER[b.status] ?? 9) || b.lastActivity - a.lastActivity,
		);
	const limit = DEFAULT_PEER_ROSTER_LIMIT;
	const omittedCount = Math.max(0, live.length - limit);
	const peers = (omittedCount > 0 ? live.slice(0, limit) : live).map(peer => ({
		id: peer.id,
		displayName: peer.displayName,
		kind: peer.kind,
		status: peer.status,
		activity: peer.activity,
	}));
	let parkedCount = 0;
	for (const ref of registry.list()) {
		if (
			ref.id !== selfId &&
			ref.kind !== "advisor" &&
			ref.status === "parked" &&
			isCurrentSessionRosterRef(ref, rootSessionFile)
		) {
			parkedCount++;
		}
	}
	return { peers, parkedCount, omittedCount };
}

/** Options for subagent execution */
export interface ExecutorOptions {
	cwd: string;
	/** Cost gate of the parent session tree; the subagent's requests count toward it. */
	costGate?: CostGateApi;
	/** Additional workspace directories to seed on the subagent session (multi-root). */
	additionalDirectories?: string[];
	/** Exact provider credential resolver inherited from the parent session. */
	getApiKey?: CreateAgentSessionOptions["getApiKey"];
	/** Parent session's manager; the child and its revived turns use this exact delivery scope. */
	asyncJobManager?: AsyncJobManagerApi;
	/** Parent session whose stored credential affinities seed the child session. */
	credentialSourceSessionId?: string;
	worktree?: string;
	agent: AgentDefinition;
	task: string;
	/**
	 * Every step prompt of a stepped spawn (`renderStepPrompts` in `./steps`):
	 * {@link task} already carries the first, the run sends each later one once
	 * the previous one was delivered. Absent for a single-prompt assignment.
	 */
	steps?: string[];
	assignment?: string;
	/** Shared background from the task call (`task.batch`), rendered into the subagent's system prompt. */
	context?: string;
	/**
	 * The session's active overall plan, handed off so subagents spawned during
	 * plan execution share the same plan context as the main agent. Omitted when
	 * the session did not start with a plan (or while plan mode is still active).
	 */
	planReference?: { path: string; content: string };
	/** Pre-set UI label (e.g. eval bridge label). When absent, a tiny-model label is generated from the assignment. */
	description?: string;
	index: number;
	id: string;
	/**
	 * Token of the launch reservation of {@link id} the caller holds (the isolation runner's; see
	 * {@link AgentRegistryApi.reserveLaunch}). The run confirms it instead of reserving the id, and leaves its release
	 * to the caller.
	 */
	launchReservation?: string;
	parentToolCallId?: string;
	/**
	 * Spawn runs as a detached background job (parent turn not blocked on it).
	 * Rides the subagent lifecycle/progress payloads so HUD-style surfaces can
	 * skip spawns the transcript already renders inline. See
	 * {@link SubagentLifecyclePayload.detached}.
	 */
	detached?: boolean;
	modelOverride?: string | string[];
	/** Explicit pre-expansion model role alias selected for this run. */
	modelRole?: string;
	/** Extension routing note for the chosen model; surfaced as `resolvedModelRoute`. */
	modelRoute?: string;
	/**
	 * Active model selector of the parent session, used as an auth-aware fallback
	 * if the resolved subagent model has no working credentials. See #985.
	 */
	parentActiveModelPattern?: string;
	/** Active parent provider, independent of whether parent-model auth fallback is allowed. */
	parentActiveProvider?: string;
	/**
	 * Journals the tiny-model label request on the spawning session. A reporter rather than the
	 * session's ledger: a function still reaches the parent when the run is placed in a worker.
	 */
	journalTaskLabel?: CompletionJournal;
	/** Set for a per-call `model`; every model the child sends to must stay approved by these grants. */
	perCallModelGrants?: PerCallModelGrants;
	/** The dispatched model pattern is the exact selector the caller supplied, not a spawn-hook replacement. */
	callerSelectedModel?: boolean;
	thinkingLevel?: ConfiguredThinkingLevel;
	/** Caller-requested coarse effort (`lo`/`med`/`hi`); maps onto the resolved model's supported thinking range and wins over {@link thinkingLevel}. */
	effort?: TaskEffort;
	/** Caller's description of how open-ended the work is; rides the initial prompt into the child's `auto` thinking classifier. */
	solutionSpace?: string;
	/**
	 * Schema used to validate the final structured completion. Its presence is
	 * what gives the child a `yield` tool (see {@link usesYield}); without one the
	 * child's final assistant message is the result.
	 */
	outputSchema?: unknown;
	/** Enforcement policy for {@link outputSchema}; defaults to legacy permissive behavior. */
	outputSchemaMode?: StructuredSubagentSchemaMode;
	/** Origin of the selected schema, preserved in {@link SingleResult.structuredOutput}. */
	outputSchemaSource?: StructuredSubagentSchemaSource;
	/**
	 * Caller supplied a schema that supersedes the agent's native output prompt.
	 * Eval `agent(..., schema=...)` sets this so built-in agents ignore stale yield labels.
	 */
	outputSchemaOverridesAgent?: boolean;
	/** Parent task recursion depth (0 = top-level, 1 = first child, etc.) */
	taskDepth?: number;
	/**
	 * Override the `task.maxRuntimeMs` wall-clock cap for this run. When provided
	 * it wins over the settings value; `0` disables the per-subagent wall-clock
	 * limit entirely. Used by the eval `agent()` bridge, whose parent cell
	 * watchdog is already suspended for the call's duration.
	 */
	maxRuntimeMs?: number;
	/** Include IRC only when the invocation policy permits collaboration. */
	enableIrc?: boolean;
	enableLsp?: boolean;
	/**
	 * Enable MCP capabilities for this child. `false` suppresses both inherited
	 * MCP proxy tools and session MCP discovery; it never consults the
	 * process-global MCP manager. Defaults to `true`.
	 */
	enableMCP?: boolean;
	/** Kernel-defined tools explicitly exposed by the parent eval session. */
	customTools?: CustomTool[];
	/**
	 * Descriptors of the eval tools in {@link customTools}, as plain data for the spawn spec. Set where
	 * the tools cross into a worker as views; a spawn on the creating thread looks them up instead.
	 */
	customToolDescriptors?: EvalToolDescriptor[];
	/** Workpool items accepted by the child yield tool during this turn. */
	workPoolYieldItems?: WorkPoolYieldItem[];
	/**
	 * Limit the child to its explicit host tool names and the required yield
	 * tool, suppressing discovered and always-included capabilities.
	 */
	restrictToolNames?: boolean;
	/** With {@link restrictToolNames}, admit tools registered by the child's bound extensions. */
	allowRestrictedExtensionTools?: boolean;
	signal?: AbortSignal;
	onProgress?: (progress: AgentProgress) => void;
	/** Receives each tool call the subagent finishes, with its result text; feeds the task job's widget. */
	onToolResult?: (result: SubagentToolResult) => void;
	/**
	 * Receives the async job of each later turn of this kept-alive agent (a
	 * parent message or IRC wake after the run ended): its progress, then its
	 * outcome. Lets the `task` call that spawned the agent keep reporting it.
	 */
	onWakeJob?: (update: WakeJobUpdate) => void;
	/**
	 * Epochs (ms, `Date.now()`) bracketing the concurrency-semaphore wait:
	 * `invokedAt` is stamped at the spawn boundary before `acquire()`,
	 * `acquiredAt` immediately after. {@link runSubprocess} reports true queue
	 * wait (`acquiredAt - invokedAt`) and pre-run setup (`startTime - acquiredAt`)
	 * separately in the launch-timing debug log. Undefined for callers that
	 * bypass the semaphore path.
	 */
	invokedAt?: number;
	acquiredAt?: number;
	sessionFile?: string | null;
	persistArtifacts?: boolean;
	artifactsDir?: string;
	eventBus?: EventBus;
	subagentEventBus?: EventBus;
	contextFiles?: ContextFileEntry[];
	noContextFiles?: boolean;
	skills?: Skill[];
	promptTemplates?: PromptTemplate[];
	workspaceTree?: WorkspaceTree;
	/** Parent-discovered rules, forwarded to skip rule discovery in the subagent. */
	rules?: Rule[];
	/** Parent session's live extension-root policy, forwarded independently of source paths. */
	extensionRoots?: () => EffectiveExtensionRoots;
	/** Parent's discovered extension source paths, forwarded to skip the extension filesystem scan in the subagent. */
	preloadedExtensionPaths?: string[];
	/** Parent-imported extension factories rebound to the child runtime. */
	preloadedPreparedExtensions?: readonly PreparedExtension[];
	/**
	 * Parent's discovered custom-tool source paths. Forwarded to skip the
	 * `.omp/tools/` FS scan in the subagent; the subagent then re-binds each
	 * tool against its own `CustomToolAPI` (cwd, exec, pushPendingAction, UI).
	 */
	preloadedCustomToolPaths?: ToolPathWithSource[];
	mcpManager?: MCPManagerApi;
	/** The spawning session's view of {@link mcpManager}; the child's view starts from it. */
	mcpToolScope?: MCPToolScope;
	/** User-authorized model agents available to this child and its descendants. */
	inheritedSessionAgents?: CreateAgentSessionOptions["inheritedSessionAgents"];
	/** Secret tokens the spawning session has authorized for this child. */
	inheritedNamedSecrets?: CreateAgentSessionOptions["inheritedNamedSecrets"];
	/** Match the parent registry's keyed placeholder scope. */
	inheritedSecretKeyDir?: string;
	authStorage?: AuthStorage;
	modelRegistry?: ModelRegistry;
	settings?: Settings;
	/**
	 * Parent session's live per-family service tiers, the source of truth for a
	 * subagent whose `tier.subagent` is `"inherit"`. `null` = the parent
	 * explicitly has no tier; omitted = no live session, so inherit falls back
	 * to the subagent's configured `tier.*` settings.
	 */
	parentServiceTier?: ServiceTierByFamily | null;
	/**
	 * Tier that task/eval dispatch resolved for this agent (its tagged
	 * `serviceTier`, else its exact-name `task.agentServiceTierOverrides` entry),
	 * applied after model resolution. Spawns that keep `tier.subagent` (Vibe
	 * workers) omit it.
	 */
	serviceTierOverride?: ServiceTierInheritSettingValue;
	/** Exact-name `task.agentCompactionThresholdOverrides` pair selected by dispatch. */
	compactionThresholdOverride?: CompactionThresholdPair;
	/** Exact-name `task.agentAccountPools` entry selected by dispatch; see `CreateAgentSessionOptions.oauthAccountPools`. */
	oauthAccountPools?: OAuthAccountPools;
	/** Override local:// protocol options so subagent shares parent's local:// root */
	localProtocolOptions?: LocalProtocolOptions;
	/**
	 * Parent session's ArtifactManager. Subagent adopts it so artifact IDs are
	 * unique across the whole agent tree and all artifacts land in the parent's
	 * artifacts directory (no per-subagent subdir).
	 */
	parentArtifactManager?: ArtifactManagerApi;
	parentHindsightSessionState?: HindsightSessionStateApi;
	parentMnemopiSessionState?: MnemopiSessionStateApi;
	/**
	 * Parent agent's OpenTelemetry configuration. When defined, the subagent's
	 * loop is started with the same tracer/hooks but its own agent identity
	 * stamped, so its `invoke_agent` / `chat` / `execute_tool` spans appear as
	 * a sub-tree under the parent's active `execute_tool task` span. A
	 * `handoff` span is emitted on dispatch to mark the parent → subagent
	 * transition explicitly.
	 */
	parentTelemetry?: AgentTelemetryConfig;
	/** Skills to autoload via sendCustomMessage before the first prompt */
	autoloadSkills?: Skill[];
	/**
	 * Registry id of the spawning agent, recorded as this subagent's parent.
	 * Forwarded verbatim to the SDK; the executor never derives it (the spawner
	 * passes its own `getAgentId()`).
	 */
	parentAgentId?: string;
	/** Runtime identity of the spawning session; names alone can collide across roots. */
	parentSessionKey?: string;
	/**
	 * Id of the main session whose subagent tree this spawn joins: the spawning session's own when it is the main
	 * one, else the root it was spawned under. Recorded on the agent's registry record (`history.rootSessionId`), where
	 * the subagent tree's cost finds it, and handed to its session for its own spawns. Absent: nothing is recorded,
	 * and the agent's transcript places it.
	 */
	rootSessionId?: string;
	/** Same-type siblings share a cache route without sharing conversation state. */
	parentPromptCacheKey?: string;
	/**
	 * Keep the finished subagent addressable in the registry for IRC/revival.
	 * Defaults to true. Eval bridge agents are programmatic one-shot helpers and
	 * set this false so disposal unregisters them instead of leaving idle peers.
	 */
	keepAlive?: boolean;
	/** Internal ownership handoff for cleanup that outlives the visible Task result. */
	onCleanupDeferred?: (completion: Promise<void>) => void;
	/** Releases resources retained for a kept-alive agent when its lifecycle ends. */
	onRelease?: () => Promise<void>;
	/**
	 * Takes over releasing the run's IRC wake hold (see `AgentSession.holdIrcWakes`),
	 * for a caller that must finish with the agent's workspace before a held
	 * message wakes a turn in it. Without it the hold ends once the result is published.
	 */
	deferIrcWakeRelease?: (release: () => void) => void;
	/** Internal cleanup grace override for deterministic lifecycle tests. */
	cleanupGraceMs?: number;
}

/** Executor options crossing into a subagent worker. */
export type SubagentRunOptions = ExecutorOptions;

function parseStringifiedJson(value: unknown): unknown {
	if (typeof value !== "string") return value;
	const trimmed = value.trim();
	if (!trimmed) return value;
	if (!(trimmed.startsWith("{") || trimmed.startsWith("["))) return value;
	try {
		return JSON.parse(trimmed);
	} catch {
		return value;
	}
}

function previewOffendingData(value: unknown, maxLength = 500): string {
	let serialized: string;
	try {
		serialized = JSON.stringify(value) ?? "null";
	} catch {
		serialized = String(value);
	}
	return serialized.length > maxLength ? `${serialized.slice(0, maxLength)}…` : serialized;
}

function tryParseJsonOutput(text: string): unknown | undefined {
	const trimmed = text.trim();
	if (!trimmed) return undefined;
	try {
		return JSON.parse(trimmed);
	} catch {
		return undefined;
	}
}

function extractCompletionData(parsed: unknown): unknown {
	if (!parsed || typeof parsed !== "object") return parsed;
	const record = parsed as Record<string, unknown>;
	if ("data" in record) {
		return record.data;
	}
	return parsed;
}

function resolveFallbackCompletion(rawOutput: string, outputSchema: unknown): { data: unknown } | null {
	const parsed = tryParseJsonOutput(rawOutput);
	if (parsed === undefined) return null;
	const candidate = parseStringifiedJson(extractCompletionData(parsed));
	if (candidate === undefined) return null;
	const { validator, error } = buildOutputValidator(outputSchema);
	if (error) return null;
	if (validator && !validator.validate(candidate).success) return null;
	return { data: candidate };
}

export interface FinalizeSubprocessOutputArgs {
	rawOutput: string;
	exitCode: number;
	stderr: string;
	doneAborted: boolean;
	signalAborted: boolean;
	yieldItems?: YieldItem[];
	outputSchema: unknown;
	outputSchemaMode?: StructuredSubagentSchemaMode;
	outputSchemaSource?: StructuredSubagentSchemaSource;
}

interface FinalizeSubprocessOutputResult {
	rawOutput: string;
	exitCode: number;
	stderr: string;
	abortedViaYield: boolean;
	hasYield: boolean;
	structuredOutput?: StructuredSubagentOutput;
}
export const SUBAGENT_WARNING_SCHEMA_OVERRIDDEN =
	"SYSTEM WARNING: Subagent exhausted schema-retry budget; result was accepted despite failing the output schema.";
export const SUBAGENT_WARNING_NULL_YIELD = "SYSTEM WARNING: Subagent called yield with null data.";
export const SUBAGENT_WARNING_MISSING_YIELD =
	"SYSTEM WARNING: Subagent exited without calling yield tool after 3 reminders.";
export const SUBAGENT_WARNING_EMPTY_MESSAGE = "SYSTEM WARNING: Subagent ended without a final message.";

/**
 * Whether a run returns its result through `yield`. Only a schema-bound result
 * needs the tool; without an output schema the child has no `yield` and its
 * final assistant message is the result, verbatim.
 */
export function usesYield(outputSchema: unknown): boolean {
	return outputSchema !== undefined;
}

/** Build a schema_violation outcome — surfaced as a non-zero exit so callers treat it as a failure. */
function buildSchemaViolationOutcome(
	failure: { message: string; missingRequired: string[] },
	data: unknown,
): { rawOutput: string; stderr: string; exitCode: number } {
	const missing = failure.missingRequired;
	const headline =
		missing.length > 0
			? `schema_violation: missing required fields: ${missing.join(", ")}`
			: `schema_violation: ${failure.message}`;
	const payload = {
		error: "schema_violation",
		message: failure.message,
		missingRequired: missing,
		data: previewOffendingData(data),
	};
	let rawOutput: string;
	try {
		rawOutput = JSON.stringify(payload, null, 2);
	} catch {
		rawOutput = `{"error":"schema_violation","message":${JSON.stringify(headline)}}`;
	}
	return { rawOutput, stderr: headline, exitCode: 1 };
}

export function finalizeSubprocessOutput(args: FinalizeSubprocessOutputArgs): FinalizeSubprocessOutputResult {
	let { rawOutput, exitCode, stderr } = args;
	const { yieldItems, doneAborted, signalAborted, outputSchema } = args;
	const mode = args.outputSchemaMode ?? "permissive";
	const source = args.outputSchemaSource ?? (outputSchema === undefined ? "none" : "session");
	const includeStructuredOutput = source !== "none";
	let structuredOutput: StructuredSubagentOutput | undefined;
	let abortedViaYield = false;
	const hasYield = Array.isArray(yieldItems) && yieldItems.length > 0;
	const hadFailureBeforeYield = exitCode !== 0 && stderr.trim().length > 0;

	if (hasYield) {
		const lastYield = yieldItems[yieldItems.length - 1];
		if (lastYield?.status === "aborted") {
			abortedViaYield = true;
			exitCode = 0;
			stderr = lastYield.error || "Subagent aborted task";
			try {
				rawOutput = JSON.stringify({ aborted: true, error: lastYield.error }, null, 2);
			} catch {
				rawOutput = `{"aborted":true,"error":"${lastYield.error || "Unknown error"}"}`;
			}
		} else {
			const assembled = assembleYieldResult(yieldItems, yieldSectionShapes(outputSchema));
			if (!assembled || assembled.missingData) {
				rawOutput = rawOutput ? `${SUBAGENT_WARNING_NULL_YIELD}\n\n${rawOutput}` : SUBAGENT_WARNING_NULL_YIELD;
				if (includeStructuredOutput) {
					structuredOutput = { source, mode, status: "invalid", error: SUBAGENT_WARNING_NULL_YIELD };
				}
				// Strict mode promises a schema violation fails the run, not a
				// warning-decorated success (exitCode 0); build the same
				// non-zero-exit outcome the validated-data path uses below so
				// async job delivery marks the job failed instead of completed.
				if (mode === "strict" && includeStructuredOutput) {
					const { validator } = buildOutputValidator(outputSchema);
					const outcome = buildSchemaViolationOutcome(
						{ message: SUBAGENT_WARNING_NULL_YIELD, missingRequired: [...(validator?.requiredFields ?? [])] },
						undefined,
					);
					rawOutput = outcome.rawOutput;
					stderr = outcome.stderr;
					exitCode = outcome.exitCode;
				}
			} else {
				const { validator, error: schemaError, normalized } = buildOutputValidator(outputSchema);
				const submittedData = parseStringifiedJson(assembled.data ?? null);
				const completeData =
					mode === "strict" ? (validator?.normalize(submittedData) ?? submittedData) : submittedData;
				const validation = validator?.validate(completeData);
				const failure =
					validation && !validation.success
						? summarizeValidationFailure(validation, completeData, validator?.requiredFields ?? [])
						: assembled.schemaOverridden
							? { message: SUBAGENT_WARNING_SCHEMA_OVERRIDDEN, missingRequired: [] }
							: schemaError
								? { message: `invalid output schema: ${schemaError}`, missingRequired: [] }
								: undefined;
				if (includeStructuredOutput) {
					structuredOutput =
						schemaError || normalized === undefined
							? {
									source,
									mode,
									status: "unavailable",
									data: completeData,
									error: schemaError ? `invalid output schema: ${schemaError}` : undefined,
								}
							: failure
								? { source, mode, status: "invalid", data: completeData, error: failure.message }
								: { source, mode, status: "valid", data: completeData };
				}
				const mustReject =
					failure !== undefined && (mode === "strict" || (!assembled.schemaOverridden && !schemaError));
				if (mustReject && failure) {
					const outcome = buildSchemaViolationOutcome(failure, completeData);
					rawOutput = outcome.rawOutput;
					stderr = outcome.stderr;
					exitCode = outcome.exitCode;
				} else {
					try {
						rawOutput = JSON.stringify(completeData, null, 2) ?? "null";
					} catch (err) {
						const errorMessage = err instanceof Error ? err.message : String(err);
						rawOutput = `{"error":"Failed to serialize yield data: ${errorMessage}"}`;
					}
					if (!hadFailureBeforeYield) {
						exitCode = 0;
						stderr = assembled.schemaOverridden
							? SUBAGENT_WARNING_SCHEMA_OVERRIDDEN
							: (structuredOutput?.error ?? "");
					} else if (!stderr) {
						stderr = "Subagent failed after yielding a result.";
					}
				}
			}
		}
	} else if (!usesYield(outputSchema)) {
		// The final assistant message is the result verbatim; only an empty one fails.
		if (exitCode === 0 && !rawOutput.trim()) {
			rawOutput = SUBAGENT_WARNING_EMPTY_MESSAGE;
			stderr = SUBAGENT_WARNING_EMPTY_MESSAGE;
			exitCode = 1;
		}
	} else {
		const allowFallback = exitCode === 0 && !doneAborted && !signalAborted;
		const { normalized: normalizedSchema, error: schemaError } = normalizeSchema(outputSchema);
		const hasOutputSchema = normalizedSchema !== undefined && !schemaError;
		const fallback = allowFallback ? resolveFallbackCompletion(rawOutput, outputSchema) : null;
		if (fallback) {
			const { validator } = buildOutputValidator(outputSchema);
			const completeData = parseStringifiedJson(fallback.data ?? null);
			const result = validator?.validate(completeData) ?? { success: true as const };
			if (!result.success) {
				const summary = summarizeValidationFailure(result, completeData, validator?.requiredFields ?? []);
				if (includeStructuredOutput) {
					structuredOutput = { source, mode, status: "invalid", data: completeData, error: summary.message };
				}
				const outcome = buildSchemaViolationOutcome(summary, completeData);
				rawOutput = outcome.rawOutput;
				stderr = outcome.stderr;
				exitCode = outcome.exitCode;
			} else {
				if (includeStructuredOutput) {
					structuredOutput = {
						source,
						mode,
						status: "valid",
						data: completeData,
					};
				}
				try {
					rawOutput = JSON.stringify(completeData, null, 2) ?? "null";
				} catch (err) {
					const errorMessage = err instanceof Error ? err.message : String(err);
					rawOutput = `{"error":"Failed to serialize fallback completion: ${errorMessage}"}`;
				}
				exitCode = 0;
				stderr = "";
			}
		} else if (!hasOutputSchema && allowFallback && rawOutput.trim().length > 0) {
			exitCode = 0;
			stderr = "";
		} else if (exitCode === 0) {
			const hasRawOutput = rawOutput.trim().length > 0;
			rawOutput = rawOutput ? `${SUBAGENT_WARNING_MISSING_YIELD}\n\n${rawOutput}` : SUBAGENT_WARNING_MISSING_YIELD;
			if (hasOutputSchema || !hasRawOutput) {
				exitCode = 1;
				stderr = SUBAGENT_WARNING_MISSING_YIELD;
			}
		}
	}

	return { rawOutput, exitCode, stderr, abortedViaYield, hasYield, structuredOutput };
}

/** Whether `toolName` edits files by a payload naming them (`edit`, `apply_patch`). */
function isEditTool(toolName: string): boolean {
	return toolName === "edit" || toolName === "apply_patch";
}

/** Lines an edit call's result added and removed, by its diff; undefined when it changed nothing. */
function editResultStats(result: unknown): { added: number; removed: number } | undefined {
	const details = isRecord(result) ? result.details : undefined;
	return isRecord(details) && typeof details.diff === "string" && details.diff ? diffStats(details.diff) : undefined;
}

/** Raw characters a long argument's preview reads first; it reads further only while that cannot fill the row. */
const PREVIEW_PREFIX_CHARS = 256;
/** Cells past the row a prefix's preview must reach, so the cell clusters shown end well before the cut. */
const PREVIEW_PREFIX_MARGIN = 8;
/** Characters sanitizing removes or that start an escape sequence: C0/C1 controls (tab and line feed aside) and U+FFFD. */
const PREVIEW_UNSAFE = /[\x00-\x08\x0b-\x1f\x7f-\x9f\ufffd]/;

/**
 * One-row preview of a streamed argument, re-derived on every progress emit while the call streams.
 * A long value is previewed from a prefix ending at a space when that gives the same row, so the cost
 * stays bounded as the argument grows: with no control character, U+FFFD or lone surrogate before the
 * cut, sanitizing leaves the prefix as is; a POSIX home without whitespace cannot span the space, so
 * tab expansion, home shortening (matched up to whitespace, by space-separated segment) and whitespace
 * collapsing treat the text before the cut as in the whole value; a prefix row reaching past the width
 * then truncates exactly as the whole value does. A `url` argument is parsed whole.
 */
function formatToolArgsPreview(value: string, key: string): { value: string; key: string } {
	const width = TRUNCATE_LENGTHS.CONTENT;
	if (key !== "url" && homeCannotSpanSpaces()) {
		for (let from = PREVIEW_PREFIX_CHARS; from * 2 <= value.length; from *= 4) {
			const cut = value.indexOf(" ", from);
			if (cut < 0) break;
			const prefix = value.slice(0, cut + 1);
			if (PREVIEW_UNSAFE.test(prefix) || !prefix.isWellFormed()) break;
			const row = flattenLine(shortenToolArgumentPaths(replaceTabs(prefix), key));
			if (truncateToWidth(row, width + PREVIEW_PREFIX_MARGIN) !== row) {
				return { value: truncateToWidth(row, width), key };
			}
		}
	}
	const safe = shortenToolArgumentPaths(replaceTabs(sanitizeText(value)), key);
	return { value: previewLine(safe, width), key };
}

/** Whether every spelling of home is free of whitespace: a POSIX home without any (a Windows home also matches aliases). */
function homeCannotSpanSpaces(): boolean {
	const home = os.homedir();
	return !/\s/.test(home) && !/^[A-Za-z]:[\\/]/.test(home) && !home.startsWith("\\\\");
}

/**
 * Extract bounded display arguments after path and terminal sanitation. The key names which argument
 * was chosen so the renderer can shorten home paths in path-valued arguments without rewriting a
 * literal search pattern.
 */
function extractToolArgsPreview(
	args: Record<string, unknown>,
	toolName: string,
	editMode?: EditMode,
): { value: string; key: string } | undefined {
	// Priority order for preview
	const previewKeys = ["command", "file_path", "path", "pattern", "query", "url", "task", "prompt"];
	const isEdit = isEditTool(toolName);
	if (isEdit && typeof args.input === "string") {
		const paths = getEditInputPaths(args.input, editMode);
		if (paths.length > 0) return formatToolArgsPreview(paths.join(", "), "path");
	}
	const compoundEdits = args.edits;
	if (isEdit && Array.isArray(compoundEdits)) {
		const paths = new Set<string>();
		if (typeof args.path === "string" && args.path) paths.add(args.path);
		for (const edit of compoundEdits) {
			if (!isRecord(edit)) continue;
			if (typeof edit.path === "string" && edit.path) paths.add(edit.path);
			if (typeof edit.rename === "string" && edit.rename) paths.add(edit.rename);
		}
		if (paths.size > 0) return formatToolArgsPreview([...paths].join(", "), "path");
	}
	for (const key of previewKeys) {
		if (typeof args[key] === "string" && args[key]) {
			return formatToolArgsPreview(args[key] as string, key);
		}
	}
	return undefined;
}

function getNumberField(record: Record<string, unknown>, key: string): number | undefined {
	if (!Object.hasOwn(record, key)) return undefined;
	const value = record[key];
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function firstNumberField(record: Record<string, unknown>, keys: string[]): number | undefined {
	for (const key of keys) {
		const value = getNumberField(record, key);
		if (value !== undefined) return value;
	}
	return undefined;
}

/**
 * Tokens for progress display: input + output + cacheWrite per turn.
 *
 * Deliberately excludes cacheRead. With prompt caching, cacheRead in each turn
 * equals the full cached context (potentially hundreds of KB), so summing it
 * across all turns produces a cumulative total that is N×context_size — far
 * larger than the context window and misleading as a "work done" metric.
 * cacheWrite is kept because each byte is written once, not repeated per turn.
 * The cost segment handles billing; dedicated cache_read/cache_write segments
 * handle cache-specific monitoring.
 */
function getUsageTokens(usage: unknown): number {
	if (!usage || typeof usage !== "object") return 0;
	const record = usage as Record<string, unknown>;

	const input = firstNumberField(record, ["input", "input_tokens", "inputTokens"]) ?? 0;
	const output = firstNumberField(record, ["output", "output_tokens", "outputTokens"]) ?? 0;
	const cacheWrite = firstNumberField(record, ["cacheWrite", "cache_write", "cacheWriteTokens"]) ?? 0;
	const computed = input + output + cacheWrite;
	if (computed > 0) return computed;
	// Fallback for providers that only surface a pre-summed total without individual
	// field breakdown. This total includes cacheRead, but returning it is still better
	// than silently showing 0 for those providers.
	return firstNumberField(record, ["totalTokens", "total_tokens"]) ?? 0;
}

/**
 * Create proxy tools that reuse the parent's MCP connections, as `scope` sees them.
 *
 * Each proxy delegates to the current source `MCPTool` rather
 * than rebuilding a raw `tools/call` request, so the Task/subagent path shares
 * the source tool's authoritative outbound boundary: harness-intent (`i`)
 * stripping, optional-placeholder pruning, local-URL resolution, reconnect
 * retry, abort handling, and result/provider metadata. The source tool is
 * re-resolved on every call by raw MCP server/tool metadata (not the normalized
 * display name), so a reconnect that swaps the instance in `getTools()` is
 * always honored. The source transport owns the configured MCP deadline,
 * including timeout=0; a second Task deadline would silently cap longer calls.
 * The proxy only races caller cancellation around source execution.
 */
export function createMCPProxyTools(mcpManager: MCPManagerApi, scope: MCPToolScope): CustomTool[] {
	return mcpManager.getTools(scope).map(tool => {
		const serverName = tool.mcpServerName ?? "";
		const mcpToolName = tool.mcpToolName ?? "";
		return {
			name: tool.name,
			label: tool.label ?? tool.name,
			description: tool.description ?? "",
			parameters: tool.parameters,
			strict: tool.strict,
			mcpServerName: serverName,
			mcpToolName,
			execute: async (toolCallId, params, onUpdate, ctx, signal) => {
				if (signal?.aborted) {
					throw new ToolAbortError();
				}
				// Re-resolve by raw MCP metadata so a reconnect that replaced the
				// source instance is picked up; the display name alone is not enough.
				const source = mcpManager
					.getTools(scope)
					.find(t => t.mcpServerName === serverName && t.mcpToolName === mcpToolName);
				if (!source?.execute) {
					return {
						content: [{ type: "text" as const, text: `MCP error: tool ${mcpToolName} no longer available` }],
						details: { serverName, mcpToolName, isError: true },
					};
				}
				// Provider tool-call IDs are unique only within one agent run. Use a
				// cross-worker invocation token for both tracking and observation so a
				// sibling's identical provider ID cannot replace this call's attribution.
				// The proxy's caller still sees the original provider ID; MCP tools use
				// this internal value only to find their observer's scope.
				const invocationId = `${toolCallId}:${crypto.randomUUID()}`;
				const release = mcpManager.trackToolCall(scope, invocationId);
				try {
					return await untilAborted(signal, source.execute(invocationId, params, onUpdate, ctx, signal));
				} catch (error) {
					if (error instanceof ToolAbortError) {
						throw error;
					}
					if (signal?.aborted) {
						throw new ToolAbortError();
					}
					return {
						content: [
							{
								type: "text" as const,
								text: `MCP error: ${error instanceof Error ? error.message : String(error)}`,
							},
						],
						details: { serverName, mcpToolName, isError: true },
					};
				} finally {
					release();
				}
			},
		};
	});
}

/** Session surface {@link followMCPTools} drives: the child's MCP rebind plus its teardown hook. */
export type MCPToolFollowerSession = Pick<AgentSession, "refreshMCPTools" | "addDisposer">;

/** Subscription created by {@link followMCPTools}; bind it to the session the proxies went into. */
export interface MCPToolFollower {
	/** The child's view of the manager; sessions it spawns start from it. */
	readonly scope: MCPToolScope;
	/** Mint the child's proxy tools from its own view of the manager. */
	proxyTools(): CustomTool[];
	/**
	 * Attach the created session; replays any change seen since subscribing, then follows later ones.
	 * The session's dispose drops a rebind still queued, closes the view, and hands its grants to
	 * {@link MCPToolView.onClose}.
	 */
	bind(session: MCPToolFollowerSession): void;
	/** Refresh the bound session from the view's current tools now, not on the next tick; no-op before {@link bind}. */
	sync(): Promise<void>;
	/** Drop the subscription and close the view when the session was never created; no grants are handed over. */
	dispose(): void;
}

/** Which view of the shared manager a child session gets. */
export interface MCPToolView {
	/** The child session's id: a revived session reopens the view it had. */
	scope: MCPToolScope;
	/** View a newly opened one starts from: the spawning session's (default: the owner's). */
	seed?: MCPToolScope;
	/**
	 * The view's grants when its session last closed, from the agent's registry record: a revive opens
	 * the view with no seed and grants exactly these back, since they hold what the seed gave it too.
	 * Absent, the view opens from {@link seed}.
	 */
	grants?: readonly MCPToolGrant[];
	/** Receives the view's grants when the bound session is disposed and the view closes. */
	onClose?: (grants: readonly MCPToolGrant[]) => void;
}

/**
 * {@link MCPToolView.onClose} of a session with a registry record: keeps the closed view's grants on
 * record `id` as `history.mcpToolGrants`, where its revive reads them back. Built at module scope, so
 * the hook holds nothing but `id`.
 */
export function recordMCPToolGrants(id: string): (grants: readonly MCPToolGrant[]) => void {
	return grants => {
		AgentRegistry.global().setHistory(id, { mcpToolGrants: grants });
	};
}

/**
 * Give a child session its own view of the parent's shared manager and keep
 * its MCP proxy tools in step with it. A child gets a spawn-time
 * {@link MCPToolFollower.proxyTools} snapshot and never owns the manager's
 * single-slot tool callback, so without this a `/mcp reload` — or a server
 * added, removed, or reconnected later — only reaches the owning session and
 * every live subagent keeps its stale set. Tools another session's calls make
 * a server add stay out of this view (see {@link MCPManagerApi.getTools}).
 *
 * Subscribe BEFORE building the child's proxies: a change landing while the
 * session is still being created is recorded and replayed on {@link
 * MCPToolFollower.bind}, so no window exists where an update is lost. Bursts
 * (a reload re-placing every server) coalesce into one rebind per tick.
 *
 * `reservedNames` are the child's explicitly supplied tool names (e.g.
 * kernel-defined `mcp__…` tools): `createAgentSession` drops same-named proxies
 * so those tools win, and every rebind must keep dropping them, or the first
 * reload would replace the child's own tool with the MCP capability.
 *
 * The view lives as long as the session: its dispose closes it, so the manager
 * keeps nothing of a parked subagent, and its grants go to the record its revive reads.
 * Only the follower that opened the view closes it: a second holder of the scope
 * (a launch refused for the id whose session that is) leaves the view of the
 * session using it.
 */
export function followMCPTools(
	mcpManager: MCPManagerApi,
	view: MCPToolView,
	reservedNames?: ReadonlySet<string>,
): MCPToolFollower {
	const { scope, grants, onClose } = view;
	let opened: boolean;
	if (grants) {
		opened = mcpManager.openToolScope(scope, null);
		// A view another holder opened keeps only its own grants.
		if (opened) mcpManager.grantToolScope(scope, grants);
	} else {
		opened = mcpManager.openToolScope(scope, view.seed);
	}
	let session: MCPToolFollowerSession | undefined;
	let pending = false;
	let scheduled = false;
	const refresh = (target: MCPToolFollowerSession): Promise<void> => {
		pending = false;
		const proxies = createMCPProxyTools(mcpManager, scope);
		return target.refreshMCPTools(
			reservedNames?.size ? proxies.filter(tool => !reservedNames.has(tool.name)) : proxies,
		);
	};
	const flush = (): void => {
		scheduled = false;
		if (!session || !pending) return;
		refresh(session).catch(error => {
			logger.warn("Subagent MCP tool refresh failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		});
	};
	const schedule = (): void => {
		if (scheduled) return;
		scheduled = true;
		queueMicrotask(flush);
	};
	const unsubscribe = mcpManager.addToolsChangedListener(() => {
		pending = true;
		if (session) schedule();
	});
	return {
		scope,
		proxyTools: () => createMCPProxyTools(mcpManager, scope),
		bind(next) {
			session = next;
			next.addDisposer(() => {
				// A rebind already queued finds no session, so it fetches no tools for the closed view.
				session = undefined;
				pending = false;
				unsubscribe();
				if (!opened) return;
				const closed = mcpManager.closeToolScope(scope);
				onClose?.(closed);
			});
			if (pending) schedule();
		},
		async sync() {
			if (session) await refresh(session);
		},
		dispose() {
			unsubscribe();
			if (opened) mcpManager.closeToolScope(scope);
		},
	};
}

/**
 * Per-family tiers a subagent inherits: the parent's live tiers when a live session supplied
 * them, else its configured `tier.*`. Live entries a family can't realize (a resumed session
 * file may carry `{anthropic: "flex"}`) are dropped — the subagent overlay rejects them.
 */
function inheritedSubagentServiceTiers(
	baseSettings: Settings,
	inheritedServiceTier?: ServiceTierByFamily | null,
): ServiceTierByFamily {
	if (inheritedServiceTier === undefined) {
		return cfgTiers.get(baseSettings);
	}
	const tiers: ServiceTierByFamily = {};
	for (const family of SERVICE_TIER_FAMILIES) {
		const tier = inheritedServiceTier?.[family];
		if (isServiceTierForFamily(family, tier)) tiers[family] = tier;
	}
	return tiers;
}

/**
 * Compaction thresholds of the root (non-subagent) settings a subagent chain
 * started from. Per-agent `task.agentCompactionThresholdOverrides` entries
 * replace `compaction.threshold*` and switch off `compaction.modelThresholds`
 * only for the agent they name; every other descendant resolves against these
 * root values, not an ancestor's override.
 */
const kRootCompactionThresholds = Symbol("task.rootCompactionThresholds");

/** Root compaction thresholds a subagent chain pins (see {@link kRootCompactionThresholds}). */
export interface RootCompactionThresholds extends CompactionThresholdPair {
	modelThresholdsEnabled: boolean;
}

/** Settings from {@link createSubagentSettings}, tagged with its chain's root compaction thresholds. */
interface SubagentChainSettings extends Settings {
	[kRootCompactionThresholds]?: RootCompactionThresholds;
}

/**
 * Settings overrides applying an exact-name compaction threshold entry to one
 * subagent. The agent entry outranks `compaction.modelThresholds`, including
 * entries added while the agent runs, so model entries are switched off for it.
 */
export function compactionThresholdSettings(
	threshold: CompactionThresholdPair | undefined,
): Readonly<SubagentOverlayOverrides> | undefined {
	return threshold === undefined
		? undefined
		: {
				"compaction.thresholdPercent": threshold.thresholdPercent,
				"compaction.thresholdTokens": threshold.thresholdTokens,
				"compaction.modelThresholdsEnabled": false,
			};
}

/**
 * Settings a subagent's edits and writes skip LSP formatting and diagnostics
 * under, unless `task.enableLsp` opts in: the per-edit writethrough is the cost
 * that setting gates, while the `lsp` tool itself stays available on demand.
 */
export function subagentLspWritethroughSettings(settings: Settings): Readonly<SubagentOverlayOverrides> | undefined {
	return cfgTaskEnableLsp.get(settings)
		? undefined
		: { "lsp.formatOnWrite": false, "lsp.diagnosticsOnWrite": false, "lsp.diagnosticsOnEdit": false };
}

/** Overrides for an agent with `memory: false`: no recall, memory tools, or autolearn writes into the bank. */
export const MEMORY_OFF_SETTINGS: Readonly<SubagentOverlayOverrides> = {
	"memory.backend": "off",
	"autolearn.enabled": false,
};

export function createSubagentSettings(
	baseSettings: SubagentChainSettings,
	overrides?: Readonly<SubagentOverlayOverrides>,
	inheritedServiceTier?: ServiceTierByFamily | null,
): Settings {
	// Resolve the subagent's per-family tiers from `tier.subagent` ("inherit" =
	// match the parent's live tiers when a live session supplied them, else the
	// subagent's own configured tier.* settings). The result is stamped onto the
	// overlay so createAgentSession's tier.* reads pick it up.
	const inheritedTiers = inheritedSubagentServiceTiers(baseSettings, inheritedServiceTier);
	const subagentTiers = resolveSubagentServiceTier(cfgTierSubagent.get(baseSettings), inheritedTiers);
	// A parent subagent's own per-agent threshold must not leak to its children: descendants
	// of a subagent pin the root's thresholds. A root parent's children read them through live.
	const inheritedRootThresholds = baseSettings[kRootCompactionThresholds];
	const rootThresholds = inheritedRootThresholds ?? {
		thresholdPercent: cfgCompactionThresholdPercent.get(baseSettings),
		thresholdTokens: cfgCompactionThresholdTokens.get(baseSettings),
		modelThresholdsEnabled: cfgCompactionModelThresholdsEnabled.get(baseSettings),
	};
	const pinnedThresholds: Readonly<SubagentOverlayOverrides> | undefined = inheritedRootThresholds && {
		"compaction.thresholdPercent": inheritedRootThresholds.thresholdPercent,
		"compaction.thresholdTokens": inheritedRootThresholds.thresholdTokens,
		"compaction.modelThresholdsEnabled": inheritedRootThresholds.modelThresholdsEnabled,
	};
	// Every other setting reads through to the parent live; writes on the overlay stay local.
	const writes: Readonly<SubagentOverlayOverrides> = {
		...pinnedThresholds,
		// A subagent's thinking level is chosen at spawn (agent definition, `effort`, or this
		// snapshot of the parent default); a later parent default edit must not re-steer it.
		defaultThinkingLevel: cfgDefaultThinkingLevel.get(baseSettings),
		"tier.openai": subagentTiers.openai ?? "none",
		"tier.anthropic": subagentTiers.anthropic ?? "none",
		"tier.google": subagentTiers.google ?? "none",
		"tier.devin": subagentTiers.devin ?? "none",
		// Async jobs and bash/eval auto-backgrounding are inherited from the parent:
		// background jobs are owner-routed to the subagent's own session, and
		// the run driver's quiescence barrier + teardown reap guarantee no
		// owner job outlives the run, so worktree capture/cleanup stays
		// race-free (previously both were force-disabled here).

		// Subagents run headless — there is no UI to confirm prompts against, so
		// the parent task approval is the authorization boundary. Use yolo mode
		// to preserve unattended subagent execution. User `tools.approval` policies still apply.
		"tools.approvalMode": "yolo",
		// Subagents run unadvised by default; runSubprocess opts a spawn back in
		// per agent (frontmatter `advisor` / `task.agentAdvisor`) via overrides.
		"advisor.enabled": false,
		// A subagent assignment is one turn: its tool loop ends only when the run
		// yields, so post-turn `checkCompaction` (driven from `agent_end`) fires
		// after the run is over and `maintainContextMidRun` is the only proactive
		// compaction the child ever reaches. `compaction.midTurnEnabled` encodes an
		// interactive preference — keep compaction boundaries on real user turns —
		// that has no counterpart here, so inheriting `false` left hours-long
		// worker runs sailing past the configured threshold until the provider
		// rejected the context (#13211). A per-spawn override still wins.
		"compaction.midTurnEnabled": true,
		...overrides,
	};
	const subagentSettings: SubagentChainSettings = baseSettings.overlay(writes, { derived: true });
	subagentSettings[kRootCompactionThresholds] = rootThresholds;
	return subagentSettings;
}

/**
 * Every setting a spawn writes to a subagent's overlay that a revive restores: {@link createSubagentSettings}' own,
 * the spawn's per-agent overrides ({@link subagentLspWritethroughSettings} among them) and the retry-fallback role
 * it installs. A cold revive restores only these from a stored overlay; any other stored value reads through to the
 * live parent. (`workspace.additionalDirectories` is written only for an isolated run, which is never revived.)
 * Each writer types its writes with {@link SubagentOverlayOverrides}, so a write of a setting this list leaves out
 * fails the type check.
 */
export const SUBAGENT_OVERLAY_SETTINGS = [
	"compaction.thresholdPercent",
	"compaction.thresholdTokens",
	"compaction.modelThresholdsEnabled",
	"compaction.midTurnEnabled",
	"defaultThinkingLevel",
	"tier.openai",
	"tier.anthropic",
	"tier.google",
	"tier.devin",
	"tools.approvalMode",
	"advisor.enabled",
	"read.summarize.enabled",
	"memory.backend",
	"autolearn.enabled",
	"lsp.formatOnWrite",
	"lsp.diagnosticsOnWrite",
	"lsp.diagnosticsOnEdit",
	// `installRetryFallbackRole` writes the `subagent:<id>` role through setting handles, so these two are its
	// handles' ids, each typed as its literal id.
	cfgModelRoles.id,
	cfgRetryFallbackChains.id,
] as const;

/** The id of a setting a spawn writes to a subagent's overlay: one of {@link SUBAGENT_OVERLAY_SETTINGS}. */
type SubagentOverlaySettingId = (typeof SUBAGENT_OVERLAY_SETTINGS)[number];

/** The ids a spawn writes to a subagent's overlay: the restored ones, and the roots an isolated run clears. */
type SubagentOverlayWriteId = SubagentOverlaySettingId | "workspace.additionalDirectories";

/** Values a spawn writes to a subagent's overlay, by setting id. */
export type SubagentOverlayOverrides = Partial<Record<SubagentOverlayWriteId, unknown>>;

export type AbortReason = "signal" | "shutdown" | "terminate" | "timeout" | "budget";

/** A tool call a subagent finished, as {@link ExecutorOptions.onToolResult} reports it. */
export interface SubagentToolResult {
	tool: string;
	/** Intent the model attached to the call, when it carried one. */
	intent?: string;
	/** The result's text parts, joined by newlines; empty when it had none. */
	text: string;
	isError: boolean;
}

const MAX_YIELD_TOOL_ERRORS = 6;

/** Inputs for the run monitor driving one subagent assignment. */
interface RunMonitorArgs {
	index: number;
	id: string;
	agent: Pick<AgentDefinition, "name" | "source">;
	task: string;
	assignment?: string;
	description?: string;
	/** Parent model registry for tiny-model label generation; absent → skip labeling. */
	modelRegistry?: ModelRegistry;
	/** Parent settings for tiny-model label generation. */
	settings?: Settings;
	parentActiveModelPattern?: string;
	parentActiveProvider?: string;
	/** See {@link ExecutorOptions.journalTaskLabel}. */
	journalTaskLabel?: CompletionJournal;
	modelOverride?: string | string[];
	/** Explicit pre-expansion model role alias selected for this run. */
	modelRole?: string;
	/** Extension routing note for the chosen model. */
	modelRoute?: string;
	signal?: AbortSignal;
	onProgress?: (progress: AgentProgress) => void;
	/** See {@link ExecutorOptions.onToolResult}. */
	onToolResult?: (result: SubagentToolResult) => void;
	eventBus?: EventBus;
	subagentEventBus?: EventBus;
	parentToolCallId?: string;
	detached?: boolean;
	sessionFile?: string;
	/** Soft assistant-request budget; 0 disables the guard. */
	softRequestBudget: number;
	/** Whether crossing the soft budget injects a wrap-up steering notice. */
	softRequestBudgetNotice: boolean;
	/** Wall-clock cap in ms; 0 disables the timer. */
	maxRuntimeMs: number;
	/** Whether to periodically ask the agent for a completion estimate; see {@link isCompletionProbeEnabled}. */
	completionProbe: boolean;
	/** Fires each time a terminal `yield` is recorded for this run. */
	onYieldAccepted?: () => void;
}

/**
 * The run-monitoring core of {@link runSubprocess}: progress tracking, event
 * processing, abort/budget machinery, usage accumulation, and output capture
 * for one assignment run.
 */
interface SubagentRunMonitor {
	readonly progress: AgentProgress;
	/** Fires when the run was asked to stop (caller signal, timeout, budget, terminate). */
	readonly abortSignal: AbortSignal;
	readonly accumulatedUsage: Usage;
	hasUsage(): boolean;
	yieldCalled(): boolean;
	/**
	 * Latch or clear the reminder ladder's forced final `yield`. While set, the
	 * next accepted `yield` is terminal even when it carries incremental
	 * section labels, so a model pinned to `yield` by `toolChoice` cannot
	 * satisfy the pin forever without ending the run.
	 */
	markFinalYieldForced(forced: boolean): void;
	/** Epoch ms when the run's terminal `yield` was recorded; undefined while none is latched. */
	yieldAcceptedAt(): number | undefined;
	runtimeLimitExceeded(): boolean;
	/** True once the soft-budget stop fired: the free-running turn was aborted and the run is being driven to a forced final yield. */
	budgetStopRequested(): boolean;
	/** Resolves when the budget-stop session abort has settled (immediately when no stop fired). */
	waitForBudgetStop(): Promise<void>;
	/**
	 * True when a recorded yield was invalidated by a later async-result
	 * injection and no fresh yield has landed since: the yield payload
	 * predates background job outcomes the model was shown.
	 */
	yieldInvalidatedByAsync(): boolean;
	/**
	 * True once a terminal yield while something could still wake the run stopped the
	 * free-running turn (recoverable, like a budget stop) instead of
	 * terminating the run. Cleared when {@link waitForYieldTurnStop} settles.
	 */
	yieldTurnStopRequested(): boolean;
	/** Resolves when the yield turn-stop session abort has settled (immediately when none fired). */
	waitForYieldTurnStop(): Promise<void>;
	/**
	 * While held, a successful terminal `yield` stops the free-running turn
	 * (like a yield while something can still wake the run) instead of ending the run,
	 * so the driver can send the next step. A failed yield still ends it.
	 */
	holdForSteps(held: boolean): void;
	/** Clear the latched yield before the next step's prompt, so that step must deliver its own. */
	beginStep(): void;
	/** The abort kind for this run, when an abort was requested. */
	abortKind(): AbortReason | undefined;
	terminalError(): string | undefined;
	/** True when the abort carries a precise external reason (signal / wall-clock / budget). */
	hasExplicitAbortReason(): boolean;
	/** Whether the (attempted) abort counts as a cancelled run rather than an internal failure. */
	isAbortedRun(): boolean;
	requestAbort(reason: AbortReason): void;
	failWithError(message: string): void;
	abortActiveSession(): Promise<void>;
	waitForActiveSessionAbort(): Promise<void>;
	resolveSignalAbortReason(): string;
	resolveAbortReasonText(): string;
	setActiveSession(session: AgentSession | null): void;
	/** Return and clear the active session reference. */
	takeActiveSession(): AgentSession | null;
	/** Subscribe the monitor to a session's events. Returns the unsubscribe function. */
	attach(session: AgentSession): () => void;
	/** Best-effort capture of the last assistant text for cancelled-run salvage. */
	captureSalvage(session: AgentSession): void;
	lastAssistantSalvageText(): string | undefined;
	/**
	 * Text of the last assistant turn that read as a report — prose, with no
	 * further work started. Source for `yield`'s data-less finalize.
	 */
	lastReportTurnText(): string | undefined;
	/** Whether any assistant message ended while this monitor was attached. */
	sawAssistantMessage(): boolean;
	/** Final raw output: end-of-run assistant text when available, else accumulated chunks. */
	rawOutput(): string;
	scheduleProgress(flush?: boolean): void;
	/** Stop processing events and clear listeners/timers. Call once the run settled. */
	finish(): void;
}

/**
 * True when `message` is the session-injected async-result follow-up
 * ({@link ASYNC_RESULT_MESSAGE_TYPE}): the transcript-ordered signal that a
 * background job outcome landed after whatever the model said before it.
 */
function isAsyncResultInjection(message: AgentMessage | undefined): boolean {
	return message?.role === "custom" && message.customType === ASYNC_RESULT_MESSAGE_TYPE;
}

/**
 * Judges one assignment for `task.agentPrewalkAuto`. False on a non-arming or
 * failed judgment: the spawn then runs without prewalk. An abort still throws.
 */
async function judgeSubagentAutoPrewalk(
	request: string,
	agentName: string,
	deps: NativeJudgmentDeps,
): Promise<boolean> {
	let decision: AutoPrewalkDecision | undefined;
	try {
		decision = await classifyAutoPrewalk({ request, history: [] }, deps);
	} catch (error) {
		if (deps.signal?.aborted) throw error;
		logger.debug("Subagent auto-prewalk judgment failed; skipping prewalk", {
			agent: agentName,
			error: error instanceof Error ? error.message : String(error),
		});
		return false;
	}
	if (decision?.arm) return true;
	logger.debug("Subagent auto-prewalk judgment did not arm; skipping prewalk", {
		agent: agentName,
		route: decision?.route,
		prewalkProbability: decision?.probabilities.prewalk,
	});
	return false;
}

function createSubagentRunMonitor(args: RunMonitorArgs): SubagentRunMonitor {
	const {
		index,
		id,
		agent,
		task,
		assignment,
		signal,
		onProgress,
		softRequestBudget,
		softRequestBudgetNotice,
		maxRuntimeMs,
		completionProbe,
	} = args;
	const startTime = Date.now();

	const progress: AgentProgress = {
		index,
		id,
		agent: agent.name,
		agentSource: agent.source,
		status: "running",
		task,
		assignment,
		description: args.description,
		lastIntent: undefined,
		recentTools: [],
		recentOutput: [],
		toolCount: 0,
		requests: 0,
		tokens: 0,
		cost: 0,
		durationMs: 0,
		modelOverride: args.modelOverride,
		modelRole: args.modelRole,
		resolvedModelRoute: args.modelRoute,
	};

	const outputChunks: string[] = [];
	const finalOutputChunks: string[] = [];
	/** The last stopped loop reported its messages on `agent_pause` and no loop started since. */
	let pausedLoopCollected = false;
	const RECENT_OUTPUT_TAIL_BYTES = 8 * 1024;
	let recentOutputTail = "";
	let recentOutputDirty = false;
	let resolved = false;
	let abortSent = false;
	let abortReason: AbortReason | undefined;
	let runtimeLimitExceeded = false;
	const listenerController = new AbortController();
	const listenerSignal = listenerController.signal;
	const abortController = new AbortController();
	const abortSignal = abortController.signal;
	let activeSession: AgentSession | null = null;
	let completionProbeStarted = false;
	let yieldCalled = false;
	let yieldCallPending = false;
	/**
	 * A `yield` awaiting validation suppresses the soft-budget check for its
	 * own turn (#5006). The check is deferred, not dropped: every turn that
	 * carries a yield latches {@link yieldCallPending}, so dropping it lets a
	 * run of yield-only turns bypass the budget entirely.
	 */
	let budgetCheckDeferred = false;
	/** True while the reminder ladder's forced final `yield` is outstanding. */
	let finalYieldForced = false;
	let yieldInvalidatedByAsync = false;
	/** Epoch ms the current terminal yield was recorded; cleared when it is invalidated. */
	let yieldAcceptedAt: number | undefined;
	let yieldTurnStopRequested = false;
	let yieldTurnStopPromise: Promise<void> | null = null;
	/** Later steps remain: see {@link SubagentRunMonitor.holdForSteps}. */
	let stepsHeld = false;
	/** The latest yield reported an error (`status: "aborted"`). */
	let yieldFailed = false;

	// Accumulate usage incrementally from message_end events (no memory for streaming events)
	const accumulatedUsage: Usage = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		reasoningTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	let hasUsage = false;
	let budgetSteerSent = false;
	let budgetLimitExceeded = false;
	let budgetStopRequested = false;
	let budgetStopAbortPromise: Promise<void> | undefined;
	let terminalError: string | undefined;
	let consecutiveYieldToolErrors = 0;
	let lastAssistantSalvageText: string | undefined;
	// The latest prose that can describe completed work. Locally runnable work
	// invalidates it; after tools Cursor already ran server-side, only text
	// following the last such call qualifies. A text-less yield turn may still
	// finalize the preceding report.
	let lastReportTurnText: string | undefined;
	let sawAssistantMessage = false;
	let activeSessionAbortPromise: Promise<void> | undefined;

	const abortActiveSession = (): Promise<void> => {
		const session = activeSession;
		if (!session) return Promise.resolve();
		// A process shutdown cuts the turn off instead of stopping it: label it as
		// interrupted so `omp --restore` (and `/restart`) goes on with it.
		const options = abortReason === "shutdown" ? { reason: INTERRUPTED_TURN_ERROR } : undefined;
		activeSessionAbortPromise ??= session.abort(options).catch(error => {
			logger.debug("Subagent session abort cleanup failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		});
		return activeSessionAbortPromise;
	};

	const waitForActiveSessionAbort = async (): Promise<void> => {
		if (activeSessionAbortPromise) await activeSessionAbortPromise;
	};

	const requestAbort = (reason: AbortReason) => {
		if (abortSent) {
			// Shutdown supersedes every resumable abort: a process teardown that
			// races a budget, timeout, or caller abort must still follow the
			// shutdown release path (dispose + unregister, restorable from disk)
			// instead of the resumable path, which would leave the subagent
			// adopted and alive past AgentLifecycleManager.dispose(). A committed
			// `terminate` keeps its outcome, and shutdown is never downgraded
			// back to signal.
			if (reason === "shutdown" && abortReason !== "terminate") {
				abortReason = "shutdown";
			} else if (
				reason === "signal" &&
				abortReason !== "signal" &&
				abortReason !== "timeout" &&
				abortReason !== "shutdown"
			) {
				abortReason = "signal";
			}
			return;
		}
		if (resolved) return;
		// Limit flags must stay below the abortSent/resolved guards, next to the
		// abortReason they mirror. The wall-clock timer can fire during teardown —
		// after a budget hard-abort or a committed yield has already settled the
		// run — and resolveAbortReasonText/finalizeRunResult read these flags
		// (not abortReason), so a post-commitment timeout must not set them or it
		// rewrites the real outcome (budget kill mislabeled, completed yield tagged
		// aborted).
		if (reason === "timeout") {
			runtimeLimitExceeded = true;
		}
		if (reason === "budget") {
			budgetLimitExceeded = true;
		}
		abortSent = true;
		abortReason = reason;
		abortController.abort();
		void abortActiveSession();
	};

	// Soft-budget stop: cancel the free-running turn WITHOUT aborting the
	// monitor, so driveSessionToResult can still drive one forced final report.
	// Deliberately not routed through abortActiveSession(): that memoizes its
	// promise, and a later hard abort (grace exhausted) must be able to abort
	// the session again.
	const requestBudgetStop = () => {
		if (budgetStopRequested || abortSent || resolved) return;
		budgetStopRequested = true;
		const session = activeSession;
		budgetStopAbortPromise = session
			? session.abort().catch(error => {
					logger.debug("Subagent budget-stop abort failed", {
						error: error instanceof Error ? error.message : String(error),
					});
				})
			: Promise.resolve();
	};

	const failWithError = (message: string) => {
		terminalError ??= message;
		requestAbort("terminate");
	};
	// Yield turn-stop: a terminal yield recorded while something can still
	// wake the run (an owned background job, a live child agent, a queued peer
	// message) is a scheduling pause, not run completion. Stop the
	// free-running turn exactly like a budget stop (session abort, monitor
	// signal untouched) so driveSessionToResult's quiescence barrier can wait
	// for the run to end, fold the delivered results in, and demand a fresh
	// yield. Terminating here instead would abort the run signal and make the
	// barrier unreachable, completing the run with a payload that predates the
	// job outcomes.
	const requestYieldTurnStop = () => {
		if (yieldTurnStopRequested || abortSent || resolved) return;
		yieldTurnStopRequested = true;
		const session = activeSession;
		yieldTurnStopPromise = session
			? session.abort().catch(error => {
					logger.debug("Subagent yield turn-stop abort failed", {
						error: error instanceof Error ? error.message : String(error),
					});
				})
			: Promise.resolve();
	};

	// Handle abort signal
	if (signal) {
		signal.addEventListener(
			"abort",
			() => {
				// A process ending cuts the run off: background jobs see the manager's
				// shutdown, a foreground call its owner's interrupted-turn abort.
				if (!resolved) {
					const cutOff =
						signal.reason === ASYNC_JOB_MANAGER_SHUTDOWN_REASON || signal.reason === INTERRUPTED_TURN_ERROR;
					requestAbort(cutOff ? "shutdown" : "signal");
				}
			},
			{ once: true, signal: listenerSignal },
		);
	}

	// Wall-clock hard limit. Defense-in-depth for the case where a provider stream
	// hang escapes the inference-layer watchdog (see openai-completions
	// `isOpenAICompletionsProgressChunk`). Disabled by default; set
	// `task.maxRuntimeMs > 0` to cap each subagent's lifetime.
	let runtimeTimeoutId: NodeJS.Timeout | undefined;
	if (maxRuntimeMs > 0) {
		runtimeTimeoutId = setTimeout(() => {
			if (!resolved) {
				logger.warn("Subagent runtime limit exceeded; aborting", {
					id,
					agent: agent.name,
					maxRuntimeMs,
				});
				requestAbort("timeout");
			}
		}, maxRuntimeMs);
	}

	const resolveSignalAbortReason = (): string => {
		if (signal?.reason === ASYNC_JOB_MANAGER_SHUTDOWN_REASON) return "Async job manager shutdown";
		const reason = signal?.reason;
		if (reason instanceof Error) {
			const message = reason.message.trim();
			if (message.length > 0) return message;
		} else if (typeof reason === "string") {
			const message = reason.trim();
			if (message.length > 0) return message;
		}
		return "Cancelled by caller";
	};
	const resolveAbortReasonText = (): string => {
		if (runtimeLimitExceeded) {
			return `Subagent runtime limit exceeded (task.maxRuntimeMs=${maxRuntimeMs})`;
		}
		if (budgetLimitExceeded) {
			return `Soft request budget exceeded (${progress.requests} requests; budget ${softRequestBudget}) — agent did not yield when force-stopped`;
		}
		if (budgetStopRequested) {
			return `Soft request budget exceeded (${progress.requests} requests; budget ${softRequestBudget})`;
		}
		return resolveSignalAbortReason();
	};
	const PROGRESS_COALESCE_MS = 150;
	// A snapshot whose only change is the clock still goes out this often, so
	// displays that draw elapsed time straight from `durationMs` keep advancing.
	const PROGRESS_HEARTBEAT_MS = 5_000;
	let lastProgressEmitMs = 0;
	// When a snapshot was last built, emitted or dropped: coalescing counts from here, so a dropped
	// clock-only snapshot still holds the next one back a full window instead of re-running every event.
	let lastProgressCheckMs = 0;
	let progressTimeoutId: NodeJS.Timeout | null = null;
	// An unchanged activity gist is re-reported this often, so the registry's `lastActivity` (whose
	// readers show whole seconds) stays current. From a worker each report is a cross-thread notify.
	const ACTIVITY_REFRESH_MS = 1_000;
	let reportedGist: string | undefined;
	let reportedSession: AgentSession | undefined;
	let reportedAtMs = 0;
	/** Tell the registry what `session` is working on, unless it heard exactly that within the refresh window. */
	const reportActivity = (gist: string, session: AgentSession, now: number) => {
		if (gist === reportedGist && session === reportedSession && now - reportedAtMs < ACTIVITY_REFRESH_MS) return;
		reportedGist = gist;
		reportedSession = session;
		reportedAtMs = now;
		AgentRegistry.global().setActivity(id, gist, session);
	};
	// Shallow copy of the last emitted progress: a snapshot that differs from it only in `durationMs` is dropped.
	// Sound because every progress field is replaced, never mutated in place, and only when its value changes.
	let lastEmittedProgress: AgentProgress | undefined;

	// Recompute progress.recentOutput from the capped tail. Deferred: text_delta
	// appends only extend the tail and mark it dirty; the (up to 8KB) split/filter
	// runs synchronously here, immediately before the ONLY places the progress
	// object is snapshotted ({...progress} for onProgress and the eventBus
	// progress channel, both inside emitProgressNow — including the
	// scheduleProgress(flush) finalize/error/cancel paths). Observers therefore
	// always see exact state; no staleness beyond the existing 150ms coalescing.
	const refreshRecentOutput = () => {
		if (!recentOutputDirty) return;
		recentOutputDirty = false;
		const tail =
			recentOutputTail.length > RECENT_OUTPUT_TAIL_BYTES
				? recentOutputTail.slice(-RECENT_OUTPUT_TAIL_BYTES)
				: recentOutputTail;
		const filtered = tail.split("\n").filter(line => line.trim());
		const next = filtered.slice(-8).reverse();
		// Keep the current array when the lines are unchanged, so its identity marks a change.
		if (!sameLines(progress.recentOutput, next)) progress.recentOutput = next;
	};

	/**
	 * The tool call the model is writing, by its newest stream snapshot. Its preview is taken at the emit
	 * boundary, as recentOutput is: a large edit's patch parses at most once per coalescing window, not per delta.
	 */
	let streamingCall: ToolCall | undefined;
	let streamingCallDirty = false;
	const refreshStreamingCall = () => {
		if (!streamingCallDirty || !streamingCall) return;
		streamingCallDirty = false;
		const { intent, strippedArgs } = extractIntent(isRecord(streamingCall.arguments) ? streamingCall.arguments : {});
		const preview = previewToolArgs(streamingCall.name, strippedArgs);
		const next: AgentStreaming = {
			kind: "call",
			tool: streamingCall.name,
			args: preview?.value,
			argsKey: preview?.key,
			intent,
		};
		// Keep the current preview when it is unchanged, so its identity marks a change.
		if (!progress.streaming || !sameFields(progress.streaming, next)) progress.streaming = next;
	};
	/** What the model now produces, other than a call it is writing; undefined once nothing streams. */
	const setStreaming = (state: AgentStreaming | undefined) => {
		streamingCall = undefined;
		streamingCallDirty = false;
		progress.streaming = state;
	};

	/** A call's argument preview, read as its tool reads it (an edit tool's mode decides its paths). */
	const previewToolArgs = (toolName: string, args: Record<string, unknown>) => {
		const editMode =
			toolName === "apply_patch"
				? "apply_patch"
				: ((activeSession?.getToolByName(toolName) as { mode?: EditMode } | undefined)?.mode ?? undefined);
		return extractToolArgsPreview(args, toolName, editMode);
	};

	/**
	 * Whether progress differs from the last emitted snapshot in anything but `durationMs`.
	 * Fields compare by identity: every update replaces a field's value, and the emit-time
	 * rebuilds of `recentOutput` and `streaming` keep the current value when it is unchanged.
	 */
	const progressChangedSinceEmit = (): boolean => {
		const last = lastEmittedProgress;
		if (!last) return true;
		let keys = 0;
		for (const key in progress) {
			keys++;
			if (key !== "durationMs" && progress[key as keyof AgentProgress] !== last[key as keyof AgentProgress])
				return true;
		}
		return keys !== Object.keys(last).length;
	};

	/** Publishes progress; unless forced, skips a snapshot whose only change is the clock until the heartbeat is due. */
	const emitProgressNow = (force = false) => {
		refreshRecentOutput();
		refreshStreamingCall();
		const now = Date.now();
		lastProgressCheckMs = now;
		// The registry's liveness follows the agent's work, not the published cadence: a reasoning
		// agent whose snapshots are dropped is still active now.
		const activityGist =
			progress.lastIntent ?? (progress.currentTool ? `running ${progress.currentTool}` : undefined);
		if (activityGist && activeSession) reportActivity(activityGist, activeSession, now);
		if (!force && now - lastProgressEmitMs < PROGRESS_HEARTBEAT_MS && !progressChangedSinceEmit()) return;
		progress.durationMs = now - startTime;
		lastEmittedProgress = { ...progress };
		onProgress?.({ ...progress });
		const progressPayload = {
			index,
			agent: agent.name,
			agentSource: agent.source,
			task,
			parentToolCallId: args.parentToolCallId,
			detached: args.detached,
			assignment,
			progress: { ...progress },
			sessionFile: args.sessionFile,
		};
		emitSubagentFrame(args.eventBus, args.subagentEventBus, TASK_SUBAGENT_PROGRESS_CHANNEL, progressPayload);
		lastProgressEmitMs = Date.now();
		lastProgressCheckMs = lastProgressEmitMs;
	};

	const scheduleProgress = (flush = false) => {
		if (flush) {
			if (progressTimeoutId) {
				clearTimeout(progressTimeoutId);
				progressTimeoutId = null;
			}
			emitProgressNow(true);
			return;
		}
		const now = Date.now();
		const elapsed = now - lastProgressCheckMs;
		if (lastProgressCheckMs === 0 || elapsed >= PROGRESS_COALESCE_MS) {
			if (progressTimeoutId) {
				clearTimeout(progressTimeoutId);
				progressTimeoutId = null;
			}
			emitProgressNow();
			return;
		}
		if (progressTimeoutId) return;
		progressTimeoutId = setTimeout(() => {
			progressTimeoutId = null;
			emitProgressNow();
		}, PROGRESS_COALESCE_MS - elapsed);
	};

	// The task wire schema carries no description: when the caller didn't pre-set
	// a UI label (e.g. the eval bridge's `label`), compress the assignment into a
	// tiny-model one-sentence label off the spawn's critical path. Best-effort —
	// a late label still lands via the finalize-time reads of `progress.description`;
	// failures just leave the label unset. A label that resolves before the session
	// is live (its agent registered) sends no frame: it rides the first frame after
	// `started`.
	const labelSource = assignment?.trim();
	if (!args.description && args.modelRegistry && args.settings && labelSource) {
		generateTaskLabel(
			labelSource,
			args.modelRegistry,
			args.settings,
			id,
			abortSignal,
			args.parentActiveModelPattern,
			args.parentActiveProvider,
			args.journalTaskLabel,
		)
			.then(label => {
				if (!label || abortSignal.aborted || progress.description) return;
				progress.description = label;
				if (!resolved && activeSession) scheduleProgress();
			})
			.catch(err => {
				logger.debug("Subagent label generation failed", {
					id,
					error: err instanceof Error ? err.message : String(err),
				});
			});
	}

	const getMessageContent = (message: unknown): unknown => {
		if (!isRecord(message) || !("content" in message)) {
			return undefined;
		}
		return message.content;
	};

	const getMessageUsage = (message: unknown): unknown => {
		if (!isRecord(message) || !("usage" in message)) {
			return undefined;
		}
		return message.usage;
	};

	// Hysteresis: let the tail grow to 2x the cap before trimming, so the
	// 8KB slice copy runs once per ~8KB of output instead of on every token
	// once the cap is reached. refreshRecentOutput() re-applies the exact cap.
	const trimRecentOutputTail = () => {
		if (recentOutputTail.length > RECENT_OUTPUT_TAIL_BYTES * 2) {
			recentOutputTail = recentOutputTail.slice(-RECENT_OUTPUT_TAIL_BYTES);
		}
	};

	const appendRecentOutputTail = (text: string) => {
		if (!text) return;
		recentOutputTail += text;
		trimRecentOutputTail();
		// O(chunk) hot path: this runs on every text_delta token (hundreds/
		// thousands per second while streaming). Line reconstruction is deferred
		// to refreshRecentOutput() at the emit boundary.
		recentOutputDirty = true;
	};

	const replaceRecentOutputFromContent = (content: unknown[]) => {
		recentOutputTail = "";
		for (const block of content) {
			if (!block || typeof block !== "object") continue;
			const record = block as { type?: unknown; text?: unknown };
			if (record.type !== "text" || typeof record.text !== "string") continue;
			if (!record.text) continue;
			recentOutputTail += record.text;
			trimRecentOutputTail();
		}
		recentOutputDirty = true;
	};

	const resetRecentOutput = () => {
		recentOutputTail = "";
		recentOutputDirty = false;
		if (progress.recentOutput.length > 0) progress.recentOutput = [];
	};

	const emitSubagentEvent = (event: AgentSessionEvent) => {
		const payload = { id, event };
		emitSubagentFrame(args.eventBus, args.subagentEventBus, TASK_SUBAGENT_EVENT_CHANNEL, payload);
	};

	const recordExtractedToolData = (toolName: string, data: unknown): void => {
		const extracted = progress.extractedToolData;
		progress.extractedToolData = { ...extracted, [toolName]: [...(extracted?.[toolName] ?? []), data] };
		if (toolName === "yield") {
			const item = isRecord(data) ? data : undefined;
			const incremental = Array.isArray(item?.type) && item.type.length > 0;
			// A forced final yield ends the run. Once the reminder ladder has
			// pinned `toolChoice` to `yield`, an incremental section satisfies
			// the pin without terminating the run, so re-prompting loops
			// forever: take the section as the final report it was asked for.
			yieldCalled = !incremental || finalYieldForced || item?.complete === true || item?.status === "aborted";
			yieldFailed = item?.status === "aborted";
			yieldCallPending = false;
			if (yieldCalled) {
				yieldInvalidatedByAsync = false;
				yieldAcceptedAt = Date.now();
				// Submitted: the remaining work is finalization (or waiting on owned
				// async jobs), so stop showing the last stale self-estimate.
				if (completionProbe) progress.completionPercent = 99;
				args.onYieldAccepted?.();
			}
		}
	};

	/**
	 * Tool calls in flight, by call id. Sibling calls run concurrently, so one call ending must not
	 * blank or relabel another that is still running: the live row shows the newest started call, and
	 * when that call ends it falls back to the oldest one still running.
	 */
	const activeTools = new Map<
		string,
		{ tool: string; args?: string; argsKey?: string; intent?: string; startMs: number }
	>();
	let visibleToolCallId: string | undefined;
	// Providers that run the tool loop server-side (Cursor) execute tools while
	// the assistant message is still streaming. Each such tool result feeds
	// another model step that never surfaces as its own message, so it counts
	// as a request; otherwise one message could run hundreds of steps unbudgeted.
	// Parallel calls of one step count separately: Cursor's stream does not mark
	// step boundaries, so such a turn reaches its budget early.
	let assistantStreaming = false;

	/**
	 * Soft request budget: steer at the budget, stop the free-running turn at
	 * 1.5x, and hard-abort {@link BUDGET_STOP_GRACE_REQUESTS} requests later if
	 * the forced final yield never lands.
	 */
	const evaluateSoftRequestBudget = () => {
		if (softRequestBudget <= 0 || abortSent) return;
		const stopThreshold = softRequestBudget * 1.5;
		if (budgetStopRequested) {
			// Grace window after the stop: the forced yield needs a request or
			// two; a child that keeps burning requests instead of yielding is
			// hard-aborted.
			if (progress.requests >= stopThreshold + BUDGET_STOP_GRACE_REQUESTS) {
				requestAbort("budget");
			}
			return;
		}
		if (progress.requests >= stopThreshold) {
			requestBudgetStop();
			return;
		}
		if (!softRequestBudgetNotice || budgetSteerSent || progress.requests < softRequestBudget) return;
		budgetSteerSent = true;
		const steerSession = activeSession;
		if (!steerSession) return;
		// Build the notice now (the count at crossing time), but send behind an
		// async boundary: a synchronously-throwing send must never take down
		// event processing (which escalates to terminate).
		const notice = buildBudgetNotice(progress.requests, softRequestBudget);
		void Promise.resolve()
			.then(() => steerSession.sendUserMessage(notice, { deliverAs: "steer", attribution: "agent" }))
			.catch(err => {
				logger.warn("Subagent budget steer failed", {
					error: err instanceof Error ? err.message : String(err),
				});
			});
	};

	const processEvent = (event: MonitoredEvent) => {
		if (resolved) return;
		const now = Date.now();
		let flushProgress = false;

		switch (event.type) {
			case "message_start":
				if (event.message?.role === "assistant") {
					assistantStreaming = true;
					setStreaming(undefined);
					resetRecentOutput();
				}
				// An async-result follow-up injected after a recorded yield
				// supersedes that yield: its payload predates the job outcome the
				// model is now being shown. Un-latch so the quiescence barrier's
				// reminder ladder demands a fresh yield. Guarded on the run signal:
				// once the run is completing, late injections must not destabilize
				// the settled classification.
				// Workpool items are final once accepted (`yield` refuses a resubmission),
				// so there is no fresh yield to demand.
				if (
					yieldCalled &&
					!abortSignal.aborted &&
					isAsyncResultInjection(event.message) &&
					!activeSession?.getWorkPoolYieldItems().length
				) {
					yieldCalled = false;
					yieldInvalidatedByAsync = true;
					yieldAcceptedAt = undefined;
				}
				break;

			case "tool_execution_start": {
				progress.toolCount++;
				progress.currentTool = event.toolName;
				let startArgs: Record<string, unknown> = {};
				if ("toolArgs" in event && isRecord(event.toolArgs)) {
					startArgs = event.toolArgs;
				} else if (isRecord(event.args)) {
					startArgs = event.args;
				}
				const preview = previewToolArgs(event.toolName, startArgs);
				// The running call takes over from the one being written; calls written after it wait their turn.
				setStreaming(undefined);
				progress.currentToolArgs = preview?.value;
				progress.currentToolArgsKey = preview?.key;
				progress.currentToolStartMs = now;
				const intent = event.intent?.trim() || undefined;
				// Per call: intent-optional tools (e.g. MCP) start without one, and
				// `lastIntent` would otherwise label them with the previous call's.
				progress.currentToolIntent = intent;
				activeTools.set(event.toolCallId, {
					tool: event.toolName,
					args: preview?.value,
					argsKey: preview?.key,
					intent,
					startMs: now,
				});
				visibleToolCallId = event.toolCallId;
				// A fast tool may finish before the coalesced update fires.
				// Publish both lifecycle edges rather than dropping its start.
				flushProgress = true;
				if (intent) {
					progress.lastIntent = intent;
				}
				if (event.toolName === "yield" && !yieldCalled) {
					yieldCallPending = true;
				}
				// Reset any prior in-flight task snapshot so we don't show stale
				// nested progress when the agent enters a fresh `task` call.
				if (event.toolName === "task") {
					progress.inflightTaskDetails = undefined;
				}
				break;
			}

			case "tool_execution_end": {
				const finished = activeTools.get(event.toolCallId);
				activeTools.delete(event.toolCallId);
				if (finished) {
					const changed = !event.isError && isEditTool(event.toolName) ? editResultStats(event.result) : undefined;
					const entry = {
						tool: finished.tool,
						args: finished.args ?? "",
						argsKey: finished.argsKey,
						intent: finished.intent,
						isError: event.isError,
						...changed,
						endMs: now,
					};
					// Keep only last 5
					progress.recentTools = [entry, ...progress.recentTools].slice(0, 5);
				}
				if (args.onToolResult) {
					const content: unknown = isRecord(event.result) ? event.result.content : undefined;
					const text = Array.isArray(content)
						? content
								.flatMap(part =>
									isRecord(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : [],
								)
								.join("\n")
						: "";
					args.onToolResult({
						tool: event.toolName,
						intent: finished?.intent,
						text,
						isError: event.isError === true,
					});
				}
				if (visibleToolCallId === event.toolCallId) {
					const remaining = activeTools.entries().next().value;
					visibleToolCallId = remaining?.[0];
					const visible = remaining?.[1];
					progress.currentTool = visible?.tool;
					progress.currentToolArgs = visible?.args;
					progress.currentToolArgsKey = visible?.argsKey;
					progress.currentToolIntent = visible?.intent;
					progress.currentToolStartMs = visible?.startMs;
				}
				// The finalized TaskToolDetails will be captured below into
				// `extractedToolData.task`; drop the in-flight snapshot so the
				// renderer doesn't double-count it against the final entry.
				if (event.toolName === "task") {
					progress.inflightTaskDetails = undefined;
				}

				// Check for registered subagent tool handler
				const handler = subprocessToolRegistry.getHandler(event.toolName);
				const eventRecord: unknown = event;
				const eventArgs = isRecord(eventRecord) && isRecord(eventRecord.args) ? eventRecord.args : {};
				let endsRun = false;
				if (handler) {
					// Extract data using handler
					if (handler.extractData) {
						const data = handler.extractData({
							toolName: event.toolName,
							toolCallId: event.toolCallId,
							args: eventArgs,
							result: event.result,
							isError: event.isError,
						});
						if (data !== undefined) {
							recordExtractedToolData(event.toolName, data);
						}
					}

					if (event.toolName === "yield") {
						yieldCallPending = false;
						if (budgetCheckDeferred) {
							budgetCheckDeferred = false;
							// The yield validated without ending the run: the turn
							// that submitted it still counts against the budget.
							if (!yieldCalled) evaluateSoftRequestBudget();
						}
					}

					// Check if the handler wants to terminate the session. A forced
					// final yield terminates too: it was accepted as terminal above,
					// and leaving the turn running would let the pinned model answer
					// with another incremental section instead of finishing.
					const wantsTerminate =
						handler.shouldTerminate?.({
							toolName: event.toolName,
							toolCallId: event.toolCallId,
							args: eventArgs,
							result: event.result,
							isError: event.isError,
						}) === true;
					const forcedFinalYield = event.toolName === "yield" && finalYieldForced && yieldCalled;
					endsRun = wantsTerminate || forcedFinalYield;
					if (
						endsRun &&
						event.toolName === "yield" &&
						!forcedFinalYield &&
						// An aborting run injects nothing more: keep the yield it already delivered.
						!abortSignal.aborted &&
						// A completed work pool has no item left to submit after a steer.
						!(
							isRecord(event.result) &&
							isRecord(event.result.details) &&
							event.result.details.complete === true
						) &&
						activeSession?.hasQueuedSteering() === true
					) {
						// A steer queued behind this yield is input the model has not seen. Ending the run would
						// replay it after the abort as a turn nobody collects, while the owner sees a finished run on
						// a still-streaming session (#16490). Let the loop inject it and settle on the next yield.
						endsRun = false;
						yieldCalled = false;
						yieldAcceptedAt = undefined;
					}
					if (endsRun) {
						if (
							event.toolName === "yield" &&
							(activeSession?.wakeSources !== undefined || (stepsHeld && !yieldFailed))
						) {
							// Terminal yield while something can still wake the run, or
							// a step's yield while later steps remain: park the run behind
							// the quiescence barrier and the next step instead of
							// completing it (see requestYieldTurnStop).
							requestYieldTurnStop();
						} else {
							requestAbort("terminate");
						}
					}
				}
				if (event.toolName === "yield") {
					if (event.isError && !abortSent) {
						consecutiveYieldToolErrors++;
						let yieldErrorText = "";
						const resultContent = event.result?.content;
						if (Array.isArray(resultContent)) {
							const textParts: string[] = [];
							for (const block of resultContent) {
								if (
									block &&
									typeof block === "object" &&
									"type" in block &&
									block.type === "text" &&
									"text" in block &&
									typeof block.text === "string"
								) {
									textParts.push(block.text);
								}
							}
							yieldErrorText = textParts.join("\n").trim();
						}
						if (consecutiveYieldToolErrors >= MAX_YIELD_TOOL_ERRORS) {
							const suffix = yieldErrorText ? ` Last yield error: ${yieldErrorText}` : "";
							failWithError(
								`Subagent submitted invalid yield results ${consecutiveYieldToolErrors} times; stopping to avoid an infinite submit loop.${suffix}`,
							);
						}
					} else if (!event.isError) {
						consecutiveYieldToolErrors = 0;
					}
				}
				flushProgress = true;
				if (assistantStreaming && !endsRun) {
					progress.requests += 1;
					// A sibling yield still validating may be the run's terminal
					// report; checking now could abort the response before it lands.
					if (yieldCallPending) budgetCheckDeferred = true;
					else evaluateSoftRequestBudget();
				}
				break;
			}

			case "tool_execution_update": {
				// Surface nested-subagent progress mid-flight. The child task
				// tool emits incremental `onUpdate` calls carrying its current
				// `TaskToolDetails` (results + progress); we stash the latest
				// snapshot so the parent UI can render the in-flight subtree
				// without waiting for the call to finish.
				if (event.toolName === "task") {
					const partial = (event as { partialResult?: { details?: unknown } }).partialResult;
					const details = partial && typeof partial === "object" ? partial.details : undefined;
					if (details && typeof details === "object" && "results" in (details as TaskToolDetails)) {
						progress.inflightTaskDetails = details as TaskToolDetails;
						flushProgress = true;
					}
				}
				break;
			}

			case "message_update": {
				if (event.message?.role !== "assistant") break;
				// Optional at runtime: a replayed content update carries no stream event.
				const update: AssistantMessageEvent | undefined = event.assistantMessageEvent;
				if (!update) {
					const updateContent =
						getMessageContent(event.message) || (event as AgentEvent & { content?: unknown }).content;
					if (updateContent && Array.isArray(updateContent)) {
						replaceRecentOutputFromContent(updateContent);
					}
					break;
				}
				switch (update.type) {
					case "text_delta":
						appendRecentOutputTail(update.delta);
						setStreaming(STREAMING_TEXT);
						break;
					case "text_start":
						setStreaming(STREAMING_TEXT);
						break;
					case "thinking_start":
					case "thinking_delta":
						setStreaming(STREAMING_THINKING);
						break;
					case "toolcall_start":
					case "toolcall_delta": {
						const block = update.partial.content[update.contentIndex];
						if (block?.type === "toolCall" && block.name) {
							streamingCall = block;
							streamingCallDirty = true;
						}
						break;
					}
					case "toolcall_end":
						streamingCall = update.toolCall;
						streamingCallDirty = true;
						break;
				}
				break;
			}

			case "message_end": {
				// Extract text from assistant and toolResult messages (not user prompts)
				const role = event.message?.role;
				if (role === "assistant") {
					assistantStreaming = false;
					// Reasoning and prose end with the response; a call it wrote stays until it runs.
					if (!streamingCall) setStreaming(undefined);
					sawAssistantMessage = true;
					progress.requests += 1;
					const eventContent = isRecord(event) && "content" in event ? event.content : undefined;
					const messageContent = getMessageContent(event.message) || eventContent;
					if (messageContent && Array.isArray(messageContent)) {
						const turnText: string[] = [];
						let startedMoreWork = false;
						let completedServerWork = false;
						for (const block of messageContent) {
							if (!isRecord(block)) continue;
							if (block.type === "text" && typeof block.text === "string") {
								outputChunks.push(block.text);
								if (block.text) turnText.push(block.text);
								continue;
							}
							if (block.type !== "toolCall" || typeof block.name !== "string") continue;
							if (block.name === "yield") {
								if (!yieldCalled) {
									yieldCallPending = true;
									flushProgress = true;
								}
								continue;
							}
							if (isCursorExecResolved(block)) completedServerWork = true;
							else startedMoreWork = true;
							turnText.length = 0;
						}
						// Locally runnable calls make all prose in or before this turn
						// mid-work narration. Cursor exec-resolved calls already ran, so
						// text after the last one is a report; without such text, prior
						// prose predates that work and is invalidated.
						const text = turnText.join("\n");
						if (startedMoreWork) lastReportTurnText = undefined;
						else if (text.trim()) lastReportTurnText = text;
						else if (completedServerWork) lastReportTurnText = undefined;
					}
					// A yield awaiting validation suppresses the budget check for
					// its own turn (#5006). Defer it rather than drop it: every
					// yield turn latches the pending flag, so dropping the check
					// lets a run of yield-only turns never account for a request.
					if (yieldCallPending) budgetCheckDeferred = true;
					else evaluateSoftRequestBudget();
				}
				// Extract and accumulate usage (prefer message.usage, fallback to event.usage)
				const eventUsage = isRecord(event) && "usage" in event ? event.usage : undefined;
				const messageUsage = getMessageUsage(event.message) || eventUsage;
				if (isRecord(messageUsage)) {
					// Only count assistant messages (not tool results, etc.)
					if (role === "assistant") {
						const costRecord = isRecord(messageUsage.cost) ? messageUsage.cost : undefined;
						hasUsage = true;
						accumulatedUsage.input += getNumberField(messageUsage, "input") ?? 0;
						accumulatedUsage.output += getNumberField(messageUsage, "output") ?? 0;
						accumulatedUsage.cacheRead += getNumberField(messageUsage, "cacheRead") ?? 0;
						accumulatedUsage.cacheWrite += getNumberField(messageUsage, "cacheWrite") ?? 0;
						accumulatedUsage.totalTokens += getNumberField(messageUsage, "totalTokens") ?? 0;
						accumulatedUsage.reasoningTokens =
							(accumulatedUsage.reasoningTokens ?? 0) + (getNumberField(messageUsage, "reasoningTokens") ?? 0);
						if (costRecord) {
							accumulatedUsage.cost.input += getNumberField(costRecord, "input") ?? 0;
							accumulatedUsage.cost.output += getNumberField(costRecord, "output") ?? 0;
							accumulatedUsage.cost.cacheRead += getNumberField(costRecord, "cacheRead") ?? 0;
							accumulatedUsage.cost.cacheWrite += getNumberField(costRecord, "cacheWrite") ?? 0;
							accumulatedUsage.cost.total += getNumberField(costRecord, "total") ?? 0;
							progress.cost = accumulatedUsage.cost.total;
						}
					}
					// Accumulate tokens for progress display
					progress.tokens += getUsageTokens(messageUsage);
					// Track latest per-turn context size so the UI can show
					// "current context", not just cumulative billing volume. A
					// segmented provider response bills every continuation request,
					// so `totalTokens` overshoots the occupied window; the reported
					// `contextTokens` (or billable total minus orchestration) is the
					// same accounting the session's own context estimate uses.
					if (role === "assistant") {
						const occupied = usageContextTokens(messageUsage);
						if (occupied > 0) {
							progress.contextTokens = occupied;
						}
					}
				}
				break;
			}

			case "agent_start":
				pausedLoopCollected = false;
				break;

			case "agent_pause":
			case "agent_end": {
				// Each stopped loop reports its messages on `agent_pause`, or on the
				// run's `agent_end` when it was the last. A run whose wake sources
				// vanished after a pause ends with that paused loop's messages again.
				const resent = event.type === "agent_end" && pausedLoopCollected;
				pausedLoopCollected = event.type === "agent_pause";
				setStreaming(undefined);
				// Extract final content from assistant messages only (not user prompts).
				if (!resent && Array.isArray(event.messages)) {
					for (const msg of event.messages) {
						if ((msg as { role?: string })?.role !== "assistant") continue;
						const messageContent = getMessageContent(msg);
						if (messageContent && Array.isArray(messageContent)) {
							for (const block of messageContent) {
								if (block.type === "text" && block.text) {
									finalOutputChunks.push(block.text);
								}
							}
						}
					}
				}
				flushProgress = true;
				break;
			}
		}

		scheduleProgress(flushProgress);
	};

	const publishAdvisorState = (session: AgentSession | null): void => {
		// A runtime can attach after startup when model discovery finishes.
		// Retain this run's advised state through teardown for settled badges.
		if (!progress.advisor && session?.isAdvisorActive() === true) {
			progress.advisor = true;
			scheduleProgress(true);
		}
	};

	const attach = (session: AgentSession): (() => void) => {
		// The session owns attribution: it knows which model produced its output
		// and withholds an armed-but-unproven fallback. Re-deriving that here from
		// the event stream got it wrong twice over — the stream also carries
		// advisor turns running on a different model, and a routing switch was
		// read as evidence the target had served.
		const publishServingModel = (): void => {
			const serving = session.servingModel;
			if (!serving) return;
			const isFallback = serving.isFallback;
			// A model swap moves the window the usage gauge divides by. Without
			// this the Agent Hub kept the startup model's window while labelling
			// the row with the fallback that replaced it. Models with no declared
			// window keep the last known one rather than blanking the gauge.
			const contextWindow =
				serving.contextWindow && serving.contextWindow > 0 ? serving.contextWindow : progress.contextWindow;
			if (
				serving.selector === progress.resolvedModel &&
				serving.modelIdentity === progress.resolvedModelIdentity &&
				serving.thinkingLevel === progress.resolvedThinkingLevel &&
				(progress.resolvedModelIsFallback ?? false) === isFallback &&
				contextWindow === progress.contextWindow
			) {
				return;
			}
			progress.resolvedModel = serving.selector;
			progress.resolvedModelIdentity = serving.modelIdentity;
			progress.resolvedThinkingLevel = serving.thinkingLevel;
			progress.resolvedModelIsFallback = isFallback;
			progress.contextWindow = contextWindow;
			scheduleProgress(true);
		};
		return session.subscribe(event => {
			emitSubagentEvent(event);
			publishAdvisorState(session);
			publishServingModel();
			if (event.type === "auto_retry_start") {
				progress.retryState = {
					attempt: event.attempt,
					maxAttempts: event.maxAttempts,
					delayMs: event.delayMs,
					errorMessage: event.errorMessage,
					startedAtMs: Date.now(),
				};
				progress.retryFailure = undefined;
				scheduleProgress(true);
				return;
			}
			if (event.type === "auto_retry_end") {
				const attempt = progress.retryState?.attempt ?? event.attempt;
				progress.retryState = undefined;
				if (!event.success) {
					progress.retryFailure = {
						attempt,
						errorMessage: event.finalError ?? "Auto-retry failed",
					};
				}
				scheduleProgress(true);
				return;
			}
			if (isMonitoredEvent(event)) {
				// Breadcrumb the synchronous subagent event handling so the loop
				// watchdog can attribute any block to this in-process subagent.
				pushLoopPhase(`subagent:${id}`);
				try {
					processEvent(event);
				} catch (err) {
					logger.error("Subagent event processing failed", {
						error: err instanceof Error ? err.message : String(err),
					});
					requestAbort("terminate");
				} finally {
					popLoopPhase();
				}
			}
		});
	};

	const captureSalvage = (session: AgentSession): void => {
		// Best-effort salvage: capture the last assistant text so
		// cancelled/aborted children can surface "last activity" instead of
		// "(no output)".
		try {
			const lastContent = session.getLastAssistantMessage()?.content;
			if (Array.isArray(lastContent)) {
				const text = lastContent
					.map(block => (block.type === "text" && typeof block.text === "string" ? block.text : ""))
					.filter(Boolean)
					.join("\n");
				if (text.trim()) {
					lastAssistantSalvageText = text;
				}
			}
		} catch {
			// Salvage is best-effort; partial sessions may not implement it
		}
	};

	return {
		progress,
		abortSignal,
		accumulatedUsage,
		hasUsage: () => hasUsage,
		yieldCalled: () => yieldCalled,
		markFinalYieldForced: (forced: boolean) => {
			finalYieldForced = forced;
		},
		yieldAcceptedAt: () => yieldAcceptedAt,
		runtimeLimitExceeded: () => runtimeLimitExceeded,
		terminalError: () => terminalError,
		hasExplicitAbortReason: () =>
			abortReason === "signal" ||
			abortReason === "shutdown" ||
			runtimeLimitExceeded ||
			budgetLimitExceeded ||
			budgetStopRequested,
		budgetStopRequested: () => budgetStopRequested,
		waitForBudgetStop: () => budgetStopAbortPromise ?? Promise.resolve(),
		yieldInvalidatedByAsync: () => yieldInvalidatedByAsync,
		yieldTurnStopRequested: () => yieldTurnStopRequested,
		waitForYieldTurnStop: async () => {
			const pending = yieldTurnStopPromise;
			if (!pending) {
				yieldTurnStopRequested = false;
				return;
			}
			try {
				await pending;
			} finally {
				// Clear only after the abort settled so the idempotence gate in
				// requestYieldTurnStop stays closed while it is in flight.
				if (yieldTurnStopPromise === pending) {
					yieldTurnStopPromise = null;
					yieldTurnStopRequested = false;
				}
			}
		},
		holdForSteps: (held: boolean) => {
			stepsHeld = held;
		},
		beginStep: () => {
			yieldCalled = false;
			yieldFailed = false;
			yieldAcceptedAt = undefined;
			yieldInvalidatedByAsync = false;
		},
		// A soft stop that never escalated still identifies as a budget abort so
		// the lifecycle can park the agent as resumable instead of killing it.
		abortKind: () => abortReason ?? (budgetStopRequested ? "budget" : undefined),
		isAbortedRun: () =>
			abortReason === "signal" ||
			abortReason === "shutdown" ||
			runtimeLimitExceeded ||
			budgetLimitExceeded ||
			abortReason === undefined,
		requestAbort,
		failWithError,
		abortActiveSession,
		waitForActiveSessionAbort,
		resolveSignalAbortReason,
		resolveAbortReasonText,
		setActiveSession: session => {
			activeSession = session;
			publishAdvisorState(session);
			if (session && completionProbe && !completionProbeStarted) {
				completionProbeStarted = true;
				startCompletionProbe({
					session: () => activeSession,
					signal: AbortSignal.any([listenerSignal, abortSignal]),
					onEstimate: (estimate, cost) => {
						if (resolved) return;
						// A probe in flight when the yield landed must not pull the bar back from 99%
						// or relabel the finished run with a stale step.
						if (!yieldCalled) {
							progress.completionPercent = estimate.percent;
							if (estimate.stage !== undefined) progress.stage = estimate.stage;
						}
						if (estimate.watch !== undefined) progress.watch = estimate.watch;
						progress.cost += cost;
						scheduleProgress(true);
					},
				});
			}
		},
		takeActiveSession: () => {
			const session = activeSession;
			activeSession = null;
			return session;
		},
		attach,
		captureSalvage,
		lastAssistantSalvageText: () => lastAssistantSalvageText,
		lastReportTurnText: () => lastReportTurnText,
		sawAssistantMessage: () => sawAssistantMessage,
		rawOutput: () => (finalOutputChunks.length > 0 ? finalOutputChunks.join("") : outputChunks.join("")),
		scheduleProgress,
		finish: () => {
			resolved = true;
			listenerController.abort();
			if (runtimeTimeoutId !== undefined) {
				clearTimeout(runtimeTimeoutId);
				runtimeTimeoutId = undefined;
			}
			if (progressTimeoutId) {
				clearTimeout(progressTimeoutId);
				progressTimeoutId = null;
			}
		},
	};
}

interface DriveOutcome {
	exitCode: number;
	error?: string;
	aborted: boolean;
	abortReasonText?: string;
}

/**
 * Whether a settled drive handed over its final result — an accepted `yield`,
 * or for a message-result run a clean finish on a non-empty report turn — so
 * the caller can mark the registry ref accepted.
 */
function resultDelivered(outcome: DriveOutcome, monitor: SubagentRunMonitor, structured: boolean): boolean {
	if (structured) return monitor.yieldCalled();
	return outcome.exitCode === 0 && !outcome.aborted && monitor.lastReportTurnText() !== undefined;
}

/** Every `yield` the run recorded, in call order. */
function recordedYields(progress: AgentProgress): YieldItem[] {
	return (progress.extractedToolData?.yield ?? []) as YieldItem[];
}

/**
 * What the child delivered for a step: its yields from `firstYield` on, folded
 * like a run's result, or without `yield` its final message. Undefined when it
 * delivered no data.
 */
function stepReport(monitor: SubagentRunMonitor, structured: boolean, firstYield: number): string | undefined {
	if (!structured) return monitor.lastReportTurnText();
	const assembled = assembleYieldResult(recordedYields(monitor.progress).slice(firstYield));
	if (!assembled || assembled.missingData) return undefined;
	return typeof assembled.data === "string" ? assembled.data : JSON.stringify(assembled.data, null, 2);
}

const MAX_YIELD_RETRIES = 3;
const MAX_PROMPT_DISPATCH_ATTEMPTS = 4;
const PROMPT_DISPATCH_IDLE_TIMEOUT_MS = 5_000;

class PromptDispatchError extends Error {}

/** Failures no retry, reminder or notice turn can recover: they end the run. */
function endsRun(err: unknown): boolean {
	return err instanceof PromptDispatchError || err instanceof CostCapError;
}

/**
 * Drive one assignment through a live session: send the prompt (with `restore`,
 * go on with the turn the previous process left unfinished instead:
 * {@link AgentSession.restoreInterruptedTurn}), wait for idle,
 * remind the agent to `yield` (up to {@link MAX_YIELD_RETRIES} times), then
 * classify the terminal assistant state. A soft-budget stop short-circuits the
 * reminder ladder into a single forced final yield so partial findings still
 * come back as a real report. Without a `yield` tool (`structured: false`) an
 * idle turn already ended on the final message, so only a budget stop prompts
 * again: one tool-less wrap-up turn.
 */
async function driveSessionToResult(
	session: AgentSession,
	monitor: SubagentRunMonitor,
	task: string,
	options: {
		/** Open-endedness description forwarded to the session's `auto` thinking classifier. */
		solutionSpace?: string;
		/** `false` = no `yield` tool; the final assistant message is the result. Default `true`. */
		structured?: boolean;
		/**
		 * Invoked when the initial prompt loses a prompt race (AgentBusyError) before
		 * retrying. Lets the caller restore a safe contract and detach its monitor
		 * while backing off. Absent, the busy error keeps the old path.
		 */
		onPromptBusy?: () => Promise<void>;
		/** Go on with the interrupted turn instead of sending `task`, which only labels the run. */
		restore?: boolean;
		/** With `restore`: this agent's children that go on as background jobs, by spawning call. */
		continuing?: ContinuingSubagents;
		/**
		 * Step prompts of a stepped spawn (see `./steps`): the first `sent` went
		 * out already (`task`; with `restore`, the interrupted turn is the last of
		 * them); each later one is sent once the previous one was delivered.
		 */
		steps?: StepProgress;
		/** Where what each prompt before the last delivered goes; unset, the reports go nowhere. */
		stepReports?: StepReportRoute;
	} = {},
): Promise<DriveOutcome> {
	const { solutionSpace, onPromptBusy, restore, continuing, steps, stepReports } = options;
	const structured = options.structured !== false;
	const abortSignal = monitor.abortSignal;
	let exitCode = 0;
	let error: string | undefined;
	let aborted = false;
	let abortReasonText: string | undefined;
	// Cost-cap refusals are terminal: no retry or reminder can be sent until the cap is raised.
	const refusalBefore = session.costCapRefusal;
	const costCapRefusal = (): CostCapRefusal | undefined => {
		const refusal = session.costCapRefusal;
		return refusal !== refusalBefore ? refusal : undefined;
	};
	const checkAbort = () => {
		if (abortSignal.aborted) {
			aborted = monitor.isAbortedRun();
			if (aborted) {
				abortReasonText ??= monitor.resolveAbortReasonText();
			}
			exitCode = 1;
			throw new ToolAbortError();
		}
	};
	const awaitAbortable = <T>(promise: Promise<T>): Promise<T> => raceAbort(promise, abortSignal, checkAbort);
	/**
	 * Send a headless prompt, retrying pre-provider drops (`PromptDroppedError`).
	 * Local slash commands are disabled so an assignment always reaches the
	 * model. `forceFinalYield` arms the monitor's forced-final latch only while
	 * an attempt dispatches, so another turn's incremental `yield` during drop
	 * recovery stays incremental.
	 */
	const dispatchPrompt = async (
		text: string,
		promptOptions: PromptOptions,
		label: string,
		{ forceFinalYield = false }: { forceFinalYield?: boolean } = {},
	): Promise<void> => {
		for (let attempt = 1; attempt <= MAX_PROMPT_DISPATCH_ATTEMPTS; attempt++) {
			if (forceFinalYield) monitor.markFinalYieldForced(true);
			try {
				await awaitAbortable(session.prompt(text, { ...promptOptions, runCommands: false, throwOnDrop: true }));
				return;
			} catch (err) {
				if (!(err instanceof PromptDroppedError)) throw err;
			}
			const refusal = costCapRefusal();
			if (refusal) throw new CostCapError(refusal);
			if (forceFinalYield) monitor.markFinalYieldForced(false);
			if (attempt === MAX_PROMPT_DISPATCH_ATTEMPTS) {
				throw new PromptDispatchError(`${label} dropped before provider dispatch after ${attempt} attempts`);
			}
			const deadline = AbortSignal.timeout(PROMPT_DISPATCH_IDLE_TIMEOUT_MS);
			try {
				await untilAborted(AbortSignal.any([abortSignal, deadline]), () => session.waitForIdle());
			} catch (err) {
				checkAbort();
				if (deadline.aborted) {
					throw new PromptDispatchError(`${label} dropped before provider dispatch; session did not become idle`);
				}
				throw err;
			}
			await untilAborted(abortSignal, () => Bun.sleep(250 * 2 ** (attempt - 1)));
		}
	};

	/**
	 * Send one turn's prompt and wait for idle. A budget stop or a yield
	 * turn-stop (terminal yield parked behind the async quiescence barrier or
	 * the next step) cancels the free-running turn by aborting the session,
	 * which can surface here as a rejected prompt. Swallow it and drive the
	 * barrier/forced final yield/next step below; real caller/timeout aborts
	 * (monitor signal) and genuine failures propagate.
	 */
	const runTurn = async (send: () => Promise<void>): Promise<void> => {
		try {
			await send();
			await awaitAbortable(session.waitForIdle());
		} catch (err) {
			const recoverableStop = monitor.budgetStopRequested() || monitor.yieldTurnStopRequested();
			if (!recoverableStop || abortSignal.aborted || endsRun(err)) throw err;
		}
	};

	// Yields before this index belong to earlier steps (or an earlier turn).
	let stepYieldStart = recordedYields(monitor.progress).length;
	try {
		if (steps && !restore) recordStepsSent(session.sessionManager, steps.sent, steps.prompts);
		monitor.holdForSteps(steps !== undefined && steps.sent < steps.prompts.length);
		await runTurn(async () => {
			// An IRC wake may own the session when this turn dispatches. Its prompt
			// wins the race and this prompt throws AgentBusyError; back off through
			// the caller hook and retry. Bounded so a wedged worker still resolves
			// instead of hanging the batch.
			let promptAttempts = 0;
			for (;;) {
				try {
					if (restore) await awaitAbortable(session.restoreInterruptedTurn(continuing));
					else await dispatchPrompt(task, { attribution: "agent", solutionSpace }, "initial prompt");
					return;
				} catch (error) {
					promptAttempts++;
					if (!(error instanceof AgentBusyError) || promptAttempts >= 3 || !onPromptBusy) throw error;
					await onPromptBusy();
				}
			}
		});

		// The forced final turn must answer through `yield`, or with no tools at all.
		const reminderToolChoice = structured ? buildNamedToolChoice("yield", session.model) : "none";

		const runYieldLadder = async (): Promise<void> => {
			let retryCount = 0;
			let retriesForced = false;
			while (!monitor.yieldCalled() && retryCount < MAX_YIELD_RETRIES && !abortSignal.aborted) {
				// A budget stop collapses the reminder ladder to a single forced
				// final yield: wait for the stop's session abort to settle, then
				// prompt once with the wrap-up reminder + named tool choice.
				const budgetStop = monitor.budgetStopRequested();
				if (!structured && !budgetStop) break;
				if (budgetStop) {
					retryCount = MAX_YIELD_RETRIES - 1;
					await monitor.waitForBudgetStop();
					if (monitor.yieldCalled() || abortSignal.aborted) break;
				}
				// Skip reminders when the model returned a terminal error (e.g.
				// rate-limit cap hit, auth failure). Re-prompting would just
				// hit the same wall, multiplying the failure noise without
				// any chance of producing a yield.
				const lastBeforeReminder = session.getLastAssistantMessage();
				if (lastBeforeReminder?.stopReason === "error") break;
				// A run still open once its loop stopped is a scheduling pause:
				// something can wake it. The outer barrier waits for the run to
				// end before a reminder counts against it.
				if (!budgetStop && session.isRunActive) break;
				try {
					retryCount++;
					const reminder = prompt.render(submitReminderTemplate, {
						retryCount,
						maxRetries: MAX_YIELD_RETRIES,
						budgetStop,
						structured,
					});

					const isFinalRetry = retryCount >= MAX_YIELD_RETRIES;
					// Last chance: the next accepted yield ends the run, incremental
					// or not, so the pinned model cannot answer the pin forever.
					// Armed for this prompt's turn only — the quiescence barrier's
					// later notice turn may legitimately submit more sections.
					retriesForced = isFinalRetry;
					await dispatchPrompt(
						reminder,
						{
							attribution: "agent",
							synthetic: true,
							...(isFinalRetry && reminderToolChoice ? { toolChoice: reminderToolChoice } : {}),
						},
						"yield reminder",
						{ forceFinalYield: isFinalRetry },
					);
					await awaitAbortable(session.waitForIdle());
				} catch (err) {
					if (endsRun(err)) throw err;
					if (abortSignal.aborted || err instanceof ToolAbortError) {
						// Benign control-flow exit — user cancel (^C) or compaction aborting
						// pending operations both surface here as ToolAbortError. The outer
						// catch and finally already mark the run aborted; logging at ERROR
						// would spam operator dashboards with non-failures.
						logger.debug("Subagent prompt aborted");
					} else {
						logger.error("Subagent prompt failed", {
							error: err instanceof Error ? err.message : String(err),
						});
					}
				} finally {
					if (retriesForced) {
						retriesForced = false;
						monitor.markFinalYieldForced(false);
					}
				}
			}
		};

		// Yield ladder + quiescence barrier (structured concurrency), one
		// loop: a turn without a yield first waits for its run to end, then
		// spends reminders only after there is nothing left to wait for.
		// A yield also waits for the run to end; each delivered result
		// supersedes the previous yield and demands a fresh one.
		//
		// A final yield while something can still wake the run (an owned
		// background job, a live child agent, a queued peer message) is a
		// scheduling pause, not run completion — the monitor parks such a
		// yield with a recoverable turn-stop instead of terminating the run.
		// The session delivers job results into the run as async-result
		// follow-up turns and ends the run once nothing can wake it anymore;
		// each delivered result supersedes the yield it postdates, so the
		// reminder ladder re-runs to demand a fresh yield that accounts for it.
		// Only a yield whose run is over is terminal — the isolation runner
		// captures and destroys the worktree right after this run resolves, so
		// no owner job that could still re-wake the session may outlive it.
		// Suppressed (acknowledged / wait-watched) jobs never re-wake the run
		// and are reaped at teardown.
		//
		// Before blocking on running jobs after a yield, tell the model ONCE
		// what it is waiting on so it can stand by or cancel the job. A turn
		// without a yield waits for its run to end without an extra notice.
		// Runs that exhaust the ladder once their run ended, or hit a terminal
		// model error, skip the barrier; teardown reaps their jobs. Each step
		// settles the same way before the next one is sent.
		const settle = async (): Promise<void> => {
			let asyncPendingNoticeSent = false;
			while (!abortSignal.aborted) {
				if (!monitor.yieldCalled()) {
					await runYieldLadder();
					if (
						!monitor.yieldCalled() &&
						(monitor.budgetStopRequested() ||
							session.getLastAssistantMessage()?.stopReason === "error" ||
							!session.isRunActive)
					)
						break;
				}
				// Let the parked yield's turn-stop session abort settle before
				// prompting again (mirrors waitForBudgetStop).
				await awaitAbortable(monitor.waitForYieldTurnStop());
				if (!session.isRunActive) {
					if (monitor.yieldCalled()) break;
					continue;
				}
				if (!monitor.yieldCalled()) {
					await awaitAbortable(session.waitForRunEnd());
					continue;
				}
				if (!asyncPendingNoticeSent) {
					asyncPendingNoticeSent = true;
					const running = session.getAsyncJobSnapshot()?.running ?? [];
					if (running.length > 0) {
						const jobs = running.map(job => `${job.id}${job.label ? ` (${job.label})` : ""}`).join(", ");
						const notice = prompt.render(subagentAsyncPendingTemplate, {
							count: running.length,
							multiple: running.length > 1,
							jobs,
							workPool: session.getWorkPoolYieldItems().length > 0,
						});
						try {
							await dispatchPrompt(notice, { attribution: "agent", synthetic: true }, "async-pending notice");
							await awaitAbortable(session.waitForIdle());
						} catch (err) {
							if (abortSignal.aborted || err instanceof ToolAbortError || endsRun(err)) throw err;
							// Other notice-turn failures leave the pending jobs to settle passively.
							logger.warn("Subagent async-pending notice failed", {
								error: err instanceof Error ? err.message : String(err),
							});
						}
						// Re-evaluate: the notice turn may have cancelled, watched, or
						// absorbed the jobs — or already re-yielded.
						continue;
					}
				}
				await awaitAbortable(session.waitForRunEnd());
				// Results delivered before the run ended invalidated the
				// recorded yield: the next iteration's ladder demands a fresh one.
			}
		};
		await settle();

		// Send each remaining step once the previous one was delivered: an
		// accepted yield, or without `yield` a clean final message. A step that
		// failed, was cut short by a budget stop, or ended the run (a failed
		// yield terminates it) ends the chain with its result as the run's.
		for (let next = steps?.sent ?? 0; steps && next < steps.prompts.length; next++) {
			const delivered = structured
				? monitor.yieldCalled()
				: session.getLastAssistantMessage()?.stopReason === "stop";
			if (!delivered || abortSignal.aborted || monitor.budgetStopRequested()) break;
			if (stepReports) {
				const report = stepReport(monitor, structured, stepYieldStart);
				if (report?.trim()) await awaitAbortable(sendStepReport(stepReports, report));
			}
			stepYieldStart = recordedYields(monitor.progress).length;
			monitor.holdForSteps(next + 1 < steps.prompts.length);
			monitor.beginStep();
			resetYieldTurnState(session.getToolByName("yield"));
			recordStepsSent(session.sessionManager, next + 1);
			const stepPrompt = steps.prompts[next];
			await runTurn(() =>
				dispatchPrompt(stepPrompt, { attribution: "agent", solutionSpace }, `step prompt ${next + 1}`),
			);
			await settle();
		}

		if (!monitor.yieldCalled()) {
			await awaitAbortable(session.waitForIdle());
		}

		const lastAssistant = session.getLastAssistantMessage();
		if (lastAssistant) {
			if (lastAssistant.stopReason === "aborted") {
				if (!monitor.yieldCalled() || monitor.runtimeLimitExceeded()) {
					aborted = monitor.isAbortedRun();
					if (aborted) {
						// A real caller signal or the wall-clock timer carries a precise
						// reason (signal.reason / "runtime limit exceeded"). An internal
						// turn abort does NOT — prefer the assistant message's own
						// errorMessage ("Request was aborted" or a specific stream error)
						// over the misleading "Cancelled by caller".
						abortReasonText ??= monitor.hasExplicitAbortReason()
							? monitor.resolveAbortReasonText()
							: lastAssistant.errorMessage?.trim() || monitor.resolveAbortReasonText();
					}
					exitCode = 1;
				}
			} else if (lastAssistant.stopReason === "error") {
				exitCode = 1;
				error ??= attributeSubagentError(lastAssistant.errorMessage, lastAssistant);
			}
		}

		// A budget-stopped run that still produced no result (no yield, or no
		// clean final message) is a budget abort: surface the precise reason
		// instead of a generic missing-result failure.
		const delivered = structured ? monitor.yieldCalled() : lastAssistant?.stopReason === "stop";
		if (!delivered && monitor.budgetStopRequested() && !aborted) {
			aborted = true;
			abortReasonText ??= monitor.resolveAbortReasonText();
			exitCode = 1;
		}

		// The cap refused a request mid-run (the loop stops before the model call
		// without throwing): its message is why the run produced no result.
		const refusal = costCapRefusal();
		if (!delivered && refusal && !aborted) {
			exitCode = 1;
			error ??= refusal.message;
		}

		// A recorded yield that async-result deliveries superseded and the
		// model never refreshed is stale: fail the run instead of letting the
		// parent act on a payload that predates the background job outcomes
		// the model was shown. The stale payload still ships through
		// finalizeSubprocessOutput's failed-after-yield path (exit 1 + stderr,
		// output preserved as salvage).
		if (monitor.yieldInvalidatedByAsync() && !abortSignal.aborted) {
			exitCode = 1;
			error ??=
				"Background job results arrived after the subagent's last yield; it did not submit a refreshed yield covering them.";
		}
	} catch (err) {
		if (abortSignal.aborted && monitor.yieldCalled() && !monitor.runtimeLimitExceeded()) {
			exitCode = 0;
		} else {
			exitCode = 1;
			if (!abortSignal.aborted) {
				// A cost-cap refusal is a reason for the parent, not a crash to diagnose.
				error =
					err instanceof CostCapError
						? err.message
						: err instanceof Error
							? err.stack || err.message
							: String(err);
			}
		}
	} finally {
		error ??= monitor.terminalError();
		if (abortSignal.aborted && (!monitor.yieldCalled() || monitor.runtimeLimitExceeded())) {
			aborted = monitor.isAbortedRun();
			if (aborted) {
				abortReasonText ??= monitor.resolveAbortReasonText();
			}
			if (exitCode === 0) exitCode = 1;
		}
	}

	return { exitCode, error, aborted, abortReasonText };
}

interface FinalizeRunArgs {
	monitor: SubagentRunMonitor;
	/**
	 * The run's outcome. `refused`: the launch was refused the id because another agent or launch holds it, so it
	 * never held the id and changes nothing keyed by it.
	 */
	done: {
		exitCode: number;
		error?: string;
		aborted?: boolean;
		abortReason?: string;
		durationMs: number;
		refused?: boolean;
	};
	index: number;
	id: string;
	agent: AgentDefinition;
	task: string;
	assignment?: string;
	modelOverride?: string | string[];
	/** Explicit pre-expansion model role alias selected for this run. */
	modelRole?: string;
	/** Absent = no `yield` tool: the run's last report turn is the result verbatim (see {@link usesYield}). */
	outputSchema?: unknown;
	outputSchemaMode?: StructuredSubagentSchemaMode;
	outputSchemaSource?: StructuredSubagentSchemaSource;
	signal?: AbortSignal;
	artifactsDir?: string;
	eventBus?: EventBus;
	subagentEventBus?: EventBus;
	parentToolCallId?: string;
	detached?: boolean;
	/**
	 * This finalize is a revival/wake or explicit follow-up turn, not the initial
	 * run. Structured turns only republish a real `yield`; message-result turns
	 * republish successful, non-empty reports only when the parent or the user
	 * requested the turn. These follow-up message results exclude peer replies
	 * and cancelled turns; the initial run is unaffected.
	 */
	followUpTurn?: boolean;
	publishMessageResult?: boolean;
	sessionFile?: string;
	startTime: number;
}

/**
 * Turn a settled run into a {@link SingleResult}: resolve the yield payload via
 * {@link finalizeSubprocessOutput}, salvage cancelled-run output, write the
 * `<id>.md` output artifact, flush final progress, and emit the lifecycle end
 * event.
 */
async function finalizeRunResult(args: FinalizeRunArgs): Promise<SingleResult> {
	const { monitor, done, index, id, agent, task, assignment, signal, modelOverride, modelRole } = args;
	const progress = monitor.progress;
	let exitCode = done.exitCode;
	let stderr = done.error ?? "";

	// A structured run finalizes from its yield (falling back to the run's
	// output); a message-result run is exactly its final report turn, never
	// the narration of earlier turns.
	const structured = usesYield(args.outputSchema);
	let rawOutput = structured ? monitor.rawOutput() : (monitor.lastReportTurnText() ?? "");
	const yieldItems = recordedYields(progress);
	// Breadcrumb the synchronous yield-payload shaping (O(rawOutput)) so a block
	// here is attributed to this subagent rather than logged as "unknown".
	pushLoopPhase(`subagent:${id}`);
	let finalized: FinalizeSubprocessOutputResult;
	try {
		finalized = finalizeSubprocessOutput({
			rawOutput,
			exitCode,
			stderr,
			doneAborted: Boolean(done.aborted),
			signalAborted: Boolean(signal?.aborted),
			yieldItems,
			outputSchema: args.outputSchema,
			outputSchemaMode: args.outputSchemaMode,
			outputSchemaSource: args.outputSchemaSource,
		});
	} finally {
		popLoopPhase();
	}
	rawOutput = finalized.rawOutput;
	exitCode = finalized.exitCode;
	stderr = finalized.stderr;
	// Salvage for cancelled/aborted children that produced no completed output:
	// surface the last assistant text + stats instead of "(no output)" so the
	// parent doesn't redo work the child already finished.
	const salvageText = monitor.lastAssistantSalvageText();
	if (
		(done.aborted || signal?.aborted || monitor.runtimeLimitExceeded()) &&
		!rawOutput.trim() &&
		salvageText !== undefined
	) {
		rawOutput = `[cancelled after ${progress.requests} req, ${progress.tokens} tok — last activity: "${formatSalvageSnippet(salvageText)}"]`;
	}
	const lastYield = yieldItems.at(-1);
	const yieldAbortReason = lastYield?.status === "aborted" ? lastYield.error || "Subagent aborted task" : undefined;
	const { abortedViaYield, hasYield } = finalized;
	const { content: truncatedOutput, truncated } = truncateTail(rawOutput, {
		maxBytes: MAX_OUTPUT_BYTES,
		maxLines: MAX_OUTPUT_LINES,
	});

	// Write output artifact (input and jsonl already written in real-time).
	// Compute output metadata for agent:// URL integration.
	//
	// Structured follow-ups need a real yield so conversational wakes cannot
	// replace the accepted artifact with a missing-yield warning (issue #9518).
	// Message-result agents publish successful reports the parent or the user
	// asked for, not conversational replies to peers or cancelled follow-ups.
	let outputMeta: { lineCount: number; charCount: number } | undefined;
	let outputPath: string | undefined;
	const hasMessageResult =
		args.publishMessageResult &&
		!structured &&
		exitCode === 0 &&
		!done.aborted &&
		!signal?.aborted &&
		!monitor.runtimeLimitExceeded() &&
		rawOutput.trim().length > 0;
	// A launch that never held its id writes no `<id>.md` or `<id>.json`: they are the owner's.
	if (args.artifactsDir && !done.refused && (!args.followUpTurn || hasYield || hasMessageResult)) {
		const candidatePath = path.join(args.artifactsDir, `${id}.md`);
		try {
			await writeArtifact(candidatePath, rawOutput);
			outputPath = candidatePath;
			outputMeta = {
				lineCount: rawOutput.split("\n").length,
				charCount: rawOutput.length,
			};
		} catch (error) {
			logger.warn("Failed to persist subagent output artifact", {
				agentId: id,
				path: candidatePath,
				error: error instanceof Error ? error.message : String(error),
			});
		}
		const structured = finalized.structuredOutput;
		const sidecarPath = path.join(args.artifactsDir, `${id}.json`);
		if (outputPath && structured && Object.hasOwn(structured, "data")) {
			try {
				const serialized = JSON.stringify(structured.data, null, 2);
				// `structured.data === undefined` (an own "data" key holding
				// `undefined`) makes JSON.stringify return `undefined` too —
				// neither a write nor a removal, which would leave a stale
				// sidecar from an earlier turn answering agent://<id>/<field>
				// with superseded data (PR #10625 review).
				if (serialized !== undefined) await writeArtifact(sidecarPath, `${serialized}\n`);
				else await fs.rm(sidecarPath, { force: true });
			} catch (error) {
				logger.warn("Failed to persist subagent structured output sidecar", {
					agentId: id,
					path: sidecarPath,
					error: error instanceof Error ? error.message : String(error),
				});
				// A stale sidecar from an earlier turn must not outlive this
				// turn's <id>.md just because the replacement write failed —
				// agent://<id>/<field> would keep answering with superseded data.
				try {
					await fs.rm(sidecarPath, { force: true });
				} catch (rmError) {
					logger.warn("Failed to drop stale subagent structured output sidecar", {
						agentId: id,
						path: sidecarPath,
						error: rmError instanceof Error ? rmError.message : String(rmError),
					});
				}
			}
		} else if (outputPath) {
			// This turn republished <id>.md; a stale sidecar from an earlier
			// turn would keep answering agent://<id>/<field> with the
			// superseded payload, so it must not outlive its <id>.md.
			try {
				await fs.rm(sidecarPath, { force: true });
			} catch (error) {
				logger.warn("Failed to drop stale subagent structured output sidecar", {
					agentId: id,
					path: sidecarPath,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}

	// Update final progress. A wall-clock timeout always wins: if the runtime
	// limit fired we report aborted/failed regardless of whether a yield landed
	// while we were tearing the session down. The yield data is still surfaced
	// to the caller via `progress.extractedToolData`, but the exit status must
	// reflect the timeout so on-call doesn't mistake a stuck run for success.
	const runtimeLimitExceeded = monitor.runtimeLimitExceeded();
	if (runtimeLimitExceeded && exitCode === 0) {
		exitCode = 1;
	}
	const wasAborted =
		runtimeLimitExceeded || Boolean(done.aborted) || abortedViaYield || (!hasYield && Boolean(signal?.aborted));
	const finalAbortReason = wasAborted
		? runtimeLimitExceeded
			? monitor.resolveAbortReasonText()
			: done.aborted
				? (done.abortReason ?? monitor.resolveAbortReasonText())
				: abortedViaYield
					? yieldAbortReason
					: signal?.aborted
						? monitor.resolveSignalAbortReason()
						: monitor.resolveAbortReasonText()
		: undefined;
	progress.status = wasAborted ? "aborted" : exitCode === 0 ? "completed" : "failed";
	// A launch that never held its id sends no frame under it: the observers' row for the id is
	// the owner's. The refused call's caller gets the refusal through the result.
	if (!done.refused) {
		monitor.scheduleProgress(true);

		// Emit lifecycle end event after finalization so yield status is reflected
		const settledPayload = {
			id,
			agent: agent.name,
			parentToolCallId: args.parentToolCallId,
			detached: args.detached,
			agentSource: agent.source,
			description: progress.description,
			status: progress.status as SubagentRunEnd,
			sessionFile: args.sessionFile,
			index,
		};
		emitSubagentFrame(args.eventBus, args.subagentEventBus, TASK_SUBAGENT_LIFECYCLE_CHANNEL, settledPayload);
	}

	return {
		index,
		id,
		agent: agent.name,
		agentSource: agent.source,
		task,
		assignment,
		description: progress.description,
		lastIntent: progress.lastIntent,
		exitCode,
		output: truncatedOutput,
		stderr,
		truncated: Boolean(truncated),
		...(finalized.structuredOutput ? { structuredOutput: finalized.structuredOutput } : {}),
		durationMs: Date.now() - args.startTime,
		tokens: progress.tokens,
		requests: progress.requests,
		contextTokens: progress.contextTokens,
		contextWindow: progress.contextWindow,
		modelOverride,
		modelRole,
		resolvedModel: progress.resolvedModel,
		resolvedModelIdentity: progress.resolvedModelIdentity,
		resolvedThinkingLevel: progress.resolvedThinkingLevel,
		resolvedModelIsFallback: progress.resolvedModelIsFallback,
		resolvedModelRoute: progress.resolvedModelRoute,
		advisor: progress.advisor,
		error: exitCode !== 0 && stderr ? stderr : undefined,
		aborted: wasAborted,
		abortReason: finalAbortReason,
		usage: monitor.hasUsage() ? monitor.accumulatedUsage : undefined,
		outputPath,
		extractedToolData: progress.extractedToolData,
		retryFailure: progress.retryFailure,
		outputMeta,
	};
}

/** One report of the async job a kept-alive agent's later turn runs as; see {@link ExecutorOptions.onWakeJob}. */
export interface WakeJobUpdate {
	/** The turn's job, e.g. `<agentId>-2`. */
	jobId: string;
	state: "running" | "completed" | "failed";
	/** Progress line while running; the delivered result or failure once settled. */
	text: string;
	progress: AgentProgress;
}

/** Inputs for {@link attachIrcWakeTurnMonitor}. */
export interface IrcWakeTurnMonitorOptions {
	/** Registry id of the kept-alive subagent whose undriven turns are monitored. */
	id: string;
	index?: number;
	agent: AgentDefinition;
	description?: string;
	modelOverride?: string | string[];
	/** Explicit pre-expansion model role alias selected for this run. */
	modelRole?: string;
	eventBus?: EventBus;
	subagentEventBus?: EventBus;
	parentToolCallId?: string;
	/** Fallback session file when the registry ref carries none. */
	sessionFile?: string;
	maxRuntimeMs?: number;
	/**
	 * Whether a turn the owner's own message woke asks for completion estimates
	 * (see {@link isCompletionProbeEnabled}); a peer-woken turn never does.
	 */
	completionProbe?: boolean;
	softRequestBudget?: number;
	softRequestBudgetNotice?: boolean;
	/** Absent = the session has no `yield` tool; see {@link usesYield}. */
	outputSchema?: unknown;
	outputSchemaMode?: StructuredSubagentSchemaMode;
	outputSchemaSource?: StructuredSubagentSchemaSource;
	artifactsDir?: string;
	/** See {@link ExecutorOptions.onWakeJob}. */
	onWakeJob?: (update: WakeJobUpdate) => void;
}

/** Sender + message id of one `irc:incoming` record that woke a turn. */
interface WakeSource {
	from: string;
	messageId?: string;
}

function wakeSources(records: AgentMessage[], selfId: string): WakeSource[] {
	const sources: WakeSource[] = [];
	for (const record of records) {
		if (record.role !== "custom") continue;
		const details = record.details && typeof record.details === "object" ? record.details : undefined;
		const from = details ? Reflect.get(details, "from") : undefined;
		if (typeof from !== "string" || from === selfId || sources.some(source => source.from === from)) continue;
		// Automated wake-turn relays are answers, not wake sources: relaying one
		// back would ping-pong two idle peers forever. A broadcast leg is not one
		// either: it asks no one in particular, so relaying every woken peer's
		// turn back would flood the broadcaster with "not for me" replies.
		// A progress note promises a later answer and asks nothing back.
		if (
			details &&
			(Reflect.get(details, "wakeRelay") === true ||
				Reflect.get(details, "broadcast") === true ||
				Reflect.get(details, "progress") === true)
		)
			continue;
		const messageId = details ? Reflect.get(details, "id") : undefined;
		sources.push({ from, messageId: typeof messageId === "string" ? messageId : undefined });
	}
	return sources;
}

/**
 * Hand a woken subagent's turn output to whoever woke it, when the subagent
 * did not answer them itself. A re-`yield` delivers the `<task-result>`
 * envelope (the artifact was just rewritten, so it carries the `agent://`
 * pointer); a plain turn delivers its final assistant text. Without this, a
 * recipients without a dedicated messaging tool can still answer a sender;
 * otherwise their re-yield silently
 * updates the artifact nobody is told to re-read.
 */
async function relayWakeTurnOutput(args: {
	id: string;
	records: AgentMessage[];
	turnStartTime: number;
	yielded: boolean;
	result: SingleResult | undefined;
	turnText: string;
	/** Short, attributed peer-visible error text (no stack) when the turn died on an error. */
	error: string | undefined;
	/** Whether the turn was aborted (runtime limit, cancellation, hard abort). */
	aborted: boolean;
	/** Reason text for an aborted turn, from {@link SubagentRunMonitor.resolveAbortReasonText}. */
	abortReason: string | undefined;
	/** A {@link finalizeRunResult} throw, so the waiter is notified instead of stranded. */
	finalizeError: unknown;
	/** Waker already receiving this turn's outcome as an async job delivery. */
	jobOwnerId: string | undefined;
}): Promise<void> {
	const bus = IrcBus.global();
	const sources = wakeSources(args.records, args.id);
	if (sources.length === 0) return;
	const failed = wakeTurnFailed(args);
	for (const source of sources) {
		if (source.from === args.jobOwnerId) continue;
		const alreadyMessaged = bus.sentSince(args.id, source.from, args.turnStartTime);
		// A completed turn's answer would duplicate what the agent already sent
		// this waker, so dedup stays. A failed/cancelled turn is a distinct
		// lifecycle fact: `sentSince` cannot tell "already answered you" from
		// "pinged you 'on it'", and suppressing the failure notice on a mere ping
		// strands the waker exactly as before — one message later. So the failure
		// lane always notifies, flavoured to acknowledge the earlier message.
		if (alreadyMessaged && !failed) continue;
		const body = buildWakeRelayBody({ ...args, alreadyMessaged });
		if (!body) continue;
		const receipt = await bus.send({
			from: args.id,
			to: source.from,
			body,
			replyTo: source.messageId,
			wakeRelay: true,
		});
		if (receipt.outcome === "failed") {
			logger.warn("IRC wake-turn relay failed", { from: args.id, to: source.from, error: receipt.error });
		}
	}
}

/** Whether a wake turn died on an error, a cancellation, or a finalization throw instead of completing. */
function wakeTurnFailed(outcome: { error: string | undefined; aborted: boolean; finalizeError: unknown }): boolean {
	return outcome.error !== undefined || outcome.aborted || outcome.finalizeError !== undefined;
}

/**
 * Body for a wake-turn relay, distinguishing the terminal outcomes a waiter
 * would otherwise see as the same generic "stopped without replying" note:
 * a real answer (yield summary or turn text), a provider failure carrying the
 * attributed `[provider/model] <error>`, a cancellation with its reason, a
 * finalization throw, a completed turn whose only output was an IRC message
 * (`alreadyMessaged`, reached from the parent-owned wake job), or a turn that
 * ran and produced nothing. A turn that yielded an artifact before failing is
 * reported via that artifact's summary rather than contradicted with a "no
 * output" claim; on a failed turn, an `alreadyMessaged` waker is told the
 * earlier message was not the answer. Every
 * non-answer notice carries a `history://<id>` pointer so the peer can inspect
 * the transcript. Exported for a focused contract test of the yielded-failure
 * branch, which the observer seam cannot drive.
 */
export function buildWakeRelayBody(args: {
	id: string;
	yielded: boolean;
	result: SingleResult | undefined;
	turnText: string;
	error: string | undefined;
	aborted: boolean;
	abortReason: string | undefined;
	finalizeError: unknown;
	alreadyMessaged: boolean;
}): string {
	const transcript = `See history://${args.id} for details.`;
	// Computed once, above the completed/failed split: a turn that yielded an
	// artifact before failing must be reported, never contradicted.
	const summary =
		args.yielded && args.result?.outputPath
			? formatTaskResultSummary(args.result, { totalDurationMs: args.result.durationMs })
			: undefined;

	const headline = args.error
		? `Wake turn failed: ${args.error}.`
		: args.aborted
			? `Wake turn was cancelled${args.abortReason?.trim() ? `: ${args.abortReason.trim()}` : ""}.`
			: undefined;
	if (headline) {
		if (summary) {
			return `${headline} A result was recorded before the turn ended:\n\n${summary}\n\n${transcript}`;
		}
		const context = args.alreadyMessaged
			? "You received a message earlier in this turn, but that was not the answer and nothing further was sent."
			: "No answer was produced.";
		return `${headline} ${context} ${transcript}`;
	}

	// Peer relays filter already-messaged completed turns upstream; parent-owned
	// wake jobs still need an accurate completion when IRC was the only output.
	const answer = summary ?? args.turnText.trim();
	if (answer) return answer;
	if (args.finalizeError) {
		const message = args.finalizeError instanceof Error ? args.finalizeError.message : String(args.finalizeError);
		return `Wake turn failed to finalize: ${message}. No answer was produced. ${transcript}`;
	}
	if (args.alreadyMessaged) {
		return `Wake turn completed; ${args.id} sent a message during this turn. ${transcript}`;
	}
	return `Wake turn produced no output. ${transcript}`;
}

/** Extracts display text from an IRC/aside record's content, shared by the custom-role and
 *  user-role branches below (both fields share the same string | text-part-array shape). */
function extractIrcRecordText(content: string | ReadonlyArray<{ type: string; text?: string }>): string {
	if (typeof content === "string") return content;
	return content
		.filter(part => part.type === "text")
		.map(part => part.text ?? "")
		.join("\n");
}

/**
 * Await `promise`, but reject as soon as `signal` aborts with whatever `checkAbort` throws, so the
 * caller's abort bookkeeping runs and the run unwinds instead of waiting on a dead promise.
 */
async function raceAbort<T>(promise: Promise<T>, signal: AbortSignal, checkAbort: () => void): Promise<T> {
	checkAbort();
	const { promise: abortPromise, reject } = Promise.withResolvers<never>();
	const onAbort = () => {
		try {
			checkAbort();
		} catch (err) {
			reject(err);
		}
	};
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		return await Promise.race([promise, abortPromise]);
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

/** Publish a subagent's `started` lifecycle frame on both buses; returns it so a later turn can republish it. */
function emitSubagentStarted(
	options: {
		eventBus?: EventBus;
		subagentEventBus?: EventBus;
		parentToolCallId?: string;
		description?: string;
	},
	agent: Pick<AgentDefinition, "name" | "source">,
	start: { id: string; detached?: boolean; sessionFile?: string; index: number },
): SubagentLifecyclePayload {
	const payload: SubagentLifecyclePayload = {
		id: start.id,
		agent: agent.name,
		parentToolCallId: options.parentToolCallId,
		detached: start.detached,
		agentSource: agent.source,
		description: options.description,
		status: "started",
		sessionFile: start.sessionFile,
		index: start.index,
	};
	emitSubagentFrame(options.eventBus, options.subagentEventBus, TASK_SUBAGENT_LIFECYCLE_CHANNEL, payload);
	return payload;
}

/** Options for {@link observeSubagentRun}. */
export interface ObserveSubagentRunOptions {
	/** Registry id of the observed agent. */
	id: string;
	/** The name and source its frames carry. */
	agent: Pick<AgentDefinition, "name" | "source">;
	/** What it was asked to do: its frames' task and assignment. */
	assignment: string;
	eventBus?: EventBus;
	subagentEventBus?: EventBus;
	sessionFile?: string;
}

/** A run {@link observeSubagentRun} reports until {@link ObservedSubagentRun.end}. */
export interface ObservedSubagentRun {
	/** Publish the run's final progress and settled lifecycle frame, then stop reporting it. */
	end(status: SubagentRunEnd): void;
}

/**
 * Report an agent run the executor does not drive (a `/tan` fork's first run) as a spawned
 * subagent's is reported: a `started` lifecycle frame, then progress frames and the
 * registry's activity gist while it runs, so the tray, HUD and agent hub show what it does.
 * Observation only: no budget, deadline or probe steers the run, and nothing delivers its
 * result; the caller owns both.
 */
export function observeSubagentRun(session: AgentSession, options: ObserveSubagentRunOptions): ObservedSubagentRun {
	const { id, agent, assignment, sessionFile } = options;
	const monitor = createSubagentRunMonitor({
		index: 0,
		id,
		agent,
		task: assignment,
		assignment,
		eventBus: options.eventBus,
		subagentEventBus: options.subagentEventBus,
		detached: true,
		sessionFile,
		softRequestBudget: 0,
		softRequestBudgetNotice: false,
		maxRuntimeMs: 0,
		completionProbe: false,
	});
	emitSubagentStarted(options, agent, { id, detached: true, sessionFile, index: 0 });
	monitor.setActiveSession(session);
	const detach = monitor.attach(session);
	return {
		end: status => {
			detach();
			monitor.takeActiveSession();
			monitor.finish();
			monitor.progress.status = status;
			monitor.scheduleProgress(true);
			const settled: SubagentLifecyclePayload = {
				id,
				agent: agent.name,
				agentSource: agent.source,
				detached: true,
				status,
				sessionFile,
				index: 0,
			};
			emitSubagentFrame(options.eventBus, options.subagentEventBus, TASK_SUBAGENT_LIFECYCLE_CHANNEL, settled);
		},
	};
}

/**
 * Bracket a kept-alive subagent's undriven turns — autonomous IRC wakes,
 * focused-session prompts and bare queued/async continuations — with a task
 * run monitor so RPC/collab subscribers see lifecycle/progress frames and
 * accepted results rewrite the artifact. Shared by the live executor reviver
 * and the persisted cold-revive path; the observer finishes after the session
 * has flushed its post-prompt settle (see {@link AgentSession.setIrcWakeTurnObserver}).
 *
 * The turn's output reaches the parent as an async job when its message woke
 * the turn, its mid-turn request was consumed, the turn yielded, or a user
 * prompt completed a message result, and the other waking peers via
 * {@link relayWakeTurnOutput}; the relay is registered as a pending reply on
 * the session up front so a `send await:true` waiter holds its "stopped
 * without replying" verdict until the relay has been delivered.
 */
export function attachIrcWakeTurnMonitor(session: AgentSession, options: IrcWakeTurnMonitorOptions): void {
	const { id, agent } = options;
	const index = options.index ?? 0;
	const maxRuntimeMs = options.maxRuntimeMs ?? 0;
	const softRequestBudget = options.softRequestBudget ?? 0;
	const softRequestBudgetNotice = options.softRequestBudgetNotice ?? softRequestBudget > 0;
	session.setIrcWakeTurnObserver(records => {
		// Autonomous IRC wake turns reuse the session's YieldTool just like
		// runSubagentFollowUpTurn; clear the prior run's incremental-section flag
		// and retry counters so this wake turn's guards see only its own state.
		resetYieldTurnState(session.getToolByName("yield"));
		const ircTask =
			records
				.map(record => {
					if (record.role === "custom") {
						const body =
							record.details && typeof record.details === "object"
								? Reflect.get(record.details, "message")
								: undefined;
						if (typeof body === "string") return body;
						return extractIrcRecordText(record.content);
					}
					// User prompts: typed text, or the synthetic `.`/`c` continue directive.
					if (record.role === "user" || record.role === "developer") return extractIrcRecordText(record.content);
					return "";
				})
				.filter(Boolean)
				.join("\n\n") || "IRC follow-up";
		const turnStartTime = Date.now();
		const relay = Promise.withResolvers<void>();
		session.trackIrcReply(relay.promise);
		const sessionFile = AgentRegistry.global().get(id)?.sessionFile ?? options.sessionFile ?? undefined;
		// The parent receives this turn's outcome through an owner-routed job:
		// ordinary async-result delivery, and what its `wait` blocks on. A
		// parent wake owns the whole turn; a mid-turn parent request owns it only
		// after its steer is consumed. Otherwise only an accepted yield registers
		// a job, before the ref goes idle.
		const ownerId = AgentRegistry.global().get(id)?.parentId;
		const ownerWoken = wakeSources(records, id).some(source => source.from === ownerId);
		// Cancelling the job cancels the turn it stands for.
		const jobCancel = new AbortController();
		// The turn's finished tool calls, which the job's widget reads like a first run's.
		const tools = new TextTap(TOOLS_SOURCE_ID, TOOLS_SOURCE_LABEL);
		let reportJobProgress: ((progress: AgentProgress) => void) | undefined;
		let wakeJob: { ownerId: string; outcome: PromiseWithResolvers<AsyncJobRunResult> } | undefined;
		const registerWakeJob = (): void => {
			if (wakeJob) return;
			const manager = session.asyncJobManager;
			if (!ownerId || !manager) return;
			const outcome = Promise.withResolvers<AsyncJobRunResult>();
			try {
				manager.register(
					"task",
					id,
					({ jobId, signal, reportProgress }) => {
						signal.addEventListener("abort", () => jobCancel.abort(signal.reason), { once: true });
						const report = (state: WakeJobUpdate["state"], text: string, progress: AgentProgress): void => {
							try {
								options.onWakeJob?.({ jobId, state, text, progress });
							} catch (error) {
								logger.warn("IRC wake-turn job report failed", {
									id,
									error: error instanceof Error ? error.message : String(error),
								});
							}
						};
						const runningText = `Running background task ${id}...`;
						// The progress record is what `wait` reads the turn's stage and estimate from.
						reportJobProgress = progress => {
							void reportProgress(runningText, { progress: [progress] });
							report("running", runningText, progress);
						};
						report("running", runningText, turnMonitor.progress);
						const settled = untilAborted(signal, outcome.promise);
						settled.then(
							result => report("completed", result.text, turnMonitor.progress),
							(error: unknown) =>
								report("failed", error instanceof Error ? error.message : String(error), turnMonitor.progress),
						);
						return settled;
					},
					{
						id,
						agentId: id,
						ownerId,
						widgetInputs: createTaskWidgetInputs({
							manager,
							agentId: id,
							tools: () => tools,
							progress: turnMonitor.progress,
						}),
					},
				);
				wakeJob = { ownerId, outcome };
			} catch (error) {
				logger.warn("IRC wake-turn job registration failed", {
					id,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		};
		const turnMonitor = createSubagentRunMonitor({
			index,
			id,
			agent,
			task: ircTask,
			description: options.description,
			modelOverride: options.modelOverride,
			modelRole: options.modelRole,
			eventBus: options.eventBus,
			subagentEventBus: options.subagentEventBus,
			parentToolCallId: options.parentToolCallId,
			detached: true,
			sessionFile,
			softRequestBudget,
			softRequestBudgetNotice,
			maxRuntimeMs,
			// A peer's message gets a short answer, too short to probe; the owner's message is an
			// assignment the owner waits on.
			completionProbe: ownerWoken && options.completionProbe === true,
			signal: jobCancel.signal,
			onProgress: progress => reportJobProgress?.(progress),
			onToolResult: result => appendToolResult(tools, result),
			onYieldAccepted: registerWakeJob,
		});

		emitSubagentStarted(options, agent, { id, detached: true, sessionFile, index });

		turnMonitor.setActiveSession(session);
		const unsubscribeTurn = turnMonitor.attach(session);
		if (ownerWoken) registerWakeJob();
		// Only a message_end from the agent loop proves the queued parent steer
		// entered this turn. Receipt alone cannot claim a peer's earlier answer.
		let ownerPrompted = false;
		const unsubscribeParentSteer = session.subscribe(event => {
			if (event.type !== "message_end" || !session.isParentIrcSteer(event.message)) return;
			ownerPrompted = true;
			registerWakeJob();
		});
		// A focused-session user prompt is the operator driving this agent (#14428):
		// like a parent follow-up, its message-result reply is the agent's new result.
		const userPrompted = records.some(record =>
			record.role === "user" ? record.attribution === "user" : record.role === "developer" && record.userInitiated,
		);
		return async turnError => {
			unsubscribeTurn();
			unsubscribeParentSteer();
			const activeSession = turnMonitor.takeActiveSession();
			if (activeSession) turnMonitor.captureSalvage(activeSession);
			const lastAssistant = session.getLastAssistantMessage();
			const yielded = turnMonitor.yieldCalled();
			const runtimeLimitExceeded = turnMonitor.runtimeLimitExceeded();
			const budgetExceeded = turnMonitor.abortKind() === "budget";
			const aborted =
				runtimeLimitExceeded || budgetExceeded || (lastAssistant?.stopReason === "aborted" && !yielded);
			// Two error lanes. `error` carries full diagnostics (a thrown turn
			// error's stack) for `done.error`, logs, and lifecycle. `errorForPeer`
			// carries only the short, attributed message: a stack trace injected
			// into another agent's model context is noise, not signal.
			const providerError =
				lastAssistant?.stopReason === "error"
					? attributeSubagentError(lastAssistant.errorMessage, lastAssistant)
					: undefined;
			const thrown = providerError === undefined && turnError !== undefined && !yielded ? turnError : undefined;
			const error =
				providerError ??
				(thrown instanceof Error
					? thrown.stack || thrown.message
					: thrown === undefined
						? undefined
						: String(thrown));
			const errorForPeer =
				providerError ??
				(thrown instanceof Error ? thrown.message : thrown === undefined ? undefined : String(thrown));
			turnMonitor.finish();
			if (yielded) {
				// Acceptance boundary for an autonomous wake turn (#11079): the
				// turn's terminal yield is settled, so terminalize the ref here
				// even when the run-state mirror never delivers `idle`.
				AgentRegistry.global().markResultAccepted(id, session, turnMonitor.yieldAcceptedAt());
			}
			// Read before finalization: a schema-bearing agent that answered in
			// prose gets a missing-yield warning prepended to `result.output`.
			// Like a first run's message result, the answer is the final report
			// turn; the session's last assistant text stands in only when the
			// monitor saw no assistant message, never for narration it set aside.
			const turnText =
				turnMonitor.lastReportTurnText() ??
				(turnMonitor.sawAssistantMessage() ? undefined : turnMonitor.lastAssistantSalvageText()) ??
				"";
			const abortReason = aborted ? turnMonitor.resolveAbortReasonText() : undefined;
			let result: SingleResult | undefined;
			let finalizeError: unknown;
			try {
				result = await finalizeRunResult({
					monitor: turnMonitor,
					done: {
						exitCode: aborted || error ? 1 : 0,
						error,
						aborted,
						abortReason,
						durationMs: Date.now() - turnStartTime,
					},
					index,
					id,
					agent,
					task: ircTask,
					modelOverride: options.modelOverride,
					modelRole: options.modelRole,
					outputSchema: options.outputSchema,
					outputSchemaMode: options.outputSchemaMode,
					outputSchemaSource: options.outputSchemaSource,
					artifactsDir: options.artifactsDir,
					eventBus: options.eventBus,
					subagentEventBus: options.subagentEventBus,
					parentToolCallId: options.parentToolCallId,
					detached: true,
					followUpTurn: true,
					publishMessageResult: ownerWoken || ownerPrompted || userPrompted,
					// A cancelled wake job must not replace the accepted result.
					signal: jobCancel.signal,
					sessionFile,
					startTime: turnStartTime,
				});
			} catch (caught) {
				finalizeError = caught;
				logger.warn("IRC subagent turn finalization failed", {
					id,
					error: caught instanceof Error ? caught.message : String(caught),
				});
			} finally {
				// A focused-user result can complete without a registered wake job;
				// enqueue its delivery without reserving an execution slot.
				const messageResult =
					(userPrompted || ownerPrompted) && !usesYield(options.outputSchema) && result?.outputPath !== undefined;
				if (messageResult && !wakeJob && ownerId && session.asyncJobManager && result) {
					const text = formatTaskResultSummary(result, { totalDurationMs: result.durationMs });
					try {
						session.asyncJobManager.publishCompleted("task", id, { text }, { id, agentId: id, ownerId });
					} catch (error) {
						logger.warn("User-resumed subagent result delivery failed", {
							id,
							error: error instanceof Error ? error.message : String(error),
						});
					}
				}
				// Once registered, the wake job carries this turn's outcome to the
				// parent whatever it is: the yield result, the failure that
				// superseded it, or, for a turn that never yielded, the answer a
				// relay would have carried. `agentOutputPublished` tells the
				// delivery whether this turn wrote `<id>.md`: a turn that neither
				// yielded nor produced a message result leaves the previous turn's
				// output there, which `agent://<id>` must not be offered for.
				const outputPublished = result?.outputPath !== undefined;
				if (wakeJob && (yielded || messageResult) && result) {
					const text = formatTaskResultSummary(result, { totalDurationMs: result.durationMs });
					const structured = result.structuredOutput;
					if (result.aborted || result.exitCode !== 0 || result.error !== undefined) {
						wakeJob.outcome.reject(new AsyncJobError(text, structured));
					} else {
						wakeJob.outcome.resolve({
							text,
							agentOutputPublished: outputPublished,
							...(structured ? { structured } : {}),
						});
					}
				} else if (wakeJob && yielded) {
					const message = finalizeError instanceof Error ? finalizeError.message : String(finalizeError);
					wakeJob.outcome.reject(new Error(`Wake turn of ${id} failed to finalize: ${message}`));
				} else if (wakeJob) {
					const outcome = { error: errorForPeer, aborted, finalizeError };
					const text = buildWakeRelayBody({
						...outcome,
						id,
						yielded,
						result,
						turnText,
						abortReason,
						alreadyMessaged: IrcBus.global().sentSince(id, wakeJob.ownerId, turnStartTime),
					});
					if (wakeTurnFailed(outcome)) wakeJob.outcome.reject(new Error(text));
					else wakeJob.outcome.resolve({ text, agentOutputPublished: outputPublished });
				}
				// Unconditional: a failed, cancelled, empty, or even un-finalized
				// wake turn must still tell whoever woke it, or a `send await:true`
				// waiter mistakes a dead peer for a healthy-but-silent one.
				try {
					await relayWakeTurnOutput({
						id,
						records,
						turnStartTime,
						yielded,
						result,
						turnText,
						error: errorForPeer,
						aborted,
						abortReason,
						finalizeError,
						jobOwnerId: wakeJob?.ownerId,
					});
				} catch (relayError) {
					logger.warn("IRC wake-turn relay threw", {
						id,
						error: relayError instanceof Error ? relayError.message : String(relayError),
					});
				} finally {
					relay.resolve();
				}
			}
		};
	});
}

/**
 * Settle a subagent's registry lifecycle after a run: unregister for one-shot
 * helpers, idle + lifecycle adoption for kept-alive agents. An aborted run
 * (caller cancel, user interrupt, wall-clock timeout, soft budget) only stops
 * the run: a kept-alive, revivable agent stays interrogable and resumable
 * (IRC wake / revival) from its transcript. Terminal teardown is reserved for
 * explicit kills and agents nothing can revive.
 */
export async function finalizeSubagentLifecycle(args: {
	id: string;
	session: AgentSession;
	aborted: boolean;
	/** Which watchdog (if any) requested the abort; `shutdown` releases instead of adopting. */
	abortKind?: AbortReason;
	keepAlive: boolean;
	isolated: boolean;
	agentIdleTtlMs: number;
	reviveSession: AgentReviver | null;
	cleanupDeadlineAt?: number;
	onCleanupDeferred?: (completion: Promise<void>) => void;
	onRelease?: () => Promise<void>;
}): Promise<void> {
	const registry = AgentRegistry.global();
	const ref = registry.get(args.id);
	const ownsRef = Boolean(ref && ref.session === args.session);
	const cleanupDeadlineAt = args.cleanupDeadlineAt ?? Date.now() + 5000;
	const disposeSession = async (options?: AgentSessionDisposeOptions): Promise<void> => {
		// On a graceful finish (e.g. a `yield`) the advisor's review of the final
		// turn was enqueued at turn end but may still be draining. Give it a
		// chance to land in the transcript before the runtime is torn down —
		// mirroring print mode's headless drain — bounded by the shared cleanup
		// deadline. Hard aborts skip this to keep kill teardown fast.
		if (!args.aborted) {
			args.session.prepareForHeadlessAdvisorDrain();
			await args.session.waitForAdvisorCatchup(Math.max(0, cleanupDeadlineAt - Date.now()));
		}
		const disposal = args.session.dispose(options);
		const remainingMs = Math.max(0, cleanupDeadlineAt - Date.now());
		try {
			await untilAborted(AbortSignal.timeout(remainingMs), () => disposal);
		} catch (error) {
			if (Date.now() >= cleanupDeadlineAt) {
				args.onCleanupDeferred?.(disposal);
				return;
			}
			logger.warn("Subagent session cleanup failed", {
				id: args.id,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	};
	const releaseOwnedResources = async (): Promise<void> => {
		try {
			await args.onRelease?.();
		} catch (error) {
			logger.warn("Subagent lifecycle resource cleanup failed", { id: args.id, error: String(error) });
		}
	};

	// An aborted run leaves a consistent session with its transcript on disk, so
	// a kept-alive agent with a reviver stays resumable like a finished one.
	// Manager shutdown also preserves the transcript, but disposes and unregisters
	// the process-local session (restorable as parked); its exit is recorded as a
	// process exit, so `omp --restore` goes on with the turn the shutdown cut off.
	// An explicit kill (Agent Hub, RPC `cancel_subagent`, collab, vibe) publishes
	// the `aborted` tombstone before the run observes its abort, and stays terminal.
	const resumableAbort =
		args.abortKind !== "shutdown" && args.keepAlive && args.reviveSession !== null && ref?.status !== "aborted";
	if (args.aborted && !resumableAbort) {
		const shutdownDispose = args.abortKind === "shutdown" ? { reason: postmortem.Reason.EXIT } : undefined;
		if (ref && ownsRef) {
			if (shutdownDispose) {
				try {
					await AgentLifecycleManager.global().release(args.id, ref, { dispose: shutdownDispose });
				} catch (error) {
					logger.warn("runSubagent: failed to release session during manager shutdown", {
						id: args.id,
						error: String(error),
					});
					await disposeSession(shutdownDispose);
					registry.unregister(args.id, ref);
				}
			} else {
				// Route hard kills through the lifecycle owner so the terminal
				// decision is durable and a restart cannot rediscover the transcript
				// as a revivable parked agent.
				try {
					await AgentLifecycleManager.global().release(args.id, ref, { tombstone: true });
				} catch (error) {
					logger.warn("runSubagent: failed to persist kill tombstone", { id: args.id, error: String(error) });
					registry.setStatus(args.id, "aborted", ref);
					registry.detachSession(args.id, ref);
					await disposeSession();
				}
			}
		} else {
			await disposeSession(shutdownDispose);
		}
		await releaseOwnedResources();
		return;
	}

	if (!args.keepAlive) {
		// One-shot helper: dispose and unregister. No IRC, no revival.
		await disposeSession();
		if (ref && ownsRef) registry.unregister(args.id, ref);
		await releaseOwnedResources();
		return;
	}

	// Keep-alive: finished and failed subagents both stay interrogable.
	// The lifecycle manager owns idle-TTL parking + revival from here on.
	if (!ref || !ownsRef || !registry.setStatus(args.id, "idle", ref)) {
		await disposeSession();
		await releaseOwnedResources();
		return;
	}
	AgentLifecycleManager.global().adopt(
		args.id,
		{
			idleTtlMs: args.agentIdleTtlMs,
			revive: args.reviveSession ?? undefined,
			onRelease: args.onRelease,
		},
		ref,
	);
}

/** Options for {@link runSubagentFollowUpTurn}. */
export interface FollowUpTurnOptions {
	/** Registry id of the (live or parked) subagent to continue. */
	id: string;
	/** Agent definition the session was originally spawned with (drives progress labels + finalize). */
	agent: AgentDefinition;
	/** The follow-up message; sent as the turn's user prompt (with {@link restore}, only the run's label). */
	message: string;
	/**
	 * Go on with the turn the previous process left unfinished instead of sending
	 * `message` (`omp --restore`: {@link AgentSession.restoreInterruptedTurn}).
	 */
	restore?: boolean;
	/** With {@link restore}: the interrupted run's step progress; its unsent prompts follow the restored turn. */
	steps?: StepProgress;
	/** With {@link restore}: this agent's children that go on as background jobs, by spawning call. */
	continuing?: ContinuingSubagents;
	index?: number;
	description?: string;
	/** Explicit pre-expansion model role alias retained from the original run. */
	modelRole?: string;
	/** Output schema retained from the original invocation; absent = no `yield` tool (see {@link usesYield}). */
	outputSchema?: unknown;
	outputSchemaMode?: StructuredSubagentSchemaMode;
	outputSchemaSource?: StructuredSubagentSchemaSource;
	signal?: AbortSignal;
	onProgress?: (progress: AgentProgress) => void;
	eventBus?: EventBus;
	subagentEventBus?: EventBus;
	parentToolCallId?: string;
	/**
	 * When set, a turn that yields or completes a successful, non-empty message
	 * result when requested by the parent (re)writes `<artifactsDir>/<id>.md` so
	 * `agent://<id>` tracks the latest completion. Structured turns without a
	 * yield and failed, empty, or cancelled message-result turns leave the
	 * existing artifact intact.
	 */
	artifactsDir?: string;
	/** Wall-clock cap in ms for this turn; 0 disables. */
	maxRuntimeMs?: number;
	/** Periodically ask for a completion estimate during this turn; see {@link isCompletionProbeEnabled}. */
	completionProbe?: boolean;
	softRequestBudget?: number;
	softRequestBudgetNotice?: boolean;
	/** Workpool items accepted by the child yield tool during this turn. */
	workPoolYieldItems?: WorkPoolYieldItem[];
}

/**
 * Revive `id` and return its session for a follow-up turn. Follow-up turns run
 * on the subagent's home thread, where its live session is the local
 * {@link AgentSession}.
 */
async function ensureLocalLive(id: string): Promise<AgentSession> {
	const session = await AgentLifecycleManager.global().ensureLive(id);
	if (!isLocalAgentSession(session)) {
		throw new Error(`Subagent ${id} is homed on another thread; its follow-up turn must run there.`);
	}
	return session;
}

/**
 * The subagent's own attached session. Its prompt builders run on its home
 * thread, so an attached session is the local {@link AgentSession}.
 */
function ownAttachedSession(id: string): AgentSession | undefined {
	const session = AgentRegistry.global().get(id)?.session;
	return session && isLocalAgentSession(session) ? session : undefined;
}

/**
 * Continue a previously spawned (keep-alive) subagent with one more monitored
 * turn: revive it if parked, send `message` as a real prompt (or, with
 * `restore`, go on with its interrupted turn), drive it to
 * `yield`, and finalize a {@link SingleResult} exactly like a first run.
 *
 * The session's full conversation history is retained (live session, or JSONL
 * replay through the lifecycle reviver), so the turn sees all prior context.
 * Unlike {@link runSubprocess}, the session is NOT torn down afterwards — it
 * stays adopted by the {@link AgentLifecycleManager} (idle → TTL park →
 * revive), and an aborted turn only aborts the in-flight turn.
 *
 * The turn runs on the session's home thread: a session homed on another thread
 * (a worker-homed child seen from main, or any non-local one seen from a worker)
 * is routed there.
 */
export async function runSubagentFollowUpTurn(options: FollowUpTurnOptions): Promise<SingleResult> {
	const startTime = Date.now();
	const session = await AgentLifecycleManager.global().ensureLive(options.id);
	if (!isLocalAgentSession(session)) return runFollowUpTurnOnHome(session, options);
	// A turn of a main-homed session loads the main thread like a placed run.
	const endMainRun = isMainThread() ? existingSubagentWorkerPool()?.beginMainRun() : undefined;
	try {
		return await driveFollowUpTurn(options, session, startTime);
	} finally {
		endMainRun?.();
	}
}

/**
 * {@link runSubagentFollowUpTurn} on the session's home thread, where its live session is
 * the local {@link AgentSession}. Entry point of follow-up turns routed into a worker.
 */
export async function runFollowUpTurnOnThisThread(options: FollowUpTurnOptions): Promise<SingleResult> {
	const startTime = Date.now();
	return driveFollowUpTurn(options, await ensureLocalLive(options.id), startTime);
}

/** The follow-up turn itself, on `live`, the subagent's revived local session. */
async function driveFollowUpTurn(
	options: FollowUpTurnOptions,
	live: AgentSession,
	startTime: number,
): Promise<SingleResult> {
	const { id, agent, message, signal } = options;
	const index = options.index ?? 0;
	let session = live;
	// Acquire turn ownership before mutating the shared yield contract: installing
	// pooled items under a running ordinary wake would reject its in-flight tool
	// calls. The check-to-install section below has no await, so once idle is
	// observed no wake dispatch can interleave before the synchronous mutation.
	// Bounded: a worker that never settles fails its batch instead of installing
	// under the active turn or hanging the pool.
	let ownershipWaits = 0;
	const acquireOwnership = async (): Promise<void> => {
		while (session.isStreaming && ownershipWaits < 3) {
			ownershipWaits++;
			if (signal) {
				await untilAborted(signal, () => session.waitForIdle());
			} else {
				await session.waitForIdle();
			}
		}
		if (session.isStreaming) {
			throw new Error(
				`Subagent ${id} stayed busy through 3 ownership waits; refusing to install the pooled yield contract under an active turn`,
			);
		}
	};
	await acquireOwnership();
	// Revalidate until the worker survives an install round-trip unchanged: the
	// waits/rebuild above can outlast the idle TTL, letting park() detach this
	// instance mid-install. Each observed replacement means another full park
	// cycle, so reinstall on the fresh session (a revival restores only the last persisted contract) and check
	// again; genuine churn fails fast instead of driving a stale instance, and
	// a released worker throws instead of driving a corpse. A replacement may
	// already be streaming a wake, so ownership is reacquired every round.
	for (let acquireAttempts = 0; ; acquireAttempts++) {
		await session.setWorkPoolYieldItems(options.workPoolYieldItems ?? []);
		const live = await ensureLocalLive(id);
		if (live === session) break;
		if (acquireAttempts >= 2) {
			throw new Error(
				`Subagent ${id} was replaced during every install attempt; refusing to drive a stale worker session`,
			);
		}
		session = live;
		await acquireOwnership();
	}
	// A kept-alive session reuses its YieldTool across turns; clear the prior
	// run's incremental-section flag and retry counters so this turn's guards
	// evaluate against its own state, not stale accumulators.
	resetYieldTurnState(session.getToolByName("yield"));
	const ref = AgentRegistry.global().get(id);
	const sessionFile = ref?.sessionFile ?? undefined;
	const softRequestBudget = options.softRequestBudget ?? 0;
	const softRequestBudgetNotice = options.softRequestBudgetNotice ?? softRequestBudget > 0;

	const monitor = createSubagentRunMonitor({
		index,
		id,
		agent,
		task: message,
		description: options.description,
		modelRole: options.modelRole,
		signal,
		onProgress: options.onProgress,
		eventBus: options.eventBus,
		subagentEventBus: options.subagentEventBus,
		parentToolCallId: options.parentToolCallId,
		detached: true,
		sessionFile,
		softRequestBudget,
		softRequestBudgetNotice,
		maxRuntimeMs: options.maxRuntimeMs ?? 0,
		completionProbe: options.completionProbe ?? false,
	});

	const startedPayload = emitSubagentStarted(options, agent, { id, detached: true, sessionFile, index });

	monitor.setActiveSession(session);
	// The batch monitor attaches per attempt; the hook below detaches before each
	// backoff and reattaches for the retry, so the teardown always releases the
	// current attempt — including when the drive rejects and no winning attempt
	// was ever assigned.
	let outcome: DriveOutcome;
	// An IRC wake may own the session when this turn dispatches. drive retries the
	// initial prompt through this hook: detach first so the wake turn's `yield`
	// neither marks this batch yielded nor leaks into its result, restore the
	// ordinary contract so the wake cannot consume pooled items, wait it out,
	// then reinstall and reattach for the retry.
	let attemptUnsubscribe = monitor.attach(session);
	const structured = usesYield(options.outputSchema);
	// As in a first run: this turn's monitor would take a wake turn's answer
	// (or its `yield`) as this turn's result, so non-parent wakes wait for it.
	const releaseIrcWakes = session.holdIrcWakes();
	const parentId = AgentRegistry.global().get(id)?.parentId;
	try {
		try {
			outcome = await driveSessionToResult(session, monitor, message, {
				structured,
				restore: options.restore,
				continuing: options.continuing,
				steps: options.steps,
				stepReports: parentId ? { from: id, to: parentId } : undefined,
				onPromptBusy: async () => {
					attemptUnsubscribe();
					logger.debug("Subagent follow-up lost the prompt race to an IRC wake; backing off", { id });
					await session.setWorkPoolYieldItems([]);
					// The wake reports its turn (settling this same id) only after the session idles.
					await untilAborted(signal, async () => {
						await session.waitForIdle();
						await session.waitForTurnObservations();
					});
					resetYieldTurnState(session.getToolByName("yield"));
					await session.setWorkPoolYieldItems(options.workPoolYieldItems ?? []);
					attemptUnsubscribe = monitor.attach(session);
					// The wake that won the race has settled this same id by now; republish this
					// turn's start so observers do not treat its progress as a straggler.
					// A fresh object: observers dedupe frames by identity across both buses.
					emitSubagentFrame(options.eventBus, options.subagentEventBus, TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
						...startedPayload,
					});
				},
			});
			if (resultDelivered(outcome, monitor, structured)) {
				// A follow-up turn's accepted result is the run's final result too:
				// terminalize the ref here, not just on the initial run (#11079).
				AgentRegistry.global().markResultAccepted(id, session, monitor.yieldAcceptedAt());
			}
		} finally {
			try {
				await untilAborted(AbortSignal.timeout(5000), () => monitor.waitForActiveSessionAbort());
			} catch {
				// Ignore abort cleanup timeouts; the session stays adopted either way.
			}
			attemptUnsubscribe();
			const active = monitor.takeActiveSession();
			if (active) monitor.captureSalvage(active);
			monitor.finish();
		}

		return await finalizeRunResult({
			monitor,
			done: { ...outcome, abortReason: outcome.abortReasonText, durationMs: Date.now() - startTime },
			index,
			id,
			agent,
			task: message,
			modelRole: options.modelRole,
			outputSchema: options.outputSchema,
			outputSchemaMode: options.outputSchemaMode,
			outputSchemaSource: options.outputSchemaSource,
			signal,
			artifactsDir: options.artifactsDir,
			eventBus: options.eventBus,
			subagentEventBus: options.subagentEventBus,
			parentToolCallId: options.parentToolCallId,
			detached: true,
			followUpTurn: true,
			publishMessageResult: true,
			sessionFile,
			startTime,
		});
	} finally {
		releaseIrcWakes();
	}
}

/** Inputs of a subagent's rendered system prompt: its spawn spec's, plus the roster state of the live session. */
export interface SubagentPromptInputs {
	id: string;
	model?: string;
	agentSystemPrompt: string;
	context: string;
	planReference: string;
	planReferencePath: string;
	worktree: string;
	/** Session cwd file tools resolve relative paths against; rendered for non-isolated runs. */
	cwd: string;
	/** Whether the session has a `yield` tool; selects the Completion protocol. */
	structured: boolean;
	outputSchema: unknown;
	outputSchemaOverridesAgent: boolean;
	ircEnabled: boolean;
	/** Root resolved by the latest roster ensure; peer rows render scoped to it, so a session switch hides stale parked trees. */
	ircRoot: { sessionFile?: string };
	/**
	 * Peer roster each prompt block the live session rendered shows, keyed by that block. A warm revive
	 * starts from the rosters of the parked session's base prompt (see {@link trackSubagentIrcRoster}).
	 */
	ircRenders: Map<string, IrcPeerRosterData>;
}

/**
 * What a subagent's process allows it, whatever its spawn spec stores: LSP, IRC and MCP are allowed where
 * absent (and narrowed when false); `allowRestrictedExtensionTools` is an opt-in from the live restricted
 * owner and is never read from a transcript.
 */
export interface SubagentLivePolicy {
	enableLsp?: boolean;
	enableIrc?: boolean;
	enableMCP?: boolean;
	allowRestrictedExtensionTools?: boolean;
}

/** Session options a subagent build takes from the live process, never from a transcript. */
type SubagentLiveOptionKeys =
	| SpawnerLiveInputName
	| "telemetry"
	| "oauthAccountPools"
	| "subagentEventBus"
	| "mcpManager"
	| "customTools";

/**
 * The live inputs of a subagent build: the spawner's objects at the spawn and at a warm revive, the
 * live parent session's at a cold revive. A build never reads one of them from a transcript.
 */
export interface SubagentLiveInputs extends Pick<CreateAgentSessionOptions, SubagentLiveOptionKeys> {
	/** The parent's pre-discovered extension paths and prepared extensions. */
	preloadedExtensionPaths?: string[];
	preloadedPreparedExtensions?: readonly PreparedExtension[];
	authStorage: AuthStorage;
	modelRegistry: ModelRegistry;
	/**
	 * Holds every request to the active parent provider in offline mode, and a per-call worker's to an
	 * approved model at or below the spawn's effort ceiling; absent where neither applies.
	 */
	assertDispatchModel?: (model: Model) => void;
	/**
	 * The effort ceiling the session runs under; absent where the spawn set none. At the spawn and a warm revive it
	 * is the spawn's {@link taskEffortCeiling}, which `main`'s revive in memory keeps; at a cold revive, the live one.
	 */
	thinkingLevelCeiling?: ThinkingLevelCeiling;
	/** Settings a revive restores the subagent's overlay over, and whose live values a build reads. */
	settingsParent: Settings;
	/** Bus a revived session's wake-turn monitor reports its lifecycle frames on. */
	eventBus: EventBus | undefined;
	/**
	 * Sink a revived session's wake-turn monitor reports each job on ({@link ExecutorOptions.onWakeJob}): the
	 * spawning `task` call's at a warm revive; a cold revive has no spawning call and passes none.
	 */
	onWakeJob?: (update: WakeJobUpdate) => void;
	/** Artifact manager the subagent's session manager adopts. */
	parentArtifactManager: ArtifactManagerApi | undefined;
	/** What the process allows: stored values never turn on what it has off, nor admit restricted extension tools. */
	policy: SubagentLivePolicy;
	/**
	 * Id of the main session whose subagent tree the subagent and its own spawns join: the spawner's at the spawn
	 * and a warm revive, at a cold revive the one the agent's registry record names, else the live root's.
	 */
	rootSessionId?: string;
}

/** Model options a subagent build passes. */
type SubagentModelOptionKeys =
	| "model"
	| "thinkingLevel"
	| "modelPattern"
	| "modelPatternParentFallback"
	| "modelPatternFallbackRole"
	| "modelPatternDefaultFallbackChain";

/** An explicit model: the spawn's resolved one, or the one a revive holds or resolves. */
export interface ExplicitBuildModel {
	kind: "model";
	model: Model | undefined;
	thinkingLevel: ConfiguredThinkingLevel | undefined;
	/**
	 * The level is the lowest effort of a model that cannot run at or below the effort ceiling: a thinking level the
	 * transcript records (an effort set under an earlier, higher ceiling) never replaces it.
	 */
	levelHeld?: boolean;
}

/** The patterns of a spawn that left the model to the session's own resolution: the spawn's first build only. */
export interface DeferredBuildModel extends Pick<
	CreateAgentSessionOptions,
	"modelPattern" | "modelPatternParentFallback" | "modelPatternFallbackRole" | "modelPatternDefaultFallbackChain"
> {
	kind: "deferred";
}

/**
 * What a cold revive passes where its record's spawn spec gives no model (a record an older omp wrote): its
 * patterns.
 */
export interface LegacyBuildModel extends Pick<
	CreateAgentSessionOptions,
	"modelPattern" | "modelPatternParentFallback"
> {
	kind: "legacy";
}

/** The model a subagent build starts on. */
export type SubagentBuildModel = ExplicitBuildModel | DeferredBuildModel | LegacyBuildModel;

/** A subagent overlay's own writes and the root compaction thresholds its chain pins. */
export interface SubagentSettingsSnapshot {
	layers: OverlayLayers;
	rootThresholds: RootCompactionThresholds | undefined;
}

/** What a warm revive holds besides the spawn spec: process-local state of the live session. */
export interface WarmReviveCache {
	/** The model the session started on; a warm revive starts on it as it is. */
	model: Model | undefined;
	/** The prewalk target the spawn armed. */
	prewalkTarget: Model | undefined;
	/** The overlay's own writes, captured again whenever the live session is disposed. */
	settings: SubagentSettingsSnapshot;
	/**
	 * Pending, never-promoted family candidate. The stash lives only on the live manager, so park
	 * re-reads it (when the header still carries no task key) and the revive restores it onto the
	 * fresh manager the reviver opens from disk.
	 */
	pendingCacheCandidate: string | undefined;
	/** Peer roster each block of the parked session's base prompt showed, keyed by that block. */
	ircRenders: Map<string, IrcPeerRosterData>;
}

/** Everything the lifecycle reviver of a kept-alive subagent needs, captured explicitly. */
export interface WarmReviveCapture {
	sessionFile: string;
	/** The spawn spec: the same plain object the spawn wrote to its session_init. */
	spec: SubagentSpawnSpec;
	live: SubagentLiveInputs;
	cache: WarmReviveCache;
}

/** Session options only a spawn's first build passes. */
export interface SubagentLaunchOptions extends Pick<
	CreateAgentSessionOptions,
	"resolveServiceTierByFamily" | "onFirstChatDispatch" | "parentSessionKey"
> {
	workPoolYieldItems: readonly WorkPoolYieldItem[];
	/** The spawning session's view of the MCP manager, which the subagent's own view starts from. */
	mcpToolScope: MCPToolScope | undefined;
}

/** A revive's held base prompt: every build returns it until the revived session's first model call. */
interface HeldBasePrompt {
	blocks: string[] | undefined;
}

/** Inputs of {@link createSubagentSession}. */
export interface SubagentCreateInput {
	spec: SubagentSpawnSpec;
	live: SubagentLiveInputs;
	sessionManager: SessionManager;
	model: SubagentBuildModel;
	/** The model `spec.prewalk.target` names; without it the build arms no prewalk. */
	prewalkTarget?: Model;
	/** The overlay the session reads: the spawn's, or a revive's restored over the live parent settings. */
	settings: Settings;
	/** Peer roster each block of the prompt showed: a warm revive's cache's, else a new map. */
	ircRenders: Map<string, IrcPeerRosterData>;
	/** Tool commands the session mounts; the spawn passes none and mounts the session's defaults. */
	mountedToolNames?: string[];
	/** A revive's held base prompt; the spawn holds none. */
	held?: HeldBasePrompt;
	/** A revive's claim on the parked ref; null at the spawn, whose session registers a new ref. */
	expectedAgentRef: AgentRef | null;
	/** The spawn's own session options; a revive passes none, and its session is not awaiting an assignment. */
	launch?: SubagentLaunchOptions;
}

/** Session options of a subagent build before the session's own: its settings, manager, prompt and launch options. */
type SubagentBaseOptions = Omit<
	CreateAgentSessionOptions,
	| "settings"
	| "sessionManager"
	| "expectedAgentRef"
	| "systemPrompt"
	| "resolveServiceTierByFamily"
	| "onFirstChatDispatch"
	| "parentSessionKey"
>;

/** `toolNames` without the parent-owned `todo`, which a subagent keeps only under prewalk. */
function withoutParentOwnedTools(spec: SubagentSpawnSpec, toolNames: string[]): string[] {
	return spec.tools.keepTodo ? toolNames : toolNames.filter(name => name !== "todo");
}

/**
 * The first build step of every subagent session, the spawn's and both revives': its MCP follower, its
 * `createAgentSession` call from the spawn spec and the live inputs ({@link subagentBaseOptions}), the follower's
 * bind, and the todo strip. Todos are parent-owned bookkeeping, stripped from subagents except under prewalk,
 * whose plan nudge and todo gate require the subagent to commit its own todo list before the hand-off; the strip
 * comes before any step that reads the session's tools or prompt. A session whose strip fails is disposed.
 */
export async function createSubagentSession(input: SubagentCreateInput): Promise<CreateAgentSessionResult> {
	const { spec, live, sessionManager, launch } = input;
	if (live.parentArtifactManager) sessionManager.adoptArtifactManager(live.parentArtifactManager);
	const inputs: SubagentPromptInputs = {
		...spec.prompt,
		// The cwd the session's file tools resolve against: the policy's, at a cold revive the live root's.
		cwd: spec.policy.cwd ?? "",
		outputSchema: spec.prompt.outputSchema,
		ircRoot: {},
		ircRenders: input.ircRenders,
	};
	await refreshSubagentIrcRoot(inputs, sessionManager);
	const options = subagentBaseOptions(input);
	const customTools = options.customTools ?? [];
	// Subscribe before the builder mints proxies so a manager change during session startup is replayed
	// on bind instead of lost. A revived session reopens its own view from the grants its record kept,
	// so it renders the tools its earlier requests rendered (a record restored from its transcript has
	// none, so that view opens from the owner's, as in a new process). The explicitly supplied tools win
	// over same-named MCP proxies on every rebind.
	const mcpFollower = options.mcpManager
		? followMCPTools(
				options.mcpManager,
				{
					scope: sessionManager.getSessionId(),
					seed: launch?.mcpToolScope,
					grants: input.expectedAgentRef?.history?.mcpToolGrants,
					onClose: recordMCPToolGrants(spec.prompt.id),
				},
				new Set(customTools.map(tool => tool.name)),
			)
		: undefined;
	// MCP proxies are minted per build, not stored: a subagent revived after `/mcp reload` must see the
	// manager's current tools.
	const mcpTools = mcpFollower?.proxyTools() ?? [];
	let created: CreateAgentSessionResult;
	try {
		created = await createAgentSession({
			...options,
			mcpTools: mcpTools.length > 0 ? mcpTools : undefined,
			mcpToolScope: mcpFollower?.scope,
			// The follower of a shared manager brings the session's MCP tools up to its view at once on request.
			syncMCPTools: mcpFollower ? () => mcpFollower.sync() : undefined,
			customTools: customTools.length > 0 ? customTools : undefined,
			settings: input.settings,
			sessionManager,
			expectedAgentRef: input.expectedAgentRef,
			resolveServiceTierByFamily: launch?.resolveServiceTierByFamily,
			onFirstChatDispatch: launch?.onFirstChatDispatch,
			parentSessionKey: launch?.parentSessionKey,
			// A launch prompts its assignment only after setup; a revive's turns are its IRC wakes.
			awaitingAssignment: launch !== undefined,
			systemPrompt: subagentSystemPrompt(inputs, input.held ?? { blocks: undefined }, launch?.workPoolYieldItems),
		});
	} catch (error) {
		mcpFollower?.dispose();
		throw error;
	}
	const { session } = created;
	mcpFollower?.bind(session);
	if (spec.tools.keepTodo) return created;
	try {
		const enabledToolNames = session.getEnabledToolNames();
		const subagentToolNames = withoutParentOwnedTools(spec, enabledToolNames);
		if (subagentToolNames.length !== enabledToolNames.length) await session.setActiveToolsByName(subagentToolNames);
	} catch (error) {
		await session.dispose();
		throw error;
	}
	return created;
}

/**
 * The last build step of every subagent session before its first turn: the extension start. Without the
 * extension wiring the runner stays pre-init, so a `tool_call` handler touching a runtime action trips the
 * fail-closed gate and blocks every tool, `yield` included (issue #8824). An extension may activate tools
 * again; the parent-owned ones stay stripped. Each extension send is pushed to `extensionSends` where given.
 */
export async function startSubagentSession(
	session: AgentSession,
	spec: SubagentSpawnSpec,
	extensionSends?: Promise<unknown>[],
): Promise<void> {
	await initializeExtensions(session, {
		reportSendError: (action, err) => logger.error("Extension send failed", { action, error: err.message }),
		reportRuntimeError: err => logger.error("Extension error", { path: err.extensionPath, error: err.error }),
		trackExtensionSend: extensionSends ? send => extensionSends.push(send.catch(() => {})) : undefined,
		filterActiveTools: toolNames => withoutParentOwnedTools(spec, toolNames),
	});
}

/** Inputs of {@link reviveSubagentSession}. */
export interface SubagentReviveInput {
	spec: SubagentSpawnSpec;
	live: SubagentLiveInputs;
	sessionManager: SessionManager;
	model: SubagentBuildModel;
	prewalkTarget?: Model;
	/** The overlay the revive restores over the live parent settings: a warm revive's cache's, else the spec's. */
	settings: SubagentSettingsSnapshot | SpawnSpecSettings;
	expectedAgentRef: AgentRef;
	/** The reopened transcript's latest session_init; null where it holds none. */
	heldInit: PersistedSessionInit | null;
	/** A warm revive's cache, which the revived session keeps current. */
	cache?: WarmReviveCache;
	/** Tool commands the session mounts. */
	mountedToolNames: string[] | undefined;
	/**
	 * The tools the session is clamped to once it exists, with the tool commands it mounted: a revive from the stored
	 * session passes the record's tool list (`session_init.tools`), its contract, since `createAgentSession` can add
	 * extension, custom or MCP tools its run did not carry (a tool an MCP server gained while the subagent was
	 * parked). Undefined clamps none.
	 */
	activeTools?: string[];
	/**
	 * Every build returns the held base prompt, the builds after the first model call too: an older record holds
	 * no prompt inputs to render another from.
	 */
	replayHeldPrompt?: boolean;
}

/**
 * Revives a parked subagent: the in-memory revive and the revive from the stored session both run it. Around the
 * two build steps it takes the revive's own: the live account pools and, for a restricted contract, LSP off; the
 * file header's workspace roots; the registry status; a warm revive's cache trackers; the held base prompt; the
 * held work-pool items; and after the extension start, the `before_agent_start` replay and the wake-turn monitor.
 */
export async function reviveSubagentSession(input: SubagentReviveInput): Promise<AgentSession> {
	const { spec, sessionManager, cache } = input;
	const live: SubagentLiveInputs = {
		...input.live,
		// Owner policy as it is now, never a spawn-time copy.
		oauthAccountPools: liveAgentAccountPools(input.live.settingsParent, spec.identity.agentName),
		policy: spec.tools.restrictToolNames ? { ...input.live.policy, enableLsp: false } : input.live.policy,
	};
	const settings = revivedSubagentSettings(live.settingsParent, input.settings);
	// The file header's workspace roots, written once before the build as the roots the build uses: the policy's (at a
	// revive from the stored session, the live parent's, the root's where the parent is not live, or for an older
	// record its own header's) and the live settings'. The SDK's merge then changes nothing, so a warm revive rewrites
	// the file for its roots only where these changed, and a root the run took from a live settings edit stays while
	// the setting holds it. A root only the reopened header holds, which a writer of the session store can edit, is not
	// kept.
	await sessionManager.setAdditionalDirectories([
		...(spec.policy.additionalDirectories ?? []),
		...cfgWorkspaceAdditionalDirectories.get(settings),
	]);
	const held: HeldBasePrompt = { blocks: input.heldInit?.systemPrompt };
	const { session } = await createSubagentSession({
		spec,
		live,
		sessionManager,
		model: input.model,
		prewalkTarget: input.prewalkTarget,
		settings,
		ircRenders: cache?.ircRenders ?? new Map(),
		mountedToolNames: input.mountedToolNames,
		held,
		expectedAgentRef: input.expectedAgentRef,
	});
	// Run-state notifications precede deferrable wire-level `agent_end`, so an adopted keep-alive lifecycle cannot
	// get stuck during prompt unwind.
	AgentRegistry.global().syncSessionStatus(spec.prompt.id, session);
	if (cache) {
		trackSubagentSettings(session, cache);
		trackSubagentPendingCandidate(session, cache);
		trackSubagentIrcRoster(session, cache.ircRenders);
	}
	if (held.blocks && !input.replayHeldPrompt) releaseHeldPromptAtFirstCall(session, held);
	// Names the session does not have are ignored. The tool commands are the stored ones where the record names
	// them: the build mounts a tool an MCP server gained while the subagent was parked as a command too.
	if (input.activeTools) {
		await session.setActiveToolsByName([
			...input.activeTools,
			...(input.mountedToolNames ?? session.getMountedToolCommandNames()),
		]);
	}
	// The yield tool's schema carries the held batch's items; the replayed prefix must match it.
	if (input.heldInit?.workPoolYieldItems) await session.setWorkPoolYieldItems(input.heldInit.workPoolYieldItems);
	await startSubagentSession(session, spec);
	await replayRevivedAgentStart(session);
	attachIrcWakeTurnMonitor(session, revivedWakeOptions(spec, live, sessionManager));
	return session;
}

/** `stored`, unless the live process turns the capability off. */
function narrowedToLive(stored: boolean | undefined, allowed: boolean | undefined): boolean | undefined {
	return allowed === false ? false : stored;
}

/**
 * A subagent's telemetry, derived from its parent's: the child loop's spans nest under the parent's
 * active span (OTEL context propagation links them), carry the subagent's own identity, and use the
 * subagent's own session id as `gen_ai.conversation.id` (the parent's is cleared).
 */
export function subagentTelemetryConfig(
	parent: AgentTelemetryConfig | undefined,
	agent: AgentIdentity,
): AgentTelemetryConfig | undefined {
	return parent ? { ...parent, agent, conversationId: undefined } : undefined;
}

/** Executor options a spawner reads from the spawning session's tool session: the live inputs of a subagent build. */
export type SubagentSpawnerLiveInputs = Pick<
	SubagentRunOptions,
	| SpawnerLiveInputName
	| "authStorage"
	| "modelRegistry"
	| "settings"
	| "parentActiveProvider"
	| "mcpManager"
	| "noContextFiles"
	| "parentArtifactManager"
	| "parentTelemetry"
>;

/**
 * The live inputs of a subagent build that `inputs`, a spawner's, give as they are ({@link SPAWNER_LIVE_INPUT_NAMES}),
 * with the subagent's telemetry derived from the spawner's: what a spawn passes from its options, and what a cold
 * revive takes from the live parent's tool session. Each caller adds its own fallbacks and the inputs only it has.
 */
export function spawnerLiveInputs(
	inputs: SubagentSpawnerLiveInputs,
	agent: AgentIdentity,
): Pick<SubagentLiveInputs, SpawnerLiveInputName | "telemetry"> {
	const live: Pick<SubagentLiveInputs, SpawnerLiveInputName> = {};
	for (const name of SPAWNER_LIVE_INPUT_NAMES) Object.assign(live, { [name]: inputs[name] });
	return { ...live, telemetry: subagentTelemetryConfig(inputs.parentTelemetry, agent) };
}

/** The live exact-name `task.agentAccountPools` entry of `agentName`: owner policy, never a spawn-time copy. */
export function liveAgentAccountPools(
	settings: Settings,
	agentName: string | undefined,
): OAuthAccountPools | undefined {
	const agentAccountPools = validateAgentAccountPools(cfgTaskAgentAccountPools.get(settings));
	return agentName !== undefined && Object.hasOwn(agentAccountPools, agentName)
		? agentAccountPools[agentName]
		: undefined;
}

/**
 * Holds each model a per-call worker dispatches to `approve`, then to the effort ceiling for that model: a model that
 * cannot run at or below it is refused. `ceiling` is read at each call, so a ceiling over a live setting is taken as
 * that setting is then.
 */
export function perCallModelAssertion(
	approve: (model: Model) => void,
	ceiling: () => ThinkingLevelCeiling | undefined,
): (model: Model) => void {
	return model => {
		approve(model);
		assertModelFitsTaskEffortCeiling(model, ceiling());
	};
}

/**
 * Holds every request to the active parent provider in offline mode (`allowedProvider`, null where none
 * resolved), and to `approve` where one is given (a per-call worker's grants); undefined where neither
 * applies. Module-level, so the warm revive capture that keeps it pins nothing of the spawn.
 */
export function subagentDispatchAssertion(
	allowedProvider: string | null | undefined,
	approve: ((model: Model) => void) | undefined,
): ((model: Model) => void) | undefined {
	if (allowedProvider === undefined && !approve) return undefined;
	return dispatchModel => {
		if (allowedProvider !== undefined && dispatchModel.provider !== allowedProvider) {
			throw new Error("Offline mode: subagent dispatch must use the active parent provider.");
		}
		approve?.(dispatchModel);
	};
}

/** Holds a per-call worker's request to an approved model that can run at or below the spawn's ceiling for it. */
function perCallDispatchApproval(
	grants: PerCallModelGrants,
	modelRegistry: ModelRegistry,
	ceiling: ThinkingLevelCeiling | undefined,
): (model: Model) => void {
	return perCallModelAssertion(
		model => assertPerCallModelApproved(model, grants, modelRegistry),
		() => ceiling,
	);
}

function subagentModelOptions(
	model: SubagentBuildModel,
	spec: SubagentSpawnSpec,
): Pick<CreateAgentSessionOptions, SubagentModelOptionKeys> {
	switch (model.kind) {
		case "model":
			return { model: model.model, thinkingLevel: model.thinkingLevel };
		case "deferred":
			return {
				model: undefined,
				modelPattern: model.modelPattern,
				modelPatternParentFallback: model.modelPatternParentFallback,
				modelPatternFallbackRole: model.modelPatternFallbackRole,
				modelPatternDefaultFallbackChain: model.modelPatternDefaultFallbackChain,
				thinkingLevel: spec.thinkingLevel ?? undefined,
			};
		case "legacy":
			return {
				model: undefined,
				modelPattern: model.modelPattern,
				modelPatternParentFallback: model.modelPatternParentFallback,
				thinkingLevel: undefined,
			};
	}
}

/** A subagent build's session options from its spawn spec and live inputs, before the session's own. */
function subagentBaseOptions(input: SubagentCreateInput): SubagentBaseOptions {
	const { spec, live } = input;
	const { policy, identity, tools } = spec;
	// A restricted contract keeps MCP, extension paths and custom-tool paths off; the SDK turns IRC off for it.
	// A stored LSP, IRC or MCP value never turns on what the live process has off.
	const restricted = tools.restrictToolNames === true;
	const enableMCP = restricted ? false : narrowedToLive(policy.enableMCP, live.policy.enableMCP);
	return {
		cwd: policy.cwd,
		costGate: live.costGate,
		additionalDirectories: policy.additionalDirectories,
		authStorage: live.authStorage,
		modelRegistry: live.modelRegistry,
		getApiKey: live.getApiKey,
		credentialSourceSessionId: policy.credentialSourceSessionId,
		oauthAccountPools: live.oauthAccountPools,
		inheritedSessionAgents: live.inheritedSessionAgents,
		inheritedNamedSecrets: live.inheritedNamedSecrets,
		inheritedSecretKeyDir: live.inheritedSecretKeyDir,
		...subagentModelOptions(input.model, spec),
		...(spec.perCallModel || live.assertDispatchModel
			? {
					// Every request stays on the active parent provider in offline mode, and a per-call
					// worker's on an approved model that can run at or below the spawn's effort ceiling.
					assertDispatchModel: live.assertDispatchModel,
					...(spec.perCallModel ? { disableModelFallback: true } : {}),
					disableServerSideFallback: true,
				}
			: {}),
		thinkingLevelCeiling: live.thinkingLevelCeiling,
		cacheWarming: policy.cacheWarming,
		toolNames: tools.toolNames,
		mountedToolNames: input.mountedToolNames,
		outputSchema: tools.outputSchema,
		outputSchemaMode: tools.outputSchemaMode,
		restrictToolNames: tools.restrictToolNames,
		allowRestrictedExtensionTools: live.policy.allowRestrictedExtensionTools,
		requireYieldTool: tools.requireYieldTool,
		contextFiles: live.contextFiles,
		noContextFiles: policy.noContextFiles,
		// Subagents never receive AGENTS.md, including from additional workspace roots they rediscover.
		excludeAgentsMd: true,
		skills: live.skills,
		promptTemplates: live.promptTemplates,
		workspaceTree: live.workspaceTree,
		rules: live.rules,
		extensionRoots: live.extensionRoots,
		preloadedExtensionPaths: restricted ? [] : live.preloadedExtensionPaths,
		preloadedPreparedExtensions: live.preloadedPreparedExtensions,
		preloadedCustomToolPaths: restricted ? [] : live.preloadedCustomToolPaths,
		hasUI: false,
		prewalk:
			spec.prewalk && input.prewalkTarget
				? { target: input.prewalkTarget, thinkingLevel: spec.prewalk.thinkingLevel }
				: undefined,
		spawns: policy.spawns,
		taskDepth: policy.taskDepth,
		// The whole spawn tree shares the root session's observability bus, so nested
		// lifecycle/progress/event frames reach its surfaces without leaking into another
		// root session's traffic.
		subagentEventBus: live.subagentEventBus,
		parentHindsightSessionState: live.parentHindsightSessionState,
		parentMnemopiSessionState: live.parentMnemopiSessionState,
		parentTaskPrefix: identity.parentTaskPrefix,
		asyncJobManager: live.asyncJobManager,
		parentAgentId: identity.parentAgentId,
		// The child's own spawns join the same main session's tree.
		rootSessionId: live.rootSessionId,
		agentId: identity.agentId,
		agentDisplayName: identity.agentDisplayName,
		agentName: identity.agentName,
		enableLsp: narrowedToLive(policy.enableLsp, live.policy.enableLsp),
		enableIrc: narrowedToLive(policy.enableIrc, live.policy.enableIrc),
		skipPythonPreflight: policy.skipPythonPreflight,
		enableMCP,
		mcpManager: enableMCP === false ? undefined : live.mcpManager,
		customTools: live.customTools,
		localProtocolOptions: live.localProtocolOptions,
		telemetry: live.telemetry,
	};
}

/** The system prompt builder of a subagent build; module-level, so it holds nothing but its inputs. */
function subagentSystemPrompt(
	inputs: SubagentPromptInputs,
	held: HeldBasePrompt,
	launchWorkPoolYieldItems: readonly WorkPoolYieldItem[] | undefined,
): (defaultPrompt: string[]) => string[] {
	return defaultPrompt => {
		// Until its first model call a revived session sends what the parked session's last call sent:
		// signed thinking is bound to the system prompt, and a changed prefix writes the prompt cache again.
		if (held.blocks) return [...held.blocks];
		// A rebuild that leaves the rest of the prompt unchanged keeps the roster the prompt it replaces
		// showed: peer rows carry each peer's live activity, so a re-collected roster changed the prompt's
		// bytes on every such rebuild and the provider wrote the whole conversation to its prompt cache
		// again. A rebuild whose default blocks changed loses the cached prefix anyway, so it catches the
		// roster up.
		const ircRoster = inputs.ircEnabled
			? (heldIrcRoster(inputs, defaultPrompt) ??
				collectIrcPeerRoster(AgentRegistry.global(), inputs.id, inputs.ircRoot.sessionFile))
			: undefined;
		const subagentPrompt = prompt.render(subagentSystemPromptTemplate, {
			agent: inputs.agentSystemPrompt,
			context: inputs.context,
			planReference: inputs.planReference,
			planReferencePath: inputs.planReferencePath,
			worktree: inputs.worktree,
			cwd: inputs.cwd,
			structured: inputs.structured,
			outputSchema: inputs.outputSchema,
			outputSchemaOverridesAgent: inputs.outputSchemaOverridesAgent,
			// Read the live item set through the registry instead of capturing the session, which
			// would pin its whole graph past park.
			workPoolYieldItems: ownAttachedSession(inputs.id)?.getWorkPoolYieldItems?.() ?? launchWorkPoolYieldItems ?? [],
			ircPeers: ircRoster?.peers ?? [],
			ircParkedCount: ircRoster?.parkedCount ?? 0,
			ircOmittedCount: ircRoster?.omittedCount ?? 0,
			ircSelfId: inputs.ircEnabled ? inputs.id : "",
		});
		if (ircRoster) recordIrcRender(inputs, subagentPrompt, ircRoster);
		// Per-spawn text (context, worktree, IRC roster) goes after the trailing
		// `<project-context>` block so spawns of the same agent share the static
		// prompt prefix as a cache hit.
		return [...defaultPrompt, subagentPrompt];
	};
}

/**
 * Ends a revived session's hold on its base prompt once its first model call is under way; every build
 * after it renders from the spawn's prompt inputs, under the session's own prompt-binding guard.
 */
function releaseHeldPromptAtFirstCall(session: AgentSession, held: HeldBasePrompt): void {
	const unsubscribe = session.subscribe(event => {
		if (event.type !== "message_start" || event.message.role !== "assistant") return;
		held.blocks = undefined;
		unsubscribe();
	});
}

/**
 * A revived session's wake-turn monitor: the spawn's stored wake inputs, reporting on the live event buses and the
 * live wake-job sink.
 */
function revivedWakeOptions(
	spec: SubagentSpawnSpec,
	live: SubagentLiveInputs,
	sessionManager: SessionManager,
): IrcWakeTurnMonitorOptions {
	const { agent, ...wake } = spec.wake;
	return {
		...wake,
		id: spec.prompt.id,
		agent: { ...agent, systemPrompt: spec.prompt.agentSystemPrompt },
		eventBus: live.eventBus,
		subagentEventBus: live.subagentEventBus,
		onWakeJob: live.onWakeJob,
		sessionFile: sessionManager.getSessionFile(),
	};
}

/**
 * The roster the live session's base prompt shows, when that prompt starts with `defaultPrompt`:
 * reusing it then keeps the whole prompt byte-identical. `undefined` before the first render or
 * when the default blocks changed.
 */
function heldIrcRoster(inputs: SubagentPromptInputs, defaultPrompt: readonly string[]): IrcPeerRosterData | undefined {
	const held = ownAttachedSession(inputs.id)?.baseSystemPrompt;
	if (!held || held.length <= defaultPrompt.length) return undefined;
	if (defaultPrompt.some((block, index) => held[index] !== block)) return undefined;
	return held.map(block => inputs.ircRenders.get(block)).find(roster => roster !== undefined);
}

/** Remembers the roster `block` shows, dropping blocks the live session's base prompt no longer holds. */
function recordIrcRender(inputs: SubagentPromptInputs, block: string, roster: IrcPeerRosterData): void {
	const held = ownAttachedSession(inputs.id)?.baseSystemPrompt;
	if (held) pruneIrcRenders(inputs.ircRenders, held);
	inputs.ircRenders.set(block, roster);
}

/**
 * When `session` is disposed, keeps only the rosters its base prompt holds, which the builds after
 * the next warm revive's first model call render again. The base, not the effective prompt: a
 * `before_agent_start` override may rewrite the block, and the revived turn re-runs that hook over
 * the same base.
 */
function trackSubagentIrcRoster(session: AgentSession, ircRenders: Map<string, IrcPeerRosterData>): void {
	session.addDisposer(() => pruneIrcRenders(ircRenders, session.baseSystemPrompt));
}

/** Drops from `ircRenders` the roster of every block that `held`, a base prompt, does not hold. */
function pruneIrcRenders(ircRenders: Map<string, IrcPeerRosterData>, held: readonly string[]): void {
	const kept = new Set(held);
	for (const block of ircRenders.keys()) {
		if (!kept.has(block)) ircRenders.delete(block);
	}
}

/** Re-resolves the IRC roster root a subagent's prompt scopes its peer rows to. */
async function refreshSubagentIrcRoot(inputs: SubagentPromptInputs, sessionManager: SessionManager): Promise<void> {
	if (!inputs.ircEnabled) return;
	const registry = AgentRegistry.global();
	inputs.ircRoot.sessionFile = await ensurePersistedRoster(
		registry,
		sessionManager.getSessionFile() ??
			registry.get(inputs.id)?.sessionFile ??
			registry.get(MAIN_AGENT_ID)?.sessionFile,
	);
}

/** A subagent overlay's own writes and the root compaction thresholds its chain pins. */
export function captureSubagentSettings(settings: SubagentChainSettings): SubagentSettingsSnapshot {
	return { layers: settings.overlayLayers(), rootThresholds: settings[kRootCompactionThresholds] };
}

/**
 * A revived subagent's overlay: `snapshot` restored over `parent`, with LSP checks on its writes turned
 * off where the live `task.enableLsp` is off. A stored overlay that holds them off keeps them off, so
 * they run only where both the spawn and the live process allow them.
 */
function revivedSubagentSettings(
	parent: Settings,
	snapshot: { layers: OverlayLayers; rootThresholds?: RootCompactionThresholds },
): Settings {
	const settings = restoreSubagentSettings(parent, snapshot);
	for (const [id, value] of Object.entries(subagentLspWritethroughSettings(parent) ?? {})) {
		lookupSetting(id)?.override(settings, value);
	}
	return settings;
}

/**
 * The subagent overlay `snapshot` holds, restored over `parent`, each stored setting checked as `overlay()`
 * checks its overrides. It is derived whatever `snapshot` says: every spawn writes a derived overlay, and a
 * stored one (a transcript's) never becomes grant authority.
 *
 * @throws Error when the overlay names an unknown setting or holds a value its definition rejects.
 */
export function restoreSubagentSettings(
	parent: Settings,
	snapshot: { layers: OverlayLayers; rootThresholds?: RootCompactionThresholds },
): Settings {
	const settings: SubagentChainSettings = parent.restoreOverlay({ ...snapshot.layers, derived: true });
	settings[kRootCompactionThresholds] = snapshot.rootThresholds;
	return settings;
}

/**
 * Descriptors of the spawn's custom tools for its spawn spec: those carried in with the options
 * when the tools crossed into a worker, else those recorded on this thread. A tool with neither is
 * left out of the spec, so a revive from the spec cannot build it again.
 */
function spawnSpecCustomTools(id: string, options: ExecutorOptions): EvalToolDescriptor[] {
	const descriptors: EvalToolDescriptor[] = [];
	for (const tool of options.customTools ?? []) {
		const descriptor =
			options.customToolDescriptors?.find(carried => carried.name === tool.name) ?? evalToolDescriptor(tool);
		if (descriptor) {
			descriptors.push(descriptor);
		} else {
			logger.warn("Subagent custom tool has no eval descriptor; its spawn spec leaves it out", {
				id,
				tool: tool.name,
			});
		}
	}
	return descriptors;
}

/** Keeps `cache.pendingCacheCandidate` current with `session`'s manager stash until it is disposed. */
function trackSubagentPendingCandidate(session: AgentSession, cache: WarmReviveCache): void {
	session.addDisposer(() => {
		const manager = session.sessionManager;
		// An already-persisted header is the carrier a revive reconstitutes from —
		// only an unpromoted stash must be carried, so a header stripped on disk
		// (a deliberate drop of persisted affinity) cannot resurrect it.
		cache.pendingCacheCandidate =
			manager.getHeader()?.taskPromptCacheKey === undefined ? manager.getTaskSiblingCandidate() : undefined;
	});
}

/** Keeps `cache.settings` current with `session`'s overlay writes until the session is disposed. */
function trackSubagentSettings(session: AgentSession, cache: WarmReviveCache): void {
	session.addDisposer(() => {
		cache.settings = captureSubagentSettings(session.settings);
	});
}

/**
 * Runs `before_agent_start` once on a revived subagent's rebuilt extensions. Its wake turns are
 * agent-initiated and skip the hook, so a tool an extension registers from it, as it did at the
 * parked session's first prompt, would never come back. The result is dropped: the transcript
 * already holds what the parked session's turns added.
 */
export async function replayRevivedAgentStart(session: AgentSession): Promise<void> {
	await session.extensionRunner?.emitBeforeAgentStart("", undefined, session.baseSystemPrompt, "revive");
}

/**
 * Reopens a parked subagent's transcript for a revive. Park closed the JSONL writer, so this takes the
 * single-writer lock cleanly and restores the full message history (createAgentSession →
 * agent.replaceMessages); a transcript truncated to its header and session_init is refused.
 */
export async function reopenParkedSubagent(id: string, sessionFile: string): Promise<SessionManager> {
	const reopened = await SessionManager.open(sessionFile, undefined, undefined, {
		suppressBreadcrumb: true,
		throwIfMissing: true,
	});
	if (!hasConversationalHistory(reopened.getEntries())) {
		await reopened.close();
		throw new Error(
			`Cannot revive subagent "${id}": session file "${sessionFile}" has no message history ` +
				`(truncated to header/session_init). The agent was not revived.`,
		);
	}
	return reopened;
}

/**
 * The models one revive's stored identities (`formatModelStringWithRouting`) name, among every model the
 * registry holds whose provider the live settings leave enabled: the one place a revive holds a model to
 * `disabledProviders`. At the revive's first identity the registry does not hold, the registry's discovery
 * runs and the identity is resolved again; a later miss of the same revive waits on that discovery rather
 * than starting another. An identity the registry holds under a disabled provider resolves to nothing at
 * once: no discovery can make it resolve.
 */
export class RevivedModels {
	readonly #modelRegistry: ModelRegistry;
	readonly #settings: Settings;
	#discovery: Promise<void> | undefined;

	/**
	 * `settings`: the live settings, whose `disabledProviders` a model must not belong to. `discoveryRan`: an
	 * earlier step of the same revive, on another thread, already ran the discovery.
	 */
	constructor(modelRegistry: ModelRegistry, settings: Settings, discoveryRan = false) {
		this.#modelRegistry = modelRegistry;
		this.#settings = settings;
		if (discoveryRan) this.#discovery = Promise.resolve();
	}

	/** Whether this revive ran the registry's discovery. */
	get discoveryRan(): boolean {
		return this.#discovery !== undefined;
	}

	/**
	 * The model `identity` names; undefined when the registry holds none after its discovery ran, or when the
	 * model it holds belongs to a disabled provider.
	 */
	async resolve(identity: string): Promise<Model | undefined> {
		let held = resolveSpawnModelIdentity(identity, this.#modelRegistry);
		if (!held) {
			await this.#discover();
			held = resolveSpawnModelIdentity(identity, this.#modelRegistry);
		}
		return this.#enabled(held);
	}

	/**
	 * The spawn's own message for a model the registry does not know, its hint drawn, as the spawn draws it,
	 * from the models of the providers the live settings leave enabled.
	 */
	notFoundMessage(identity: string): string {
		return modelNotFoundMessage(
			[identity],
			enabledProviderModels(this.#modelRegistry.getAll(), disabledProviderIds(this.#settings)),
		);
	}

	/** The registry's discovery, once per revive: started where this revive started none, else the one it started. */
	#discover(): Promise<void> {
		if (!this.#discovery) {
			this.#modelRegistry.refreshInBackground("online-if-uncached");
			this.#discovery = this.#modelRegistry.awaitBackgroundRefresh();
		}
		return this.#discovery;
	}

	/** `model`, where the live settings leave its provider enabled. */
	#enabled(model: Model | undefined): Model | undefined {
		return model && !disabledProviderIds(this.#settings).has(model.provider) ? model : undefined;
	}
}

/**
 * The thinking level a revive without a model switch starts at: the spawn's (`spawnLevel`), unless the branch records
 * a thinking level change after the spawn's `session_init` that no retry-fallback hop wrote (an effort set on the
 * live session, `agent://<id>/effort`), whose selector the newest such change gives. A hop writes its level right
 * after its `model_change`; a revive never starts at a hop's level, since the revived session has no active fallback
 * to return from. A branch that holds no `session_init` (a fork that left the spawn's off) gives no level, so the SDK
 * restores the transcript's own.
 */
export function revivedThinkingLevel(
	sessionManager: SessionManager,
	spawnLevel: ConfiguredThinkingLevel | undefined,
): ConfiguredThinkingLevel | undefined {
	const branch = sessionManager.getBranch();
	const spawn = branch.findIndex(entry => entry.type === "session_init");
	if (spawn < 0) return undefined;
	let level = spawnLevel;
	for (let index = spawn + 1; index < branch.length; index++) {
		const entry = branch[index];
		if (entry?.type !== "thinking_level_change") continue;
		const previous = branch[index - 1];
		if (previous?.type === "model_change" && previous.role === EPHEMERAL_MODEL_CHANGE_ROLE) continue;
		level = parseConfiguredThinkingLevel(entry.configured ?? entry.thinkingLevel ?? "off") ?? level;
	}
	return level;
}

/**
 * The model a revive whose build holds a model starts on: `held`, the one its session started on (a warm
 * revive) or the one a cold revive prepared from the spawn spec. A session-local switch since the spawn (a
 * prewalk handoff) owns the model and effort: the revive starts on the switched model where the registry
 * serves it, its provider has a credential, the build's dispatch guard passes it (offline mode's provider) and it
 * fits the effort ceiling, else on the held one with a warning that names the cause, and the transcript restores
 * the effort. Without a switch, the level is {@link revivedThinkingLevel}'s, but for a held level
 * (`levelHeld`: the lowest effort of a model above the ceiling), which stays. The spawn's prewalk stays
 * configured; the coordinator sees it was spent. A per-call worker never switches models and keeps its stored
 * effort. `discoveryRan`: an earlier step of the same revive already ran the registry's discovery.
 */
export async function switchedOrHeldModel(
	build: Pick<SubagentCreateInput, "spec" | "live" | "sessionManager">,
	held: ExplicitBuildModel,
	discoveryRan = false,
): Promise<ExplicitBuildModel> {
	const { spec, live, sessionManager } = build;
	if (spec.perCallModel) return held;
	const switched = sessionManager.getSessionLocalModelChange()?.model;
	if (switched === undefined) {
		return held.levelHeld
			? held
			: { ...held, thinkingLevel: revivedThinkingLevel(sessionManager, held.thinkingLevel) };
	}
	const models = new RevivedModels(live.modelRegistry, live.settingsParent, discoveryRan);
	const model = await models.resolve(switched);
	const ceiling = live.thinkingLevelCeiling;
	const reason = unusableModelReason(models, live.modelRegistry, switched, model, ceiling, live.assertDispatchModel);
	if (reason === undefined) return { kind: "model", model, thinkingLevel: undefined };
	logger.warn(reason, {
		subagent: spec.prompt.id,
		model: held.model ? formatModelStringWithRouting(held.model) : undefined,
	});
	return held;
}

/**
 * Lifecycle reviver for a parked subagent: a cache in front of {@link reviveSubagentSession}, which it
 * calls with the spawn spec, the live inputs and the cache it kept from the spawn. Isolated runs keep
 * their worktree for the same lifecycle, so they use this path too. Built at module scope and handed
 * nothing but `capture`: JSC keeps an enclosing function's `arguments` reachable from its arrow
 * closures, so any extra parameter would be pinned.
 */
function createWarmSubagentReviver(capture: WarmReviveCapture): AgentReviver {
	return async expectedAgentRef => {
		const reopened = await reopenParkedSubagent(capture.spec.prompt.id, capture.sessionFile);
		const { spec, live, cache } = capture;
		// The stash died with the parked manager: hand the pending, never-promoted
		// family candidate to the fresh one so the first eligible request after
		// revival still finds and persists it.
		if (cache.pendingCacheCandidate !== undefined) {
			reopened.setTaskSiblingCandidate(cache.pendingCacheCandidate);
		}
		const held: ExplicitBuildModel = {
			kind: "model",
			model: cache.model,
			thinkingLevel: spec.thinkingLevel ?? undefined,
		};
		return reviveSubagentSession({
			spec,
			live,
			sessionManager: reopened,
			model: await switchedOrHeldModel({ spec, live, sessionManager: reopened }, held),
			prewalkTarget: cache.prewalkTarget,
			settings: cache.settings,
			expectedAgentRef,
			heldInit: extractSessionInit(reopened.getEntries()),
			cache,
			mountedToolNames: spec.tools.mountedToolNames,
		});
	};
}

/**
 * Run a single agent. On the main thread with worker mode on, the pool places
 * the whole run on this thread or in a pooled subagent worker (the child
 * session is homed where it runs), by how many subagents run at once;
 * otherwise — worker mode off, or already inside a worker, so nested spawns
 * stay in their worker — it runs on this thread. Worker mode is read from
 * `options.settings`; a call without settings runs here.
 */
export async function runSubprocess(options: ExecutorOptions): Promise<SingleResult> {
	const pool = isMainThread() && options.settings ? subagentWorkerPool(options.settings) : undefined;
	return pool ? runSubprocessPlaced(pool, options, runSubprocessOnThisThread) : runSubprocessOnThisThread(options);
}

/** A routed {@link runSubprocess} call as it crosses into a worker. */
export interface SubagentRunRequest {
	/** The caller's options, after `bridgeIntegrationOptions`. */
	readonly options: SubagentRunOptions;
	/** Root compaction thresholds tagged on `options.settings` (a symbol property, which never crosses). */
	readonly rootThresholds: RootCompactionThresholds | undefined;
}

/** Package `options` for a worker, carrying what the settings' symbol tag holds explicitly. */
export function subagentRunRequest(options: SubagentRunOptions): SubagentRunRequest {
	const settings: SubagentChainSettings | undefined = options.settings;
	return { options, rootThresholds: settings?.[kRootCompactionThresholds] };
}

/** Worker entry of a routed run: re-tag the settings mirror, then run here. */
export function runSubagentRunRequest(request: SubagentRunRequest): Promise<SingleResult> {
	const settings: SubagentChainSettings | undefined = request.options.settings;
	if (settings && request.rootThresholds) settings[kRootCompactionThresholds] = request.rootThresholds;
	return runSubprocessOnThisThread(request.options);
}

/**
 * Run a single agent on the calling thread: create the child session here, drive and
 * monitor it, and finalize its lifecycle. {@link runSubprocess} routes here.
 */
async function runSubprocessOnThisThread(options: SubagentRunOptions): Promise<SingleResult> {
	const {
		cwd,
		agent,
		task,
		assignment,
		index,
		id,
		worktree,
		modelOverride,
		modelRole,
		thinkingLevel,
		outputSchema,
		enableLsp,
		signal,
		onProgress,
	} = options;
	const cleanupGraceMs = options.cleanupGraceMs ?? TASK_ABORT_CLEANUP_GRACE_MS;
	const structured = usesYield(outputSchema);
	const startTime = Date.now();
	// Set by the session's onFirstChatDispatch hook the first time the agent
	// loop dispatches a chat request to the provider — the launch-complete boundary.
	let firstChatDispatchAt: number | undefined;

	// Check if already aborted
	if (signal?.aborted) {
		return {
			index,
			id,
			agent: agent.name,
			agentSource: agent.source,
			task,
			assignment,
			description: options.description,
			exitCode: 1,
			output: "",
			stderr: "Cancelled before start",
			truncated: false,
			durationMs: 0,
			tokens: 0,
			requests: 0,
			modelOverride,
			modelRole,
			error: "Cancelled before start",
			aborted: true,
			abortReason: "Cancelled before start",
		};
	}

	// Set up artifact paths and write input file upfront if artifacts dir provided
	let subtaskSessionFile: string | undefined;
	if (options.artifactsDir) {
		subtaskSessionFile = path.join(options.artifactsDir, `${id}.jsonl`);
	}

	const settings = options.settings ?? Settings.isolated();
	// Per-agent advisor: the agent definition's `advisor` frontmatter or the
	// `task.agentAdvisor` settings override (agent name → "on"/"off"/model
	// pattern) pairs the spawned session with an advisor. Subagents default to
	// no advisor (createSubagentSettings forces `advisor.enabled` off); an
	// explicit model pattern is expanded against this owner's roles (a nested
	// spawn's owner is its parent subagent) and lands on the child's
	// `modelRoles.advisor`. The expanded pattern is also what the session
	// contract persists, so cold revival under root settings reuses it.
	const advisorSelection = resolveAgentAdvisorSelection({
		settingsOverride: cfgTaskAgentAdvisor.get(settings)[agent.name],
		agentAdvisor: agent.advisor,
	});
	const advisorRolePattern = advisorSelection?.model
		? resolveAgentAdvisorRolePattern(advisorSelection.model, settings)
		: undefined;
	const overrides: SubagentOverlayOverrides = {
		...compactionThresholdSettings(options.compactionThresholdOverride),
		...subagentLspWritethroughSettings(settings),
	};
	if (agent.readSummarize === false) overrides["read.summarize.enabled"] = false;
	if (agent.memory === false) Object.assign(overrides, MEMORY_OFF_SETTINGS);
	// Isolated runs must not expose roots outside the worktree.
	if (worktree !== undefined) overrides["workspace.additionalDirectories"] = [];
	if (advisorSelection) overrides["advisor.enabled"] = true;
	if (advisorRolePattern) overrides.modelRoles = { ...settings.getModelRoles(), advisor: advisorRolePattern };
	const subagentSettings = createSubagentSettings(settings, overrides, options.parentServiceTier);
	const maxRecursionDepth = cfgTaskMaxRecursionDepth.get(settings);
	const maxRuntimeMs = Math.max(0, Math.trunc(Number(options.maxRuntimeMs ?? cfgTaskMaxRuntimeMs.get(settings)) || 0));
	// TTL before an adopted idle subagent is parked by the lifecycle manager.
	// <= 0 disables parking (the session stays live until process teardown).
	const agentIdleTtlMs = Math.trunc(Number(cfgTaskAgentIdleTtlMs.get(settings)) || 0);
	const { softRequestBudget, softRequestBudgetNotice } = softRequestBudgetFor(agent.name, settings);
	const parentDepth = options.taskDepth ?? 0;
	const childDepth = parentDepth + 1;
	const restrictToolNames = options.restrictToolNames === true;
	const atMaxDepth = maxRecursionDepth >= 0 && childDepth >= maxRecursionDepth;

	// Add tools if specified. Unstructured runs never get `yield`, even when
	// the frontmatter lists it.
	let toolNames: string[] | undefined;
	if (agent.tools) {
		toolNames = structured ? agent.tools : agent.tools.filter(name => name !== "yield");
		// Auto-include task tool if spawns defined but task not in tools
		if (agent.spawns !== undefined && !toolNames.includes("task") && !atMaxDepth) {
			toolNames = [...toolNames, "task"];
		}
	}

	if (atMaxDepth && toolNames?.includes("task")) {
		toolNames = toolNames.filter(name => name !== "task");
	}
	if (toolNames?.includes("exec")) {
		const backends = resolveEvalBackends({ settings } as ToolSession);
		const expanded = toolNames.filter(name => name !== "exec");
		if (backends.python || backends.js) expanded.push("eval");
		expanded.push("bash");
		toolNames = Array.from(new Set(expanded));
	}
	// Agents that can start background work (`task`, `bash`) need `wait` to block on it;
	// without it they `sleep`. Runs after `exec` expansion and the max-depth `task` strip.
	// `createTools` still drops it when no wake source (async/IRC/services) is enabled.
	// Restricted sessions own their explicit list and are never widened.
	if (
		toolNames &&
		!options.restrictToolNames &&
		!toolNames.includes("wait") &&
		(toolNames.includes("task") || toolNames.includes("bash"))
	) {
		toolNames = [...toolNames, "wait"];
	}
	// Inbound steering works without messaging; outbound peer coordination requires write.
	const ircEnabled =
		options.enableIrc !== false &&
		isIrcEnabled(subagentSettings, childDepth) &&
		(toolNames === undefined || toolNames.includes("write"));

	const modelPatterns = normalizeModelPatterns(modelOverride ?? agent.model);
	const sessionFile = subtaskSessionFile ?? null;
	const spawnsEnv = atMaxDepth
		? ""
		: agent.spawns === undefined
			? ""
			: agent.spawns === "*"
				? "*"
				: agent.spawns.join(",");

	const lspEnabled = enableLsp ?? true;
	const skipPythonPreflight = Array.isArray(toolNames) && !toolNames.includes("eval");

	const completionProbe = isCompletionProbeEnabled(settings, parentDepth);
	const monitor = createSubagentRunMonitor({
		index,
		id,
		agent,
		task,
		assignment,
		description: options.description,
		modelRegistry: options.modelRegistry,
		settings,
		parentActiveModelPattern: options.parentActiveModelPattern,
		parentActiveProvider: options.parentActiveProvider,
		journalTaskLabel: options.journalTaskLabel,
		modelOverride,
		modelRole,
		modelRoute: options.modelRoute,
		signal,
		onProgress,
		onToolResult: options.onToolResult,
		eventBus: options.eventBus,
		subagentEventBus: options.subagentEventBus,
		parentToolCallId: options.parentToolCallId,
		detached: options.detached,
		sessionFile: subtaskSessionFile,
		softRequestBudget,
		softRequestBudgetNotice,
		maxRuntimeMs,
		completionProbe,
	});
	const progress = monitor.progress;
	let unsubscribe: (() => void) | null = null;
	// Until the run's result is final, an IRC message waits for its own wake
	// turn instead of one this run's monitor would take as the result.
	let releaseIrcWakes: (() => void) | undefined;
	let registryAbortUnsubscribe: (() => void) | null = null;
	let reviveSession: AgentReviver | null = null;
	const wakeOptions: IrcWakeTurnMonitorOptions = {
		id,
		index,
		agent,
		completionProbe,
		description: options.description,
		modelOverride,
		modelRole,
		eventBus: options.eventBus,
		subagentEventBus: options.subagentEventBus,
		parentToolCallId: options.parentToolCallId,
		onWakeJob: options.onWakeJob,
		sessionFile: subtaskSessionFile,
		maxRuntimeMs,
		softRequestBudget,
		softRequestBudgetNotice,
		outputSchema,
		outputSchemaMode: options.outputSchemaMode,
		outputSchemaSource: options.outputSchemaSource,
		artifactsDir: options.artifactsDir,
	};

	/**
	 * The launch reservation of `id` this run took, and the registry holding it (a caller's, `options.launchReservation`,
	 * stays the caller's to release). The run holds it until nothing of the run can still write or delete anything
	 * under the id: until its late cleanups settle, else to its end.
	 */
	let heldReservation: { registry: AgentRegistryApi; token: string } | undefined;
	/** Settles once every cleanup the run deferred past its deadline has settled; unset when it deferred none. */
	let lateCleanupsSettled: Promise<void> | undefined;

	const runSubagent = async (): Promise<FinalizeRunArgs["done"]> => {
		const sessionAbortController = new AbortController();
		const abortSignal = monitor.abortSignal;
		let exitCode = 0;
		let error: string | undefined;
		let aborted = false;
		let abortReasonText: string | undefined;
		let refused = false;
		const checkAbort = () => {
			if (abortSignal.aborted) {
				throw new ToolAbortError();
			}
		};
		const awaitAbortable = <T>(promise: Promise<T>): Promise<T> => raceAbort(promise, abortSignal, checkAbort);
		// Launch-latency phase marks (performance.now()); read by the debug log
		// emitted before this closure returns. Left undefined when setup throws
		// before reaching the phase, which itself localizes the cost.
		const perfStart = performance.now();
		let resolvedAt: number | undefined;
		let sessionOpenedAt: number | undefined;
		let sessionCreatedAt: number | undefined;
		let readyAt: number | undefined;

		try {
			checkAbort();
			// Pin authStorage to modelRegistry.authStorage — mirrors the createAgentSession invariant.
			const registryFromParent = options.modelRegistry !== undefined;
			const modelRegistry =
				options.modelRegistry ??
				new ModelRegistry(options.authStorage ?? (await awaitAbortable(discoverAuthStorage())));
			const authStorage = modelRegistry.authStorage;
			if (options.authStorage && options.authStorage !== authStorage) {
				throw new Error(
					"options.authStorage and options.modelRegistry.authStorage must be the same instance when both are provided",
				);
			}
			checkAbort();
			if (!registryFromParent) {
				modelRegistry.refreshInBackground();
			} else {
				logger.debug("runSubagent: reusing parent modelRegistry; skipping refresh");
			}
			checkAbort();

			if (options.perCallModelGrants) {
				await awaitAbortable(modelRegistry.awaitBackgroundRefresh());
			}
			const allowedProvider = cfgOffline.get(settings)
				? (options.parentActiveProvider ??
					(options.parentActiveModelPattern
						? resolveModelOverride([options.parentActiveModelPattern], modelRegistry, settings).model?.provider
						: undefined) ??
					null)
				: undefined;
			const configuredModelPatterns = resolveConfiguredModelPatterns(modelPatterns, settings);
			const inheritedRetryFallbackChain =
				configuredModelPatterns.length === 1
					? resolveSubagentInheritedRetryFallbackChain(
							subagentSettings,
							modelRegistry,
							modelRole ?? resolveExplicitModelRole(modelPatterns, subagentSettings),
						)
					: undefined;
			const {
				model,
				thinkingLevel: resolvedThinkingLevel,
				explicitThinkingLevel,
				authFallbackUsed,
				warning: modelResolutionWarning,
			} = await awaitAbortable(
				resolveModelOverrideWithAuthFallback(
					modelPatterns,
					options.parentActiveModelPattern,
					modelRegistry,
					settings,
					id,
					{ exactOnly: !!options.perCallModelGrants, allowedProvider },
				),
			);
			if (cfgOffline.get(settings) && !model) {
				throw new Error("Offline mode: no subagent model is available on the active parent provider.");
			}
			if (options.perCallModelGrants && !model) {
				throw new PerCallModelError(
					`Requested exact model ${JSON.stringify(modelPatterns)} is unavailable. Use an exact provider/model[:level] selector; do not substitute another model.`,
				);
			}
			if (modelResolutionWarning) {
				logger.warn("Subagent model resolution warning", {
					warning: modelResolutionWarning,
					requested: modelPatterns,
				});
			}
			if (authFallbackUsed && model) {
				logger.warn("Subagent model has no working credentials; falling back to parent session model", {
					requested: modelPatterns,
					parentModel: options.parentActiveModelPattern,
					resolvedProvider: model.provider,
					resolvedModel: model.id,
				});
			}
			// Preflight skips these checks while the registry is cold, so hold the model
			// a per-call child actually starts on to them before its session exists.
			if (options.perCallModelGrants && model) {
				assertPerCallModelApproved(model, options.perCallModelGrants, modelRegistry);
			}
			// The tagged or exact-name override tier dispatch resolved for this
			// agent. The session evaluates it against its final model —
			// including patterns only it can resolve — so a concrete tier lands on
			// exactly that model's family, and persists the result (even empty) so
			// hot and cold revival restore it instead of re-deriving `tier.subagent`.
			const serviceTierOverride = options.serviceTierOverride;
			const resolveServiceTierByFamily =
				serviceTierOverride === undefined
					? undefined
					: (resolvedModel: Model | undefined) =>
							resolveAgentServiceTierOverride(
								serviceTierOverride,
								resolvedModel,
								inheritedSubagentServiceTiers(settings, options.parentServiceTier),
							);
			const retryFallbackRole = installSubagentRetryFallbackChain({
				settings: subagentSettings,
				id,
				candidates: resolveSubagentRetryFallbackCandidates(modelPatterns, modelRegistry, subagentSettings).filter(
					candidate => allowedProvider === undefined || candidate.model.provider === allowedProvider,
				),
				inheritedFallbackChain:
					allowedProvider === undefined
						? inheritedRetryFallbackChain
						: inheritedRetryFallbackChain?.filter(entry => {
								const candidate = resolveModelOverride([entry], modelRegistry, subagentSettings).model;
								return candidate?.provider === allowedProvider;
							}),
				model,
				authFallbackUsed,
			});
			if (retryFallbackRole) {
				logger.debug("Configured subagent runtime model fallback chain", {
					role: retryFallbackRole,
					requested: modelPatterns,
				});
			}
			if (model?.contextWindow && model.contextWindow > 0) {
				progress.contextWindow = model.contextWindow;
			}
			// Caller-requested coarse effort maps onto the resolved model's
			// supported range, then respects the operator-configured ceiling.
			// Undefined (no effort, or no controllable effort surface) falls
			// through to the normal selectors below.
			// The ceiling outlives initial resolution: it rides into the session so
			// retry-fallback recovery can never clamp effort back up past it.
			// A per-call `model` is caller-chosen too, so its `:level` is held to the same
			// ceiling, and a model whose lowest effort is above it fails the spawn
			// exactly as an `effort` hint does.
			// `task.maxEffortByModel` lowers the ceiling per model, so the session keeps
			// the resolver and re-derives it for whichever model a fallback lands on.
			const spawnEffortCeiling =
				options.effort !== undefined || options.perCallModelGrants ? taskEffortCeiling(settings) : undefined;
			const modelEffortCeiling = effortCeilingFor(spawnEffortCeiling, model);
			if (model) assertModelFitsTaskEffortCeiling(model, spawnEffortCeiling);
			// A per-call `model`'s explicit `:level` comes from the same caller as
			// `effort` and is the more precise of the two, so it wins; `:auto`
			// names no level and leaves the hint in charge.
			const perCallLevel =
				options.callerSelectedModel && explicitThinkingLevel && resolvedThinkingLevel !== AUTO_THINKING;
			const effortLevel =
				options.effort !== undefined && !perCallLevel
					? resolveTaskEffortLevel(model, options.effort, modelEffortCeiling)
					: undefined;
			const explicitLevel =
				explicitThinkingLevel && resolvedThinkingLevel !== AUTO_THINKING
					? clampThinkingLevelToCeiling(model, resolvedThinkingLevel, modelEffortCeiling)
					: resolvedThinkingLevel;
			if (model) {
				const displayLevel = effortLevel ?? (explicitThinkingLevel ? explicitLevel : undefined);
				progress.resolvedModelIdentity = formatModelStringWithRouting(model);
				progress.resolvedThinkingLevel = displayLevel;
				progress.resolvedModel =
					displayLevel !== undefined
						? formatModelSelectorValue(progress.resolvedModelIdentity, displayLevel)
						: progress.resolvedModelIdentity;
			}
			// Precedence: per-call `:level` > caller `effort` > explicit `:level`
			// suffix on the resolved model pattern > agent-definition default
			// (e.g. task's `auto`) > pattern-derived level.
			const effectiveThinkingLevel =
				effortLevel ?? (explicitThinkingLevel ? explicitLevel : (thinkingLevel ?? resolvedThinkingLevel));
			resolvedAt = performance.now();
			const effectiveCwd = worktree ?? cwd;
			// This launch is a fresh spawn (it passes `expectedAgentRef: null`). Before the transcript opens (opening
			// a missing one writes it and claims a lease for a new session), it reserves the id in main's registry, or
			// confirms the caller's reservation, and asks whether the id is free while it holds that, so no second
			// launch of the id passes in between. Session creation checks again.
			const registry = AgentRegistry.global();
			const reservation = registry.reserveLaunch(id, options.launchReservation);
			if (reservation === undefined) {
				refused = true;
				throw new AgentIdOwnedError(id);
			}
			if (options.launchReservation === undefined) heldReservation = { registry, token: reservation };
			if (!(await freeAgentIdForSpawn(registry, id))) {
				refused = true;
				throw new AgentIdOwnedError(id);
			}
			const sessionManagerPromise = sessionFile
				? SessionManager.open(sessionFile, undefined, undefined, {
						initialCwd: effectiveCwd,
						parentSession: options.sessionFile ?? undefined,
						suppressBreadcrumb: true,
					})
				: Promise.resolve(SessionManager.inMemory(effectiveCwd));
			// Setup below can fail before this promise's consumption boundary.
			// Observe rejection immediately while preserving it for the later await.
			sessionManagerPromise.catch(() => {});

			// The subagent's telemetry derives from the parent's, under its own agent identity.
			const subagentAgentIdentity: AgentIdentity = { id, name: agent.name, description: agent.description };
			const subagentTelemetry = subagentTelemetryConfig(options.parentTelemetry, subagentAgentIdentity);

			// Per-agent prewalk: the agent definition's `prewalk` frontmatter or the
			// `task.agentPrewalk` settings override hands the subagent off to a
			// fast/cheap target at its first edit/write — the same mechanism as the
			// session-level --prewalk. The bundled generic `task` agent has no
			// frontmatter default; the `task.prewalk` toggle (default off) arms it.
			// Resolution failures skip prewalk instead of failing the spawn. A per-call
			// worker never switches models, so it never prewalks.
			// `task.agentPrewalkAuto` (same "on"/"off"/pattern grammar; "on" targets
			// `prewalk.autoTarget`) asks the judge per assignment when nothing arms
			// unconditionally. The judgment runs only after the target is known to be
			// usable; a non-arming or failed judgment leaves the spawn without prewalk.
			// A tool list without any hand-off tool (a read-only agent, a plan-mode
			// spawn) never reaches the hand-off, so it never prewalks either.
			const perCallModelGrants = options.perCallModelGrants;
			let prewalk: Prewalk | undefined;
			const judgmentUsage: JudgmentUsage[] = [];
			const canPrewalk = !perCallModelGrants && (toolNames === undefined || canArmPrewalkHandoff(toolNames));
			const unconditionalPattern = !canPrewalk
				? undefined
				: resolveAgentPrewalkPattern({
						settingsOverride: cfgTaskAgentPrewalk.get(settings)[agent.name],
						agentPrewalk: resolveAgentPrewalkDefault(agent, cfgTaskPrewalk.get(settings)),
					});
			const autoEntry =
				unconditionalPattern === undefined && canPrewalk && !restrictToolNames
					? cfgTaskAgentPrewalkAuto.get(settings)[agent.name]?.trim()
					: undefined;
			const autoTarget = cfgPrewalkAutoTarget.get(settings);
			const autoPattern = autoEntry
				? resolveAgentPrewalkPattern({
						settingsOverride: autoEntry,
						// A subagent never moves to a planner, so there is no starting model to hand back to.
						agentPrewalk: autoTarget === PREWALK_INITIAL_TARGET ? cfgPrewalkAutoTarget.default : autoTarget,
					})
				: undefined;
			const prewalkPattern = unconditionalPattern ?? autoPattern;
			if (prewalkPattern) {
				await awaitAbortable(modelRegistry.awaitBackgroundRefresh());
				const resolvedPrewalk = resolveModelOverride([prewalkPattern], modelRegistry, settings);
				const target = resolvedPrewalk.model;
				if (!target || !modelRegistry.hasConfiguredAuth(target)) {
					logger.warn("Subagent prewalk target unavailable; skipping prewalk", {
						agent: agent.name,
						pattern: prewalkPattern,
						warning: resolvedPrewalk.warning,
					});
				} else if (prewalkWouldBeNoop(model, effectiveThinkingLevel, target, resolvedPrewalk.thinkingLevel)) {
					// Same model AND same effective thinking level: switching would only
					// inject the plan/checklist nudges for no gain — skip. An effort-only
					// delta on the same model still arms (it is a real cheapening hand-off).
					logger.debug("Subagent prewalk target matches starting model and thinking level; skipping prewalk", {
						agent: agent.name,
						pattern: prewalkPattern,
					});
				} else {
					const armed =
						unconditionalPattern !== undefined ||
						(await awaitAbortable(
							judgeSubagentAutoPrewalk(assignment?.trim() || task, agent.name, {
								settings,
								registry: modelRegistry,
								sessionModel: model,
								sessionId: id,
								signal: abortSignal,
								onUsage: usage => judgmentUsage.push(usage),
								telemetry: subagentTelemetry,
							}),
						));
					if (armed) prewalk = { target, thinkingLevel: resolvedPrewalk.thinkingLevel };
				}
			}

			const enableMCP = !restrictToolNames && (options.enableMCP ?? true);

			if (options.parentTelemetry) {
				const parentTelemetryHandle = resolveTelemetry(
					options.parentTelemetry,
					options.parentTelemetry.conversationId,
				);
				recordHandoff(parentTelemetryHandle, {
					fromAgent: options.parentTelemetry.agent,
					toAgent: subagentAgentIdentity,
				});
			}
			// The spawner's objects: the live inputs of this build and of its warm revives.
			const live: SubagentLiveInputs = {
				...spawnerLiveInputs(options, subagentAgentIdentity),
				authStorage,
				modelRegistry,
				oauthAccountPools: options.oauthAccountPools,
				assertDispatchModel: subagentDispatchAssertion(
					allowedProvider,
					perCallModelGrants
						? perCallDispatchApproval(perCallModelGrants, modelRegistry, spawnEffortCeiling)
						: undefined,
				),
				subagentEventBus: options.subagentEventBus,
				// `main`'s ceiling of this spawn: the session's, and a warm revive's, as `main`'s revive in memory keeps it.
				thinkingLevelCeiling: spawnEffortCeiling,
				mcpManager: options.mcpManager,
				customTools: options.customTools,
				settingsParent: settings,
				eventBus: options.eventBus,
				// A warm revive's later turns report on the call that spawned the subagent, as its first run's do.
				onWakeJob: options.onWakeJob,
				parentArtifactManager: options.parentArtifactManager,
				// The main session whose tree the child joins; a warm revive builds from these live inputs too.
				rootSessionId: options.rootSessionId,
				// The spawner applied its process's LSP/IRC/MCP policy to the spec; restricted extension-tool
				// admission stays live owner policy, never stored in a transcript.
				policy: {
					allowRestrictedExtensionTools: options.allowRestrictedExtensionTools,
				},
			};

			const { normalized: normalizedOutputSchema } = normalizeSchema(outputSchema);
			// What the spawn decided, as its spawn spec stores it: every build of this subagent, its
			// revives included, starts from it.
			const specInputs: SpawnSpecInputs = {
				options: {
					cwd: effectiveCwd,
					additionalDirectories: worktree !== undefined ? undefined : options.additionalDirectories,
					credentialSourceSessionId: options.credentialSourceSessionId,
					noContextFiles: options.noContextFiles,
					enableLsp: lspEnabled,
					// Bridge long tool waits (a third of them happen in subagents), but never
					// warm after the subagent settles; the user's `off` still wins.
					cacheWarming: "streaming",
					enableIrc: options.enableIrc,
					enableMCP,
					skipPythonPreflight,
					spawns: spawnsEnv,
					taskDepth: childDepth,
					agentId: id,
					agentName: agent.name,
					agentDisplayName: agent.name,
					parentAgentId: options.parentAgentId,
					parentTaskPrefix: id,
					toolNames,
					restrictToolNames,
					requireYieldTool: structured,
					outputSchema,
					outputSchemaMode: options.outputSchemaMode,
					thinkingLevel: effectiveThinkingLevel,
					// The spec holds a JSON level, never the resolver: the `task.maxEffort` the spawn ran under. A revive
					// from the stored session reads only whether it is there, and takes the live ceiling (`main`'s).
					thinkingLevelCeiling: effortCeilingFor(spawnEffortCeiling, undefined),
				},
				prompt: {
					id,
					model: progress.resolvedModel,
					agentSystemPrompt: agent.systemPrompt,
					context: options.context?.trim() ?? "",
					planReference: options.planReference?.content ?? "",
					planReferencePath: options.planReference?.path ?? "",
					worktree: worktree ?? "",
					structured,
					outputSchema: normalizedOutputSchema,
					outputSchemaOverridesAgent: options.outputSchemaOverridesAgent === true,
					ircEnabled,
				},
				wake: wakeOptions,
				model: model ? formatModelStringWithRouting(model) : null,
				prewalk: prewalk && {
					target: formatModelStringWithRouting(prewalk.target),
					thinkingLevel: prewalk.thinkingLevel,
				},
				perCallModel: perCallModelGrants !== undefined,
				keepTodo: prewalk !== undefined,
				settings: captureSubagentSettings(subagentSettings),
				mountedToolNames: [],
				customTools: spawnSpecCustomTools(id, options),
				liveInputs: SPAWN_LIVE_INPUT_NAMES.filter(name => live[name] !== undefined),
			};
			const spec = spawnSpecFromSpawn(specInputs);
			// The spawn's resolved model, or the patterns it left to the session's own resolution.
			const buildModel: SubagentBuildModel =
				model || modelOverride === undefined
					? { kind: "model", model, thinkingLevel: effectiveThinkingLevel }
					: {
							kind: "deferred",
							modelPattern: modelPatterns,
							modelPatternParentFallback: options.parentActiveModelPattern,
							modelPatternFallbackRole: subagentRetryFallbackRole(id),
							modelPatternDefaultFallbackChain: inheritedRetryFallbackChain,
						};
			// What a warm revive holds besides the spec; its model and settings are taken once the session exists.
			const cache: WarmReviveCache | undefined =
				sessionFile === null
					? undefined
					: {
							model: undefined,
							prewalkTarget: prewalk?.target,
							settings: specInputs.settings,
							pendingCacheCandidate: undefined,
							ircRenders: new Map(),
						};

			const sessionManager = await awaitAbortable(sessionManagerPromise);
			sessionOpenedAt = performance.now();
			const hasExistingModelRole = sessionManager.getLastModelChangeRole() !== undefined;
			// No closure in this block may capture `session`: JSC gives every closure in a
			// block one shared scope object, so the lifecycle reviver built below would
			// then pin the parked, disposed session for the life of the process.
			const creation = createSubagentSession({
				spec,
				live,
				sessionManager,
				model: buildModel,
				prewalkTarget: prewalk?.target,
				settings: subagentSettings,
				ircRenders: cache?.ircRenders ?? new Map(),
				expectedAgentRef: null,
				launch: {
					workPoolYieldItems: options.workPoolYieldItems ?? [],
					// A revived session restores the tier history it persisted (including
					// tiers a provider rejected or an extension changed since spawn); only
					// the fresh spawn resolves the per-agent override.
					resolveServiceTierByFamily,
					onFirstChatDispatch: () => {
						firstChatDispatchAt ??= performance.now();
					},
					parentSessionKey: options.parentSessionKey,
					mcpToolScope: options.mcpToolScope,
				},
			});
			let created: CreateAgentSessionResult;
			try {
				created = await awaitAbortable(creation);
			} catch (err) {
				// Another agent holds the id: session creation refused it before writing anything keyed by it.
				if (err instanceof AgentIdOwnedError) refused = true;
				// Abort raced session startup. The session may still resolve later
				// holding live LSP/MCP child processes — dispose it when it does so
				// a cancelled subagent cannot leak them.
				void creation.then(late => late.session.dispose()).catch(() => {});
				throw err;
			}
			const { session, modelFallbackMessage } = created;
			// Stash the sibling family candidate once the child session exists,
			// independent of its initial model, so a later model change (retry
			// fallback, model switch) still finds it. Consumption is gated per
			// request by AgentSession.getPromptCacheKeyForModel; the first primary
			// request on an opted-in model persists it to the header so fork and
			// reopen keep it. An empty parent lineage derives no candidate:
			// ":<agent>" would coalesce every such parent onto one family.
			if (options.parentPromptCacheKey) {
				sessionManager.setTaskSiblingCandidate(`${options.parentPromptCacheKey}:${agent.name}`);
			}
			// The SDK records a new session's initial model as the default role.
			// Pin the child's own chain so a parent default sharing that model
			// cannot steal its fallback routing. Resumed history keeps its role.
			if (
				!hasExistingModelRole &&
				retryFallbackRole &&
				model &&
				session.model &&
				formatModelStringWithRouting(session.model) === formatModelStringWithRouting(model)
			) {
				sessionManager.appendModelChange(formatModelStringWithRouting(model), retryFallbackRole);
			}
			// Bill the auto-prewalk judgment to the child session it decided for, only now:
			// an earlier entry would make the SDK treat this fresh session as resumed and
			// skip persisting its starting model, effort and service tier.
			const journalJudgment = journalJudgmentUsage(sessionManager);
			if (journalJudgment) {
				for (const usage of judgmentUsage) journalJudgment(usage);
			}
			sessionCreatedAt = performance.now();
			monitor.setActiveSession(session);
			// Neither the agent's patterns nor the parent's model resolved (the session
			// says why): name the agent and the setting to fix instead of letting the
			// first prompt fail with the generic `/login` error.
			if (!session.model && modelFallbackMessage) {
				const role = modelRole ?? resolveExplicitModelRole(modelOverride ?? agent.model, subagentSettings);
				const configure = [
					...(role ? [`\`modelRoles.${role}\``] : []),
					`\`task.agentModelOverrides.${agent.name}\``,
				].join(" or ");
				throw new Error(
					`Agent \`${agent.name}\` has no usable model: ${modelFallbackMessage}. Configure ${configure}, or spawn another agent.`,
				);
			}
			// Run-state notifications precede deferrable wire-level `agent_end`,
			// so adopted keep-alive lifecycle cannot get stuck during prompt unwind.
			registry.syncSessionStatus(id, session);
			if (options.rootSessionId !== undefined) registry.setHistory(id, { rootSessionId: options.rootSessionId });
			// Messages parked while this agent waited for a spawn slot or was starting.
			const bus = IrcBus.existing();
			for (let parked = bus?.take(id); parked; parked = bus?.take(id)) await session.deliverIrcMessage(parked);
			const runRef = registry.get(id);
			if (runRef) {
				// Agent Hub kills bypass this run's caller signal: lifecycle.release()
				// detaches the session and publishes an `aborted` tombstone directly.
				// Bridge that exact registry generation back into the monitor so the
				// prompt race and owning async task job settle promptly.
				registryAbortUnsubscribe = registry.onChange(event => {
					if (event.type === "status_changed" && event.ref === runRef && event.ref.status === "aborted") {
						monitor.requestAbort("signal");
					}
				});
				// Close the subscribe-after-read race with a kill that landed while
				// createAgentSession was returning.
				if (runRef.status === "aborted") monitor.requestAbort("signal");
			}
			let reviveCapture: WarmReviveCapture | undefined;
			if (cache && sessionFile !== null) {
				cache.model = session.model;
				cache.settings = captureSubagentSettings(subagentSettings);
				trackSubagentSettings(session, cache);
				trackSubagentPendingCandidate(session, cache);
				trackSubagentIrcRoster(session, cache.ircRenders);
				reviveCapture = { sessionFile, spec, live, cache };
				reviveSession = createWarmSubagentReviver(reviveCapture);
			}
			// Emit lifecycle start event
			emitSubagentStarted(options, agent, {
				id,
				detached: options.detached,
				sessionFile: subtaskSessionFile,
				index,
			});
			if (options.workPoolYieldItems) {
				await awaitAbortable(session.setWorkPoolYieldItems(options.workPoolYieldItems));
			}
			const enabledSubagentTools = session.getEnabledToolNames();
			// The enabled set includes the synthetic write transport injected for
			// explicit tool lists that omitted write. `session_init.tools` is later
			// replayed as an explicit grant during cold revival, so persist write
			// only when the original agent contract granted it.
			const persistedSubagentTools =
				toolNames !== undefined && !toolNames.includes("write")
					? enabledSubagentTools.filter(name => name !== "write")
					: enabledSubagentTools;
			const mountedToolNames = session.getMountedToolCommandNames();
			// A per-call worker revives on its saved model and its configured thinking level (none on a
			// model without thinking), which the spec stores as its level too.
			const perCallThinkingLevel = perCallModelGrants ? (session.configuredThinkingLevel() ?? null) : undefined;
			// The spec as the session started: its exact model, a per-call worker's level, the overlay a
			// deferred model resolution installed its retry-fallback role into, and the tool commands it mounted.
			const spawnSpec: SubagentSpawnSpec = {
				...spec,
				model: session.model ? formatModelStringWithRouting(session.model) : null,
				thinkingLevel: perCallThinkingLevel === undefined ? spec.thinkingLevel : perCallThinkingLevel,
				settings: spawnSpecSettings(cache?.settings ?? captureSubagentSettings(subagentSettings)),
				tools: { ...spec.tools, mountedToolNames },
			};
			if (reviveCapture) reviveCapture.spec = spawnSpec;
			session.sessionManager.appendSessionInit({
				// Blocks as sent; the session appends a newer session_init whenever a model call's base changes.
				systemPrompt: session.agent.state.systemPrompt,
				task,
				tools: persistedSubagentTools,
				mountedTools: mountedToolNames,
				agent: agent.name,
				modelRole: modelRole ?? resolveExplicitModelRole(modelOverride ?? agent.model, subagentSettings),
				resolvedModel: progress.resolvedModel,
				...(perCallModelGrants
					? {
							perCallModel: true,
							// Display selectors can conflate literal :level ids with effort,
							// so revival records each separately.
							perCallModelIdentity: formatModelStringWithRouting(session.model!),
							perCallThinkingLevel,
						}
					: {}),
				// Deferred model resolution installs this role inside createAgentSession,
				// so read it back from the settings both install paths write.
				retryFallback: getRetryFallbackRole(subagentSettings, subagentRetryFallbackRole(id)),
				readOnly: isReadOnlyAgent(agent),
				spawns: spawnsEnv,
				readSummarize: agent.readSummarize,
				memory: agent.memory,
				advisor: advisorSelection ? (advisorRolePattern ?? "on") : undefined,
				compactionThreshold: options.compactionThresholdOverride,
				outputSchema,
				outputSchemaMode: options.outputSchemaMode,
				restrictToolNames: restrictToolNames || undefined,
				// Isolated runs are never revivable (worktree merged + cleaned):
				// stamp the contract so cold revival leaves them transcript-only
				// even when the workspace was retained for recovery.
				isolated: worktree !== undefined || undefined,
				parentToolCallId: options.parentToolCallId,
				spawnSpec,
			});
			abortSignal.addEventListener(
				"abort",
				() => {
					void monitor.abortActiveSession();
				},
				{ once: true, signal: sessionAbortController.signal },
			);
			// Defensive: if the wall-clock timer (or external signal) fired during
			// the awaited setup above, the listener registration races the dispatch
			// and may not observe the already-fired abort event. Mirror it manually.
			if (abortSignal.aborted) {
				void monitor.abortActiveSession();
			}
			const pendingExtensionMessages: Array<Promise<unknown>> = [];
			await awaitAbortable(startSubagentSession(session, spawnSpec, pendingExtensionMessages));
			while (pendingExtensionMessages.length > 0) {
				await awaitAbortable(Promise.all(pendingExtensionMessages.splice(0)));
			}

			unsubscribe = monitor.attach(session);

			checkAbort();
			// Autoload skills via sendCustomMessage (same mechanic as /skill:<name>)
			if (options.autoloadSkills?.length) {
				for (const skill of options.autoloadSkills) {
					const { message, details } = await buildSkillPromptMessage(skill, { args: "" }, "autoload", session);
					await session.sendCustomMessage(
						{
							customType: SKILL_PROMPT_MESSAGE_TYPE,
							content: message,
							display: false,
							details: { name: details.name, path: details.path },
						},
						{ triggerTurn: false },
					);
				}
			}

			readyAt = performance.now();
			// The run's monitor would take a wake turn's answer (a message result's
			// last report turn, or a `yield`) as the run's result. Only a kept-alive
			// agent has wake turns left to answer held messages in.
			if (options.keepAlive !== false) releaseIrcWakes = session.holdIrcWakes();
			const outcome = await driveSessionToResult(session, monitor, task, {
				solutionSpace: options.solutionSpace,
				structured,
				steps: options.steps?.length ? { prompts: options.steps, sent: 1 } : undefined,
				stepReports: options.parentAgentId ? { from: id, to: options.parentAgentId } : undefined,
			});
			// Acceptance boundary (#11079): the run's final result is settled, so
			// stamp the lifecycle and terminalize a ref the run-state mirror left
			// `running` before the (possibly slow) cleanup below.
			if (resultDelivered(outcome, monitor, structured)) {
				AgentRegistry.global().markResultAccepted(id, session, monitor.yieldAcceptedAt());
			}
			exitCode = outcome.exitCode;
			error = outcome.error;
			aborted = outcome.aborted;
			abortReasonText = outcome.abortReasonText;
		} catch (err) {
			exitCode = 1;
			if (!abortSignal.aborted) {
				error = err instanceof Error ? err.stack || err.message : String(err);
			}
		} finally {
			const cleanupDeadlineAt = Date.now() + cleanupGraceMs;
			const cleanupChangeStatus =
				worktree === undefined
					? "This task was not isolated, so its changes may remain in the working directory."
					: "No isolated changes were applied.";
			const lateCleanups: Promise<void>[] = [];
			let deferredSessionShutdown: Promise<void> | undefined;
			const deferCleanup = (completion: Promise<void>): void => {
				lateCleanups.push(completion);
				// The run's terminal outcome (a successful `yield`, or a genuine
				// abort) is already settled; `aborted` reflects the authoritative
				// run status after the abort-signal reconciliation below. Late
				// cleanup (advisor drain, session disposal, owner-job reaping)
				// draining past the deadline is orthogonal — it MUST NOT downgrade
				// a non-aborted run to `aborted`, which discarded valid `agent()`
				// results (issue #9670). The deferred work still completes
				// asynchronously via `lateCleanups`/`onCleanupDeferred`.
				if (!aborted) return;
				exitCode = 1;
				abortReasonText = `cleanup exceeded ${cleanupGraceMs} ms`;
				error ??= `Task aborted. Cleanup did not finish within ${cleanupGraceMs} ms. ${cleanupChangeStatus}`;
			};
			if (abortSignal.aborted) {
				aborted = monitor.isAbortedRun();
				if (aborted) {
					abortReasonText ??= monitor.resolveAbortReasonText();
				}
				if (exitCode === 0) exitCode = 1;
			}
			sessionAbortController.abort();
			const activeSessionAbort = monitor.waitForActiveSessionAbort();
			try {
				await untilAborted(
					AbortSignal.timeout(Math.max(0, cleanupDeadlineAt - Date.now())),
					() => activeSessionAbort,
				);
			} catch (cleanupError) {
				if (Date.now() >= cleanupDeadlineAt) {
					deferCleanup(activeSessionAbort);
				} else {
					logger.warn("Subagent abort cleanup failed", {
						id,
						error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
					});
				}
			}
			if (registryAbortUnsubscribe) {
				registryAbortUnsubscribe();
				registryAbortUnsubscribe = null;
			}
			if (unsubscribe) {
				try {
					unsubscribe();
				} catch {
					// Ignore unsubscribe errors
				}
				unsubscribe = null;
			}
			// The jobs owned by the id are its holder's when the launch was refused: a
			// refused launch started none, so it reaps none.
			const jobManager = refused ? undefined : options.asyncJobManager;
			if (jobManager) {
				const reap = await jobManager.cancelAndReapOwnerJobs(id, cleanupDeadlineAt);
				if (!reap.settled) {
					deferCleanup(reap.completion);
					logger.warn("Subagent async job cleanup exceeded its deadline", {
						id,
						pendingJobIds: reap.pendingJobIds,
					});
				}
			}
			const session = monitor.takeActiveSession();
			if (session) {
				monitor.captureSalvage(session);
				if (options.keepAlive !== false) {
					attachIrcWakeTurnMonitor(session, wakeOptions);
				}
				await finalizeSubagentLifecycle({
					id,
					session,
					aborted,
					abortKind: monitor.abortKind(),
					keepAlive: options.keepAlive !== false,
					isolated: worktree !== undefined,
					agentIdleTtlMs,
					reviveSession,
					cleanupDeadlineAt,
					onRelease: options.onRelease,
					onCleanupDeferred: completion => {
						deferredSessionShutdown = completion;
						deferCleanup(completion);
					},
				});
			}
			if (jobManager) {
				if (deferredSessionShutdown) {
					const finalReap = Promise.allSettled([deferredSessionShutdown]).then(async () => {
						const reap = await jobManager.cancelAndReapOwnerJobs(id, Date.now());
						await reap.completion;
					});
					lateCleanups.push(finalReap);
				} else {
					const reap = await jobManager.cancelAndReapOwnerJobs(id, cleanupDeadlineAt);
					if (!reap.settled) {
						deferCleanup(reap.completion);
						logger.warn("Subagent async job cleanup exceeded its deadline after session shutdown", {
							id,
							pendingJobIds: reap.pendingJobIds,
						});
					}
				}
			}
			if (lateCleanups.length > 0) {
				const completion = Promise.allSettled(lateCleanups).then(() => {});
				lateCleanupsSettled = completion;
				trackLateCleanup(completion, { id, resource: "subagent" });
				options.onCleanupDeferred?.(completion);
			}
		}

		// Launch-latency breakdown (subagent invocation → first chat dispatch).
		// Phase deltas are performance.now() spans; the task-tool concurrency
		// brackets use the Date.now epochs captured by the spawn site
		// (invokedAt before acquire, acquiredAt after) so queue wait and
		// pre-run setup are reported apart.
		const span = (from: number | undefined, to: number | undefined): number | undefined =>
			from !== undefined && to !== undefined ? Math.round(to - from) : undefined;
		const queueMs =
			options.invokedAt !== undefined && options.acquiredAt !== undefined
				? Math.round(options.acquiredAt - options.invokedAt)
				: undefined;
		const preRunMs = options.acquiredAt !== undefined ? Math.round(startTime - options.acquiredAt) : undefined;
		const setupToFirstChatMs = span(perfStart, firstChatDispatchAt);
		const invokeToFirstChatMs =
			options.invokedAt !== undefined && setupToFirstChatMs !== undefined
				? Math.round(startTime - options.invokedAt) + setupToFirstChatMs
				: undefined;
		logger.debug("subagent launch timing", {
			id,
			agent: agent.name,
			queueMs,
			preRunMs,
			resolveMs: span(perfStart, resolvedAt),
			sessionOpenMs: span(resolvedAt, sessionOpenedAt),
			createSessionMs: span(sessionOpenedAt, sessionCreatedAt),
			readyMs: span(sessionCreatedAt, readyAt),
			promptToFirstChatMs: span(readyAt, firstChatDispatchAt),
			setupToFirstChatMs,
			invokeToFirstChatMs,
		});
		return {
			exitCode,
			error,
			aborted,
			abortReason: aborted ? abortReasonText : undefined,
			durationMs: Date.now() - startTime,
			refused,
		};
	};

	try {
		const done = await runSubagent();
		monitor.finish();

		const result = await finalizeRunResult({
			monitor,
			done,
			index,
			id,
			agent,
			task,
			assignment,
			modelOverride,
			modelRole,
			outputSchema,
			outputSchemaMode: options.outputSchemaMode,
			outputSchemaSource: options.outputSchemaSource,
			signal,
			artifactsDir: options.artifactsDir,
			eventBus: options.eventBus,
			subagentEventBus: options.subagentEventBus,
			parentToolCallId: options.parentToolCallId,
			detached: options.detached,
			sessionFile: subtaskSessionFile,
			startTime,
		});
		// A launch that never held its id records nothing on the agent that holds it.
		if (!done.refused) AgentRegistry.global().setHistory(id, { outputPath: result.outputPath });
		return result;
	} finally {
		// The result is published: messages held during the run get their own
		// turns, unless the caller still has work to finish first.
		if (releaseIrcWakes && options.deferIrcWakeRelease) options.deferIrcWakeRelease(releaseIrcWakes);
		else releaseIrcWakes?.();
		// The run's last step under the id, once its late cleanups settle: a second launch of it may start from there.
		if (heldReservation) {
			releaseLaunchAfter(heldReservation.registry, id, heldReservation.token, lateCleanupsSettled);
		}
	}
}
