/**
 * Event payload and result shapes shared between the extensions and hooks
 * subsystems.
 *
 * Both subsystems observe the same agent/session lifecycle, so the *event*
 * payloads (what happened) and the simpler *result* shapes (handler return
 * values that don't depend on subsystem-specific identifiers like
 * `AgentMessage` vs `Message`) are intentionally identical.
 *
 * Anything that diverges between the two subsystems — UI context, runtime
 * context, command context, tool-call discrimination, or return shapes that
 * carry subsystem-specific message types — lives in the per-subsystem
 * `types.ts` files and is documented there.
 */
import { type AgentMessage, isNonBlankContext, joinAdditionalContext } from "@oh-my-pi/pi-agent-core";
import type { CompactionPreparation, CompactionResult } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantRetryRecovery, ToolResultMessage, UserContentBlock } from "@oh-my-pi/pi-ai";
import type { Rule } from "../capability/rule";
import type { Goal } from "../tools/details/goal";
import type { GoalModeState } from "../goals/state";
import type { AgentSessionEvent } from "../session/agent-session-events";
import type { BranchSummaryEntry, CompactionEntry, SessionEntry } from "../session/session-entries";
import type { CacheWarmingAction, CacheWarmingRentMethod } from "../session/cache-warmer";
import type { TodoItem } from "../tools/details/todo";
import type { BashToolDetails } from "../tools/details/bash";
import type { EditToolDetails } from "../tools/details/edit";
import type { GlobToolDetails } from "../tools/details/glob";
import type { GrepToolDetails } from "../tools/details/grep";
import type { ReadToolDetails } from "../tools/details/read";
import type { WriteToolDetails } from "../tools/details/write";

// ============================================================================
// Session Events
// ============================================================================

/** Fired on initial session load */
export interface SessionStartEvent {
	type: "session_start";
}

/** Fired before switching to another session (can be cancelled) */
export interface SessionBeforeSwitchEvent {
	type: "session_before_switch";
	/** Reason for the switch */
	reason: "new" | "resume" | "fork";
	/** Session file we're switching to (only for "resume") */
	targetSessionFile?: string;
}

/** Fired after switching to another session */
export interface SessionSwitchEvent {
	type: "session_switch";
	/** Reason for the switch */
	reason: "new" | "resume" | "fork";
	/** Session file we came from */
	previousSessionFile: string | undefined;
}

/** Fired after successfully clearing the live/model context without changing session identity. */
export interface SessionClearEvent {
	type: "session_clear";
}

/**
 * What a branch transition does with {@link SessionBeforeBranchEvent.entryId}:
 * - `"branch"`: rewinds to a user message; `entryId` and everything after it are dropped.
 * - `"fork"`: forks at a transcript entry; `entryId` is the last entry kept.
 * - `"btw"`: promotes a `/btw` answer; `entryId` is the last entry kept before it.
 */
export type SessionBranchReason = "branch" | "fork" | "btw";

/** Fired before branching a session (can be cancelled) */
export interface SessionBeforeBranchEvent {
	type: "session_before_branch";
	/** Which transition is running; it decides whether `entryId` is kept or dropped. */
	reason: SessionBranchReason;
	/** The entry the transition cuts at; see {@link SessionBranchReason}. */
	entryId: string;
}

/** Fired after branching a session */
export interface SessionBranchEvent {
	type: "session_branch";
	reason: SessionBranchReason;
	previousSessionFile: string | undefined;
}

/** Fired before context compaction (can be cancelled or customized) */
export interface SessionBeforeCompactEvent {
	type: "session_before_compact";
	/** Compaction preparation with messages to summarize, file ops, previous summary, etc. */
	preparation: CompactionPreparation;
	/** Branch entries (root to current leaf). Use to inspect custom state or previous compactions. */
	branchEntries: SessionEntry[];
	/** Optional user-provided instructions for the summary */
	customInstructions?: string;
	/** Abort signal - handlers should pass this to LLM calls and check it periodically */
	signal: AbortSignal;
}

