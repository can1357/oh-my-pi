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
import {
	AgentBusyError,
	extractIntent,
	recordHandoff,
	resolveTelemetry,
	telemetrySessionId,
} from "@oh-my-pi/pi-agent-core";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import type { Api, AssistantMessageEvent, Model, ServiceTierByFamily, ToolCall, Usage } from "@oh-my-pi/pi-ai";
import { SERVICE_TIER_FAMILIES } from "@oh-my-pi/pi-ai/types";
import { isCursorExecResolved } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { isShellTrace, type ShellTrace, type TspTapeCommand } from "@oh-my-pi/pi-wire";
import {
	flattenLine,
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
import { isAuthenticated, kNoAuth, ModelRegistry } from "../config/model-registry";
import { formatModelSelectorValue } from "../config/model-selector";
import { previewLine, shortenToolArgumentPaths, TRUNCATE_LENGTHS } from "../utils/render-utils";
import { replaceTabs, truncateToWidth } from "../utils/text-width";
import { diffStats, type EditMode, getEditInputPaths } from "../tools/details/edit";
import { sameCommands, traceCommands } from "../tools/shell-commands";
import {
	formatModelStringWithRouting,
	resolveAgentAdvisorRolePattern,
	resolveAgentAdvisorSelection,
	resolveAgentPrewalkPattern,
	resolveConfiguredModelPatterns,
	resolveExplicitModelRole,
	resolveModelOverride,
	resolveModelOverrideWithAuthFallback,
} from "../config/model-resolver";
import type { PromptTemplate } from "../config/prompt-templates";
import {
	isServiceTierForFamily,
	resolveAgentServiceTierOverride,
	resolveSubagentServiceTier,
	type ServiceTierInheritSettingValue,
} from "../config/service-tier";
import type { CompactionThresholdPair } from "../config/compaction-threshold";
import type { CacheRetentionSettingValue } from "../config/cache-retention";
import { type OAuthAccountPools, validateAgentAccountPools } from "../config/account-pools";
import { validateAgentSpotlightOverrides } from "../config/agent-spotlight";
import { type OverlayLayers, Settings } from "../config/settings";

import type { ToolPathWithSource } from "../extensibility/custom-tools";
import type { CustomTool } from "../extensibility/custom-tools/types";
import type { PreparedExtension } from "../extensibility/extensions/types";
import { buildSkillPromptMessage, filterSkillsByAllowlist, type Skill } from "../extensibility/skills";
import type { HindsightSessionStateApi } from "../hindsight/state";
import type { LocalProtocolOptions } from "../internal-urls";
import { IrcBus } from "../irc/bus";
import { parseAgentMcp } from "../discovery/helpers";
import type { MCPManagerApi, MCPToolGrant, MCPToolScope } from "../mcp/manager";
import { intersectMCPServers, scopeMCPManager, unscopeMCPManager } from "../mcp/server-scope";
import type { MnemopiSessionStateApi } from "../mnemopi/state";
import { initializeBackgroundExtensions, initializeExtensions } from "../modes/runtime-init";
import subagentAsyncPendingTemplate from "../prompts/system/subagent-async-pending.md" with { type: "text" };
import subagentJobsBlockTemplate from "../prompts/system/subagent-jobs-block.md" with { type: "text" };
import subagentSystemPromptTemplate from "../prompts/system/subagent-system-prompt.md" with { type: "text" };
import {
	AgentIdOwnedError,
	AgentLifecycleManager,
	type AgentReviver,
	freeAgentIdForSpawn,
	releaseLaunchAfter,
} from "../registry/agent-lifecycle";
import { AgentRegistry, type AgentRegistryApi, MAIN_AGENT_ID } from "../registry/agent-registry";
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
import { type InheritedContext, isLocalAgentSession } from "../session/agent-session-handle";
import type { AgentSessionDisposeOptions, HandedOffJob } from "../session/agent-session-types";
import { type ArtifactManagerApi, writeArtifact } from "../session/artifacts";
import type { AuthStorage } from "../session/auth-storage";
import { type CostCapRefusal, CostCapError, type CostGateApi } from "../session/cost-gate";
import { type ContinuingSubagents, INTERRUPTED_TURN_ERROR } from "../session/exit-diagnostics";
import type { CompactionBoundaries } from "../session/context-usage";
import { SKILL_PROMPT_MESSAGE_TYPE, usageContextTokens } from "../session/messages";
import type { CompletionJournal } from "../session/model-usage-journal";
import { canArmPrewalkHandoff } from "../session/prewalk";
import { hasConversationalHistory, SessionManager } from "../session/session-manager";
import { EMPTY_SKILL_VISIBILITY, type SkillVisibilitySnapshot } from "../session/session-tools";
import { remapMovePath } from "../session/move-control";
import type { SessionStorage } from "../session/session-storage";
import { truncateTail } from "../tools/streaming-output";
import {
	AUTO_THINKING,
	assertModelFitsTaskEffortCeiling,
	capEffortCeilingAtParent,
	effortCeilingFor,
	prewalkWouldBeNoop,
	resolveTaskEffortLevel,
	resolveThinkingLevelForModelWithinCeiling,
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
import {
	buildOutputValidator,
	type OutputValidator,
	summarizeValidationFailure,
} from "../tools/output-schema-validator";
import { ToolAbortError } from "../tools/tool-errors";
import { resetYieldTurnState } from "../tools/yield";
import { type EventBus, emitSubagentFrame } from "../utils/event-bus";
import { trackLateCleanup } from "../utils/late-cleanup";
import { isMainThread } from "../thread/identity";
import { runFollowUpTurnOnHome, runSubprocessPlaced } from "../thread/executor-routing";
import { existingSubagentWorkerPool, subagentWorkerPool } from "../thread/subagent-worker";
import type { WorkspaceTree } from "../workspace-tree";
import { isCompletionProbeEnabled, startCompletionProbe } from "./completion-probe";
import { appendToolResult, createTaskWidgetInputs, TOOLS_SOURCE_LABEL } from "./widget-inputs";
import { TextTap } from "../job-widgets/text-tap";
import { TOOLS_SOURCE_ID } from "../job-widgets/types";
import { attributeSubagentError } from "./error-attribution";
import { generateTaskLabel } from "./label";
import { resolveAgentPrewalkDefault } from "./prewalk";
import { isReadOnlyAgent } from "./read-only-policy";
import { formatTaskResultSummary } from "./result-summary";
import { subprocessToolRegistry } from "./subprocess-tool-registry";
import { recordStepsSent, type StepProgress, type StepReportRoute, sendStepReport } from "./steps";
import type { WorkPoolYieldItem } from "./workpool-yield";
import type { PromptCacheFanoutMember } from "./prompt-cache-fanout";
import { MAX_YIELD_TOOL_ERRORS, remindUntilYield, supersedesYield, toolResultText } from "./yield-driver";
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
import { assembleYieldResult, endsRunOnYield, yieldItem } from "./yield-sections";
import {
	cfgTaskPrewalk,
	cfgTaskAgentMcp,
	cfgTaskAgentPrewalk,
	cfgTaskAgentPrewalkAuto,
	cfgTaskSoftRequestBudgetNotice,
	cfgTaskSoftRequestBudget,
	cfgTaskAgentSoftRequestBudget,
	cfgTaskAgentIdleTtlMs,
	cfgTaskMaxIdleAgents,
	cfgTaskMaxRuntimeMs,
	cfgTaskMaxRecursionDepth,
	cfgTaskAgentAdvisor,
	cfgTaskAgentAccountPools,
	cfgTaskAgentSpotlightOverrides,
	cfgTaskCapEffortAtParent,
	cfgTaskEnableLsp,
	cfgTaskPendingJobs,
	type TaskPendingJobs,
	taskEffortCeiling,
	perCallModelFallbacksEnabled,
} from "./settings";
import {
	cfgTierSubagent,
	cfgTiers,
	cfgProvidersCacheRetention,
	cfgRetryFallbackChains,
	cfgDefaultThinkingLevel,
	cfgPrewalkAutoTarget,
	PREWALK_INITIAL_TARGET,
} from "../session/settings";
import { type AutoPrewalkDecision, classifyAutoPrewalk } from "../auto-prewalk/classifier";
import { type JudgmentUsage, journalJudgmentUsage, type NativeJudgmentDeps } from "../judgment";
import { cfgDisabledProviders } from "../config/model-settings";
import { cfgOffline } from "../config/auxiliary-model-policy";
import {
	getRetryFallbackRole,
	installRetryFallbackRole,
	type RetryFallbackChains,
	resolveRetryFallbackChainKey,
} from "../session/retry-fallback-chains";
import { cfgSpotlightExperimentEnabled } from "../spotlight/settings";
import {
	cfgCompactionModelThresholdsEnabled,
	cfgCompactionThresholdPercent,
	cfgCompactionThresholdTokens,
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

/** Events the run monitor tracks: the core loop events plus the session's `agent_pause` and `todo_reminder`. */
type MonitoredEvent = AgentEvent | Extract<AgentSessionEvent, { type: "agent_pause" | "todo_reminder" }>;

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
	"todo_reminder",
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

const SUBAGENT_RETRY_FALLBACK_ROLE_PREFIX = "subagent:";

/** Session-scoped role owning subagent `id`'s retry fallback chain; cold revival reinstalls it under this name. */
export function subagentRetryFallbackRole(id: string): string {
	return `${SUBAGENT_RETRY_FALLBACK_ROLE_PREFIX}${id}`;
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

/**
 * The chain a per-call `model` worker owns: the `retry.fallbackChains` entry the operator keyed
 * to its exact model (a model key, whose `:level` must match the effort the spawn sets, a
 * provider wildcard, or a role assigned that model). The
 * catch-all `default` chain belongs to the main loop and is never adopted for another model.
 * Every entry is still held to the per-call grants when the worker walks it.
 */
function resolvePerCallRetryFallbackChain(
	settings: Settings,
	modelRegistry: ModelRegistry,
	model: Model,
	thinkingLevel: ConfiguredThinkingLevel | undefined,
): string[] | undefined {
	// A nested worker inherits its parent's synthetic `subagent:<id>` role; that chain is the parent's
	// (possibly the expanded `default`), never one the operator keyed to this model.
	const chains: RetryFallbackChains = {};
	for (const [key, chain] of Object.entries(cfgRetryFallbackChains.get(settings))) {
		if (!key.startsWith(SUBAGENT_RETRY_FALLBACK_ROLE_PREFIX)) chains[key] = chain;
	}
	const key = resolveRetryFallbackChainKey(
		{ chains, getModelRole: role => settings.getModelRole(role), modelLookup: modelRegistry },
		formatModelSelectorValue(formatModelStringWithRouting(model), thinkingLevel),
		model,
	);
	if (key === undefined) return undefined;
	if (key === "default") {
		const primary = settings.getModelRole("default");
		const resolved = primary ? resolveModelOverride([primary], modelRegistry, settings).model : undefined;
		if (!resolved || formatModelStringWithRouting(resolved) !== formatModelStringWithRouting(model)) return undefined;
	}
	const chain = chains[key];
	if (!Array.isArray(chain)) return undefined;
	const disabledProviders = new Set(cfgDisabledProviders.get(settings));
	return chain.filter(entry => {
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
	backgroundLifecycle?: CreateAgentSessionOptions["backgroundLifecycle"];
	timedPromotion?: boolean;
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
	/**
	 * The dispatched model pattern is the selector the user tagged this `m<N>` agent with. The spawn
	 * fails when that model is unavailable or has no usable credentials; the parent's never runs in its place.
	 */
	pinnedModel?: boolean;
	thinkingLevel?: ConfiguredThinkingLevel;
	/**
	 * The spawning session's effective thinking level (its resolved level under `auto`). The child never thinks
	 * harder: an effort caps every level it resolves to, and `off` spawns it with thinking off. Unset (a parent
	 * model without an effort surface, or a user's `^model:level` tag) leaves the child uncapped.
	 */
	parentThinkingLevel?: ThinkingLevel;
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
	/** Parent backend for the child's transcript, if the caller has a persisted session. */
	sessionStorage?: SessionStorage;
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
	/**
	 * Parent session's live extension-root policy. Forwarded separately from
	 * `preloadedExtensionPaths`, which only controls extension module loading.
	 */
	extensionRoots?: () => EffectiveExtensionRoots;
	/**
	 * Parent's discovered extension source paths. Forwarded to skip the
	 * extension FS scan in the subagent; the subagent then re-binds each
	 * extension against its own `ExtensionAPI` (cwd, eventBus, runtime).
	 */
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
	/** MCP servers the spawning session is limited to (absent = every server); the child's `mcp:` narrows it further. */
	mcpServers?: readonly string[];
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
	/** Exact-name `task.agentCacheRetentionOverrides` entry selected by dispatch. */
	cacheRetentionOverride?: CacheRetentionSettingValue;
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
	/** `instanceKey` of the top-level session the agent ends with (`AgentRef.ownerKey`). */
	ownerKey?: string;
	/** Same-type siblings share a cache route without sharing conversation state. */
	parentPromptCacheKey?: string;
	/** This spawn's place among the subagents its parent starts together; its first request writes or awaits their shared head. */
	promptCacheMember?: PromptCacheFanoutMember;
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

/**
 * Decodes a JSON-encoded string payload, unless the value already satisfies the schema as submitted:
 * a string schema's `"[]"` is the answer, not an encoded array. Without a validator nothing says the
 * string is meant literally, so it is decoded.
 */
function recoverSubmittedData(value: unknown, validator: OutputValidator | undefined): unknown {
	if (validator?.validate(value).success) return value;
	return parseStringifiedJson(value);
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
	const { validator, error } = buildOutputValidator(outputSchema);
	if (error) return null;
	const candidate = recoverSubmittedData(extractCompletionData(parsed), validator);
	if (candidate === undefined) return null;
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
	/**
	 * Nothing drove the turn to a result: it is an undriven turn of a kept-alive subagent (an IRC wake or a
	 * focused-session prompt; see {@link attachIrcWakeTurnMonitor}), and no yield reminders ran. When it does not
	 * yield, its output is a reply and stands as it is: neither an empty final message nor a missing yield fails it,
	 * so its status agrees with its delivery, which fails such a turn only on an error, an abort or a finalize throw.
	 */
	undriven?: boolean;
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
	const { yieldItems, doneAborted, signalAborted, outputSchema, undriven } = args;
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
				const submittedData = recoverSubmittedData(assembled.data ?? null, validator);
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
	} else if (undriven) {
		// A reply, not a result (see `undriven` above): the rules below are for a turn that was asked for one.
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
			const completeData = fallback.data ?? null;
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

/** The shell trace a bash call's result or frame carries (`details.trace`), when valid. */
function resultTrace(result: unknown): ShellTrace | undefined {
	const details = isRecord(result) ? result.details : undefined;
	const trace = isRecord(details) ? details.trace : undefined;
	return isShellTrace(trace) ? trace : undefined;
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
 * Values of the root (non-subagent) settings a subagent chain started from.
 * Per-agent entries (`task.agentCompactionThresholdOverrides`,
 * `task.agentCacheRetentionOverrides`, `task.agentSpotlightOverrides`) apply only
 * to the agent they name; every other descendant resolves against these root
 * values, not an ancestor's override.
 */
const kChainRoot = Symbol("task.chainRoot");

/** Root compaction thresholds a subagent chain pins (see {@link kChainRoot}). */
export interface RootCompactionThresholds extends CompactionThresholdPair {
	modelThresholdsEnabled: boolean;
}

/**
 * The root settings' values for every per-agent override: compaction thresholds and, likewise for a
 * `task.agentCacheRetentionOverrides` entry, `providers.cacheRetention`. One record, so every path that
 * moves settings (warm revive, worker placement) carries all of them together.
 */
interface SubagentChainRoot {
	compactionThresholds: RootCompactionThresholds;
	cacheRetention: CacheRetentionSettingValue;
	/**
	 * `spotlight.experiment.enabled`, recorded only below an agent with its own `task.agentSpotlightOverrides`
	 * entry. Other descendants read the switch live, so turning it off mid-session still stops their requests.
	 */
	spotlightEnabled?: boolean;
}

/** Settings from {@link createSubagentSettings}, tagged with its chain's root values. */
interface SubagentChainSettings extends Settings {
	[kChainRoot]?: SubagentChainRoot;
}

/** Settings overrides applying an exact-name prompt-cache retention entry to one subagent. */
export function cacheRetentionSettings(
	retention: CacheRetentionSettingValue | undefined,
): Readonly<Record<string, unknown>> | undefined {
	return retention === undefined ? undefined : { "providers.cacheRetention": retention };
}

/** Settings overrides applying `agentName`'s exact-name `task.agentSpotlightOverrides` entry, at spawn and cold revive. */
export function agentSpotlightSettings(
	settings: Settings,
	agentName: string | undefined,
): Readonly<Record<string, unknown>> | undefined {
	const overrides = validateAgentSpotlightOverrides(cfgTaskAgentSpotlightOverrides.get(settings));
	return agentName !== undefined && Object.hasOwn(overrides, agentName)
		? { "spotlight.experiment.enabled": overrides[agentName] }
		: undefined;
}

/**
 * Settings overrides applying an exact-name compaction threshold entry to one
 * subagent. The agent entry outranks `compaction.modelThresholds`, including
 * entries added while the agent runs, so model entries are switched off for it.
 */
export function compactionThresholdSettings(
	threshold: CompactionThresholdPair | undefined,
): Readonly<Record<string, unknown>> | undefined {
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
export function subagentLspWritethroughSettings(settings: Settings): Readonly<Record<string, unknown>> | undefined {
	return cfgTaskEnableLsp.get(settings)
		? undefined
		: { "lsp.formatOnWrite": false, "lsp.diagnosticsOnWrite": false, "lsp.diagnosticsOnEdit": false };
}

/** Overrides for an agent with `memory: false`: no recall, memory tools, or autolearn writes into the bank. */
export const MEMORY_OFF_SETTINGS: Readonly<Record<string, unknown>> = {
	"memory.backend": "off",
	"autolearn.enabled": false,
};

export function createSubagentSettings(
	baseSettings: SubagentChainSettings,
	overrides?: Readonly<Record<string, unknown>>,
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
	// The same holds for a parent subagent's own cache retention and Spotlight entries.
	const inheritedRoot = baseSettings[kChainRoot];
	const inheritedRootThresholds = inheritedRoot?.compactionThresholds;
	let chainRoot: SubagentChainRoot = inheritedRoot ?? {
		compactionThresholds: {
			thresholdPercent: cfgCompactionThresholdPercent.get(baseSettings),
			thresholdTokens: cfgCompactionThresholdTokens.get(baseSettings),
			modelThresholdsEnabled: cfgCompactionModelThresholdsEnabled.get(baseSettings),
		},
		cacheRetention: cfgProvidersCacheRetention.get(baseSettings),
	};
	if (chainRoot.spotlightEnabled === undefined && overrides?.["spotlight.experiment.enabled"] !== undefined) {
		chainRoot = { ...chainRoot, spotlightEnabled: cfgSpotlightExperimentEnabled.get(baseSettings) };
	}
	// Every other setting reads through to the parent live; writes on the overlay stay local.
	const subagentSettings: SubagentChainSettings = baseSettings.overlay(
		{
			...(inheritedRootThresholds && {
				"compaction.thresholdPercent": inheritedRootThresholds.thresholdPercent,
				"compaction.thresholdTokens": inheritedRootThresholds.thresholdTokens,
				"compaction.modelThresholdsEnabled": inheritedRootThresholds.modelThresholdsEnabled,
			}),
			...cacheRetentionSettings(inheritedRoot?.cacheRetention),
			...(inheritedRoot?.spotlightEnabled !== undefined && {
				"spotlight.experiment.enabled": inheritedRoot.spotlightEnabled,
			}),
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
		},
		{ derived: true },
	);
	subagentSettings[kChainRoot] = chainRoot;
	return subagentSettings;
}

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
	/** Calls `listener` each time a yield or budget turn-stop fires, until the returned unsubscribe runs or the run finishes. */
	onTurnStop(listener: () => void): () => void;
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
	 * further work started. A todo reminder's reply that only reconciles the
	 * list adds its closing prose to that report instead of replacing it.
	 * Source for `yield`'s data-less finalize.
	 */
	lastReportTurnText(): string | undefined;
	/** Whether any assistant message ended while this monitor was attached. */
	sawAssistantMessage(): boolean;
	/** Whether the run received a tool result but never answered or reported after it. */
	hasUnansweredToolResult(): boolean;
	/** Final raw output: end-of-run assistant text when available, else accumulated chunks. */
	rawOutput(): string;
	scheduleProgress(flush?: boolean): void;
	/** Stop processing events and clear listeners/timers. Call once the run settled. */
	finish(): void;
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
	/** The current loop has produced an assistant message; input before it is the loop's prompt. */
	let loopAnswered = false;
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
	let yieldInvalidatedByAsync = false;
	/** Epoch ms the current terminal yield was recorded; cleared when it is invalidated. */
	let yieldAcceptedAt: number | undefined;
	let yieldTurnStopRequested = false;
	let yieldTurnStopPromise: Promise<void> | null = null;
	const turnStopListeners = new Set<() => void>();
	const notifyTurnStop = () => {
		for (const listener of turnStopListeners) listener();
	};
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
	// Set by a todo reminder until the reply to it does work, or new input (a
	// prompt or a message) arrives. The reminder restarts a run the model had
	// ended on its report: `todo` calls in the reply only reconcile the list
	// with that report, and the reply's closing prose adds to it.
	let answeringTodoReminder = false;
	// The reminder reply's latest prose after its last `todo` call. The loop
	// may re-sample past a prose-only message (a paused turn, a recovered tool
	// call), so only the reply's last prose closes it.
	let reminderClosingText: string | undefined;
	const reportTurnText = (): string | undefined => {
		if (!answeringTodoReminder || reminderClosingText === undefined) return lastReportTurnText;
		// A closing that restates the report already carries it.
		if (lastReportTurnText === undefined || reminderClosingText.includes(lastReportTurnText.trim())) {
			return reminderClosingText;
		}
		return `${lastReportTurnText}\n\n${reminderClosingText}`;
	};
	const endTodoReminderReply = (): void => {
		lastReportTurnText = reportTurnText();
		answeringTodoReminder = false;
		reminderClosingText = undefined;
	};
	let sawAssistantMessage = false;
	let awaitingToolReply = false;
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
		notifyTurnStop();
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
		notifyTurnStop();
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
		// No abort was requested: the turn ended aborted on its own (e.g. a provider
		// that stopped without an errorMessage), so nobody here can name a cause.
		if (abortReason === undefined) return "Aborted with no reported cause";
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
	let compactionBoundaries: CompactionBoundaries | null | undefined;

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
		// A switched-to model that has not answered yet is not the one `progress` describes: keep the last positions.
		const model = activeSession?.model;
		if (activeSession && model && formatModelStringWithRouting(model) === progress.resolvedModelIdentity) {
			compactionBoundaries = activeSession.compactionBoundaries;
		}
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
			compactionBoundaries,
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
			yieldCalled = endsRunOnYield(item, activeSession !== null && activeSession.forcedFinalYield);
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
		{
			tool: string;
			args?: string;
			argsKey?: string;
			intent?: string;
			startMs: number;
			/** Epoch ms its shell run started, fixed by the first trace it reported. */
			runStartMs?: number;
			/** Programs its shell run started so far. */
			commands?: TspTapeCommand[];
		}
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
				// An async result of a job that holds the run, injected after a recorded
				// yield, supersedes that yield: its payload predates the job outcome the
				// model is now being shown. A delivery of only passive (observe-only) jobs is
				// just noted. Un-latch so the quiescence barrier's
				// reminder ladder demands a fresh yield. Guarded on the run signal:
				// once the run is completing, late injections must not destabilize
				// the settled classification.
				// Workpool items are final once accepted (`yield` refuses a resubmission),
				// so there is no fresh yield to demand.
				if (
					yieldCalled &&
					!abortSignal.aborted &&
					supersedesYield(event.message) &&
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
				progress.currentToolCommands = undefined;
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
					const trace = event.toolName === "bash" ? resultTrace(event.result) : undefined;
					const commands = trace && traceCommands(trace, finished.runStartMs ?? now - trace.t_ns / 1e6);
					const entry = {
						tool: finished.tool,
						args: finished.args ?? "",
						argsKey: finished.argsKey,
						intent: finished.intent,
						isError: event.isError,
						...changed,
						...(commands?.length ? { commands } : {}),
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
					progress.currentToolCommands = visible?.commands;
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

					// A forced final yield ends the run too: leaving the turn running would let the
					// pinned model answer with another incremental section instead of finishing.
					const forcedFinalYield = activeSession !== null && activeSession.forcedFinalYield;
					const acceptedYield = event.toolName === "yield" && !event.isError;
					// Details with no item (an extension rewrote them) end the run without recording a yield.
					const item = acceptedYield ? yieldItem(event.result?.details) : undefined;
					endsRun = acceptedYield && endsRunOnYield(item, forcedFinalYield);
					if (
						endsRun &&
						!(yieldCalled && forcedFinalYield) &&
						// An aborting run injects nothing more: keep the yield it already delivered.
						!abortSignal.aborted &&
						// A completed work pool has no item left to submit after a steer.
						!(item?.complete === true) &&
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
							(activeSession?.wakeSources !== undefined ||
								(stepsHeld && !yieldFailed) ||
								(activeSession?.getAsyncJobSnapshot?.({ recentLimit: 0 })?.running.length ?? 0) > 0)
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
						const yieldErrorText = toolResultText(event.result);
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
				// A shell run's frames carry its trace: the programs it has started so far.
				const active = event.toolName === "bash" ? activeTools.get(event.toolCallId) : undefined;
				const trace = active && resultTrace(event.partialResult);
				if (active && trace) {
					active.runStartMs ??= now - trace.t_ns / 1e6;
					const commands = traceCommands(trace, active.runStartMs);
					if (!sameCommands(active.commands, commands)) {
						active.commands = commands;
						if (visibleToolCallId === event.toolCallId) progress.currentToolCommands = commands;
					}
				}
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
					loopAnswered = true;
					progress.requests += 1;
					const eventContent = isRecord(event) && "content" in event ? event.content : undefined;
					const messageContent = getMessageContent(event.message) || eventContent;
					if (messageContent && Array.isArray(messageContent)) {
						const turnText: string[] = [];
						let startedMoreWork = false;
						let completedServerWork = false;
						let reconciledTodos = false;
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
							if (answeringTodoReminder && block.name === "todo") reconciledTodos = true;
							else if (isCursorExecResolved(block)) completedServerWork = true;
							else startedMoreWork = true;
							turnText.length = 0;
						}
						const text = turnText.join("\n");
						const hasText = text.trim().length > 0;
						// A reminder reply's failed attempt is retried: its calls never
						// ran, so only server work it completed counts.
						const stopReason = isRecord(event.message) ? event.message.stopReason : undefined;
						const failedAttempt = stopReason === "error" || stopReason === "aborted";
						if (!failedAttempt && !startedMoreWork && hasText) awaitingToolReply = false;
						const didWork = completedServerWork || (startedMoreWork && !(answeringTodoReminder && failedAttempt));
						if (answeringTodoReminder && !didWork) {
							// A reminder reply that does no work stands by the report it
							// follows; its latest prose after its last `todo` call closes it.
							if (!failedAttempt && (reconciledTodos || hasText)) {
								reminderClosingText = hasText ? text : undefined;
							}
						} else {
							// Work ends a reminder reply: the report it followed predates it.
							if (answeringTodoReminder) {
								answeringTodoReminder = false;
								reminderClosingText = undefined;
							}
							// Locally runnable calls make all prose in or before this turn
							// mid-work narration. Cursor exec-resolved calls already ran, so
							// text after the last one is a report; without such text, prior
							// prose predates that work and is invalidated.
							if (startedMoreWork) lastReportTurnText = undefined;
							else if (hasText) lastReportTurnText = text;
							else if (completedServerWork) lastReportTurnText = undefined;
						}
					}
					// A yield awaiting validation suppresses the budget check for
					// its own turn (#5006). Defer it rather than drop it: every
					// yield turn latches the pending flag, so dropping the check
					// lets a run of yield-only turns never account for a request.
					if (yieldCallPending) budgetCheckDeferred = true;
					else evaluateSoftRequestBudget();
				} else if (role === "toolResult") {
					awaitingToolReply = true;
				} else if (role === "user" || role === "custom" || (role === "developer" && !loopAnswered)) {
					// A prompt or message ends a reminder reply. A synthetic prompt is a
					// developer message that opens its loop; developer context the loop
					// injects mid-turn (a tool-call correction) stays part of the reply,
					// and the reply's own retries re-sample without new input.
					endTodoReminderReply();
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
				loopAnswered = false;
				break;

			case "todo_reminder":
				endTodoReminderReply();
				answeringTodoReminder = true;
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
		onTurnStop: listener => {
			turnStopListeners.add(listener);
			return () => {
				turnStopListeners.delete(listener);
			};
		},
		holdForSteps: (held: boolean) => {
			stepsHeld = held;
		},
		beginStep: () => {
			yieldCalled = false;
			yieldFailed = false;
			yieldAcceptedAt = undefined;
			yieldInvalidatedByAsync = false;
			awaitingToolReply = false;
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
		lastReportTurnText: reportTurnText,
		sawAssistantMessage: () => sawAssistantMessage,
		hasUnansweredToolResult: () => !yieldCalled && awaitingToolReply && reportTurnText() === undefined,
		rawOutput: () => (finalOutputChunks.length > 0 ? finalOutputChunks.join("") : outputChunks.join("")),
		scheduleProgress,
		finish: () => {
			resolved = true;
			turnStopListeners.clear();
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
	/** Bash jobs the run handed to its parent when it finished (`task.pendingJobs: handoff`). */
	handedOffJobs?: HandedOffJob[];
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

const MAX_PROMPT_DISPATCH_ATTEMPTS = 4;
const PROMPT_DISPATCH_IDLE_TIMEOUT_MS = 5_000;
const UNANSWERED_TOOL_RESULT = "Subagent ended after a tool result without answering or yielding";

/** `id (label), …`: the running jobs a notice names. */
function formatJobList(jobs: readonly { id: string; label?: string }[]): string {
	return jobs.map(job => (job.label ? `${job.id} (${job.label})` : job.id)).join(", ");
}

/** `task.pendingJobs` as one run applies it; see {@link pendingJobsPolicy}. */
type PendingJobsPolicy = { mode: "block" } | { mode: "handoff"; parentId: string };

/**
 * How a run treats background jobs still running when it pauses (`task.pendingJobs`): `handoff`
 * needs a parent to take them and a workspace that outlives the run, so without either the run
 * waits on its jobs (undefined).
 */
function pendingJobsPolicy(
	settings: Settings,
	parentId: string | undefined,
	isolated: boolean,
): PendingJobsPolicy | undefined {
	const mode = cfgTaskPendingJobs.get(settings);
	if (mode === "block") return { mode };
	return parentId === undefined || isolated ? undefined : { mode, parentId };
}

class PromptDispatchError extends Error {}

/** Failures no retry, reminder or notice turn can recover: they end the run. */
function endsRun(err: unknown): boolean {
	return err instanceof PromptDispatchError || err instanceof CostCapError;
}

/**
 * Drive one assignment through a live session: send the prompt (with `restore`,
 * go on with the turn the previous process left unfinished instead:
 * {@link AgentSession.restoreInterruptedTurn}), wait for idle,
 * remind the agent to `yield` ({@link remindUntilYield}), then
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
		/**
		 * `task.pendingJobs` as the run applies it. `handoff` passes the bash jobs still running at a
		 * finish to `parentId`; `block` answers every turn end that leaves owned jobs running with a
		 * reminder. Unset, a paused run waits for its jobs.
		 */
		pendingJobs?: PendingJobsPolicy;
	} = {},
): Promise<DriveOutcome> {
	const { solutionSpace, onPromptBusy, restore, continuing, steps, stepReports, pendingJobs } = options;
	const handedOffJobs: HandedOffJob[] = [];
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
			if (forceFinalYield) session.forcedFinalYield = true;
			try {
				await awaitAbortable(session.prompt(text, { ...promptOptions, runCommands: false, throwOnDrop: true }));
				return;
			} catch (err) {
				if (!(err instanceof PromptDroppedError)) throw err;
			}
			const refusal = costCapRefusal();
			if (refusal) throw new CostCapError(refusal);
			if (forceFinalYield) session.forcedFinalYield = false;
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

		const runYieldLadder = (): Promise<void> =>
			remindUntilYield({
				session,
				structured,
				yielded: () => monitor.yieldCalled(),
				stopped: () => abortSignal.aborted,
				budgetStop: { requested: () => monitor.budgetStopRequested(), wait: () => monitor.waitForBudgetStop() },
				send: async (reminder, promptOptions, final) => {
					try {
						// Armed for this prompt's turn only — the quiescence barrier's
						// later notice turn may legitimately submit more sections.
						await dispatchPrompt(reminder, promptOptions, "yield reminder", { forceFinalYield: final });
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
					}
				},
			});

		// Yield ladder + quiescence barrier (structured concurrency), one
		// loop: a turn without a yield first waits for its run to end, then
		// spends reminders only after there is nothing left to wait for.
		// A yield also waits for the run to end; each delivered result
		// supersedes the previous yield and demands a fresh one. A turn-stop
		// that lands during either wait ends it early: after a yield, the
		// branches below hand off or announce the jobs still running; after a
		// budget stop, the ladder demands the forced final yield now, while
		// jobs still run, instead of letting more wake turns spend requests
		// past the budget before the run ends.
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
		// `task.pendingJobs` decides what a paused run does about its own
		// running jobs. `block` answers every pause with a reminder until they
		// settle. `handoff` passes its bash jobs to the parent once the run
		// finished (a yield, or any turn end without `yield`), so the result
		// returns now; eval cells and child agents cannot outlive the session
		// and still hold the run. Before blocking on running jobs after a
		// yield, tell the model ONCE what it is waiting on so it can stand by
		// or cancel the job. A turn without a yield waits for its run to end
		// without an extra notice.
		// Runs that exhaust the ladder once their run ended, or hit a terminal
		// model error, skip the barrier; teardown reaps their jobs. Each step
		// settles the same way before the next one is sent.
		/** Sends a synthetic notice turn and waits for it; a failed turn leaves the run to settle as it is. */
		const sendNotice = async (text: string, label: string): Promise<void> => {
			try {
				await dispatchPrompt(text, { attribution: "agent", synthetic: true }, label);
				await awaitAbortable(session.waitForIdle());
			} catch (err) {
				if (abortSignal.aborted || err instanceof ToolAbortError || endsRun(err)) throw err;
				logger.warn("Subagent notice turn failed", {
					label,
					error: err instanceof Error ? err.message : String(err),
				});
			}
		};
		const waitForRunEndOrTurnStop = async (): Promise<void> => {
			checkAbort();
			if (monitor.yieldTurnStopRequested()) return;
			const wake = Promise.withResolvers<void>();
			const unsubscribe = monitor.onTurnStop(wake.resolve);
			let runEnd: Promise<void> | undefined;
			try {
				runEnd = session.waitForRunEnd();
				await awaitAbortable(Promise.race([runEnd, wake.promise]));
			} finally {
				unsubscribe();
				void runEnd?.catch(() => {});
			}
		};
		const settle = async (): Promise<void> => {
			let asyncPendingNoticeSent = false;
			while (!abortSignal.aborted) {
				if (!monitor.yieldCalled()) {
					await runYieldLadder();
					if (
						!monitor.yieldCalled() &&
						(monitor.budgetStopRequested() || session.getLastAssistantMessage()?.stopReason === "error")
					)
						break;
				}
				// Let the parked yield's turn-stop session abort settle before
				// prompting again (mirrors waitForBudgetStop).
				await awaitAbortable(monitor.waitForYieldTurnStop());
				const yielded = monitor.yieldCalled();
				// A turn that failed would fail the reminder too: leave the jobs to settle passively.
				if (pendingJobs?.mode === "block" && session.getLastAssistantMessage()?.stopReason !== "error") {
					const running = session.getAsyncJobSnapshot?.()?.running ?? [];
					if (running.length > 0) {
						const reminder = prompt.render(subagentJobsBlockTemplate, {
							count: running.length,
							multiple: running.length > 1,
							jobs: formatJobList(running),
							structured,
							yielded,
							workPool: session.getWorkPoolYieldItems().length > 0,
						});
						await sendNotice(reminder, "pending-jobs reminder");
						continue;
					}
				}
				if (pendingJobs?.mode === "handoff" && (yielded || !structured)) {
					const jobs = session.handOffBashJobs?.(pendingJobs.parentId) ?? [];
					if (jobs.length > 0) {
						handedOffJobs.push(...jobs);
						if (session.isRunActive) continue;
					}
				}
				if (!session.isRunActive) {
					// An isolated/no-parent subagent cannot leave a writer in a checkout
					// that is about to disappear. Its finite strict deadline bounds this join.
					if (!pendingJobs) {
						const owned = session.asyncJobManager
							?.getAllJobs({ ownerId: session.getAgentId() })
							.filter(
								job => job.status === "running" || (job.status === "cancelled" && job.endTime === undefined),
							);
						if (owned?.length) {
							await awaitAbortable(Promise.all(owned.map(job => job.promise)));
							continue;
						}
					}
					break;
				}
				if (!yielded) {
					await waitForRunEndOrTurnStop();
					continue;
				}
				if (!asyncPendingNoticeSent) {
					asyncPendingNoticeSent = true;
					// Only jobs that can wake the run are waited on: passive (observe-only), watched, acknowledged
					// and `/tan` jobs never do, so the notice must not promise a wait on them.
					const holding = new Set(session.wakeSources?.jobs);
					const running = (session.getAsyncJobSnapshot()?.running ?? []).filter(job => holding.has(job.id));
					if (running.length > 0) {
						const notice = prompt.render(subagentAsyncPendingTemplate, {
							count: running.length,
							multiple: running.length > 1,
							jobs: formatJobList(running),
							workPool: session.getWorkPoolYieldItems().length > 0,
						});
						await sendNotice(notice, "async-pending notice");
						// Re-evaluate: the notice turn may have cancelled, watched, or
						// absorbed the jobs — or already re-yielded.
						continue;
					}
				}
				await waitForRunEndOrTurnStop();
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
			if (!delivered || monitor.hasUnansweredToolResult() || abortSignal.aborted || monitor.budgetStopRequested()) {
				break;
			}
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
						// errorMessage ("Request was aborted" or a specific stream error),
						// falling back to an unknown cause when it is blank.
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
		const delivered = structured
			? monitor.yieldCalled()
			: lastAssistant?.stopReason === "stop" && !monitor.hasUnansweredToolResult();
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
		if (error === undefined && !aborted && exitCode === 0 && monitor.hasUnansweredToolResult()) {
			exitCode = 1;
			error = UNANSWERED_TOOL_RESULT;
		}
	}

	return {
		exitCode,
		error,
		aborted,
		abortReasonText,
		...(handedOffJobs.length > 0 ? { handedOffJobs } : {}),
	};
}

interface FinalizeRunArgs {
	monitor: SubagentRunMonitor;
	/**
	 * Finalize as if the run never yielded when background job results superseded its last yield and it
	 * submitted no fresh one ({@link SubagentRunMonitor.yieldInvalidatedByAsync}). An IRC wake turn sets it:
	 * nothing demands a fresh yield there, so the reply it ended on answers those results and the stale
	 * payload must not replace the accepted artifact. A driven run instead fails on the stale yield and keeps
	 * it as salvage (see driveSessionToResult).
	 */
	discardSupersededYield?: boolean;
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
		handedOffJobs?: HandedOffJob[];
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
	/** An undriven wake or prompt turn; see {@link FinalizeSubprocessOutputArgs.undriven}. */
	undriven?: boolean;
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
	const yieldItems = args.discardSupersededYield && monitor.yieldInvalidatedByAsync() ? [] : recordedYields(progress);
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
			undriven: args.undriven,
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
	// Structured follow-ups need a real yield so a turn that did not yield (a
	// conversational wake, or a driven follow-up that ended without one) cannot
	// replace the accepted artifact (issue #9518).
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
		handedOffJobs: done.handedOffJobs,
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
	/** Parent that still needs a failure notice when no job could carry it. */
	failureOwnerId: string | undefined;
}): Promise<void> {
	const bus = IrcBus.global();
	const sources = wakeSources(args.records, args.id);
	if (args.failureOwnerId && !sources.some(source => source.from === args.failureOwnerId)) {
		sources.push({ from: args.failureOwnerId });
	}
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

/** A published `started` frame: republishes it, or settles it when finalization never did. */
interface StartedSubagentLifecycle {
	republishStarted(): void;
	/** Finalization published the settled frame; the fallback does nothing after this. */
	markSettled(): void;
	/** Settle the run on both buses unless finalization already did, so trackers never stay `started`. */
	emitFallbackSettled(status: SubagentRunEnd, description?: string): void;
}

/** Publish a subagent's `started` lifecycle frame on both buses; returns a handle for republishing or fallback settlement. */
function emitSubagentStarted(
	options: {
		eventBus?: EventBus;
		subagentEventBus?: EventBus;
		parentToolCallId?: string;
		description?: string;
	},
	agent: Pick<AgentDefinition, "name" | "source">,
	start: { id: string; detached?: boolean; sessionFile?: string; index: number },
): StartedSubagentLifecycle {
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
	const emit = (frame: SubagentLifecyclePayload) =>
		emitSubagentFrame(options.eventBus, options.subagentEventBus, TASK_SUBAGENT_LIFECYCLE_CHANNEL, frame);
	emit(payload);
	let settled = false;
	return {
		// A fresh object: observers dedupe frames by identity across both buses.
		republishStarted: () => emit({ ...payload }),
		markSettled: () => {
			settled = true;
		},
		emitFallbackSettled(status, description) {
			if (settled) return;
			settled = true;
			emit({ ...payload, status, ...(description !== undefined ? { description } : {}) });
		},
	};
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
	/** The run's report so far: its last report turn, as a message-result subagent's result is. */
	report(): string | undefined;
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
		report: () => monitor.lastReportTurnText(),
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

		const lifecycle = emitSubagentStarted(options, agent, { id, detached: true, sessionFile, index });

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
			const reportedError = providerError ?? turnMonitor.terminalError();
			const thrown = reportedError === undefined && turnError !== undefined && !yielded ? turnError : undefined;
			const unanswered =
				!aborted && reportedError === undefined && thrown === undefined && turnMonitor.hasUnansweredToolResult();
			const settledError = unanswered ? UNANSWERED_TOOL_RESULT : reportedError;
			const error =
				settledError ??
				(thrown instanceof Error
					? thrown.stack || thrown.message
					: thrown === undefined
						? undefined
						: String(thrown));
			const errorForPeer =
				settledError ??
				(thrown instanceof Error ? thrown.message : thrown === undefined ? undefined : String(thrown));
			turnMonitor.finish();
			if (yielded) {
				// Acceptance boundary for an autonomous wake turn (#11079): the
				// turn's terminal yield is settled, so terminalize the ref here
				// even when the run-state mirror never delivers `idle`.
				AgentRegistry.global().markResultAccepted(id, session, turnMonitor.yieldAcceptedAt());
			}
			// The answer is the final report turn, as a first run's message result
			// is; the session's last assistant text stands in only when the monitor
			// saw no assistant message, never for narration it set aside.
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
					discardSupersededYield: true,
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
					undriven: true,
					publishMessageResult: ownerWoken || ownerPrompted || userPrompted,
					// A cancelled wake job must not replace the accepted result.
					signal: jobCancel.signal,
					sessionFile,
					startTime: turnStartTime,
				});
				lifecycle.markSettled();
			} catch (caught) {
				finalizeError = caught;
				logger.warn("IRC subagent turn finalization failed", {
					id,
					error: caught instanceof Error ? caught.message : String(caught),
				});
				lifecycle.emitFallbackSettled(aborted ? "aborted" : "failed", turnMonitor.progress.description);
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
				let notifiedOwnerId = wakeJob?.ownerId;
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
				} else if (wakeJob || unanswered) {
					const outcome = { error: errorForPeer, aborted, finalizeError };
					const text = buildWakeRelayBody({
						...outcome,
						id,
						yielded,
						result,
						turnText,
						abortReason,
						alreadyMessaged: ownerId !== undefined && IrcBus.global().sentSince(id, ownerId, turnStartTime),
					});
					if (wakeJob) {
						if (wakeTurnFailed(outcome)) wakeJob.outcome.reject(new Error(text));
						else wakeJob.outcome.resolve({ text, agentOutputPublished: outputPublished });
					} else if (ownerId && session.asyncJobManager) {
						// No execution slot is needed to report a turn that already stopped.
						try {
							session.asyncJobManager.publishFailed("task", id, text, { id, agentId: id, ownerId });
							notifiedOwnerId = ownerId;
						} catch (error) {
							logger.warn("Subagent failure delivery failed", { id, error: String(error) });
						}
					}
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
						jobOwnerId: notifiedOwnerId,
						failureOwnerId: unanswered && !notifiedOwnerId ? ownerId : undefined,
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
	/** Cap on finished subagents kept idle with a live session; <= 0 disables. */
	maxIdleAgents: number;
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
	// A message sent as this run ended may have opened another: the agent stays `running`, and that run reports its own end.
	if (!ref || !ownsRef || !(registry.isRunning(ref) || registry.setStatus(args.id, "idle", ref))) {
		await disposeSession();
		await releaseOwnedResources();
		return;
	}
	AgentLifecycleManager.global().adopt(
		args.id,
		{
			idleTtlMs: args.agentIdleTtlMs,
			maxIdleAgents: args.maxIdleAgents,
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

/**
 * Attaches the monitor that drives `session`'s run, and leaves the continuations the session schedules meanwhile
 * (retries, `omp --restore`'s resumed turn) to that monitor instead of its IRC wake observer. Returns the detach.
 */
function attachDrivingMonitor(monitor: SubagentRunMonitor, session: AgentSession): () => void {
	const detach = monitor.attach(session);
	const disown = session.ownContinuations();
	return () => {
		disown();
		detach();
	};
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

	const lifecycle = emitSubagentStarted(options, agent, { id, detached: true, sessionFile, index });
	let outcome: DriveOutcome | undefined;
	let releaseIrcWakes: (() => void) | undefined;
	try {
		let attemptUnsubscribe: (() => void) | undefined;
		try {
			monitor.setActiveSession(session);
			// The batch monitor attaches per attempt; the hook below detaches before each
			// backoff and reattaches for the retry, so the teardown always releases the
			// current attempt — including when the drive rejects and no winning attempt
			// was ever assigned.
			// An IRC wake may own the session when this turn dispatches. drive retries the
			// initial prompt through this hook: detach first so the wake turn's `yield`
			// neither marks this batch yielded nor leaks into its result, restore the
			// ordinary contract so the wake cannot consume pooled items, wait it out,
			// then reinstall and reattach for the retry.
			attemptUnsubscribe = attachDrivingMonitor(monitor, session);
			const structured = usesYield(options.outputSchema);
			// As in a first run: this turn's monitor would take a wake turn's answer
			// (or its `yield`) as this turn's result, so non-parent wakes wait for it.
			releaseIrcWakes = session.holdIrcWakes();
			const parentId = AgentRegistry.global().get(id)?.parentId;
			outcome = await driveSessionToResult(session, monitor, message, {
				structured,
				restore: options.restore,
				continuing: options.continuing,
				steps: options.steps,
				stepReports: parentId ? { from: id, to: parentId } : undefined,
				// Isolated agents get no follow-up turns: their workspace is gone after the run.
				pendingJobs: pendingJobsPolicy(session.settings, parentId, false),
				onPromptBusy: async () => {
					attemptUnsubscribe?.();
					logger.debug("Subagent follow-up lost the prompt race to an IRC wake; backing off", { id });
					await session.setWorkPoolYieldItems([]);
					// The wake reports its turn (settling this same id) only after the session idles.
					await untilAborted(signal, async () => {
						await session.waitForIdle();
						await session.waitForTurnObservations();
					});
					resetYieldTurnState(session.getToolByName("yield"));
					await session.setWorkPoolYieldItems(options.workPoolYieldItems ?? []);
					attemptUnsubscribe = attachDrivingMonitor(monitor, session);
					// The wake that won the race has settled this same id by now; republish this
					// turn's start so observers do not treat its progress as a straggler.
					// A fresh object: observers dedupe frames by identity across both buses.
					lifecycle.republishStarted();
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
			attemptUnsubscribe?.();
			const active = monitor.takeActiveSession();
			if (active) monitor.captureSalvage(active);
			monitor.finish();
		}

		const result = await finalizeRunResult({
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
		lifecycle.markSettled();
		return result;
	} finally {
		const fallbackStatus: SubagentRunEnd =
			signal?.aborted || outcome?.aborted || monitor.progress.status === "aborted" ? "aborted" : "failed";
		lifecycle.emitFallbackSettled(fallbackStatus, monitor.progress.description);
		releaseIrcWakes?.();
	}
}

/** Inputs of a subagent's rendered system prompt, fixed at spawn. */
interface SubagentPromptInputs {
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
	/** How the run treats jobs it leaves running (see {@link pendingJobsPolicy}); unset, it waits for them. */
	pendingJobs?: TaskPendingJobs;
	ircEnabled: boolean;
	/** Root resolved by the latest roster ensure; peer rows render scoped to it, so a session switch hides stale parked trees. */
	ircRoot: { sessionFile?: string };
	/** Peer roster each prompt block the live session rendered shows, keyed by that block. */
	ircRenders: Map<string, IrcPeerRosterData>;
	/** Peer roster of the prompt the parked session held; a warm revive renders it again. */
	ircRoster?: IrcPeerRosterData;
	/** Set while a warm revive rebuilds the session. */
	reviving: boolean;
}

/**
 * The spawn-time inputs of a subagent session. The live run and the lifecycle reviver both build
 * their {@link createAgentSession} options from it, so the reviver retains this plain capture
 * rather than the spawning run's options, monitor, abort signals, progress sinks or settings.
 */
interface SubagentSessionSpec {
	options: Omit<
		CreateAgentSessionOptions,
		| "settings"
		| "sessionManager"
		| "expectedAgentRef"
		| "systemPrompt"
		| "resolveServiceTierByFamily"
		| "onFirstChatDispatch"
	>;
	prompt: SubagentPromptInputs;
}

/** Launch-only session inputs: a revived session restores these from its transcript or goes without. */
interface SubagentLaunchInputs {
	workPoolYieldItems: readonly WorkPoolYieldItem[];
	/** Launched by a workpool: see `CreateAgentSessionOptions.workPoolWorker`. */
	workPoolWorker: boolean;
	resolveServiceTierByFamily?: CreateAgentSessionOptions["resolveServiceTierByFamily"];
	onFirstChatDispatch?: () => void;
	promptCacheMember?: PromptCacheFanoutMember;
}

/** Names of the child's explicitly supplied tools; they win over same-named MCP proxies on every rebind. */
function explicitSubagentToolNames(spec: SubagentSessionSpec): ReadonlySet<string> {
	return new Set((spec.options.customTools ?? []).map(tool => tool.name));
}

function buildSubagentSessionOptions(
	spec: SubagentSessionSpec,
	settings: Settings,
	sessionManager: SessionManager,
	expectedAgentRef: CreateAgentSessionOptions["expectedAgentRef"],
	mcpFollower: MCPToolFollower | undefined,
	launch?: SubagentLaunchInputs,
): CreateAgentSessionOptions {
	const inputs = spec.prompt;
	// MCP proxies are minted per build, not captured in the spec: a kept-alive
	// subagent revived after `/mcp reload` must see the manager's current tools.
	const mcpTools = mcpFollower?.proxyTools() ?? [];
	const customTools = spec.options.customTools ?? [];
	return {
		...spec.options,
		mcpTools: mcpTools.length > 0 ? mcpTools : undefined,
		mcpToolScope: mcpFollower?.scope,
		syncMCPTools: mcpFollower ? () => mcpFollower.sync() : undefined,
		customTools: customTools.length > 0 ? customTools : undefined,
		settings,
		sessionManager,
		expectedAgentRef,
		resolveServiceTierByFamily: launch?.resolveServiceTierByFamily,
		onFirstChatDispatch: launch?.onFirstChatDispatch,
		promptCacheMember: launch?.promptCacheMember,
		workPoolWorker: launch?.workPoolWorker,
		// A launch prompts its assignment only after setup; a revive's turns are its IRC wakes.
		awaitingAssignment: launch !== undefined,
		systemPrompt: defaultPrompt => {
			// A revive shows the roster the parked session's prompt held, and a rebuild that leaves the
			// rest of the prompt unchanged keeps the roster the prompt it replaces showed: peer rows carry
			// each peer's live activity, so a re-collected roster changed the prompt's bytes on every such
			// rebuild and the provider wrote the whole conversation to its prompt cache again. A rebuild
			// whose default blocks changed loses the cached prefix anyway, so it catches the roster up.
			const ircRoster = !inputs.ircEnabled
				? undefined
				: inputs.reviving && inputs.ircRoster
					? inputs.ircRoster
					: (heldIrcRoster(inputs, defaultPrompt) ??
						collectIrcPeerRoster(AgentRegistry.global(), inputs.id, inputs.ircRoot.sessionFile));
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
				pendingJobs: inputs.pendingJobs,
				// Read the live item set through the registry instead of capturing the session, which
				// would pin its whole graph past park. A revive builds while the registry session is
				// null, so it renders the cleared set rather than the launch-time pooled instructions.
				workPoolYieldItems:
					ownAttachedSession(inputs.id)?.getWorkPoolYieldItems?.() ?? launch?.workPoolYieldItems ?? [],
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
		},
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
	if (held) {
		for (const rendered of inputs.ircRenders.keys()) {
			if (!held.includes(rendered)) inputs.ircRenders.delete(rendered);
		}
	}
	inputs.ircRenders.set(block, roster);
}

/**
 * When `session` is disposed, keeps the roster its base prompt held for the next warm revive to
 * render again. The base, not the effective prompt: a `before_agent_start` override may rewrite
 * the block, and the revived turn re-runs that hook over the same base.
 */
function trackSubagentIrcRoster(session: AgentSession, inputs: SubagentPromptInputs): void {
	session.addDisposer(() => {
		inputs.ircRoster = session.baseSystemPrompt
			.map(block => inputs.ircRenders.get(block))
			.find(roster => roster !== undefined);
		inputs.ircRenders.clear();
	});
}

/** Re-resolves the IRC roster root a subagent's prompt scopes its peer rows to. */
async function refreshSubagentIrcRoot(
	inputs: SubagentPromptInputs,
	sessionManager: SessionManager,
	sessionFile: string | null,
): Promise<void> {
	if (!inputs.ircEnabled) return;
	const registry = AgentRegistry.global();
	inputs.ircRoot.sessionFile = await ensurePersistedRoster(
		registry,
		sessionManager.getSessionFile() ??
			sessionFile ??
			registry.get(inputs.id)?.sessionFile ??
			registry.get(MAIN_AGENT_ID)?.sessionFile,
		sessionFile ? sessionManager.getStorage() : undefined,
	);
}

/** Recipe for a subagent's settings overlay: its parent plus the overlay's own writes. */
interface SubagentSettingsRecipe {
	parent: Settings;
	layers: OverlayLayers;
	chainRoot: SubagentChainRoot | undefined;
}

function captureSubagentSettings(parent: Settings, settings: SubagentChainSettings): SubagentSettingsRecipe {
	return { parent, layers: settings.overlayLayers(), chainRoot: settings[kChainRoot] };
}

function restoreSubagentSettings(recipe: SubagentSettingsRecipe): Settings {
	const settings: SubagentChainSettings = recipe.parent.restoreOverlay(recipe.layers);
	settings[kChainRoot] = recipe.chainRoot;
	return settings;
}

/** Everything the lifecycle reviver of a kept-alive subagent needs, captured explicitly. */
interface WarmReviveCapture {
	sessionFile: string;
	/** The launch's result publisher retains its output path until its final publication settles. */
	driver: { publishing: boolean };
	sessionStorage: SessionStorage;
	spec: SubagentSessionSpec;
	/** A per-call worker never switches models; its warm revive keeps only the exact saved model. */
	perCallModel: boolean;
	/** Re-captured whenever the live session is disposed, so a revive restores its latest settings writes. */
	settings: SubagentSettingsRecipe;
	parentArtifactManager: ArtifactManagerApi | undefined;
	/** Todos are parent-owned and stripped from subagents, except under prewalk (its todo gate needs them). */
	keepTodo: boolean;
	wake: IrcWakeTurnMonitorOptions;
	/** Exact agent name the live `task.agentAccountPools` entry is looked up by on revive. */
	agentName: string;
	/**
	 * Pending, never-promoted family candidate. The stash lives only on the live manager, so park
	 * re-reads it (when the header still carries no task key) and the revive restores it onto the
	 * fresh manager the reviver opens from disk.
	 */
	pendingCacheCandidate: string | undefined;
	skillVisibility?: SkillVisibilitySnapshot;
}

/** Keeps `capture.pendingCacheCandidate` current with `session`'s manager stash until it is disposed. */
function trackSubagentPendingCandidate(session: AgentSession, capture: WarmReviveCapture): void {
	session.addDisposer(() => {
		const manager = session.sessionManager;
		// An already-persisted header is the carrier a revive reconstitutes from —
		// only an unpromoted stash must be carried, so a header stripped on disk
		// (a deliberate drop of persisted affinity) cannot resurrect it.
		capture.pendingCacheCandidate =
			manager.getHeader()?.taskPromptCacheKey === undefined ? manager.getTaskSiblingCandidate() : undefined;
	});
}

function trackSubagentSkillVisibility(session: AgentSession, capture: WarmReviveCapture): void {
	session.addDisposer(() => {
		capture.skillVisibility = session.snapshotSkillVisibility();
	});
}

/** Keeps `capture.settings` current with `session`'s overlay writes until the session is disposed. */
function trackSubagentSettings(session: AgentSession, capture: WarmReviveCapture): void {
	session.setProjectMoveScope({
		check() {
			if (capture.driver.publishing || capture.spec.prompt.worktree) {
				throw new Error(
					`Cannot freeze task ${capture.spec.prompt.id}: a task driver or retained worktree owns its paths`,
				);
			}
		},
		adopt(paths) {
			const map = (value: string): string => remapMovePath(value, paths);
			const { prompt: promptInputs, options } = capture.spec;
			capture.sessionFile = map(capture.sessionFile);
			promptInputs.cwd = map(promptInputs.cwd);
			promptInputs.planReferencePath = map(promptInputs.planReferencePath);
			if (promptInputs.ircRoot.sessionFile) promptInputs.ircRoot.sessionFile = map(promptInputs.ircRoot.sessionFile);
			if (options.cwd) options.cwd = map(options.cwd);
			if (options.contextFiles) options.contextFiles = options.contextFiles.map(f => ({ ...f, path: map(f.path) }));
			if (options.preloadedExtensionPaths)
				options.preloadedExtensionPaths = options.preloadedExtensionPaths.map(map);
			if (options.preloadedCustomToolPaths)
				options.preloadedCustomToolPaths = options.preloadedCustomToolPaths.map(t => ({ ...t, path: map(t.path) }));
			if (options.preloadedPreparedExtensions)
				options.preloadedPreparedExtensions = options.preloadedPreparedExtensions.map(e => ({
					...e,
					path: map(e.path),
					resolvedPath: map(e.resolvedPath),
				}));
			if (options.skills)
				options.skills = options.skills.map(s => ({
					...s,
					filePath: map(s.filePath),
					baseDir: map(s.baseDir),
					containRoot: s.containRoot && map(s.containRoot),
					pluginRoot: s.pluginRoot && map(s.pluginRoot),
				}));
			if (options.rules) options.rules = options.rules.map(r => ({ ...r, path: map(r.path) }));
			if (options.workspaceTree)
				options.workspaceTree = {
					...options.workspaceTree,
					rootPath: map(options.workspaceTree.rootPath),
					agentsMdFiles: options.workspaceTree.agentsMdFiles.map(map),
				};
		},
	});
	const parent = capture.settings.parent;
	session.addDisposer(() => {
		capture.settings = captureSubagentSettings(parent, session.settings);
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

/** Inputs of a spawn's {@link createDispatchModelGuard}; each field is plain data or process-wide state. */
interface DispatchModelGuardInputs {
	/** `models.offline`: the provider every dispatch must use; `null` when no parent provider resolved. */
	allowedProvider: string | null | undefined;
	perCallModelGrants: PerCallModelGrants | undefined;
	modelRegistry: ModelRegistry;
	effortCeiling: ThinkingLevelCeiling | undefined;
}

/**
 * Dispatch-model guard for a spawn's {@link SubagentSessionSpec}. The spec outlives the run inside
 * the lifecycle reviver, so the guard is built at module scope: a closure created inside the run
 * would keep the run's scope — its monitor and the session it disposes on park — reachable.
 */
function createDispatchModelGuard(inputs: DispatchModelGuardInputs): (model: Model) => void {
	const { allowedProvider, perCallModelGrants, modelRegistry, effortCeiling } = inputs;
	return model => {
		if (allowedProvider !== undefined && model.provider !== allowedProvider) {
			throw new Error("Offline mode: subagent dispatch must use the active parent provider.");
		}
		if (perCallModelGrants) {
			assertPerCallModelApproved(model, perCallModelGrants, modelRegistry);
			assertModelFitsTaskEffortCeiling(model, effortCeiling);
		}
	};
}

/**
 * Lifecycle reviver for a parked subagent: park closed the JSONL writer, so reopening takes the
 * single-writer lock cleanly and restores the full message history (createAgentSession →
 * agent.replaceMessages). Isolated runs keep their worktree for the same lifecycle, so they use
 * this path too. Built at module scope and handed nothing but `capture`: JSC keeps an enclosing
 * function's `arguments` reachable from its arrow closures, so any extra parameter would be pinned.
 */
function createWarmSubagentReviver(capture: WarmReviveCapture): AgentReviver {
	return async expectedAgentRef => {
		const { id } = capture.spec.prompt;
		const reopened = await SessionManager.open(capture.sessionFile, undefined, capture.sessionStorage, {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		if (!hasConversationalHistory(reopened.getEntries())) {
			await reopened.close();
			throw new Error(
				`Cannot revive subagent "${id}": session file "${capture.sessionFile}" has no message history ` +
					`(truncated to header/session_init). The agent was not revived.`,
			);
		}
		if (capture.parentArtifactManager) {
			reopened.adoptArtifactManager(capture.parentArtifactManager);
		}
		// The stash died with the parked manager: hand the pending, never-promoted
		// family candidate to the fresh one so the first eligible request after
		// revival still finds and persists it.
		if (capture.pendingCacheCandidate !== undefined) {
			reopened.setTaskSiblingCandidate(capture.pendingCacheCandidate);
		}
		await refreshSubagentIrcRoot(capture.spec.prompt, reopened, capture.sessionFile);
		const mcpManager = capture.spec.options.mcpManager;
		// The revived session reopens its own view from the grants its record kept, so it renders
		// the tools its earlier requests rendered.
		const mcpFollower = mcpManager
			? followMCPTools(
					scopeMCPManager(mcpManager, capture.spec.options.mcpServers),
					{
						scope: reopened.getSessionId(),
						grants: expectedAgentRef.history?.mcpToolGrants,
						onClose: recordMCPToolGrants(id),
					},
					explicitSubagentToolNames(capture.spec),
				)
			: undefined;
		let revived: AgentSession;
		// Account pools are owner policy: take the live exact-name entry, as
		// dispatch and persisted revival do, never the spawn-time copy.
		const agentAccountPools = validateAgentAccountPools(cfgTaskAgentAccountPools.get(capture.settings.parent));
		capture.spec.prompt.reviving = true;
		// A session-local switch since spawn (a prewalk handoff) owns the model and effort: the
		// transcript restores the effort, and the spawn selection only backs the model up when it is
		// unavailable. The spawn's prewalk stays configured; the coordinator sees it was spent.
		// A per-call worker never prepends a session-local switch: it revives on its spawn model, and a
		// runtime fallback, like the main loop's, lasts only for the session that took it.
		const sessionLocalModel = capture.perCallModel ? undefined : reopened.getSessionLocalModelChange()?.model;
		try {
			try {
				const settings = restoreSubagentSettings(capture.settings);
				const options = buildSubagentSessionOptions(
					capture.spec,
					settings,
					reopened,
					expectedAgentRef,
					mcpFollower,
				);
				({ session: revived } = await createAgentSession({
					...options,
					// The live operator setting decides, as on cold revival; a worker-local opt-out still holds.
					...(capture.perCallModel
						? { disableModelFallback: !perCallModelFallbacksEnabled(settings) }
						: undefined),
					initialSkillVisibility: capture.skillVisibility ?? EMPTY_SKILL_VISIBILITY,
					...(sessionLocalModel
						? {
								model: undefined,
								modelPattern: [
									sessionLocalModel,
									...(options.model
										? [formatModelStringWithRouting(options.model)]
										: options.modelPattern === undefined
											? []
											: [options.modelPattern].flat()),
								],
								modelPatternFallbackRole: undefined,
								modelPatternDefaultFallbackChain: undefined,
								thinkingLevel: undefined,
							}
						: undefined),
					oauthAccountPools: Object.hasOwn(agentAccountPools, capture.agentName)
						? agentAccountPools[capture.agentName]
						: undefined,
				}));
			} catch (error) {
				mcpFollower?.dispose();
				throw error;
			}
			mcpFollower?.bind(revived);
			trackSubagentSettings(revived, capture);
			trackSubagentPendingCandidate(revived, capture);
			trackSubagentIrcRoster(revived, capture.spec.prompt);
			trackSubagentSkillVisibility(revived, capture);
			const withoutParentOwnedTools = (toolNames: string[]): string[] =>
				capture.keepTodo ? toolNames : toolNames.filter(name => name !== "todo");
			// Strip what the spawn stripped, before extensions start: the rebuilt session enables its defaults again.
			const revivedToolNames = revived.getEnabledToolNames();
			const subagentToolNames = withoutParentOwnedTools(revivedToolNames);
			if (subagentToolNames.length !== revivedToolNames.length) {
				await revived.setActiveToolsByName(subagentToolNames);
			}
			// Re-run the executor's extension wiring on the rebuilt session. Skipping it leaves the
			// runner pre-init, so a `tool_call` handler touching a runtime action trips the
			// fail-closed gate and blocks every tool (including `yield`) in the revived agent (issue #8824).
			await initializeExtensions(revived, {
				reportSendError: (action, err) => logger.error("Extension send failed", { action, error: err.message }),
				reportRuntimeError: err => logger.error("Extension error", { path: err.extensionPath, error: err.error }),
				filterActiveTools: withoutParentOwnedTools,
			});
			await replayRevivedAgentStart(revived);
		} finally {
			capture.spec.prompt.reviving = false;
		}
		AgentRegistry.global().syncSessionStatus(id, revived);
		attachIrcWakeTurnMonitor(revived, capture.wake);
		return revived;
	};
}

/**
 * Run a single agent. On the main thread with worker mode on, the pool places the whole run
 * on this thread or in a pooled subagent worker (the child session is homed where it runs),
 * by how many subagents run at once; otherwise — worker mode off, or already inside a
 * worker, so nested spawns stay in their worker — it runs on this thread. Worker mode is
 * read from `options.settings`; a call without settings runs here.
 */
export async function runSubprocess(options: ExecutorOptions): Promise<SingleResult> {
	// A server-scoped manager view never leaves its thread: the run carries the process manager plus the scope as data.
	if (options.mcpManager) {
		const { manager, servers } = unscopeMCPManager(options.mcpManager);
		if (servers !== undefined) {
			options = { ...options, mcpManager: manager, mcpServers: intersectMCPServers(options.mcpServers, servers) };
		}
	}
	const pool = isMainThread() && options.settings ? subagentWorkerPool(options.settings) : undefined;
	return pool ? runSubprocessPlaced(pool, options, runSubprocessOnThisThread) : runSubprocessOnThisThread(options);
}

/** A routed {@link runSubprocess} call as it crosses into a worker. */
export interface SubagentRunRequest {
	/** The caller's options, after `bridgeIntegrationOptions`. */
	readonly options: ExecutorOptions;
	/** Chain root values tagged on `options.settings` (a symbol property, which never crosses). */
	readonly chainRoot: SubagentChainRoot | undefined;
}

/** Package `options` for a worker, carrying what the settings' symbol tag holds explicitly. */
export function subagentRunRequest(options: ExecutorOptions): SubagentRunRequest {
	const settings: SubagentChainSettings | undefined = options.settings;
	return { options, chainRoot: settings?.[kChainRoot] };
}

/** Worker entry of a routed run: re-tag the settings mirror, then run here. */
export function runSubagentRunRequest(request: SubagentRunRequest): Promise<SingleResult> {
	const settings: SubagentChainSettings | undefined = request.options.settings;
	if (settings && request.chainRoot) settings[kChainRoot] = request.chainRoot;
	return runSubprocessOnThisThread(request.options);
}

/**
 * The parent skills the child session gets. Without an agent `skills` allowlist, `options.skills` unchanged; with
 * one, the skills it admits plus each autoloaded skill it excludes, added hidden (`hide`) so the injected body's
 * `skill://` references still resolve.
 */
function subagentSkills(
	options: Pick<ExecutorOptions, "skills" | "agent" | "autoloadSkills">,
): ExecutorOptions["skills"] {
	const { skills, agent, autoloadSkills } = options;
	if (skills === undefined || agent.skills === undefined) return skills;
	const allowed = filterSkillsByAllowlist(skills, agent.skills);
	const unlisted = (autoloadSkills ?? [])
		.filter(skill => !allowed.some(kept => kept.name === skill.name))
		.map(skill => (skill.hide === true ? skill : { ...skill, hide: true }));
	return unlisted.length === 0 ? allowed : [...allowed, ...unlisted];
}

/**
 * How a live child takes its parent's context on a reload: only what its spawn handed it, narrowed as at the
 * spawn. The spec keeps the result, so a warm revive starts from it too; a cold revive restores an allowlisted
 * child's skills by the names `session_init` recorded at the spawn.
 */
function trackInheritedContext(spec: SubagentSessionSpec, run: ExecutorOptions): void {
	const { agent } = run;
	const autoload = new Set(run.autoloadSkills?.map(skill => skill.name));
	spec.options.inheritContext = parent => {
		const { options } = spec;
		const autoloadSkills = parent.skills?.filter(skill => autoload.has(skill.name));
		const taken: InheritedContext = {
			rules: options.rules && parent.rules,
			contextFiles: options.contextFiles && parent.contextFiles,
			skills: options.skills && subagentSkills({ skills: parent.skills, agent, autoloadSkills }),
		};
		options.rules = taken.rules ?? options.rules;
		options.contextFiles = taken.contextFiles ?? options.contextFiles;
		options.skills = taken.skills ?? options.skills;
		return taken;
	};
}

/**
 * The `session_init` fields for an agent that declares a `skills` allowlist: the names of the skills the child got,
 * and which of them stay unlisted, so cold revival restores the same list. Empty when the agent declares none; a
 * revived child then rediscovers its skills.
 */
function narrowedSkillsInit(
	agent: AgentDefinition,
	skills: readonly Skill[] | undefined,
): { skills?: string[]; hiddenSkills?: string[] } {
	if (agent.skills === undefined || skills === undefined) return {};
	const hiddenSkills = skills.filter(skill => skill.hide === true).map(skill => skill.name);
	return { skills: skills.map(skill => skill.name), ...(hiddenSkills.length > 0 ? { hiddenSkills } : {}) };
}

/**
 * Run a single agent on the calling thread: create the child session here, drive and
 * monitor it, and finalize its lifecycle. {@link runSubprocess} routes here.
 */
async function runSubprocessOnThisThread(options: ExecutorOptions): Promise<SingleResult> {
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
	const driver = { publishing: true };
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
	const subagentSettings = createSubagentSettings(
		settings,
		{
			...compactionThresholdSettings(options.compactionThresholdOverride),
			...cacheRetentionSettings(options.cacheRetentionOverride),
			...agentSpotlightSettings(settings, agent.name),
			...subagentLspWritethroughSettings(settings),
			...(agent.readSummarize === false ? { "read.summarize.enabled": false } : undefined),
			...(agent.memory === false ? MEMORY_OFF_SETTINGS : undefined),
			// Isolated runs must not expose roots outside the worktree.
			...(worktree !== undefined ? { "workspace.additionalDirectories": [] } : undefined),
			...(advisorSelection ? { "advisor.enabled": true } : undefined),
			...(advisorRolePattern
				? { modelRoles: { ...settings.getModelRoles(), advisor: advisorRolePattern } }
				: undefined),
		},
		options.parentServiceTier,
	);
	const maxRecursionDepth = cfgTaskMaxRecursionDepth.get(settings);
	const maxRuntimeMs = Math.max(0, Math.trunc(Number(options.maxRuntimeMs ?? cfgTaskMaxRuntimeMs.get(settings)) || 0));
	// TTL before an adopted idle subagent is parked by the lifecycle manager.
	// <= 0 disables parking (the session stays live until process teardown).
	const agentIdleTtlMs = Math.trunc(Number(cfgTaskAgentIdleTtlMs.get(settings)) || 0);
	// Beyond this many idle live subagents, the longest-idle are parked at once. <= 0 disables.
	const maxIdleAgents = Math.trunc(Number(cfgTaskMaxIdleAgents.get(settings)) || 0);
	const pendingJobs = pendingJobsPolicy(settings, options.parentAgentId, worktree !== undefined);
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
	let lifecycle: StartedSubagentLifecycle | undefined;
	let runAborted = false;

	const runSubagent = async (): Promise<FinalizeRunArgs["done"]> => {
		const sessionAbortController = new AbortController();
		const abortSignal = monitor.abortSignal;
		let exitCode = 0;
		let error: string | undefined;
		let aborted = false;
		let abortReasonText: string | undefined;
		let refused = false;
		let handedOffJobs: HandedOffJob[] | undefined;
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

			if (options.perCallModelGrants || options.pinnedModel) {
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
					options.pinnedModel ? undefined : options.parentActiveModelPattern,
					modelRegistry,
					settings,
					id,
					{ exactOnly: !!options.perCallModelGrants, allowedProvider },
				),
			);
			if (cfgOffline.get(settings) && !model) {
				throw new Error("Offline mode: no subagent model is available on the active parent provider.");
			}
			if (options.pinnedModel) {
				// A tag names the model that must run, so a model that cannot is a refused spawn, not another model's run.
				const pinned = `Agent "${agent.name}" is pinned by the user to ${modelPatterns.join(", ")}`;
				const refused =
					"It was not started, because a user-tagged model never runs as another model. Tell the user.";
				if (!model) {
					throw new Error(
						`${pinned}, which is not an available model: its provider may be signed out or disabled. ${refused}`,
					);
				}
				// A host that resolves credentials itself is the only judge of them.
				if (!options.getApiKey) {
					const key = await awaitAbortable(modelRegistry.getApiKey(model, id));
					if (key !== kNoAuth && !isAuthenticated(key)) {
						throw new Error(
							`${pinned}, which has no usable credentials right now; \`/login ${model.provider}\` signs the provider in again. ${refused}`,
						);
					}
				}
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
			// The parent's effort caps the child on top of that ceiling; unlike it, a model whose floor is above the
			// parent's effort runs at its floor instead of failing the spawn (see capEffortCeilingAtParent).
			const taskCeiling =
				options.effort !== undefined || options.perCallModelGrants ? taskEffortCeiling(settings) : undefined;
			const parentThinking = cfgTaskCapEffortAtParent.get(settings) ? options.parentThinkingLevel : undefined;
			const parentEffort =
				parentThinking === ThinkingLevel.Off || parentThinking === ThinkingLevel.Inherit
					? undefined
					: parentThinking;
			const spawnEffortCeiling = parentEffort ? capEffortCeilingAtParent(taskCeiling, parentEffort) : taskCeiling;
			const modelEffortCeiling = effortCeilingFor(spawnEffortCeiling, model);
			if (model) assertModelFitsTaskEffortCeiling(model, taskCeiling);
			// A per-call `model`'s explicit `:level` comes from the same caller as
			// `effort` and is the more precise of the two, so it wins; `:auto`
			// names no level and leaves the hint in charge.
			const perCallLevel =
				options.callerSelectedModel && explicitThinkingLevel && resolvedThinkingLevel !== AUTO_THINKING;
			const effortLevel =
				options.effort !== undefined && !perCallLevel
					? resolveTaskEffortLevel(model, options.effort, modelEffortCeiling)
					: undefined;
			const resolveSpawnLevel = (level: ConfiguredThinkingLevel | undefined) =>
				resolveThinkingLevelForModelWithinCeiling(model, level, modelEffortCeiling) ?? level;
			const explicitLevel =
				explicitThinkingLevel && resolvedThinkingLevel !== AUTO_THINKING
					? resolveSpawnLevel(resolvedThinkingLevel)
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
			// Precedence: a parent thinking `off` > per-call `:level` > caller `effort` > explicit `:level`
			// suffix on the resolved model pattern > agent-definition default (e.g. task's `auto`) >
			// pattern-derived level. Whichever concrete level wins is clamped to `spawnEffortCeiling`;
			// `auto` keeps its provisional and per-turn picks capped inside the session.
			const selectedThinkingLevel =
				parentThinking === ThinkingLevel.Off
					? ThinkingLevel.Off
					: (effortLevel ?? (explicitThinkingLevel ? explicitLevel : (thinkingLevel ?? resolvedThinkingLevel)));
			const effectiveThinkingLevel =
				selectedThinkingLevel === AUTO_THINKING ? selectedThinkingLevel : resolveSpawnLevel(selectedThinkingLevel);
			// A per-call worker owns only the chain keyed to its exact model, never the parent's or the
			// default chain; it walks it only under `task.perCallModelFallbacks: runtime`.
			const ownFallbackChain =
				options.perCallModelGrants && model
					? resolvePerCallRetryFallbackChain(subagentSettings, modelRegistry, model, effectiveThinkingLevel)
					: inheritedRetryFallbackChain;
			const retryFallbackRole = installSubagentRetryFallbackChain({
				settings: subagentSettings,
				id,
				candidates: resolveSubagentRetryFallbackCandidates(modelPatterns, modelRegistry, subagentSettings).filter(
					candidate => allowedProvider === undefined || candidate.model.provider === allowedProvider,
				),
				inheritedFallbackChain:
					allowedProvider === undefined
						? ownFallbackChain
						: ownFallbackChain?.filter(entry => {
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
				? SessionManager.open(sessionFile, undefined, options.sessionStorage, {
						initialCwd: effectiveCwd,
						parentSession: options.sessionFile ?? undefined,
						forkTrigger: "task",
						suppressBreadcrumb: true,
					})
				: Promise.resolve(SessionManager.inMemory(effectiveCwd));
			// Setup below can fail before this promise's consumption boundary.
			// Observe rejection immediately while preserving it for the later await.
			sessionManagerPromise.catch(() => {});

			// Derive subagent-scoped telemetry from the parent's config so the
			// child loop's spans nest under the parent's active execute_tool span
			// (OTEL context propagation handles parent linkage automatically),
			// carry the subagent's own agent identity, and use the subagent's
			// own session id for `gen_ai.conversation.id`.
			const subagentAgentIdentity: AgentIdentity | undefined = options.parentTelemetry
				? {
						id,
						name: agent.name,
						description: agent.description,
					}
				: undefined;
			const subagentTelemetry: AgentTelemetryConfig | undefined =
				options.parentTelemetry && subagentAgentIdentity
					? {
							...options.parentTelemetry,
							agent: subagentAgentIdentity,
							// Clear parent's conversationId; the child loop falls back to
							// its own AgentLoopConfig.sessionId. The trace-wide session
							// stays the parent's live session (the host sets it), else the root's.
							conversationId: undefined,
							sessionId: telemetrySessionId(options.parentTelemetry, options.rootSessionId),
						}
					: undefined;

			// Per-agent prewalk: the agent definition's `prewalk` frontmatter or the
			// `task.agentPrewalk` settings override hands the subagent off to a
			// fast/cheap target at its first edit/write — the same mechanism as the
			// session-level --prewalk. The bundled generic `task` agent has no
			// frontmatter default; the `task.prewalk` toggle (default off) arms it.
			// Resolution failures skip prewalk instead of failing the spawn. A per-call
			// worker only switches models through its own approved runtime fallbacks, so it never prewalks.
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

			// `task.agentMcp` replaces the frontmatter declaration; agents without an entry keep theirs.
			const mcpOverrides = cfgTaskAgentMcp.get(settings);
			const declaredMcp = Object.hasOwn(mcpOverrides, agent.name)
				? parseAgentMcp(mcpOverrides[agent.name])
				: agent.mcp;
			const mcpServers = intersectMCPServers(options.mcpServers, declaredMcp);
			const parentMcp = options.mcpManager;
			if (declaredMcp?.length && parentMcp) {
				// Looks up only the declared names: `listServers()` would summarize every server's tools per spawn.
				const unknown = declaredMcp.filter(name => parentMcp.describeServer(name) === undefined);
				if (unknown.length > 0) {
					logger.warn("Agent mcp declaration names unknown MCP servers", { agent: agent.name, servers: unknown });
				}
			}
			const enableMCP = !restrictToolNames && (options.enableMCP ?? true) && mcpServers?.length !== 0;
			const mcpManager = enableMCP ? options.mcpManager : undefined;

			if (options.parentTelemetry && subagentAgentIdentity) {
				const parentTelemetryHandle = resolveTelemetry(
					options.parentTelemetry,
					options.parentTelemetry.conversationId,
				);
				recordHandoff(parentTelemetryHandle, {
					fromAgent: options.parentTelemetry.agent,
					toAgent: subagentAgentIdentity,
				});
			}

			const { normalized: normalizedOutputSchema } = normalizeSchema(outputSchema);
			// Rebuilding an equivalent session from the same JSONL file re-invokes
			// createAgentSession with this spec (same agent id, tools, model, system
			// prompt, artifacts dir) — only the SessionManager and settings differ.
			const sessionSpec: SubagentSessionSpec = {
				options: {
					cwd: effectiveCwd,
					costGate: options.costGate,
					additionalDirectories: worktree !== undefined ? undefined : options.additionalDirectories,
					authStorage,
					modelRegistry,
					getApiKey: options.getApiKey,
					credentialSourceSessionId: options.credentialSourceSessionId,
					oauthAccountPools: options.oauthAccountPools,
					backgroundLifecycle: options.backgroundLifecycle,
					strictJobScope: pendingJobs?.mode !== "handoff",
					timedPromotion: options.timedPromotion,
					inheritedSessionAgents: options.inheritedSessionAgents,
					inheritedNamedSecrets: options.inheritedNamedSecrets,
					inheritedSecretKeyDir: options.inheritedSecretKeyDir,
					model,
					modelPattern: model || modelOverride === undefined ? undefined : modelPatterns,
					modelPatternParentFallback:
						model || modelOverride === undefined ? undefined : options.parentActiveModelPattern,
					modelPatternFallbackRole:
						model || modelOverride === undefined ? undefined : subagentRetryFallbackRole(id),
					modelPatternDefaultFallbackChain:
						model || modelOverride === undefined ? undefined : inheritedRetryFallbackChain,
					thinkingLevel: effectiveThinkingLevel,
					...(perCallModelGrants || allowedProvider !== undefined
						? {
								assertDispatchModel: createDispatchModelGuard({
									allowedProvider,
									perCallModelGrants,
									modelRegistry,
									effortCeiling: taskCeiling,
								}),
								// A per-call worker never switches models unless the operator opts into runtime
								// fallbacks; even then it walks only its own chain, every hop held to the grants
								// above, and never promotes to a larger-context model.
								...(perCallModelGrants
									? {
											disableModelFallback: !perCallModelFallbacksEnabled(settings),
											disableContextPromotion: true,
											exclusiveRetryFallbackRole: subagentRetryFallbackRole(id),
										}
									: {}),
								disableServerSideFallback: true,
							}
						: {}),
					thinkingLevelCeiling: spawnEffortCeiling,
					// Bridge long tool waits (a third of them happen in subagents), but never
					// warm after the subagent settles; the user's `off` still wins.
					cacheWarming: "streaming",
					toolNames,
					outputSchema,
					outputSchemaMode: options.outputSchemaMode,
					restrictToolNames,
					allowRestrictedExtensionTools: options.allowRestrictedExtensionTools,
					requireYieldTool: structured,
					contextFiles: options.contextFiles,
					noContextFiles: options.noContextFiles,
					// Subagents never receive AGENTS.md, including from additional workspace roots they rediscover.
					excludeAgentsMd: true,
					skills: subagentSkills(options),
					promptTemplates: options.promptTemplates,
					workspaceTree: options.workspaceTree,
					rules: options.rules,
					extensionRoots: options.extensionRoots,
					preloadedExtensionPaths: restrictToolNames ? [] : options.preloadedExtensionPaths,
					preloadedPreparedExtensions: options.preloadedPreparedExtensions,
					preloadedCustomToolPaths: restrictToolNames ? [] : options.preloadedCustomToolPaths,
					hasUI: false,
					prewalk,
					spawns: spawnsEnv,
					taskDepth: childDepth,
					// The whole spawn tree shares the root session's observability bus,
					// so nested lifecycle/progress/event frames reach its surfaces
					// without leaking into another root session's traffic.
					subagentEventBus: options.subagentEventBus,
					parentHindsightSessionState: options.parentHindsightSessionState,
					parentMnemopiSessionState: options.parentMnemopiSessionState,
					parentTaskPrefix: id,
					asyncJobManager: options.asyncJobManager,
					parentAgentId: options.parentAgentId,
					parentSessionKey: options.parentSessionKey,
					// The child's own spawns join the same main session's tree; a warm revive builds from this spec too.
					rootSessionId: options.rootSessionId,
					ownerKey: options.ownerKey,
					agentId: id,
					agentDisplayName: agent.name,
					agentName: agent.name,
					enableLsp: lspEnabled,
					enableIrc: options.enableIrc,
					skipPythonPreflight,
					enableMCP,
					mcpManager,
					mcpServers,
					// MCP proxies are minted per build as `mcpTools` in buildSubagentSessionOptions.
					customTools: options.customTools,
					localProtocolOptions: options.localProtocolOptions,
					telemetry: subagentTelemetry,
				},
				prompt: {
					id,
					model: progress.resolvedModel,
					agentSystemPrompt: agent.systemPrompt,
					context: options.context?.trim() ?? "",
					planReference: options.planReference?.content ?? "",
					planReferencePath: options.planReference?.path ?? "",
					worktree: worktree ?? "",
					cwd: effectiveCwd,
					structured,
					outputSchema: normalizedOutputSchema,
					outputSchemaOverridesAgent: options.outputSchemaOverridesAgent === true,
					pendingJobs: pendingJobs?.mode,
					ircEnabled,
					ircRoot: {},
					ircRenders: new Map(),
					reviving: false,
				},
			};

			trackInheritedContext(sessionSpec, options);

			const sessionManager = await awaitAbortable(sessionManagerPromise);
			if (options.parentArtifactManager) {
				sessionManager.adoptArtifactManager(options.parentArtifactManager);
			}
			sessionOpenedAt = performance.now();
			await refreshSubagentIrcRoot(sessionSpec.prompt, sessionManager, sessionFile);

			const hasExistingModelRole = sessionManager.getLastModelChangeRole() !== undefined;
			// Subscribe before the builder mints proxies so a manager change during
			// session startup is replayed on bind instead of lost.
			const mcpFollower = mcpManager
				? followMCPTools(
						scopeMCPManager(mcpManager, mcpServers),
						{
							scope: sessionManager.getSessionId(),
							seed: options.mcpToolScope,
							onClose: recordMCPToolGrants(id),
						},
						explicitSubagentToolNames(sessionSpec),
					)
				: undefined;
			let session: AgentSession;
			let modelFallbackMessage: string | undefined;
			let sessionPromise: Promise<CreateAgentSessionResult> | undefined;
			try {
				sessionPromise = createAgentSession(
					buildSubagentSessionOptions(sessionSpec, subagentSettings, sessionManager, null, mcpFollower, {
						workPoolYieldItems: options.workPoolYieldItems ?? [],
						workPoolWorker: options.workPoolYieldItems !== undefined,
						// A revived session restores the tier history it persisted (including
						// tiers a provider rejected or an extension changed since spawn); only
						// the fresh spawn resolves the per-agent override.
						resolveServiceTierByFamily,
						onFirstChatDispatch: () => {
							firstChatDispatchAt ??= performance.now();
						},
						promptCacheMember: options.promptCacheMember,
					}),
				);
				({ session, modelFallbackMessage } = await awaitAbortable(sessionPromise));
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
			} catch (err) {
				// Another agent holds the id: session creation refused it before writing anything keyed by it.
				if (err instanceof AgentIdOwnedError) refused = true;
				mcpFollower?.dispose();
				// Abort raced session startup. The session may still resolve later
				// holding live LSP/MCP child processes — dispose it when it does so
				// a cancelled subagent cannot leak them.
				void sessionPromise?.then(created => created.session.dispose()).catch(() => {});
				throw err;
			}
			mcpFollower?.bind(session);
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
			// Todos are parent-owned bookkeeping and stripped from subagents —
			// except under prewalk, whose plan nudge + todo gate require the
			// subagent to commit its own todo list before the hand-off.
			const isParentOwnedTool = (name: string): boolean => !prewalk && name === "todo";
			if (sessionFile !== null) {
				const reviveCapture: WarmReviveCapture = {
					sessionFile,
					driver,
					sessionStorage: sessionManager.getStorage(),
					spec: sessionSpec,
					perCallModel: perCallModelGrants !== undefined,
					settings: captureSubagentSettings(settings, subagentSettings),
					parentArtifactManager: options.parentArtifactManager,
					keepTodo: prewalk !== undefined,
					wake: wakeOptions,
					agentName: agent.name,
					pendingCacheCandidate: undefined,
				};
				trackSubagentSettings(session, reviveCapture);
				trackSubagentPendingCandidate(session, reviveCapture);
				trackSubagentIrcRoster(session, sessionSpec.prompt);
				trackSubagentSkillVisibility(session, reviveCapture);
				reviveSession = createWarmSubagentReviver(reviveCapture);
			}

			// Emit lifecycle start event
			lifecycle = emitSubagentStarted(options, agent, {
				id,
				detached: options.detached,
				sessionFile: subtaskSessionFile,
				index,
			});

			const subagentToolNames = session.getEnabledToolNames();
			const filteredSubagentTools = subagentToolNames.filter(name => !isParentOwnedTool(name));
			if (filteredSubagentTools.length !== subagentToolNames.length) {
				await awaitAbortable(session.setActiveToolsByName(filteredSubagentTools));
			}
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

			session.sessionManager.appendSessionInit({
				// Blocks as sent; the session appends a newer session_init whenever a model call's base changes.
				systemPrompt: session.agent.state.systemPrompt,
				task,
				context: sessionSpec.prompt.context || undefined,
				tools: persistedSubagentTools,
				mountedTools: session.getMountedToolCommandNames(),
				agent: agent.name,
				modelRole: modelRole ?? resolveExplicitModelRole(modelOverride ?? agent.model, subagentSettings),
				resolvedModel: progress.resolvedModel,
				...(perCallModelGrants
					? {
							perCallModel: true,
							// Display selectors can conflate literal :level ids with effort, so revival records each separately.
							perCallModelIdentity: formatModelStringWithRouting(session.model!),
							perCallThinkingLevel: session.configuredThinkingLevel() ?? null,
							perCallOwnFallbackChain: true,
						}
					: {}),
				// An `effort` hint's ceiling must survive a cold revive; a per-call worker's revival applies its own.
				...(taskCeiling !== undefined && !perCallModelGrants ? { taskEffortCeiling: true } : {}),
				...(parentEffort !== undefined ? { parentEffortCeiling: parentEffort } : {}),
				// Deferred model resolution installs this role inside createAgentSession,
				// so read it back from the settings both install paths write.
				retryFallback: getRetryFallbackRole(subagentSettings, subagentRetryFallbackRole(id)),
				readOnly: isReadOnlyAgent(agent),
				spawns: spawnsEnv,
				readSummarize: agent.readSummarize,
				memory: agent.memory,
				...narrowedSkillsInit(agent, sessionSpec.options.skills),
				advisor: advisorSelection ? (advisorRolePattern ?? "on") : undefined,
				compactionThreshold: options.compactionThresholdOverride,
				cacheRetention: options.cacheRetentionOverride,
				outputSchema,
				outputSchemaMode: options.outputSchemaMode,
				// Marks a workpool worker for its whole life, so a revival keeps its `yield` shape.
				workPoolYieldItems: options.workPoolYieldItems && [...options.workPoolYieldItems],
				restrictToolNames: restrictToolNames || undefined,
				mcpServers: mcpServers && [...mcpServers],
				// Isolated runs are never revivable (worktree merged + cleaned):
				// stamp the contract so cold revival leaves them transcript-only
				// even when the workspace was retained for recovery.
				isolated: worktree !== undefined || undefined,
				parentToolCallId: options.parentToolCallId,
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

			// No closure in this block may capture `session`: JSC gives every closure in a
			// block one shared scope object, so the lifecycle reviver built above would
			// then pin the parked, disposed session for the life of the process.
			await awaitAbortable(
				initializeBackgroundExtensions(session, {
					filterActiveTools: toolNames => toolNames.filter(name => !isParentOwnedTool(name)),
				}),
			);

			unsubscribe = attachDrivingMonitor(monitor, session);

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
				pendingJobs,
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
			handedOffJobs = outcome.handedOffJobs;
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
			runAborted = aborted;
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
				// A failed turn can bypass the finish/yield barrier. Keep an isolated
				// checkout under its finite writers until their native deadlines/exit;
				// disconnect is not a request to kill them.
				if (
					worktree !== undefined &&
					options.backgroundLifecycle !== "interactive" &&
					monitor.abortKind() !== "shutdown"
				) {
					const filter = { ownerId: id };
					for (;;) {
						const writers = jobManager
							.getAllJobs(filter)
							.filter(
								job =>
									job.origin === "shellChild" &&
									(job.status === "running" || (job.status === "cancelled" && job.endTime === undefined)),
							);
						if (!writers.length) break;
						await Promise.all(writers.map(job => job.promise));
					}
				}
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
					maxIdleAgents,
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
			handedOffJobs,
		};
	};

	try {
		const done = await runSubagent();
		runAborted = Boolean(done.aborted);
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
		lifecycle?.markSettled();
		// A launch that never held its id records nothing on the agent that holds it.
		if (!done.refused) AgentRegistry.global().setHistory(id, { outputPath: result.outputPath });
		return result;
	} finally {
		driver.publishing = false;
		const fallbackStatus: SubagentRunEnd =
			signal?.aborted || runAborted || monitor.progress.status === "aborted" ? "aborted" : "failed";
		lifecycle?.emitFallbackSettled(fallbackStatus, monitor.progress.description);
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