/** Fired before compaction summarization to customize prompts/context */
export interface SessionCompactingEvent {
	type: "session.compacting";
	sessionId: string;
	messages: AgentMessage[];
}

/** Fired after context compaction */
export interface SessionCompactEvent {
	type: "session_compact";
	compactionEntry: CompactionEntry;
	/** Whether the compaction entry was provided by an extension/hook */
	fromExtension: boolean;
}

/** Fired before the operator ends the session through a close the host can still refuse (can be cancelled). */
export interface SessionBeforeShutdownEvent {
	type: "session_before_shutdown";
	/** Aborted when the close stops waiting: another close request, a signal, or the UI stopping. */
	signal: AbortSignal;
}

/**
 * Fired on process exit (SIGINT/SIGTERM), and before an extension is torn down
 * for a reload.
 *
 * `reason` distinguishes the two. Handlers that announce the session ending,
 * flush a transcript, or otherwise tell something outside the process that the
 * work is over should check it: on `"reload"` the session continues, only this
 * extension instance is being replaced. Absent means `"shutdown"`, so existing
 * handlers keep their current behaviour.
 */
export interface SessionShutdownEvent {
	type: "session_shutdown";
	reason?: "shutdown" | "reload";
}

/** Fired when a main-agent turn is about to settle; handlers may request one continuation turn. */
export interface SessionStopEvent {
	type: "session_stop";
	messages: AgentMessage[];
	turn_id: number;
	last_assistant_message?: AgentMessage;
	session_id: string;
	session_file?: string;
	stop_hook_active: boolean;
	/** Cancels handler waiting when the active settle pass is aborted. */
	signal: AbortSignal;
}

/** Preparation data for tree navigation (used by session_before_tree event) */
export interface TreePreparation {
	/** Node being switched to */
	targetId: string;
	/** Current active leaf (being abandoned), null if no current position */
	oldLeafId: string | null;
	/** Common ancestor of target and old leaf, null if no common ancestor */
	commonAncestorId: string | null;
	/** Entries to summarize (old leaf back to common ancestor or compaction) */
	entriesToSummarize: SessionEntry[];
	/** Whether user chose to summarize */
	userWantsSummary: boolean;
}

/** Fired before navigating to a different node in the session tree (can be cancelled) */
export interface SessionBeforeTreeEvent {
	type: "session_before_tree";
	/** Preparation data for the navigation */
	preparation: TreePreparation;
	/** Abort signal - honors Escape during summarization (model available via ctx.model) */
	signal: AbortSignal;
}

/** Fired after navigating to a different node in the session tree */
export interface SessionTreeEvent {
	type: "session_tree";
	/** The new active leaf, null if navigated to before first entry */
	newLeafId: string | null;
	/** Previous active leaf, null if there was no position */
	oldLeafId: string | null;
	/** Branch summary entry if one was created */
	summaryEntry?: BranchSummaryEntry;
	/** Whether summary came from extension/hook */
	fromExtension?: boolean;
}

/** Union of all session event types */
export interface GoalUpdatedEvent {
	type: "goal_updated";
	goal: Goal | null;
	state?: GoalModeState;
}

export type SessionEvent =
	| SessionStartEvent
	| SessionBeforeSwitchEvent
	| SessionSwitchEvent
	| SessionClearEvent
	| SessionBeforeBranchEvent
	| SessionBranchEvent
	| SessionBeforeCompactEvent
	| SessionCompactingEvent
	| SessionCompactEvent
	| SessionStopEvent
	| SessionBeforeShutdownEvent
	| SessionShutdownEvent
	| SessionBeforeTreeEvent
	| SessionTreeEvent
	| GoalUpdatedEvent;

// ============================================================================
// Agent / Turn Events
// ============================================================================

/**
 * Fired before each LLM call.
 *
 * Original session messages are NOT modified - only the messages sent to the
 * LLM are affected when a handler returns a replacement (the return shape
 * differs between extensions and hooks; see each subsystem's
 * `ContextEventResult`).
 */
export interface ContextEvent {
	type: "context";
	/** Messages about to be sent to the LLM (deep copy, safe to modify) */
	messages: AgentMessage[];
}

/**
 * `messages` without the ones a `context` handler returned that no provider can serialize: a user or
 * developer message whose `content` is neither a string nor a block array, or an assistant or tool
 * result without a block array (#20910). `onDropped` gets their count when there are any.
 */
export function dropMalformedContextMessages<T extends { role: string }>(
	messages: T[],
	onDropped: (count: number) => void,
): T[] {
	const valid = messages.filter(message => {
		if (typeof message !== "object" || message === null) return false;
		const content = "content" in message ? message.content : undefined;
		switch (message.role) {
			case "user":
			case "developer":
				return typeof content === "string" || Array.isArray(content);
			case "assistant":
			case "toolResult":
				return Array.isArray(content);
			default:
				return true;
		}
	});
	if (valid.length !== messages.length) onDropped(messages.length - valid.length);
	return valid;
}

/**
 * Fired when an agent loop starts (once per user prompt).
 */
export interface AgentStartEvent {
	type: "agent_start";
}

/** Fired when an agent loop ends */
export interface AgentEndEvent {
	type: "agent_end";
	messages: AgentMessage[];
	/**
	 * When true, this is not a terminal settle: an automatic continuation is
	 * scheduled, or background work may resume the session. See
	 * `awaitingAsyncWork` to distinguish the latter.
	 */
	willContinue?: boolean;
	/**
	 * True when this settle is awaiting background work rather than an
	 * agent-owned continuation. Prompt unwinding may still be in progress,
	 * and a background result may already be queued.
	 */
	awaitingAsyncWork?: boolean;
}

/** Fired at the start of each turn */
export interface TurnStartEvent {
	type: "turn_start";
	turnIndex: number;
	timestamp: number;
}

/** Fired at the end of each turn */
export interface TurnEndEvent {
	type: "turn_end";
	turnIndex: number;
	message: AgentMessage;
	toolResults: ToolResultMessage[];
}

// ============================================================================
// Compaction / Auto-retry Events
// ============================================================================

/** Fired when auto-compaction starts */
export interface AutoCompactionStartEvent {
	type: "auto_compaction_start";
	reason: "threshold" | "overflow" | "idle" | "incomplete";
	action: "context-full" | "remote" | "handoff" | "shake" | "spotlight" | "smolscan" | "snapcompact";
}

/** Fired when auto-compaction ends */
export interface AutoCompactionEndEvent {
	type: "auto_compaction_end";
	action: "context-full" | "remote" | "handoff" | "shake" | "spotlight" | "smolscan" | "snapcompact";
	result: CompactionResult | undefined;
	aborted: boolean;
	willRetry: boolean;
	errorMessage?: string;
	/** True when compaction was skipped for a benign reason (no model, no candidates, nothing to compact). */
	skipped?: boolean;
}

/** Fired once per manual compaction, including when it tries multiple methods. */
export type ManualCompactionStartEvent = Extract<AgentSessionEvent, { type: "manual_compaction_start" }>;

/** Reports the final outcome of a started manual compaction. */
export type ManualCompactionEndEvent = Extract<AgentSessionEvent, { type: "manual_compaction_end" }>;

/** Fired when auto-retry starts */
export interface AutoRetryStartEvent {
	type: "auto_retry_start";
	attempt: number;
	maxAttempts: number;
	delayMs: number;
	errorMessage: string;
	errorId?: number;
}

/** Persisted retry error whose transcript presentation changed when the retry saga settled. */
export interface RetryErrorUpdate {
	entryId: string;
	persistenceKey?: string;
	note: string;
	retryRecovery: AssistantRetryRecovery;
}

/** Fired when auto-retry ends */
export interface AutoRetryEndEvent {
	type: "auto_retry_end";
	success: boolean;
	attempt: number;
	finalError?: string;
	retryErrors?: RetryErrorUpdate[];
}

/** Fired when auto-retry switches to a configured fallback model/provider. */
export interface RetryFallbackAppliedEvent {
	type: "retry_fallback_applied";
	from: string;
	to: string;
	role: string;
	/** Decision-time cause, including whether the source request was skipped. */
	reason?: string;
}

/** Fired when a request succeeds on the fallback model applied by auto-retry. */
export interface RetryFallbackSucceededEvent {
	type: "retry_fallback_succeeded";
	model: string;
	role: string;
}

// ============================================================================
// TTSR / Todo Reminders
// ============================================================================

/** Fired when TTSR rule matching interrupts generation */
export interface TtsrTriggeredEvent {
	type: "ttsr_triggered";
	rules: Rule[];
}

/** Fired when todo reminder logic detects unfinished todos */
export interface TodoReminderEvent {
	type: "todo_reminder";
	todos: TodoItem[];
	attempt: number;
	maxAttempts: number;
}

// ============================================================================
// Tool Events
// ============================================================================

/** Identifies a tool invocation; shared by tool_call and tool_result payloads. */
export interface ToolEventIdentity {
	toolCallId: string;
	/** ID of the eval, kernel-defined tool, or `bash` invocation that dispatched this call. Absent for direct calls. */
	parentToolCallId?: string;
}

interface ToolResultEventBase extends ToolEventIdentity {
	type: "tool_result";
	/** Tool input parameters */
	input: Record<string, unknown>;
	/** Full content array (text, images, audio, and video references) */
	content: UserContentBlock[];
	/** Whether the tool execution was an error */
	isError: boolean;
}

/** Tool result event for bash tool */
export interface BashToolResultEvent extends ToolResultEventBase {
	toolName: "bash";
	details: BashToolDetails | undefined;
}

/** Tool result event for read tool */
export interface ReadToolResultEvent extends ToolResultEventBase {
	toolName: "read";
	details: ReadToolDetails | undefined;
}

/** Tool result event for edit tool */
export interface EditToolResultEvent extends ToolResultEventBase {
	toolName: "edit";
	details: EditToolDetails | undefined;
}

/** Tool result event for write tool */
export interface WriteToolResultEvent extends ToolResultEventBase {
	toolName: "write";
	details: WriteToolDetails | undefined;
}

/** Tool result event for grep tool */
export interface GrepToolResultEvent extends ToolResultEventBase {
	toolName: "grep";
	details: GrepToolDetails | undefined;
}

/** Tool result event for glob tool */
export interface GlobToolResultEvent extends ToolResultEventBase {
	toolName: "glob";
	details: GlobToolDetails | undefined;
}

/** Tool result event for custom/unknown tools */
export interface CustomToolResultEvent extends ToolResultEventBase {
	toolName: string;
	details: unknown;
}

/**
 * Fired after a tool executes; handlers can modify the result.
 * Use toolName to discriminate and get typed details.
 */
export type ToolResultEvent =
	| BashToolResultEvent
	| ReadToolResultEvent
	| EditToolResultEvent
	| WriteToolResultEvent
	| GrepToolResultEvent
	| GlobToolResultEvent
	| CustomToolResultEvent;

// ============================================================================
// Shared Event Result Shapes
// ============================================================================

/**
 * Return type for `tool_call` handlers.
 * Allows handlers to block tool execution or revise the input the tool runs with.
 */
export interface ToolCallEventResult {
	/** If true, block the tool from executing */
	block?: boolean;
	/** Reason for blocking (returned to LLM as error) */
	reason?: string;
	/**
	 * Replacement input the tool executes with, instead of the original arguments. Ignored when
	 * `block` is true. This is the raw execution input passed to the tool's `execute` (the handler
	 * owns its correctness) — not the normalized `event.input` view, which may carry derived
	 * gate-only fields (e.g. hashline `edit` `path`/`paths`) that are not real parameters. When
	 * multiple handlers set `input`, the last one wins; handlers do not observe each other's
	 * revisions (each sees the original `event.input`). Not applied to `computer` tool calls.
	 *
	 * For model-issued tool calls the event fires at arg-prep time in the agent loop, before
	 * access scheduling, `tool_execution_start`, and the approval gate: the revision is
	 * revalidated against the tool schema and becomes what the loop schedules, displays, persists,
	 * and executes — the user always approves what actually runs. For dispatches the loop never
	 * sees (a tool command run inside a `bash` call, Cursor direct execution) the tool wrapper applies
	 * the revision before its own approval gate; a revised nested tool command input forfeits the outer
	 * bash gate's approval and faces the full prompt again.
	 */
	input?: Record<string, unknown>;
	/**
	 * Trusted handler-authored instructions for the next provider request. The
	 * host emits them after tool results with developer/system priority where
	 * supported. Raw tool output and other untrusted data must stay in the tool
	 * result. Distinct non-empty values from every non-blocking handler are preserved in
	 * registration order; ignored when this or a later handler blocks the call.
	 */
	additionalContext?: string;
}

/**
 * Merge one handler's `tool_call` result into the running aggregation.
 * Non-blank `additionalContext` values accumulate in registration order and
 * join (repeats dropped) at the end; `input` stays last-wins. A `block`
 * result short-circuits the caller, discarding everything collected so far.
 */
export function accumulateToolCallResult(
	aggregated: { input?: Record<string, unknown>; additionalContext: string[] },
	handlerResult: ToolCallEventResult,
): void {
	if (isNonBlankContext(handlerResult.additionalContext)) {
		aggregated.additionalContext.push(handlerResult.additionalContext);
	}
	if (handlerResult.input !== undefined) {
		aggregated.input = handlerResult.input;
	}
}

/**
 * Build the aggregated `tool_call` result from collected context and input.
 * Returns undefined when there is nothing to carry beyond the control result.
 */
export function buildAggregatedToolCallResult(
	result: ToolCallEventResult | undefined,
	aggregated: { input?: Record<string, unknown>; additionalContext: string[] },
): ToolCallEventResult | undefined {
	const { input } = aggregated;
	const additionalContext = joinAdditionalContext(aggregated.additionalContext);
	if (additionalContext === undefined && input === undefined) return result;
	const { additionalContext: _dropped, input: _droppedInput, ...controlResult } = result ?? {};
	return {
		...controlResult,
		...(input !== undefined ? { input } : {}),
		...(additionalContext !== undefined ? { additionalContext } : {}),
	};
}

/**
 * Return type for `tool_result` handlers.
 * Allows handlers to modify tool results and attach passive context.
 */
export interface ToolResultEventResult {
	/** Replacement content array (text, images, audio, and video references) */
	content?: UserContentBlock[];
	/** Replacement details */
	details?: unknown;
	/** Override isError flag */
	isError?: boolean;
	/**
	 * Trusted handler-authored instructions for the next provider request,
	 * delivered like `ToolCallEventResult.additionalContext` but outside the tool
	 * result. Unlike `tool_call` context it is also delivered when the call
	 * failed: the handler sees the outcome (`event.isError`) and decides, which is
	 * how failure-specific guidance reaches the model. Distinct non-blank values from
	 * every handler are preserved in registration order (repeats are dropped) and precede the call's
	 * `tool_call` context. Dropped only when the loop skips the call.
	 */
	additionalContext?: string;
}

/** Return type for `session_before_switch` handlers */
export interface SessionBeforeSwitchResult {
	/** If true, cancel the switch */
	cancel?: boolean;
}

/**
 * Fired before each prompt-cache warming decision with the warmer's economics
 * filled in. Return `{ action }` to override whether a refresh is sent, the
 * wait is bridged with compaction, or warming stops.
 */
export interface CacheWarmingDecisionEvent {
	type: "cache_warming_decision";
	/**
	 * How the refresh would be sent: "prewarm" (`max_tokens: 0`, no output billed) or "replay" (under the
	 * API's minimum output cap). Absent when the request cannot be refreshed: refreshing would
	 * change its cache key, or the endpoint refuses its pre-warm.
	 */
	method?: CacheWarmingRentMethod;
	/** Price of this refresh: a cache read of the prompt, plus the expected billed output for a replay. */
	warmCost: number;
	/** Extra price of the next real request if the cache entry is lost: re-writing the prompt instead of reading it. */
	missCost: number;
	/**
	 * Price of bridging the wait with compaction instead (reading the prompt, generating the summary,
	 * re-writing the compacted context). Absent when compaction is not an option for this wait.
	 */
	compactCost?: number;
	/** Refresh spend since the last real request. */
	spentCost: number;
	/** Estimated chance that a real request arrives before the entry expires. */
	continuationProbability: number;
	/** The warmer's own decision. */
	action: CacheWarmingAction;
}

/** Return type for `cache_warming_decision` handlers. */
export interface CacheWarmingDecisionEventResult {
	/**
	 * Override the decision. "warm" needs a `method`; "compact" needs `compactCost` and a decision at least a
	 * minute before the entry expires; an override the warmer cannot carry out leaves its own decision standing.
	 * "stop" ends warming until the next real request.
	 */
	action?: CacheWarmingAction;
}

/** Return type for `session_before_branch` handlers */
export interface SessionBeforeBranchResult {
	/**
	 * If true, abort the branch entirely. No new session file is created,
	 * conversation stays unchanged.
	 */
	cancel?: boolean;
	/**
	 * If true, the branch proceeds (new session file created, session state updated)
	 * but the in-memory conversation is NOT rewound to the branch point.
	 *
	 * Use case: git-checkpoint handler that restores code state separately.
	 * The handler handles state restoration itself, so it doesn't want the
	 * agent's conversation to be rewound (which would lose recent context).
	 *
	 * - `cancel: true` → nothing happens, user stays in current session
	 * - `skipConversationRestore: true` → branch happens, but messages stay as-is
	 * - neither → branch happens AND messages rewind to branch point (default)
	 */
	skipConversationRestore?: boolean;
}

/** Return type for `session_before_compact` handlers */
export interface SessionBeforeCompactResult {
	/** If true, cancel the compaction */
	cancel?: boolean;
	/** Custom compaction result - SessionManager adds id/parentId */
	compaction?: CompactionResult;
}

/** Return type for `session.compacting` handlers */
export interface SessionCompactingResult {
	/** Additional context lines to include in summary */
	context?: string[];
	/** Override the default compaction prompt */
	prompt?: string;
	/** Custom data to store in compaction entry */
	preserveData?: Record<string, unknown>;
}

/** Return type for `session_before_shutdown` handlers */
export interface SessionBeforeShutdownResult {
	/** If true, cancel this shutdown attempt. */
	cancel?: boolean;
}

/** Return type for `session_stop` handlers */
export interface SessionStopEventResult {
	/** Continue the main session with additional context before settling */
	continue?: boolean;
	/** OMP-native model-visible context for the continuation */
	additionalContext?: string;
	/** Claude/Codex-compatible block decision; maps to a continuation */
	decision?: "block";
	/** Claude/Codex-compatible model-visible continuation reason */
	reason?: string;
}

/** Return type for `session_before_tree` handlers */
export interface SessionBeforeTreeResult {
	/** If true, cancel the navigation entirely */
	cancel?: boolean;
	/**
	 * Custom summary (skips default summarizer).
	 * Only used if preparation.userWantsSummary is true.
	 */
	summary?: {
		summary: string;
		details?: unknown;
	};
}
