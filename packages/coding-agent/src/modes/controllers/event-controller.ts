import type { AgentMessage, AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ImageContent, ToolResultMessage } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { getStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { extractProviderRetryHint } from "@oh-my-pi/pi-ai/utils/retry-after";
import { batch, isSettled, type Signal, signal } from "@oh-my-pi/pi-tui";
import { notifyTerminal } from "@oh-my-pi/pi-tui/driver/session";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { formatDuration, isRecord, logger, sanitizeText } from "@oh-my-pi/pi-utils";
import { INTENT_FIELD, toolIntentLabel } from "@oh-my-pi/pi-wire";
import { extractTextContent } from "../../commit/utils";
import { settings } from "../../config/settings";
import type { PlanApprovalDetails } from "../../plan-mode/approved-plan";
import type { AgentSessionEvent } from "../../session/agent-session";
import { type AgentViewSession, hasOpenRun, isLocalAgentSession } from "../../session/agent-session-handle";
import { compactionLabel } from "../../session/compaction/labels";
import { completedCompactionMethod, getCompactionPresentation } from "../../session/compaction/presentation";
import { journalCompletion } from "../../session/model-usage-journal";
import { transcriptTurn } from "../../session/session-context";
import type { RequestTrace } from "../../session/request-trace";
import { describeFallbackApplied } from "../../session/retry-fallback-reason";
import type { WakeSources } from "../../session/agent-session-events";
import {
	type CustomMessage,
	type HookMessage,
	isSilentAbort,
	isUserInterruptAbort,
	isUserInvokedSkillPrompt,
	readQueueChipText,
	resolveAbortLabel,
	USER_INTERRUPT_LABEL,
} from "../../session/messages";
import { detectCacheInvalidation } from "../../session/transcript/cache-invalidation-marker";
import { assistantMessageLinkTargets, refreshAssistantMessageLinkTargets } from "../../session/transcript/link-targets";
import {
	groupedReadUsageCallIds,
	readArgsCollapseIntoGroup,
	readArgsHaveTarget,
} from "../../session/transcript/read-tool-group";
import { canonicalizeMessage } from "../../session/transcript/thinking-display";
import {
	asyncJobState,
	trackEarlyJobFrame,
	newerTaskFrame,
	backgroundJobIds,
	matchesJobFrame,
	sharesBackgroundJob,
	followsViewportOnly,
	isSettledJobFrame,
	parksAsBackground,
	readMediaPath,
	settleWithJobFrame,
	toolRenderName,
} from "../../session/transcript/tool-execution";
import type { WorkingSpec } from "../../ui/dock";
import { textContent } from "../../session/transcript/transcript-entry";
import {
	assistantHasVisibleContent,
	assistantShowsError,
	assistantUsageIsBilled,
	normalizeToolArgs,
	splitAssistantMessageToolTimeline,
} from "../../session/transcript/transcript-render-helpers";
import type { NotificationRule } from "../../session/transcript/ttsr-notification";
import {
	buildStepDigest,
	normalizeStepSummary,
	requestStepSummary,
	STEP_SUMMARY_PURPOSE,
} from "../../step-summary/step-summarizer";
import { PROPOSE_COMMAND_NAME } from "../../tools/details/resolve";
import type { TodoPhase } from "../../tools/details/todo";
import { proposeDispatchDetails } from "../../tools/resolve";
import { cfgSpeechEnabled, cfgSpeechMode } from "../../tts/settings";
import { SpeechEnhancer } from "../../tts/speech-enhancer";
import { vocalizer } from "../../tts/vocalizer";
import type { TranscriptBlock } from "../../ui/shell";
import { toolEditMode } from "../../ui/tools/edit";
import { previewLine, TRUNCATE_LENGTHS } from "../../utils/render-utils";
import { type RunActivity, type RunFlowStatus, setRunActivity, setRunStatus } from "../../utils/run-status";
import { reportProgramResume } from "../../utils/program-resume";
import {
	cfgCompletionNotify,
	cfgDisplayCacheMissMarker,
	cfgDisplayStepSummaries,
	cfgDisplaySmoothStreaming,
	cfgErrorNotify,
	cfgTerminalShowImages,
	cfgTerminalShowProgress,
	usageItems,
} from "../settings";
import type { AssistantView, InteractiveModeContext, PendingTool } from "../types";
import { feedback, noticeFeedback } from "../view-model/chrome/status-notice";
import { closeOpenWait, displaceableBy, joinNotify, settleOpenWait } from "../utils/displaceable";
import { requestUsage, TurnUsageTally } from "../view-model/overlays/usage-row";
import { isWarpCliAgentProtocolActive } from "../warp-events";
import { ComposerPredictionController } from "./composer-prediction-controller";
import { hiddenHistoryLabel, hiddenHistoryRow, presentKeyedRow, presentUsageRow, recapBlock } from "./event-blocks";
import { usageMetrics } from "../../ui/overlays/panels/usage-row";
import type { WaitRun } from "../../ui/tools/wait";
import { StreamingRevealController } from "./streaming-reveal";
import { streamingStringKeysForTool, ToolArgsRevealController } from "./tool-args-reveal";

/** Host compaction/retry activity from a collab `state` snapshot; absent from hosts that predate it. */
export interface GuestHostActivity {
	readonly isCompacting?: boolean;
	readonly isRetrying?: boolean;
}

/** A parked view's state a replay would hand the controller back ({@link EventController.parkAnchors}). */
export interface ParkedAnchors {
	/** The turn's live `todo` snapshot, taken unsealed. */
	readonly todo: PendingTool | undefined;
	/** The turn's clock and partial totals. */
	readonly turnUsage: TurnUsageTally;
	readonly backgroundCallIds: readonly string[];
	/** Omit these blocks (and their pending handles): the focus restore redraws the request or live reply. */
	readonly transientBlocks: ReadonlySet<TranscriptBlock>;
	/** Read calls retained in the prefix, including reads whose group is deferred until the result. */
	readonly readArgs: Map<string, Record<string, unknown>>;
	readonly readAssistants: Map<string, AssistantView>;
}

/** A compaction working row: `maintenance` for a foreground `/compact`, `compaction` for auto-compaction. */
export interface CompactionWorkingRow {
	kind: "compaction" | "maintenance";
	spec: WorkingSpec;
}

type AgentSessionEventKind = AgentSessionEvent["type"];

/** One authoritative pass; an aborted or retried pass never installs its timers. */
export interface IrcExpiryReplay {
	render(message: AgentMessage, draw: () => TranscriptBlock[]): void;
	commit(): void;
}

/** Expiring notices of the outgoing view, independent of the worker shown in the meantime. */
export interface ParkedIrcExpiry {
	beginReplay(): IrcExpiryReplay;
}

interface IrcCard {
	readonly message: CustomMessage;
	readonly block: TranscriptBlock;
	readonly deadline: number;
	readonly session: AgentViewSession;
	readonly sessionId: string;
}

function customMessageSignature(message: CustomMessage | HookMessage): string {
	const { role, customType, timestamp } = message;
	if (role === "custom" && (customType === "irc:incoming" || customType === "irc:relay")) {
		const details = isRecord(message.details) ? message.details : undefined;
		// Inbound records have the IRC bus id even when persistence gave the entry a new timestamp.
		if (typeof details?.id === "string") return `${role}:${customType}:id:${details.id}`;
		// Display-only relays have no id. Two senders may report in the same millisecond.
		const body = details?.body ?? details?.message ?? message.content;
		const hash = Bun.hash(typeof body === "string" ? body : JSON.stringify(body));
		return `${role}:${customType}:${timestamp}:${JSON.stringify([details?.from, details?.to])}:${hash}`;
	}
	return `${role}:${customType}:${timestamp}`;
}

const IRC_MESSAGE_VISIBLE_TTL_MS = 10_000;
/**
 * Concurrent IRC cards allowed in the transcript's live region. Cards land
 * below a still-live block (a running task), where they cannot commit to
 * native scrollback (commits are prefix-only) — every visible card inflates
 * the live region and pushes the live block's uncommitted rows above the
 * window top, where they are neither on screen nor in history. A swarm burst
 * (several agents coordinating at once) must therefore stay bounded: the
 * oldest live-region card retires as soon as a new one would exceed the cap.
 */
const MAX_LIVE_IRC_CARDS = 4;

const RAW_PARTIAL_JSON_RENDERERS: Record<string, true> = {
	bash: true,
	edit: true,
	apply_patch: true,
};

function hasCommittedTodo(events: unknown): boolean {
	return (
		Array.isArray(events) && events.some(event => isRecord(event) && event.op === "todo" && event.committed === true)
	);
}

/** Eval status events live on each cell. */
function hasNestedTodo(details: unknown): boolean {
	if (!isRecord(details)) return false;
	return (
		Array.isArray(details.cells) && details.cells.some(cell => isRecord(cell) && hasCommittedTodo(cell.statusEvents))
	);
}

interface AsyncResultJob {
	jobId?: string;
	type?: string;
	label?: string;
	durationMs?: number;
}

/**
 * Toast text for an `async-result` delivery whose jobs are all background
 * task spawns, or undefined when it is anything else (other jobs keep their
 * receipts in the transcript). Native rendering only: the task call's agent nodes carry
 * the outcome, so the delivery needs no transcript block of its own; where
 * the tray draws, each agent left a receipt when it settled
 * (`omp.fleet.receipt`) and the delivery draws nothing at all.
 */
function nativeTaskJobToast(message: { role: string; customType?: string; details?: unknown }): string | undefined {
	if (message.role !== "custom" || message.customType !== "async-result" || !isRecord(message.details)) return;
	const details = message.details as AsyncResultJob & {
		jobs?: AsyncResultJob[];
	};
	const jobs = details.jobs && details.jobs.length > 0 ? details.jobs : [details];
	if (!jobs.every(job => job.type === "task")) return;
	if (jobs.length > 1) return `${jobs.length} background tasks completed`;
	const job = jobs[0]!;
	const name = sanitizeText(job.label ?? job.jobId ?? "task").trim() || "task";
	const took = typeof job.durationMs === "number" ? ` · ${formatDuration(job.durationMs)}` : "";
	return `Background task ${name} completed${took}`;
}

function exposesRawPartialJson(toolName: string, rawInput: boolean, tool: unknown): boolean {
	if (rawInput) return true;
	if (RAW_PARTIAL_JSON_RENDERERS[toolName]) return true;
	if (tool === null || typeof tool !== "object" || !("renderCall" in tool)) return false;
	return typeof tool.renderCall === "function";
}

type AgentSessionEventHandlers = {
	[E in AgentSessionEventKind]: (event: Extract<AgentSessionEvent, { type: E }>) => Promise<void>;
};
interface ApprovalPreviewGate {
	promise: Promise<void>;
	resolve(): void;
	reject(reason?: unknown): void;
	started: boolean;
}

/** `value` as plan approval details, when it has their shape. */
function planApprovalDetails(value: unknown): PlanApprovalDetails | undefined {
	if (
		value &&
		typeof value === "object" &&
		"planFilePath" in value &&
		"title" in value &&
		"planExists" in value &&
		typeof value.planFilePath === "string" &&
		typeof value.title === "string" &&
		typeof value.planExists === "boolean"
	) {
		return {
			planFilePath: value.planFilePath,
			title: value.title,
			planExists: value.planExists,
		};
	}
	return undefined;
}

/**
 * Working-line text for a streamed tool intent, or `undefined` when unusable.
 * Streamed JSON can deliver non-string `i` (object, number, boolean) before
 * schema validation, so the type is guarded too.
 */
function normalizeIntent(intent: unknown): string | undefined {
	if (typeof intent !== "string") return undefined;
	return (
		intent
			.trim()
			.replace(/\s*\.+$/, "")
			.trim() || undefined
	);
}

function workingIntentLabel(intent: unknown): string | undefined {
	return typeof intent === "string" ? normalizeIntent(toolIntentLabel(intent)) : undefined;
}

/** The newest of a titles block's lines ({@link ThinkingContent.titles}), as working-line text. */
function latestThinkingTitle(thinking: string): string | undefined {
	const titles = thinking.trimEnd();
	return normalizeIntent(titles.slice(titles.lastIndexOf("\n") + 1));
}

/** Ids per kind the awaiting working row lists before collapsing the rest to `+N`. */
const ASYNC_WAIT_LISTED_IDS = 3;

function describeWaitedIds(ids: readonly string[], noun: string): string | undefined {
	if (ids.length === 0) return undefined;
	if (ids.length === 1) return `${noun} ${ids[0]}`;
	const listed = ids.slice(0, ASYNC_WAIT_LISTED_IDS).join(", ");
	const more = ids.length > ASYNC_WAIT_LISTED_IDS ? ` +${ids.length - ASYNC_WAIT_LISTED_IDS}` : "";
	return `${ids.length} ${noun}s: ${listed}${more}`;
}

/**
 * Working-row text while a paused run waits only on outside sources (background
 * jobs, child agents, queued results or peer messages); short enough for a
 * narrow terminal.
 */
function formatAsyncWaitLabel(sources: WakeSources | undefined): string {
	const parts = [
		describeWaitedIds(sources?.jobs ?? [], "background job"),
		describeWaitedIds(sources?.agents ?? [], "agent"),
	].filter(part => part !== undefined);
	if (parts.length > 0) return `Waiting for ${parts.join("; ")}`;
	return sources?.queued ? "Delivering queued results" : "Waiting for background work";
}

/** Working-row text while the primary loop is parked until its advisors catch up on review. */
function formatAdvisorWaitLabel(advisors: readonly string[]): string {
	const named = describeWaitedIds(advisors, "advisor");
	return named ? `Waiting for review by ${named}` : "Waiting for advisor review";
}

/** Render args for a live card: the harness strips `i` from executed args, but the stored block keeps it. */
function renderArgsWithIntent(args: unknown, intent: string | undefined): unknown {
	if (intent === undefined || !isRecord(args) || INTENT_FIELD in args) return args;
	return { ...args, [INTENT_FIELD]: intent };
}

/** Identity of a reply across retries: when it was sent, by which model, how it ended. */
function messagePersistenceKey(view: AssistantView): string | undefined {
	const message = view.message.peek();
	if (!message) return undefined;
	return [
		"assistant",
		message.timestamp,
		message.provider,
		message.model,
		message.responseId ?? "",
		message.stopReason,
	].join(":");
}

/** Merge rules into a TTSR list, deduped by name. */
function mergeRules(rules: readonly NotificationRule[], added: readonly NotificationRule[]): NotificationRule[] {
	const merged = [...rules];
	for (const rule of added) if (!merged.some(existing => existing.name === rule.name)) merged.push(rule);
	return merged;
}

/**
 * Human label for a classified account usage/quota limit. Providers often send
 * these as generic `rate_limit_error` bodies, which read like a transient
 * throttle; the raw text stays in the transcript message and logs.
 */
function usageLimitLabel(errorMessage: string, provider?: string, baseUrl?: string): string {
	const resetMs = extractProviderRetryHint(provider, errorMessage, baseUrl);
	const reset = resetMs !== undefined && resetMs > 0 ? `; resets in ${formatDuration(resetMs)}` : "";
	return `${usageLimitSubject(provider)}${reset}`;
}

/** {@link usageLimitLabel} without its reset time: `Anthropic account usage limit reached`. */
function usageLimitSubject(provider?: string): string {
	const subject = provider ? `${provider.charAt(0).toUpperCase()}${provider.slice(1)} account` : "Account";
	return `${subject} usage limit reached`;
}

export class EventController {
	#lastReadGroup: PendingTool | undefined = undefined;
	/** Read groups closed to new reads whose block settles once their last pending read lands. */
	#closedReadGroups = new Set<PendingTool>();
	/** Edit-like cards still computing the diff preview an approval dialog waits for, by call id. */
	#previewPending = new Map<string, PromiseWithResolvers<void>>();
	/** The running turn's clock and token and cost totals: the footer under its last answer, each request's Δ. */
	#turnUsage = new TurnUsageTally();
	// Each parked or staged view has its own message-to-block index.
	readonly #terminalPins = new WeakMap<
		InteractiveModeContext["transcriptBlocks"],
		{
			all: ReadonlySet<TranscriptBlock>;
			prompts: ReadonlySet<TranscriptBlock>;
			divider: AgentMessage;
			onRequest: number;
			onSteer: number;
		}
	>();
	/** When the last completed run ended; stale turn clocks are dropped against it. */
	#lastAgentEndAt: number | undefined = undefined;
	// Count of visible assistant content blocks (rendered non-empty text/thinking)
	// already seen in the current streaming message. A newly appearing one breaks
	// the read run: the rendered reasoning/answer is a visual separator, so reads
	// after it start a fresh group. Empty/absent thinking — common when a model
	// emits one read per completion — does not break it, so a run of consecutive
	// reads collapses into one group even across completion boundaries.
	#lastVisibleBlockCount = 0;
	#renderedCustomMessages = new Set<string>();
	// Start order belongs to the call, not to its provisional ID.
	#runningToolIntents = new Map<string, { label: string; order: number }>();
	#nextToolIntentOrder = 0;
	#workingIntentCallId: string | undefined;
	#workingIntent: string | undefined;
	/** Returned calls parked for their background job's frames ({@link parksAsBackground}). */
	#backgroundCallIds = new Set<string>();
	/** Detached jobs displaced by a new execution using the same call ID. */
	#displacedJobIds = new Map<string, readonly string[]>();
	/** Latest task updates and early completions received before the tool call returns. */
	#framesBeforeReturn = new Map<string, Extract<AgentSessionEvent, { type: "tool_execution_update" }>[]>();
	#approvalPreviewGates = new Map<string, ApprovalPreviewGate>();
	#pendingStreamPreviews = new Map<string, unknown>();
	#detachToolApprovalPreviewWaiter: (() => void) | undefined;
	#readToolCallArgs = new Map<string, Record<string, unknown>>();
	#readToolCallAssistantComponents = new Map<string, AssistantView>();
	#toolTimelineComponents = new Map<string, PendingTool>();
	// Stable identity for a streamed tool call while its assistant message is
	// live: maps the tool-call block's position in the streaming message to the
	// id last seen at that position. A streamed id can CHANGE across cumulative
	// `message_update`s — some providers (GitHub Copilot's `call_id|id`
	// transport, any stream that delivers name/args before the id) emit the
	// block with an empty or partial id first and rewrite it in a later delta
	// (openai-completions sets `id: toolCall.id || ""` then overwrites on the
	// next chunk). Keyed only by id, the changed id reads as a brand-new call
	// and a second card is created — the old-id card orphans as a pending
	// preview while the new-id card takes the result (#6879). Reset per assistant
	// message (indices are per-message).
	#streamedToolCallIdByIndex = new Map<number, string>();
	// A TTSR rewind retracts its uncommitted never-run cards at message_end;
	// retain their ids until agent-loop's synthetic tool_execution_start/end for
	// those calls arrive so the normal no-pending path cannot recreate the
	// retracted card below the rewind's fresh blocks (#6879).
	#retractedToolCallIds = new Set<string>();
	#executionStartedCallIds = new Set<string>();
	// Settled tool cards from the turn that just ended, keyed by call id. A
	// repeated toolCallId in the next run can only be a tool-replay retry
	// (AgentSession.retry re-executing a stripped failed batch);
	// #handleToolExecutionStart evicts the stale aborted card so the fresh
	// execution replaces it in the transcript instead of stacking a duplicate.
	#priorTurnToolComponents = new Map<string, PendingTool>();
	// Cards settled by a synthetic aborted/error `tool_execution_end` (agent-loop
	// emits one per never-run call on a terminal error/abort). They stay visible
	// for a genuinely terminal failure, but if an auto-retry then supersedes the
	// turn (`auto_retry_start`, decided AFTER message_end) they must be removed so
	// the retry's fresh cards do not render the same call twice (Codex review on
	// #6881). Keyed by call id; reset per turn.
	#syntheticFailureCards = new Map<string, PendingTool>();
	// Completions can outrun their streamed tool-call block: server-resolved
	// tools may finish synchronously, and any sufficiently fast tool can settle
	// before the UI dispatch creates its card. Hold the result
	// so the eventual card finalizes instead of pinning transcript retirement.
	// User-facing side effects run only on first arrival; only the component
	// update is deferred. Call ids are unique per turn, and this map is cleared
	// with the other transcript anchors.
	#orphanedToolCompletions = new Map<string, Extract<AgentSessionEvent, { type: "tool_execution_end" }>>();
	#postToolAssistantComponents = new Map<string, AssistantView>();
	/** Blocks created by the displayed reply's deltas, by identity even when a provider rewrites a call id. */
	#streamBlocks = new Set<TranscriptBlock>();
	/** Execution reached the UI during the request/reply; its frames need not be in the cumulative assistant snapshot. */
	#executionDuringReply = false;
	/** Finished calls painted ahead of their toolResult (parallel batches commit in call order). */
	#uncommittedToolResults = new Set<string>();
	#lastAssistantComponent: AssistantView | undefined = undefined;
	// Assistant component whose turn-ending error is currently mirrored in the
	// pinned banner. Its inline `Error: …` line is suppressed while pinned and
	// restored when the banner clears at the next `agent_start` (see
	// #handleMessageEnd / #handleAgentStart).
	#pinnedErrorComponent: AssistantView | undefined = undefined;
	/**
	 * The pinned turn's message and the error text it ended with: giving up, the session may
	 * rewrite the message's own errorMessage ("Retry budget exhausted after …").
	 */
	#pinnedError: { readonly message: AssistantMessage; readonly text: string } | undefined = undefined;
	#restorePinnedErrorInline = true;
	#retrySupersededAssistantComponents = new Map<string, AssistantView>();
	#retrySupersededAssistantQueue: AssistantView[] = [];
	// Set when the viewed session's `auto_retry_start` fires and cleared by its
	// `auto_retry_end` (both outcomes): true for exactly the window a retry is
	// outstanding. Gates `sendErrorNotification` and the settled status of an
	// `agent_end` handled in that window: the failure it carries is about to be
	// started over, and only the retry lifecycle events tell that apart from the
	// final settle.
	#retryPending = false;
	/** Next-message prediction offered as composer ghost text after a completed turn. */
	readonly composerPrediction: ComposerPredictionController;
	// Insertion order is the eviction order when a burst exceeds the live-region cap.
	#liveIrcCards = new Map<string, { card: IrcCard; timer: NodeJS.Timeout }>();
	// Most recent `wait` tool block left open by its result (see `displaceable.ts`):
	// every watched job still running, or cut short by news. Kept un-finalized
	// (live) so the job output that woke it joins it and the next `wait` call
	// takes its place — one persistent card instead of a stack of waits — and
	// sealed in place the moment anything else lands below it.
	#displaceablePollComponent: PendingTool | undefined = undefined;
	// Most recent successful `todo` snapshot in the active turn, with the call id it completed
	// under (a card streamed before its id keeps the placeholder it was created with). Its block
	// settles like any final card: a live one would hold every later block out of terminal
	// scrollback. A later `todo` update removes it while none of its rows reached scrollback, else
	// seals it in place; the turn boundary seals the final snapshot.
	#displaceableTodo: { readonly tool: PendingTool; readonly id: string } | undefined = undefined;
	// Call ids of `todo` snapshots a later update found in terminal scrollback and kept there: a
	// transcript rebuild keeps them too instead of collapsing to the newest snapshot. Cleared by
	// `resetTranscriptAnchors()`: the rebuild after it rewrites scrollback anyway and collapses to
	// the newest snapshot, as a resume in a fresh process does.
	readonly #todoSnapshotsInHistory = new Set<string>();
	// Most recent TTSR notification block. A new ttsr_triggered event merges its
	// rules into this block while it is still the (live-region) transcript tail.
	#lastTtsrNotification:
		| {
				readonly block: TranscriptBlock;
				readonly rules: Signal<readonly NotificationRule[]>;
		  }
		| undefined = undefined;
	#streamingReveal: StreamingRevealController;
	#toolArgsReveal: ToolArgsRevealController;
	#prevHideThinking = false;
	#handlers: AgentSessionEventHandlers;
	#terminalProgressActive = false;
	/**
	 * The main session's run is open, from its `agent_start` until its end settles
	 * ({@link #settleMainRun}). Tracked by the main-session subscription whatever
	 * session the view shows.
	 */
	#mainRunning = false;
	/** The main session runs an auto-compaction. */
	#mainCompacting = false;
	/**
	 * A focused session other than main has an open run, as its view events report
	 * it; reseeded on every focus change ({@link retargetView}). False while main is viewed.
	 */
	#viewRunning = false;
	/** A focused session other than main runs an auto-compaction. False while main is viewed. */
	#viewCompacting = false;
	/** Each session's live compaction row: label and start time survive focus round-trips. */
	readonly #compactionWorkingSpecs = new WeakMap<AgentViewSession, CompactionWorkingRow>();
	/** Subagent sessions {@link watchCompactionRows} already follows. */
	readonly #compactionRowsWatched = new WeakSet<AgentViewSession>();
	/** Counts main's `agent_start`s: a settle queued for an older run is superseded by a newer one. */
	#mainRunGeneration = 0;
	/** Counts main's `agent_end`s: a run closed without one was abandoned by a transition or dispose. */
	#mainRunEnds = 0;
	/** Main's settled status held back while a focused subagent's run is shown; published when that view leaves. */
	#heldMainStatus: RunFlowStatus | undefined;
	/**
	 * What the run is parked on, which names the working row instead of the last
	 * intent: outside work after the run yielded (`async`, until the next loop
	 * starts or the run ends) or its advisors' review at a turn boundary
	 * (`advisor`, until `advisor_catchup_end`).
	 */
	#waitPhase: "async" | "advisor" | undefined;
	/** The `advisor` wait's row text. */
	#advisorWaitLabel = "";
	/**
	 * The user ended a wait on outside work ({@link stopAwaitingAsyncWork}): the
	 * run's next `agent_end` is a user interrupt, though its messages are the
	 * last loop's normal yield.
	 */
	#stoppedWaiting = false;
	/** Ends the main session's run subscriptions ({@link #trackMainRun}). */
	#unwatchMainRun: (() => void) | undefined;
	/** {@link #retryPending} for the main session's run, whatever session the view shows. */
	#mainRetryPending = false;
	/** {@link #stoppedWaiting} for the main session's run status, consumed by its `agent_end`. */
	#mainStoppedWaiting = false;
	/** Intents of the main run's executing tool calls, by call id, the newest started last. */
	readonly #mainToolIntents = new Map<string, string>();
	/**
	 * What the main run is doing, for the program status `msg`: the newest
	 * executing call's intent or thinking title, kept until another replaces it
	 * or a reply without tool calls ends that work, as the working row does.
	 */
	#mainIntent: string | undefined;
	/** The call {@link #mainIntent} names, `undefined` for a thinking title. */
	#mainIntentCallId: string | undefined;
	/** What the paused main run waits on, which the program status names over {@link #mainIntent}. */
	#mainWait: RunActivity | undefined;
	// Coalescing window for `message_update` events at the subscription boundary.
	// `message_update` carries the CUMULATIVE assistant message (every update
	// re-lists all content blocks), so when a burst of deltas arrives faster than
	// this window only the latest snapshot needs to rebuild streaming state — the
	// intermediate rebuilds are redundant work. The TUI already caps the paint
	// rate via its own render cadence; this caps the per-token handler work that
	// feeds it. Speech stays intact: `#vocalizeDelta` runs at ARRIVAL for every
	// delta before the snapshot is coalesced away.
	#pendingMessageUpdate: Extract<AgentSessionEvent, { type: "message_update" }> | undefined = undefined;
	// Provider replay resets are not cumulative: retain the boundary even when
	// the empty restart snapshot is replaced by a later delta before painting.
	#pendingMessageRestart = false;
	#messageUpdateTimer: NodeJS.Timeout | undefined = undefined;
	/** Tail of the serialized dispatch chain; see #runSerialized. */
	#dispatchTail: Promise<void> = Promise.resolve();
	/** Whether a chained run is currently in flight (awaiting its own awaits). */
	#dispatchInFlight = false;
	#dispatchGeneration = 0;
	/** The reply view a sent request holds until its assistant `message_start` adopts it (see #presentPendingReply). */
	#pendingReply: AssistantView | undefined;
	#unwatchRequests: (() => void) | undefined;
	// Deltas already fed to speech at arrival by the coalescer. `#handleMessageUpdate`
	// also vocalizes so the direct `handleEvent` path (tests, session focus replay)
	// keeps working — the WeakSet makes the coalesced path speak each delta exactly
	// once instead of twice.
	#vocalizedMessageUpdates = new WeakSet<object>();
	/**
	 * The newest standalone usage row's step and the signal that captions it (`display.stepSummaries`), set
	 * where the row is presented and taken at `turn_end`.
	 */
	#stepCaption: { timestamp: number; summary: Signal<string | undefined> } | undefined;
	static readonly #MESSAGE_UPDATE_COALESCE_MS = 33;

	constructor(private ctx: InteractiveModeContext) {
		// Enhanced speech (`speech.enhanced`) rewrites blocks through the
		// tiny/smol role with this session's registry and credentials; the
		// vocalizer falls back to mechanical cleanup when unset. Tolerates
		// partial contexts (tests, minimal embeddings) by wiring null.
		const session = ctx.session;
		this.#detachToolApprovalPreviewWaiter = session?.extensionRunner?.setToolApprovalPreviewWaiter(toolCallId =>
			this.#waitForToolApprovalPreview(toolCallId),
		);
		vocalizer.setModelSource(
			session?.modelRegistry && session.settings
				? {
						settings: session.settings,
						registry: session.modelRegistry,
						getSessionProvider: () => session.model?.provider,
						getSessionId: () => session.sessionId,
					}
				: null,
		);
		vocalizer.setEnhancer(
			session?.modelRegistry && session.agent && session.settings
				? new SpeechEnhancer({
						settings: session.settings,
						registry: session.modelRegistry,
						sessionId: session.sessionId,
						metadataResolver: provider => session.agent.metadataForProvider(provider),
						getSessionProvider: () => session.model?.provider,
						usageLedger: session.sessionManager,
					})
				: null,
		);
		this.#streamingReveal = new StreamingRevealController({
			// Extension text renderers get the full text so far on each drawn update (deltas within one
			// frame are coalesced), never a partly revealed prefix from the typing reveal. A terminal that
			// paces streamed `md` itself (Tern) gets the text as it arrives: pacing it here too is wasted work.
			getSmoothStreaming: () =>
				cfgDisplaySmoothStreaming.get(this.ctx.settings) &&
				!this.ctx.shell.native() &&
				!this.ctx.viewSession.extensionRunner?.getAssistantTextRenderers?.().length,
			getHideThinkingBlock: () => this.ctx.effectiveHideThinkingBlock,
			getProseOnlyThinking: () => this.ctx.proseOnlyThinking,
		});
		this.#toolArgsReveal = new ToolArgsRevealController({
			getSmoothStreaming: () => cfgDisplaySmoothStreaming.get(this.ctx.settings),
		});
		this.composerPrediction = new ComposerPredictionController(ctx);
		this.#handlers = {
			agent_start: e => this.#handleAgentStart(e),
			agent_pause: e => this.#handleAgentPause(e),
			agent_end: e => this.#handleAgentEnd(e),
			turn_start: async () => {},
			turn_end: async e => this.#handleTurnEnd(e),
			message_start: e => this.#handleMessageStart(e),
			message_update: e => this.#handleMessageUpdate(e),
			message_end: e => this.#handleMessageEnd(e),
			tool_execution_start: e => this.#handleToolExecutionStart(e),
			tool_execution_update: e => this.#handleToolExecutionUpdate(e),
			tool_stream_update: async event => {
				const tool = this.ctx.pendingTools.get(event.toolCallId);
				if (tool) {
					tool.updateStreamPreview(event.update);
					this.#notePreviewUpdate(event.toolCallId, event.update);
				} else {
					this.#pendingStreamPreviews.set(event.toolCallId, event.update);
				}
			},
			tool_execution_end: e => this.#handleToolExecutionEnd(e),
			auto_compaction_start: e => this.#handleAutoCompactionStart(e),
			auto_compaction_end: e => this.#handleAutoCompactionEnd(e),
			// `/compact` drives its own loader (command-controller); these exist for RPC hosts.
			manual_compaction_start: async () => {},
			manual_compaction_end: async () => {
				this.ctx.syncComposerState();
			},
			auto_retry_start: e => this.#handleAutoRetryStart(e),
			auto_retry_end: e => this.#handleAutoRetryEnd(e),
			// The cache details show a refresh in flight; its hit moves the entry's expiry, a miss turns it cold.
			cache_warming_start: async () => {
				this.ctx.statusLine.refresh();
			},
			cache_warming_end: async () => {
				this.ctx.statusLine.refresh();
			},
			retry_fallback_applied: e => this.#handleRetryFallbackApplied(e),
			retry_fallback_succeeded: async () => {},
			ttsr_triggered: e => this.#handleTtsrTriggered(e),
			todo_reminder: e => this.#handleTodoReminder(e),
			todo_auto_clear: e => this.#handleTodoAutoClear(e),
			// The panel refreshes itself: from `todo` and `eval` tool results, and directly on `/todo`.
			todo_updated: async () => {},
			irc_message: e => this.#handleIrcMessage(e),
			notice: e => this.#handleNotice(e),
			model_changed: async () => {
				vocalizer.enforceProviderPolicy();
				this.ctx.statusLine.refresh();
				this.ctx.showActiveModelNotice();
				this.ctx.syncComposerState();
			},
			// Header rebuild is owned by InteractiveMode's own session
			// subscription (mirrors model_changed); nothing to do here.
			config_warnings_changed: async () => {},
			advisor_cost_changed: async () => {
				this.ctx.statusLine.refresh();
			},
			advisor_catchup_start: async e => this.#handleAdvisorCatchupStart(e),
			advisor_catchup_end: async () => this.#handleAdvisorCatchupEnd(),
			advisor_yielded: async () => {
				// The advisor finished reviewing the yielded primary turn (no more
				// comments coming): the closed-eye state lands.
				this.ctx.statusLine.refresh();
			},
			thinking_level_changed: async () => {
				this.ctx.statusLine.refresh();
				this.ctx.updateEditorBorderColor();
				// Rendered replies read the effective visibility reactively; only the
				// running reveal caches it. Auto-classification (e.g. high→medium)
				// emits this without changing visibility.
				const hideThinking = this.ctx.effectiveHideThinkingBlock;
				if (hideThinking === this.#prevHideThinking) return;
				this.#prevHideThinking = hideThinking;
				if (this.ctx.streaming && this.ctx.streamingMessage) this.#streamingReveal.resyncVisibility();
			},
			goal_updated: async () => {},
			// The pending-messages bar mirrors the queue snapshot this event carries.
			// Refreshing only at the TUI's own call sites left pills of messages the
			// agent drained by itself (live steering, a queued batch it delivered)
			// standing above the prompt after they were sent.
			queue_update: async () => {
				this.ctx.updatePendingMessagesDisplay();
			},
		} satisfies AgentSessionEventHandlers;
	}

	/** Surface an idle recap reply in the transcript as a one-line {@link RecapNotice}; a blank reply mounts nothing. */
	presentIdleRecap(reply: string): void {
		const recap = previewLine(reply, TRUNCATE_LENGTHS.RECAP);
		if (recap) presentKeyedRow(this.ctx, `recap:${recap}`, () => recapBlock(recap));
	}

	dispose(): void {
		this.#unwatchRequests?.();
		this.#unwatchRequests = undefined;
		this.#detachToolApprovalPreviewWaiter?.();
		this.#detachToolApprovalPreviewWaiter = undefined;
		this.#clearApprovalPreviewGates();
		if (this.#messageUpdateTimer) {
			clearTimeout(this.#messageUpdateTimer);
			this.#messageUpdateTimer = undefined;
		}
		this.#pendingMessageUpdate = undefined;
		this.#pendingMessageRestart = false;
		this.#streamingReveal.stop();
		this.#toolArgsReveal.stop();
		this.composerPrediction.cancel();
		this.#setTerminalProgress(false);
		this.#unwatchMainRun?.();
		this.#unwatchMainRun = undefined;
		this.#clearIrcExpiry();
	}

	/** Forget the current turn's tool-call bookkeeping: timeline cards, streamed-call routing, and reply blocks. */
	#clearTurnToolCalls(): void {
		this.#toolTimelineComponents.clear();
		this.#streamedToolCallIdByIndex.clear();
		this.#pendingStreamPreviews.clear();
		this.#retractedToolCallIds.clear();
		this.#executionStartedCallIds.clear();
		this.#syntheticFailureCards.clear();
		this.#orphanedToolCompletions.clear();
		this.#postToolAssistantComponents.clear();
		this.#streamBlocks.clear();
		this.#executionDuringReply = false;
		this.#uncommittedToolResults.clear();
	}

	/** Close the open read group to new reads; it settles once no read in it is pending. */
	#resetReadGroup(): void {
		const group = this.#lastReadGroup;
		this.#lastReadGroup = undefined;
		if (!group) return;
		this.#closedReadGroups.add(group);
		this.#settleClosedReadGroup(group);
	}

	/** Settle a closed read group whose reads all landed (no call id routes to it any more). */
	#settleClosedReadGroup(group: PendingTool): void {
		if (!this.#closedReadGroups.has(group)) return;
		for (const tool of this.ctx.pendingTools.values()) if (tool === group) return;
		this.#closedReadGroups.delete(group);
		this.ctx.shell.transcript.settle(group.block);
	}

	/** A pending tool left `pendingTools`: a closed read group may now be final. */
	#releasePendingTool(toolCallId: string, tool: PendingTool | undefined): void {
		this.ctx.pendingTools.delete(toolCallId);
		this.#resolvePreview(toolCallId);
		if (tool?.group) this.#settleClosedReadGroup(tool);
	}

	/** A rebuild replays settled read groups closed; only a group among its `live` blocks takes further reads. */
	reconcileReadGroupAfterRebuild(live: ReadonlySet<TranscriptBlock>): void {
		if (this.#lastReadGroup && !live.has(this.#lastReadGroup.block)) {
			this.#resetReadGroup();
		}
	}

	/**
	 * Freeze foreground tool cards once no live agent turn can complete them. `keepExecuting` spares calls
	 * whose execution started and has not ended: their `tool_execution_end` can still arrive (#11136).
	 */
	#sealAbandonedForegroundTools(keepExecuting = false): void {
		const keptIds = new Set(this.#backgroundCallIds);
		if (keepExecuting) for (const toolCallId of this.#executionStartedCallIds) keptIds.add(toolCallId);
		for (const id of this.#displacedJobIds.keys()) if (!keptIds.has(id)) this.#displacedJobIds.delete(id);
		for (const id of this.#framesBeforeReturn.keys()) if (!keptIds.has(id)) this.#framesBeforeReturn.delete(id);
		const kept = new Set<PendingTool>();
		for (const toolCallId of keptIds) {
			const tool = this.ctx.pendingTools.get(toolCallId);
			if (tool) kept.add(tool);
		}
		for (const tool of this.#toolTimelineComponents.values()) {
			if ((tool.call || tool.group) && !kept.has(tool)) tool.seal();
		}
		for (const [toolCallId, tool] of this.ctx.pendingTools) {
			if (keptIds.has(toolCallId)) continue;
			// A read group shared with a kept call stays live; only this call leaves it.
			if (!kept.has(tool)) tool.seal();
			this.ctx.pendingTools.delete(toolCallId);
			this.#resolvePreview(toolCallId);
		}
		this.#backgroundCallIds = new Set(
			Array.from(this.#backgroundCallIds).filter(toolCallId => this.ctx.pendingTools.has(toolCallId)),
		);
		this.#closedReadGroups.clear();
		this.#finalizeAbandonedPostToolSegments();
	}
	/**
	 * Seal live tool cards no result can reach any more, as a new assistant message opens: a card
	 * no call id routes to, and, when the message is new rather than restored (`fresh`), a streamed
	 * preview from an earlier message whose call never started. One such card at the transcript
	 * frontier blocks history retirement for the rest of the session.
	 */
	#sealOrphanedToolCards(fresh: boolean): void {
		const transcript = this.ctx.shell.transcript;
		const blocks = transcript.blocks();
		const idsByCard = new Map<PendingTool, string[]>();
		for (const [toolCallId, tool] of this.ctx.pendingTools) {
			const ids = idsByCard.get(tool);
			if (ids) ids.push(toolCallId);
			else idsByCard.set(tool, [toolCallId]);
		}
		for (let index = blocks.length - 1; index >= 0 && !transcript.retired(blocks[index]!); index--) {
			const block = blocks[index]!;
			const entry = this.ctx.transcriptEntry(block);
			if (entry?.kind !== "tool" || !entry.tool.call || isSettled(block.node)) continue;
			const card = entry.tool;
			// A card holding its final result is done, not orphaned: a waiting `wait` poll stays
			// live on purpose until the next call replaces it.
			if (card.call?.facts.result() !== undefined && !card.call.facts.partial()) continue;
			const ids = idsByCard.get(card);
			if (ids === undefined) {
				card.seal();
				continue;
			}
			if (!fresh) continue;
			if (ids.some(id => this.#executionStartedCallIds.has(id) || this.#backgroundCallIds.has(id))) continue;
			for (const id of ids) {
				this.#toolArgsReveal.finish(id);
				this.ctx.pendingTools.delete(id);
				this.#resolvePreview(id);
				this.#forgetToolIntent(id);
			}
			card.seal();
		}
	}

	/**
	 * Finalize post-tool assistant segments whose `message_end` never fired (a
	 * mid-stream throw or dropped agent_end). They are created live at
	 * `message_update` and finalized only at `message_end`, so a dropped end
	 * leaves one permanently live block — and one live block at the transcript
	 * frontier blocks history retirement. Idempotent for settled segments.
	 */
	#finalizeAbandonedPostToolSegments(): void {
		for (const segment of this.#postToolAssistantComponents.values()) segment.finalized.set(true);
	}

	/**
	 * Post-tool text segments of the reply still streaming. The reply is not in the session's
	 * committed messages until `message_end`, so a transcript rebuild must carry these over itself;
	 * segments of replies already committed are replayed instead.
	 */
	liveAssistantSegments(): AssistantView[] {
		const live = this.ctx.viewSession.agent.state.streamMessage;
		if (live?.role !== "assistant") return [];
		const segments: AssistantView[] = [];
		for (const block of live.content) {
			if (block.type !== "toolCall") continue;
			const segment = this.#postToolAssistantComponents.get(block.id);
			if (segment) segments.push(segment);
		}
		return segments;
	}

	/**
	 * The setting enabling extension text renderers changed. Rendered replies pick the renderers up
	 * by themselves; renderers take the full text, so a running typing reveal is dropped.
	 */
	applyAssistantTextRenderers(): void {
		this.#streamingReveal.resyncSmoothStreaming();
	}
	#approvalPreviewGate(toolCallId: string): ApprovalPreviewGate {
		let gate = this.#approvalPreviewGates.get(toolCallId);
		if (!gate) {
			const deferred = Promise.withResolvers<void>();
			gate = { ...deferred, started: false };
			this.#approvalPreviewGates.set(toolCallId, gate);
		}
		return gate;
	}

	async #waitForToolApprovalPreview(toolCallId: string): Promise<void> {
		await this.#approvalPreviewGate(toolCallId).promise;
	}

	#startToolApprovalPreview(toolCallId: string): void {
		const gate = this.#approvalPreviewGate(toolCallId);
		if (gate.started) return;
		gate.started = true;
		const ready = this.#previewPending.get(toolCallId)?.promise ?? Promise.resolve();
		void ready.then(() => gate.resolve(), gate.reject);
	}

	#clearApprovalPreviewGates(): void {
		for (const gate of this.#approvalPreviewGates.values()) gate.resolve();
		this.#approvalPreviewGates.clear();
		for (const pending of this.#previewPending.values()) pending.resolve();
		this.#previewPending.clear();
	}

	/** A new card for `toolCallId`: an edit-like call's approval waits for its diff preview. */
	#trackPreview(toolCallId: string, toolName: string, tool: unknown): void {
		if (toolEditMode(toolName, tool) && !this.#previewPending.has(toolCallId)) {
			this.#previewPending.set(toolCallId, Promise.withResolvers<void>());
		}
	}

	/** A streamed edit preview arrived; `streaming: false` means the diff is final. */
	#notePreviewUpdate(toolCallId: string, update: unknown): void {
		if (isRecord(update) && update.streaming === false) this.#resolvePreview(toolCallId);
	}

	#resolvePreview(toolCallId: string): void {
		this.#previewPending.get(toolCallId)?.resolve();
		this.#previewPending.delete(toolCallId);
	}

	/** Hand a card the preview that streamed in before it existed. */
	#applyPendingStreamPreview(toolCallId: string, tool: PendingTool): void {
		const preview = this.#pendingStreamPreviews.get(toolCallId);
		if (preview === undefined) return;
		tool.updateStreamPreview(preview);
		this.#pendingStreamPreviews.delete(toolCallId);
		this.#notePreviewUpdate(toolCallId, preview);
	}

	#getReadGroup(): PendingTool {
		if (!this.#lastReadGroup) this.#lastReadGroup = this.ctx.presentReadGroup();
		return this.#lastReadGroup;
	}

	#trackReadToolCall(toolCallId: string, args: unknown): void {
		if (!toolCallId) return;
		this.#readToolCallArgs.set(toolCallId, normalizeToolArgs(args));
		const assistant = this.ctx.streaming ?? this.#lastAssistantComponent;
		if (assistant && !this.#readToolCallAssistantComponents.has(toolCallId)) {
			this.#readToolCallAssistantComponents.set(toolCallId, assistant);
		}
	}

	/** A replayed read keeps its arguments and its image/media destination until its result arrives. */
	inheritReadToolCall(toolCallId: string, args: Record<string, unknown>, assistant: AssistantView): void {
		this.#readToolCallArgs.set(toolCallId, args);
		this.#readToolCallAssistantComponents.set(toolCallId, assistant);
	}

	clearReadToolCall(toolCallId: string): void {
		this.#readToolCallArgs.delete(toolCallId);
		this.#readToolCallAssistantComponents.delete(toolCallId);
	}

	#retractToolCardEntry(toolCallId: string, tool: PendingTool): void {
		let removeBlock = true;
		if (tool.group) {
			removeBlock = tool.group.removeEntry(toolCallId);
			if (tool === this.#lastReadGroup) this.#resetReadGroup();
		}
		this.ctx.pendingTools.delete(toolCallId);
		this.#resolvePreview(toolCallId);
		if (removeBlock) {
			tool.seal();
			this.#closedReadGroups.delete(tool);
			this.ctx.shell.transcript.remove(tool.block);
		} else if (tool.group) {
			this.#settleClosedReadGroup(tool);
		}
		this.#toolTimelineComponents.delete(toolCallId);
		this.#forgetToolIntent(toolCallId);
		this.clearReadToolCall(toolCallId);
	}

	/**
	 * Re-key a live streamed tool card whose id changed mid-stream (see
	 * {@link #streamedToolCallIdByIndex}). Moves every id-keyed tracker from the
	 * old id to the new one so the next cumulative `message_update` reuses the
	 * existing card instead of creating a duplicate (#6879). Routing is via
	 * `pendingTools`; the card (or the shared read group's entry) takes the new
	 * id too, which is what transcript presenters see and refresh by.
	 */
	#migrateStreamedToolCallId(oldId: string, newId: string): void {
		// `oldId` may be "" (the block streamed before its id): that empty key still
		// owns a live card and must migrate. Skip only a no-op or an empty target.
		if (oldId === newId || !newId) return;
		const pending = this.ctx.pendingTools.get(oldId);
		if (pending && !this.ctx.pendingTools.has(newId)) {
			this.ctx.pendingTools.delete(oldId);
			this.ctx.pendingTools.set(newId, pending);
		}
		const timeline = this.#toolTimelineComponents.get(oldId);
		if (timeline && !this.#toolTimelineComponents.has(newId)) {
			this.#toolTimelineComponents.delete(oldId);
			this.#toolTimelineComponents.set(newId, timeline);
		}
		// A held stream preview is id-keyed and consumed under the card's final id
		// (message_update creation / tool_execution_start); move it with the card
		// or the lookup under `newId` misses and the preview is lost.
		const preview = this.#pendingStreamPreviews.get(oldId);
		if (preview !== undefined && !this.#pendingStreamPreviews.has(newId)) {
			this.#pendingStreamPreviews.delete(oldId);
			this.#pendingStreamPreviews.set(newId, preview);
		}
		// The reveal controller is id-keyed; drop the stale target so the loop's
		// setTarget/bind under the new id owns the paced reveal.
		this.#toolArgsReveal.finish(oldId);
		if (this.#executionStartedCallIds.delete(oldId)) {
			this.#executionStartedCallIds.add(newId);
		}
		const intent = this.#runningToolIntents.get(oldId);
		if (intent !== undefined) {
			this.#runningToolIntents.delete(oldId);
			this.#runningToolIntents.set(newId, intent);
		}
		if (this.#workingIntentCallId === oldId) this.#workingIntentCallId = newId;
		const readArgs = this.#readToolCallArgs.get(oldId);
		if (readArgs !== undefined) {
			this.#readToolCallArgs.delete(oldId);
			this.#readToolCallArgs.set(newId, readArgs);
		}
		const readAssistant = this.#readToolCallAssistantComponents.get(oldId);
		if (readAssistant !== undefined) {
			this.#readToolCallAssistantComponents.delete(oldId);
			this.#readToolCallAssistantComponents.set(newId, readAssistant);
		}
		const previewReady = this.#previewPending.get(oldId);
		if (previewReady && !this.#previewPending.has(newId)) {
			this.#previewPending.delete(oldId);
			this.#previewPending.set(newId, previewReady);
		}
		// A collapsed read renders into a shared group keyed by id; rename its
		// entry so the row isn't duplicated under the new id.
		pending?.group?.renameEntry(oldId, newId);
		// A card now owning `newId` hands presenters (and refreshTranscript) that id.
		if (pending && !pending.group && this.ctx.pendingTools.get(newId) === pending) pending.rename?.(newId);
		// A fast completion can land under `newId` while the card is still keyed
		// by `oldId`. Consume it now that the card owns the final id; the normal
		// creation path is skipped on a re-key (Codex review on #6881).
		if (pending) this.#settleHeldCompletionIfPresent(newId, pending);
	}

	/**
	 * Reconcile every tool-call block's live card key with the id its content
	 * block currently carries (see {@link #streamedToolCallIdByIndex}), moving
	 * the id-keyed card state via {@link #migrateStreamedToolCallId}. A streamed
	 * id can change across cumulative `message_update`s (#6879), and the final
	 * snapshot can carry a per-index id change no delta ever showed — agent-loop
	 * mints and re-keys tool-call ids at `done`, after the last
	 * `message_update` — so the `message_end` path replays the same
	 * reconciliation the delta path runs. Without it the pre-mint card is never
	 * re-keyed: `tool_execution_start` mounts a second card under the minted id
	 * and the streamed one ghosts until sealed.
	 *
	 * Several indices can share one streamed id (a reused provider id, or
	 * siblings that all streamed before their ids materialized) and then split
	 * into distinct ids. The shared card migrates only when the old id is no
	 * longer referenced by any content index — the last referencer keeps the
	 * card; the other indices pick up their own card at `tool_execution_start`.
	 * Migrating unconditionally would move the one shared card to the first
	 * re-keyed sibling and leave the index that kept the old id with no streamed
	 * card (a reverse ghost).
	 */
	#reconcileStreamedToolCallIds(content: AssistantMessage["content"]): void {
		const finalIdByIndex = new Map<number, string>();
		for (let contentIndex = 0; contentIndex < content.length; contentIndex++) {
			const block = content[contentIndex]!;
			if (block.type === "toolCall") finalIdByIndex.set(contentIndex, block.id);
		}
		for (const [contentIndex, id] of finalIdByIndex) {
			const priorId = this.#streamedToolCallIdByIndex.get(contentIndex);
			if (priorId === undefined || priorId === id) {
				this.#streamedToolCallIdByIndex.set(contentIndex, id);
				continue;
			}
			const oldIdStaysOwned = [...finalIdByIndex].some(([otherIndex, otherId]) => {
				if (otherIndex === contentIndex) return false;
				// The other index either already resolved to the old id or still
				// streams under it and has not been re-keyed yet.
				return otherId === priorId || this.#streamedToolCallIdByIndex.get(otherIndex) === priorId;
			});
			if (oldIdStaysOwned) {
				// The shared card stays under `priorId` for its remaining
				// referencer; make it show THAT call's arguments, not the last
				// cumulative update's (every sibling updated the one shared card
				// while the id was still shared).
				const card = this.ctx.pendingTools.get(priorId);
				for (const [keeperIndex, keeperId] of finalIdByIndex) {
					if (keeperId !== priorId || keeperIndex === contentIndex) continue;
					const keeper = content[keeperIndex];
					if (card && keeper?.type === "toolCall") card.updateArgs(keeper.arguments, priorId);
				}
			} else {
				this.#migrateStreamedToolCallId(priorId, id);
			}
			this.#streamedToolCallIdByIndex.set(contentIndex, id);
		}
	}

	#inlineReadToolImages(
		toolCallId: string,
		result: {
			content: ReadonlyArray<{
				type: string;
				data?: string;
				mimeType?: string;
			}>;
			details?: unknown;
		},
	): boolean {
		const assistant = this.#readToolCallAssistantComponents.get(toolCallId);
		if (!assistant) return false;
		const images: ImageContent[] = result.content
			.filter(
				(content): content is ImageContent =>
					content.type === "image" && typeof content.data === "string" && typeof content.mimeType === "string",
			)
			.map(content => ({
				type: "image",
				data: content.data,
				mimeType: content.mimeType,
			}));
		const mediaPath = readMediaPath(result.details);
		if (images.length === 0 && !mediaPath) return false;
		assistant.setToolResultMedia(toolCallId, { images, mediaPath });
		// A media-only result (a model, a PDF) still settles through the read group.
		return images.length > 0 && cfgTerminalShowImages.get(settings);
	}

	/**
	 * The block a segment drawn after `anchor` mounts before: the block following the anchor, unless
	 * the anchor is gone, last, or a later block already reached scrollback (then it appends).
	 */
	#blockAfter(anchor: TranscriptBlock | undefined): TranscriptBlock | undefined {
		if (!anchor) return undefined;
		const transcript = this.ctx.shell.transcript;
		const blocks = transcript.blocks();
		const index = blocks.indexOf(anchor);
		if (index < 0) return undefined;
		const later = blocks.slice(index + 1);
		if (later.some(block => transcript.retired(block))) return undefined;
		return later[0];
	}

	#upsertPostToolAssistantSegment(
		toolCallId: string,
		segment: AssistantMessage | undefined,
		contentOffset: number | undefined,
		linkTargets?: ReadonlyMap<string, string>,
		opts?: { transient?: boolean },
	): AssistantView | undefined {
		if (!segment || !assistantHasVisibleContent(segment)) return undefined;
		const existing = this.#postToolAssistantComponents.get(toolCallId);
		if (existing) {
			if (linkTargets) existing.linkTargets.set(linkTargets);
			// Closed segments may already be in append-only terminal history.
			if (existing.finalized.peek()) return existing;
			batch(() => {
				existing.transient.set(opts?.transient === true);
				existing.message.set(segment);
			});
			return existing;
		}
		const view = this.ctx.presentAssistant(undefined, {
			linkTargets,
			contentOffset,
			before: this.#blockAfter(this.#toolTimelineComponents.get(toolCallId)?.block),
		});
		batch(() => {
			view.transient.set(opts?.transient === true);
			view.message.set(segment);
		});
		this.#postToolAssistantComponents.set(toolCallId, view);
		this.#streamBlocks.add(view.block);
		return view;
	}

	/**
	 * Mount a call's card (or reply block) and route its events to it. A `wait` card carries `run`, the
	 * wait run of the card it replaced.
	 */
	#presentToolCard(
		toolCallId: string,
		name: string,
		args: unknown,
		tool: AgentTool | undefined,
		run?: WaitRun,
	): PendingTool {
		const card = this.ctx.presentToolCall({
			name,
			args,
			tool,
			id: toolCallId,
			cwd: this.ctx.sessionManager.getCwd(),
			// The making message's time, as a resume replays it; a call executing before its message streams uses now.
			...(this.ctx.streamingMessage ? { timestamp: this.ctx.streamingMessage.timestamp } : {}),
		});
		if (run) card.call?.setRun(run);
		this.#trackPreview(toolCallId, name, tool);
		this.#applyPendingStreamPreview(toolCallId, card);
		this.ctx.pendingTools.set(toolCallId, card);
		this.#toolTimelineComponents.set(toolCallId, card);
		return card;
	}

	#setWorkingToolIntent(toolCallId: string | undefined, intent: string | undefined): void {
		this.#workingIntentCallId = toolCallId;
		if (intent === this.#workingIntent) return;
		this.#workingIntent = intent;
		if (!this.ctx.session.isAborting && this.#waitPhase === undefined) this.ctx.setWorkingMessage(intent);
	}

	/**
	 * Hand the working row from a finished call to the newest call still running.
	 * With none left, the finished call's intent stays until another intent replaces it.
	 */
	#forgetToolIntent(toolCallId: string): void {
		this.#runningToolIntents.delete(toolCallId);
		if (this.#workingIntentCallId !== toolCallId) return;
		let nextId: string | undefined;
		let nextIntent: string | undefined;
		let newestOrder = -1;
		for (const [id, intent] of this.#runningToolIntents) {
			if (intent.order <= newestOrder) continue;
			newestOrder = intent.order;
			nextId = id;
			nextIntent = intent.label;
		}
		if (nextId !== undefined) this.#setWorkingToolIntent(nextId, nextIntent);
	}

	#resetToolIntents(): void {
		this.#runningToolIntents.clear();
		this.#nextToolIntentOrder = 0;
		this.#workingIntentCallId = undefined;
		this.#workingIntent = undefined;
	}

	#hasToolCompletion(toolCallId: string): boolean {
		return (
			this.#orphanedToolCompletions.has(toolCallId) ||
			this.#backgroundCallIds.has(toolCallId) ||
			(this.#toolTimelineComponents.has(toolCallId) && !this.ctx.pendingTools.has(toolCallId))
		);
	}

	subscribeToAgent(): void {
		// Serialize non-update dispatch behind any in-flight handler run:
		// AgentSession.#emit fires listeners fire-and-forget (it does not await
		// listener promises), so without this a rapid stream tail
		// (message_update → message_end → agent_end) could let a later callback
		// overtake the coalesced flush's handler mid-await — agent_end removing
		// `streaming` before #handleMessageEnd finalizes and records
		// the final message (issue #7443 follow-up). When the tail has settled,
		// dispatch stays synchronous: the flush's streaming rebuild runs before
		// the listener's first await, preserving the timing the coalescing
		// tests assert on. `message_update` enqueue is itself synchronous and
		// needs no serialization.
		const session = this.ctx.session;
		// Events already queued behind an in-flight handler when focus swaps the subscription
		// away belong to the old view: the dead subscription drops them instead of drawing them.
		const subscription = { live: true };
		const unsubscribe = session.subscribe(event => this.dispatchSessionEvent(event, subscription));
		this.ctx.unsubscribe = () => {
			subscription.live = false;
			unsubscribe();
		};
		this.watchRequests(session);
		// Outlives focus changes, which swap only `ctx.unsubscribe` onto the viewed session.
		this.#unwatchMainRun?.();
		this.#mainRunning = session.isRunActive;
		if (this.#mainRunning) {
			setRunStatus({ state: "working" });
			this.#syncTerminalProgress();
		}
		const unsubscribeEvents = session.subscribe(event => this.#trackMainRun(event));
		const unsubscribeRunState = session.subscribeRunState(state => {
			if (state === "idle") this.#watchMainRunClose();
		});
		this.#unwatchMainRun = () => {
			unsubscribeEvents();
			unsubscribeRunState();
		};
	}

	/**
	 * Follow the main session's run whatever session the view shows: the run
	 * status (title separator, OSC 7501) and OSC 9;4 progress report the program,
	 * and a focused subagent counts only for the work it does itself
	 * ({@link #viewRunning}). Runs as the event is emitted, outside the view's
	 * serialized dispatch, so a focus change cannot drop a transition.
	 */
	#trackMainRun(event: AgentSessionEvent): void {
		switch (event.type) {
			case "agent_start":
				// A loop started before the interrupt landed; that abort ends it as a plain interrupt.
				this.#mainStoppedWaiting = false;
				this.#mainRunning = true;
				this.#mainRunGeneration++;
				setRunStatus({ state: "working" });
				this.#resetMainActivity();
				this.#syncTerminalProgress();
				return;
			case "tool_execution_start": {
				const intent = this.#mainToolIntent(event);
				if (intent === undefined) return;
				this.#mainToolIntents.delete(event.toolCallId);
				this.#mainToolIntents.set(event.toolCallId, intent);
				this.#setMainIntent(event.toolCallId, intent);
				return;
			}
			case "tool_execution_end": {
				if (!this.#mainToolIntents.delete(event.toolCallId) || this.#mainIntentCallId !== event.toolCallId) return;
				let newest: [id: string, intent: string] | undefined;
				for (const entry of this.#mainToolIntents) newest = entry;
				if (newest !== undefined) this.#setMainIntent(...newest);
				return;
			}
			case "message_update": {
				if (event.message.role !== "assistant") return;
				// Blocks stream in order, so only the last one can carry a new title.
				const block = event.message.content.at(-1);
				if (block?.type !== "thinking" || !block.titles) return;
				const title = latestThinkingTitle(block.thinking);
				if (title !== undefined) this.#setMainIntent(undefined, title);
				return;
			}
			case "message_end": {
				const { message } = event;
				if (message.role !== "assistant" || message.stopReason === "aborted" || message.stopReason === "error")
					return;
				if (this.#mainToolIntents.size > 0 || message.content.some(block => block.type === "toolCall")) return;
				this.#setMainIntent(undefined, undefined);
				return;
			}
			case "agent_pause": {
				const session = this.ctx.session;
				if (!event.yielded || session.wakeSources === undefined) return;
				this.#mainWait = () => formatAsyncWaitLabel(session.wakeSources);
				this.#publishMainActivity();
				return;
			}
			case "advisor_catchup_start":
				this.#mainWait = formatAdvisorWaitLabel(event.advisors);
				this.#publishMainActivity();
				return;
			case "advisor_catchup_end":
				this.#mainWait = undefined;
				this.#publishMainActivity();
				return;
			case "auto_retry_start":
				this.#mainRetryPending = true;
				return;
			case "auto_retry_end":
				this.#mainRetryPending = false;
				return;
			case "auto_compaction_start":
				this.#mainCompacting = true;
				this.#syncTerminalProgress();
				if (this.#compactionWorkingSpecs.get(this.ctx.session)?.kind !== "maintenance") {
					this.#compactionWorkingSpecs.set(this.ctx.session, {
						kind: "compaction",
						spec: this.#buildAutoCompactionSpec(event),
					});
				}
				return;
			case "auto_compaction_end":
				this.#mainCompacting = false;
				this.#syncTerminalProgress();
				if (this.#compactionWorkingSpecs.get(this.ctx.session)?.kind === "compaction") {
					this.#compactionWorkingSpecs.delete(this.ctx.session);
				}
				return;
			case "agent_end": {
				this.#mainRunEnds++;
				this.#resetMainActivity();
				const stoppedWaiting = this.#mainStoppedWaiting;
				this.#mainStoppedWaiting = false;
				const status = stoppedWaiting
					? { state: "idle" as const }
					: this.#settledRunStatus(event, this.#mainRetryPending);
				const generation = this.#mainRunGeneration;
				void this.runSerialized(async () => this.#settleMainRun(generation, status));
				return;
			}
		}
	}

	/** The intent a main-run tool call states, else the one its tool derives from the arguments. */
	#mainToolIntent(event: Extract<AgentSessionEvent, { type: "tool_execution_start" }>): string | undefined {
		const stated = workingIntentLabel(event.intent ?? (isRecord(event.args) ? event.args[INTENT_FIELD] : undefined));
		if (stated !== undefined) return stated;
		const tool = this.ctx.session.getToolByName(event.toolName);
		if (typeof tool?.intent !== "function") return undefined;
		try {
			return normalizeIntent(tool.intent(event.args));
		} catch {
			// An intent function must never break the run's status.
			return undefined;
		}
	}

	#setMainIntent(toolCallId: string | undefined, intent: string | undefined): void {
		this.#mainIntentCallId = toolCallId;
		if (intent === this.#mainIntent) return;
		this.#mainIntent = intent;
		this.#publishMainActivity();
	}

	#publishMainActivity(): void {
		setRunActivity(this.#mainWait ?? this.#mainIntent);
	}

	#resetMainActivity(): void {
		this.#mainToolIntents.clear();
		this.#mainIntentCallId = undefined;
		this.#mainIntent = undefined;
		this.#mainWait = undefined;
		this.#publishMainActivity();
	}

	/**
	 * Main's run closed (`idle` run state). Its `agent_end` is emitted right after
	 * the close; a transition or dispose abandons the run without one, which
	 * settles it as `idle` once the dispatch chain gets to it.
	 */
	#watchMainRunClose(): void {
		const ends = this.#mainRunEnds;
		const generation = this.#mainRunGeneration;
		// `runSerialized` awaits a flush before `run`, so even on a drained chain the
		// `agent_end` emitted synchronously after the close is counted by then.
		void this.runSerialized(async () => {
			if (this.#mainRunEnds === ends) this.#settleMainRun(generation, { state: "idle" });
		});
	}

	/**
	 * Settle main's ended run as `status`, in the dispatch chain: behind the view's
	 * own handling of the end for a local session, just ahead of it for a collab
	 * guest's mirrored end ({@link dispatchMainEvent}), which the settle does not
	 * depend on. A run that opened again by then (a subscriber or
	 * queued input started the next one) leaves the status `working`: reporting
	 * the older end would tell OSC 7501 receivers such as Rex the agent finished
	 * while it still works (#17307). A focused subagent still running keeps it too.
	 */
	#settleMainRun(generation: number, status: RunFlowStatus, options?: { preserveCompacting?: boolean }): void {
		if (generation !== this.#mainRunGeneration || this.ctx.session.isRunActive) return;
		this.#mainRunning = false;
		// A compaction does not outlive the run's end (a lost `auto_compaction_end` must not pin progress on)
		// unless a snapshot explicitly reports it still active.
		if (!options?.preserveCompacting) {
			this.#mainCompacting = false;
			if (this.#compactionWorkingSpecs.get(this.ctx.session)?.kind === "compaction") {
				this.#compactionWorkingSpecs.delete(this.ctx.session);
			}
		}
		if (this.#viewRunning) this.#heldMainStatus = status;
		else setRunStatus(status);
		this.#syncTerminalProgress();
	}

	/**
	 * Feed a main-session event that reaches the UI without `session.subscribe`
	 * (a collab guest's mirrored host event): it drives the run status and
	 * progress as well as the view.
	 */
	dispatchMainEvent(event: AgentSessionEvent): Promise<void> {
		this.#trackMainRun(event);
		return this.dispatchSessionEvent(event);
	}

	/**
	 * Align main's run, compaction and retry latches with an activity snapshot whose
	 * `agent_start`, `agent_end` or compaction/retry edges never arrived (a collab
	 * guest across a reconnect, or one that joined mid-compaction). A reported
	 * `isCompacting` sets the compaction latch either way; absent (an older host), it
	 * stays as the mirrored events left it. `isRetrying: false` clears the retry latch.
	 */
	reconcileMainRun(running: boolean, options?: GuestHostActivity): void {
		if (options?.isRetrying === false) this.#mainRetryPending = false;
		const compacting = options?.isCompacting;
		if (compacting !== undefined) this.#mainCompacting = compacting;
		if (!running) {
			if (this.#mainRunning) {
				this.#settleMainRun(
					this.#mainRunGeneration,
					{ state: "idle" },
					{ preserveCompacting: compacting === true },
				);
				return;
			}
			this.#syncTerminalProgress();
			return;
		}
		if (!this.#mainRunning) {
			this.#mainRunning = true;
			this.#mainRunGeneration++;
			setRunStatus({ state: "working" });
		}
		this.#syncTerminalProgress();
	}

	/**
	 * Take down the main view's retry and compaction rows a host activity snapshot reports
	 * inactive. Serialized behind the mirrored events already queued, so an older
	 * `auto_retry_start`/`auto_compaction_start` cannot put a row back after it; a run still
	 * open gets its turn row back.
	 */
	reconcileHostViewActivity(running: boolean, activity: GuestHostActivity): Promise<void> {
		return this.runSerialized(async () => {
			if (this.ctx.viewSession !== this.ctx.session) return;
			let cleared = false;
			if (activity.isRetrying === false) {
				this.#retryPending = false;
				cleared = this.ctx.clearWorking("retry") || cleared;
			}
			if (activity.isCompacting === false) {
				this.clearStaleAutoCompactionSpec(this.ctx.session);
				cleared = this.ctx.clearWorking("compaction") || cleared;
			}
			if (cleared && running) this.ctx.ensureWorkingRow();
		});
	}

	/**
	 * Drop main's run, compaction and retry state for a session that is gone: replaced by
	 * `/new`, `/resume` or an extension switch, or a collab room left for the local session.
	 * Bumps the run generation so a queued settle of the old run cannot overwrite the status.
	 */
	resetMainRun(): void {
		this.#mainRunGeneration++;
		this.#mainRunning = false;
		this.#mainCompacting = false;
		this.clearStaleAutoCompactionSpec(this.ctx.session);
		this.#mainRetryPending = false;
		if (this.ctx.viewSession === this.ctx.session) this.#retryPending = false;
		this.#mainStoppedWaiting = false;
		this.#heldMainStatus = undefined;
		this.#resetMainActivity();
		if (!this.#viewRunning) {
			setRunStatus({ state: "idle" });
		}
		this.#syncTerminalProgress();
	}

	/**
	 * Re-point the view-side activity at `target` after a focus change, before its
	 * rebuild replays an open run's `agent_start`. A focused subagent's own run
	 * that is no longer shown stops counting: with main idle, the status goes idle.
	 */
	retargetView(target: AgentViewSession, running: boolean): void {
		const other = target !== this.ctx.session;
		const viewRunning = other && running;
		if (this.#viewRunning && !viewRunning && !this.#mainRunning) {
			setRunStatus(this.#heldMainStatus ?? { state: "idle" });
		}
		this.#heldMainStatus = undefined;
		this.#viewRunning = viewRunning;
		this.#viewCompacting = other && target.isCompacting;
		this.#syncTerminalProgress();
	}

	/**
	 * OSC 9;4 progress (Tern's busy dot) while the program works: main's run or
	 * auto-compaction, or a focused subagent's own.
	 */
	#syncTerminalProgress(): void {
		this.#setTerminalProgress(this.#mainRunning || this.#mainCompacting || this.#viewRunning || this.#viewCompacting);
	}

	/**
	 * Follow `session`'s main-loop requests: each one mounts its reply view as it
	 * is sent, so the connection line can show before the provider answers.
	 * Called when the UI subscribes and whenever focus re-points the transcript.
	 */
	watchRequests(session: AgentViewSession): void {
		this.#unwatchRequests?.();
		this.#unwatchRequests = session.requests.subscribe(trace => {
			void this.runSerialized(async () => {
				// Queued work can outlive a focus change: only the viewed session's requests mount.
				if (this.ctx.viewSession === session) this.#presentPendingReply(trace);
			});
		});
	}

	/**
	 * Mount the reply view of a request the main loop just sent. Most providers
	 * emit the reply's `message_start` only once they answer; until then this
	 * view carries the request's connection line, and the `message_start` adopts it.
	 */
	#presentPendingReply(trace: RequestTrace): void {
		this.#dropPendingReply();
		if (trace.endedAt !== undefined) return;
		const view = this.ctx.presentAssistant();
		view.request.set(trace);
		this.#pendingReply = view;
	}

	#dropPendingReply(): void {
		const pending = this.#pendingReply;
		if (!pending) return;
		this.#pendingReply = undefined;
		pending.finalized.set(true);
		this.ctx.shell.transcript.remove(pending.block);
	}

	/** Drop a pending reply whose request ended without an assistant `message_start` (its loop threw). */
	#dropStalePendingReply(): void {
		if (this.#pendingReply?.request.peek()?.endedAt === undefined) return;
		this.#dropPendingReply();
	}

	/**
	 * After a rebuild of `session`'s transcript that restored no streaming reply,
	 * mount the reply view of its request in flight. Providers hold the reply's
	 * `message_start` until its first content, so a request that is waiting or
	 * stalled has no message to restore, only its trace.
	 */
	restorePendingReply(session: AgentViewSession): void {
		const live = session.requests.live;
		if (!live || live.endedAt !== undefined || this.ctx.viewSession !== session) return;
		this.#presentPendingReply(live);
	}

	/** Keep a pending reply below a prompt whose event reached the UI after its request was sent. */
	#repositionPendingReply(): void {
		const trace = this.#pendingReply?.request.peek();
		if (trace) this.#presentPendingReply(trace);
	}

	/**
	 * Route one session event through the same pipeline as the live
	 * subscription: coalesce the cumulative `message_update` deltas of a
	 * streaming turn into at most one handler run per window, and serialize
	 * every other event behind any in-flight run.
	 *
	 * `#handleMessageUpdate` is synchronous, so without coalescing every token
	 * re-runs the whole streaming rebuild (splitAssistantMessageToolTimeline,
	 * reveal setTarget, per-block tool-call reconciliation) even though the TUI
	 * paints at most ~30fps — at 40-100 tps the handler work then dominates the
	 * CPU profile of an idle-looking streaming session (issue #7443). Only the
	 * latest snapshot is meaningful; non-update events flush the pending
	 * snapshot first so ordering is preserved.
	 */
	async dispatchSessionEvent(event: AgentSessionEvent, subscription?: { readonly live: boolean }): Promise<void> {
		if (event.type === "message_update") {
			this.#enqueueMessageUpdate(event);
			return;
		}
		await this.runSerialized(async () => {
			if (subscription && !subscription.live) return;
			await this.handleEvent(event);
		});
	}

	/**
	 * Run `run` in the serialized session-event dispatch pipeline, flushing any
	 * pending coalesced `message_update` first. This does not drop work when the
	 * viewed session changes: a caller that queues across that change must skip
	 * the stale work itself.
	 */
	async runSerialized(run: () => Promise<void>): Promise<void> {
		await this.#runSerialized(async () => {
			await this.#flushPendingMessageUpdate();
			await run();
		});
	}

	/**
	 * Run `run` in the serialized dispatch chain: every run is its own link on
	 * the tail, so a burst of events queued behind an in-flight run start one
	 * after the other, never concurrently. This closes two races (issue #7443
	 * follow-up): a rapid stream tail (message_update → message_end →
	 * agent_end) cannot overtake the coalesced flush mid-await — agent_end
	 * removing `streaming` before #handleMessageEnd finalizes and
	 * records the final message — and two+ events landing in the same window
	 * cannot all resume from one shared await and dispatch in parallel. When
	 * the chain is drained, `run` starts synchronously (no intermediate
	 * microtask), preserving the synchronous-flush timing the coalescing
	 * tests assert on. A rejection propagates to the caller (the session's
	 * fire-and-forget emit) and the next event starts a fresh chain link
	 * instead of being dropped.
	 */
	async #runSerialized(run: () => Promise<void>): Promise<void> {
		if (this.#dispatchInFlight) {
			// Queue behind the CURRENT tail: the next run starts only after
			// the previous one settles. Each waiter gets its own link, so a
			// burst cannot fan out from the same shared await.
			const link = this.#dispatchTail.then(
				() => run(),
				() => run(),
			);
			this.#dispatchTail = link;
			void link.then(
				() => {
					// Only the tail owner clears the flag: a later chained
					// link clears it when it settles as the tail.
					if (this.#dispatchTail === link) this.#dispatchInFlight = false;
				},
				() => {
					if (this.#dispatchTail === link) this.#dispatchInFlight = false;
				},
			);
			await link;
			return;
		}
		this.#dispatchInFlight = true;
		const link = run();
		this.#dispatchTail = link;
		void link.then(
			() => {
				if (this.#dispatchTail === link) this.#dispatchInFlight = false;
			},
			() => {
				if (this.#dispatchTail === link) this.#dispatchInFlight = false;
			},
		);
		await link;
	}

	/**
	 * Queue a streaming `message_update` for the next coalesced handler run.
	 * Speech is per-delta, so the delta is vocalized at arrival before the
	 * snapshot is (possibly) superseded by a newer one.
	 */
	#enqueueMessageUpdate(event: Extract<AgentSessionEvent, { type: "message_update" }>): void {
		// Speech is per-delta: every delta is spoken at arrival even when its
		// cumulative snapshot is later superseded and never rebuilt.
		this.#vocalizeDelta(event);
		this.#vocalizedMessageUpdates.add(event);
		this.#pendingMessageUpdate = event;
		this.#pendingMessageRestart ||= event.assistantMessageEvent.type === "start";
		if (this.#messageUpdateTimer) return;
		this.#messageUpdateTimer = setTimeout(() => {
			this.#messageUpdateTimer = undefined;
			// Mirror AgentSession.#emit: attach a catch so a streaming rebuild
			// failure surfaces as a logged warning instead of a process-level
			// unhandled rejection (the timer path has no listener to attach one).
			// Runs inside the serialized dispatch chain so a message_end /
			// agent_end landing mid-window cannot overtake this flush (issue
			// #7443 follow-up).
			void this.#runSerialized(async () => {
				await this.#flushPendingMessageUpdate();
			}).catch(err => {
				logger.warn("Message update flush rejected", {
					error: err instanceof Error ? err.message : String(err),
				});
			});
		}, EventController.#MESSAGE_UPDATE_COALESCE_MS);
	}

	/**
	 * Run the coalesced `message_update` handler on the latest pending snapshot
	 * (dropping any superseded intermediates) and clear the queue. Safe to call
	 * more than once; no-ops when nothing is pending.
	 */
	async #flushPendingMessageUpdate(): Promise<void> {
		if (this.#messageUpdateTimer) {
			clearTimeout(this.#messageUpdateTimer);
			this.#messageUpdateTimer = undefined;
		}
		const event = this.#pendingMessageUpdate;
		if (!event) return;
		this.#pendingMessageUpdate = undefined;
		const restarted = this.#pendingMessageRestart;
		this.#pendingMessageRestart = false;
		if (restarted && event.assistantMessageEvent.type !== "start") {
			const generation = this.#dispatchGeneration;
			await this.#restartAssistantStream(event.message);
			if (generation !== this.#dispatchGeneration) return;
		}
		await this.handleEvent(event);
	}

	/** Whether `#handleToolExecutionStart` has fired for this call id this turn. */
	hasToolExecutionStarted(toolCallId: string): boolean {
		return this.#executionStartedCallIds.has(toolCallId);
	}

	/**
	 * Clear every transcript-anchored/turn-scoped piece of state. Used by the
	 * session focus proxy when re-pointing the transcript at another session:
	 * components, timers, and stream-reveal state all reference the previous
	 * session's transcript and must not bleed into the new one.
	 */
	resetTranscriptAnchors(): void {
		if (this.#messageUpdateTimer) {
			clearTimeout(this.#messageUpdateTimer);
			this.#messageUpdateTimer = undefined;
		}
		this.#pendingMessageUpdate = undefined;
		this.#pendingMessageRestart = false;
		this.#dispatchGeneration++;
		// The transcript is rebuilt for the new view; the old pending reply goes with it.
		this.#pendingReply = undefined;
		this.#resetReadGroup();
		this.#lastVisibleBlockCount = 0;
		this.#renderedCustomMessages.clear();
		this.#resetToolIntents();
		this.#clearTurnToolCalls();
		this.#backgroundCallIds.clear();
		this.#displacedJobIds.clear();
		this.#framesBeforeReturn.clear();
		this.#readToolCallArgs.clear();
		this.#readToolCallAssistantComponents.clear();
		this.#lastAssistantComponent = undefined;
		this.#turnUsage.reset();
		this.#lastAgentEndAt = undefined;
		this.#stepCaption = undefined;
		this.#pinnedErrorComponent = undefined;
		this.#pinnedError = undefined;
		this.#restorePinnedErrorInline = true;
		this.#retryPending = this.ctx.viewSession.isRetrying;
		this.composerPrediction.cancel();
		this.#clearIrcExpiry();
		this.#resolveDisplaceablePoll();
		this.#resolveDisplaceableTodo();
		this.#waitPhase = undefined;
		this.#stoppedWaiting = false;
		this.#todoSnapshotsInHistory.clear();
		this.#lastTtsrNotification = undefined;
		this.#streamingReveal.stop();
		this.#toolArgsReveal.stop();
		this.#seedHeldCompletionsFromPendingResults();
	}

	/** Restore display state without replaying completion notifications or persistence. */
	#seedHeldCompletionsFromPendingResults(): void {
		const pending = this.ctx.viewSession.agent.getPendingToolResults();
		for (const result of pending) {
			this.#uncommittedToolResults.add(result.toolCallId);
			if (this.#toolTimelineComponents.has(result.toolCallId) && !this.ctx.pendingTools.has(result.toolCallId)) {
				continue;
			}
			this.#orphanedToolCompletions.set(result.toolCallId, {
				type: "tool_execution_end",
				toolCallId: result.toolCallId,
				toolName: result.toolName,
				result: { content: result.content, details: result.details },
				isError: result.isError,
			});
		}
	}

	/** Settle replay-created cards without waiting for another streaming update. */
	restorePendingToolResults(): void {
		this.#seedHeldCompletionsFromPendingResults();
		for (const result of this.ctx.viewSession.agent.getPendingToolResults()) {
			this.ctx.presentFileChanges(result.toolCallId, result.toolName, result.details, result.timestamp);
		}
		for (const [toolCallId, component] of this.ctx.pendingTools) {
			this.#toolTimelineComponents.set(toolCallId, component);
			this.#settleHeldCompletionIfPresent(toolCallId, component);
		}
		for (const [id, event] of this.#orphanedToolCompletions) {
			// A deferred read has args but no card; other completions wait for their own timeline entry.
			if (!this.#readToolCallArgs.has(id) || this.#toolTimelineComponents.has(id)) continue;
			this.#completeRead(event);
			this.#orphanedToolCompletions.delete(id);
		}
	}

	async handleEvent(event: AgentSessionEvent): Promise<void> {
		if (!this.ctx.isInitialized) {
			await this.ctx.init();
		}

		const run = this.#handlers[event.type] as (e: AgentSessionEvent) => Promise<void>;
		await run(event);
	}

	#setTerminalProgress(active: boolean): void {
		if (active) {
			// Tern reads the progress as the pane's busy state (its tab's live
			// dot), so it gets it whatever the setting says. Tern's panes carry
			// `KITTY_WINDOW_ID`, so the terminal identity says kitty there.
			const wanted =
				Bun.env.TERM_PROGRAM?.toLowerCase() === "tern" ||
				(this.ctx.settings ? cfgTerminalShowProgress.get(this.ctx.settings) : undefined) === true;
			if (this.#terminalProgressActive || !wanted) return;
			this.ctx.setTerminalProgress(true);
			this.#terminalProgressActive = true;
			return;
		}
		if (!this.#terminalProgressActive) return;
		this.ctx.setTerminalProgress(false);
		this.#terminalProgressActive = false;
	}

	/**
	 * Re-read run progress from live session state after a transient UI reset within the same
	 * session: a run that ended without its `agent_end` reaching us stops counting. A collab
	 * guest's main run is the host's, known only from mirrored events and snapshots.
	 */
	reconcileTerminalProgress(): void {
		const mainRunning = this.ctx.collabGuest ? this.#mainRunning : this.ctx.session.isRunActive;
		const view = this.ctx.viewSession;
		const viewRunning = view !== this.ctx.session && hasOpenRun(view);
		const wasMainRunning = this.#mainRunning;
		this.#mainRunning = mainRunning;
		this.#viewRunning = viewRunning;
		if (mainRunning || !viewRunning) this.#heldMainStatus = undefined;
		if (!mainRunning && !viewRunning && wasMainRunning) setRunStatus({ state: "idle" });
		this.#syncTerminalProgress();
	}

	#trackRetrySupersededAssistantComponent(component: AssistantView | undefined): void {
		if (!component) return;
		const persistenceKey = messagePersistenceKey(component);
		if (persistenceKey) this.#retrySupersededAssistantComponents.set(persistenceKey, component);
		if (!this.#retrySupersededAssistantQueue.includes(component)) {
			this.#retrySupersededAssistantQueue.push(component);
		}
	}

	#takeRetrySupersededAssistantComponent(persistenceKey: string | undefined): AssistantView | undefined {
		if (persistenceKey) {
			const component = this.#retrySupersededAssistantComponents.get(persistenceKey);
			if (component) {
				this.#retrySupersededAssistantComponents.delete(persistenceKey);
				this.#retrySupersededAssistantQueue = this.#retrySupersededAssistantQueue.filter(
					item => item !== component,
				);
				return component;
			}
		}
		while (this.#retrySupersededAssistantQueue.length > 0) {
			const component = this.#retrySupersededAssistantQueue.shift();
			if (!component) continue;
			const key = messagePersistenceKey(component);
			if (key && this.#retrySupersededAssistantComponents.get(key) !== component) continue;
			if (key) this.#retrySupersededAssistantComponents.delete(key);
			return component;
		}
		return undefined;
	}

	#clearRetrySupersededAssistantComponents(): void {
		this.#retrySupersededAssistantComponents.clear();
		this.#retrySupersededAssistantQueue = [];
	}

	async #handleAgentStart(_event: Extract<AgentSessionEvent, { type: "agent_start" }>): Promise<void> {
		// A loop started before the interrupt landed; that abort ends this loop
		// as a plain user interrupt. Only main's run waits on outside work.
		if (this.ctx.viewSession === this.ctx.session) this.#stoppedWaiting = false;
		// A run with no user prompt in it (synthetic-only: `/goal` kickoff,
		// approved-plan execution) must not measure prompt→yield from an unrelated
		// earlier prompt. Normal user turns reseed via message_start before
		// agent_start; retries of the same turn keep the anchor because it still
		// postdates the last completed run.
		this.#turnUsage.dropStaleStart(this.#lastAgentEndAt);
		this.#clearApprovalPreviewGates();
		// A session that started on a plan model has had no switch to announce it.
		this.ctx.showActiveModelNotice();
		// A new turn cannot inherit a foreground tool card that never started
		// executing. A dropped agent_end (for example after a renderer exception)
		// otherwise leaves a live-only tool card without a persisted result;
		// ordered transcript retirement then remains pinned behind that invisible
		// stale card. A call still executing keeps its card until its end arrives
		// or the next agent_end seals it.
		this.#sealAbandonedForegroundTools(true);
		this.#toolTimelineComponents.clear();
		this.#streamedToolCallIdByIndex.clear();
		this.#pendingStreamPreviews.clear();
		this.#retractedToolCallIds.clear();
		for (const toolCallId of this.#executionStartedCallIds) {
			if (!this.ctx.pendingTools.has(toolCallId)) this.#executionStartedCallIds.delete(toolCallId);
		}
		this.#syntheticFailureCards.clear();
		this.#orphanedToolCompletions.clear();
		this.#postToolAssistantComponents.clear();
		// A new loop must not inherit a tool intent or a wait label.
		if (this.#workingIntent !== undefined || this.#waitPhase !== undefined) this.ctx.setWorkingMessage();
		this.#waitPhase = undefined;
		this.#resetToolIntents();
		this.#readToolCallArgs.clear();
		this.#readToolCallAssistantComponents.clear();
		this.#resetReadGroup();
		this.#seedHeldCompletionsFromPendingResults();
		this.#resolveDisplaceableTodo();
		this.#lastAssistantComponent = undefined;
		// Restore terminal errors in transcript history when their banner clears.
		// Recoverable empty-output attempts are discarded by session recovery and
		// must stay hidden rather than resurfacing as a stale inline error.
		if (this.#restorePinnedErrorInline) this.#pinnedErrorComponent?.errorPinned.set(false);
		this.#pinnedErrorComponent = undefined;
		this.#pinnedError = undefined;
		this.#restorePinnedErrorInline = true;
		this.ctx.clearPinnedError();
		this.ctx.clearWorking("retry");
		this.composerPrediction.cancel();
		this.ctx.statusLine.markActivityStart();
		if (this.ctx.viewSession !== this.ctx.session) {
			// A focused subagent's run is the program's work too, whatever main does.
			this.#viewRunning = true;
			setRunStatus({ state: "working" });
			this.#syncTerminalProgress();
		}
		this.ctx.ensureWorkingRow();
		reportProgramResume();
	}

	inheritTerminalPins(
		all: ReadonlySet<TranscriptBlock>,
		prompts: ReadonlySet<TranscriptBlock>,
		notice: { divider: AgentMessage; onRequest: number; onSteer: number },
	): void {
		this.#terminalPins.set(this.ctx.transcriptBlocks, { all, prompts, ...notice });
	}

	hasTerminalPins(): boolean {
		return this.#terminalPins.has(this.ctx.transcriptBlocks);
	}

	#reconcileTerminalPins(message: AgentMessage): void {
		const { transcriptBlocks, shell } = this.ctx;
		const pins = this.#terminalPins.get(transcriptBlocks);
		if (!pins) return;
		const turn = transcriptTurn(message);
		if (!turn) return;
		this.#terminalPins.delete(transcriptBlocks);
		const divider = transcriptBlocks.get(pins.divider);
		const hidden = turn === "continuation" ? pins.onSteer : pins.onRequest;
		if (hidden && divider && !divider.node.disposed) {
			const label = hiddenHistoryLabel(this.ctx, hidden);
			this.ctx.present(() => hiddenHistoryRow(label), { before: divider });
		}
		// A continuation still needs its initiating prompt and steers, just as on replay.
		const keep = shell.transcript
			.blocks()
			.filter(block => !pins.all.has(block) || (turn === "continuation" && pins.prompts.has(block)));
		shell.transcript.retain(new Set(keep));
	}

	async #handleMessageStart(event: Extract<AgentSessionEvent, { type: "message_start" }>): Promise<void> {
		// Commit on the canonical event, including an already painted optimistic prompt.
		// A cancelled preview never gets here and must leave the previous exchange intact.
		this.#reconcileTerminalPins(event.message);
		this.#ensureWorkingLoaderWhileStreaming();
		if (event.message.role === "hookMessage" || event.message.role === "custom") {
			if (event.message.role === "custom" && !this.ctx.initialChatRendered && !this.ctx.viewSession.isStreaming) {
				// Idle custom append while no transcript render has committed (e.g. a startup
				// display:true sendMessage before renderInitialMessages): AgentSession persists the
				// entry before emitting this event, so the replay owns the paint — a render not yet
				// started reads it from session entries, and one in progress sees the entry count
				// change and restarts. Painting live too would duplicate it, since
				// renderInitialMessages({ preserveExistingChat: true }) re-appends existing chat
				// children. Mirrors ExtensionUiController.#applyCustomMessageDisplay's gate.
				// Streaming is excluded so live-turn rendering is unchanged.
				return;
			}
			const signature = customMessageSignature(event.message);
			if (this.#renderedCustomMessages.has(signature)) {
				return;
			}
			this.#renderedCustomMessages.add(signature);
			this.#resetReadGroup();
			// A directly-invoked `/skill:` or writable-collab custom prompt starts the turn's clock.
			this.#turnUsage.observe(event.message);
			const taskJobToast = this.ctx.shell.native() ? nativeTaskJobToast(event.message) : undefined;
			if (
				event.message.role === "custom" &&
				this.ctx.optimisticSkillMessagePending &&
				isUserInvokedSkillPrompt(event.message)
			) {
				// The optimistic `/skill:` row painted at submit time (issue #8895):
				// swap it for the canonical message instead of appending a duplicate.
				// The swap can append the card below the reply view mounted when the
				// request went out, so keep that view below it (#22861).
				this.ctx.reconcileOptimisticSkillMessage(event.message);
				this.#closeOpenWait();
				this.#repositionPendingReply();
			} else if (taskJobToast) {
				// Native: the task call's `agent` nodes already settled in place
				// (its terminal async update); the agent's receipt (with the tray), else
				// a toast, stands in for the delivery, which draws no task job natively.
				if (!this.ctx.drawsFleetReceipts()) this.ctx.showStatus(taskJobToast, feedback.hint);
			} else if (
				!this.#displaceablePollComponent ||
				!joinNotify(this.#displaceablePollComponent, event.message, this.ctx.shell.transcript)
			) {
				this.ctx.addMessageToChat(event.message);
				if (event.message.role !== "custom" || event.message.display) {
					this.#closeOpenWait();
					this.#repositionPendingReply();
				}
			}
			// Queued custom-message chips are derived from the agent queue; refresh the
			// pending bar when the queued custom is consumed so the chip disappears
			// immediately.
			if (event.message.role === "custom" && readQueueChipText(event.message.details)) {
				this.ctx.updatePendingMessagesDisplay();
			}
		} else if (event.message.role === "user") {
			vocalizer.clear();
			// A user-attributed prompt starts the turn's clock; an advisor's redirect does not.
			this.#turnUsage.observe(event.message);
			const userText = textContent(event.message.content);
			const imageBlocks =
				typeof event.message.content === "string"
					? []
					: event.message.content.filter(
							(content): content is ImageContent =>
								content.type === "image" &&
								typeof content.data === "string" &&
								typeof content.mimeType === "string",
						);
			const imageCount = imageBlocks.length;
			const signature = `${userText}\u0000${imageCount}`;

			this.#resetReadGroup();
			this.#resolveDisplaceablePoll();
			this.#resolveDisplaceableTodo();
			const wasOptimistic = this.ctx.optimisticUserMessageSignature === signature;
			const matchedLocalSubmission = this.ctx.locallySubmittedUserSignatures.delete(signature);
			const replacesOptimistic =
				this.ctx.optimisticUserMessageSignature !== undefined && !wasOptimistic && !matchedLocalSubmission;
			if (wasOptimistic) {
				this.ctx.clearOptimisticUserMessage();
			} else if (replacesOptimistic) {
				// The replacement is appended at the tail, below a reply view its request already mounted (#23910).
				this.ctx.replaceOptimisticUserMessage(event.message);
				this.#repositionPendingReply();
			} else {
				// Append synchronously: #emit dispatches to this listener fire-and-forget
				// (see AgentSession.#emit), so any await between the user message_start and
				// addMessageToChat lets later events (assistant message_start, tool execution
				// start/end) append their components first and scramble transcript order /
				// live-region block boundaries. addMessageToChat materializes clickable image
				// links via the synchronous putBlobSync fallback, so no await is needed here.
				this.ctx.addMessageToChat(event.message);
				this.#repositionPendingReply();
			}

			// Never clear the editor here. A local submission (optimistic or
			// queued-while-streaming) already cleared it at submit time, so clearing
			// again races with the user typing the next prompt while the previous
			// large redraw lands and erases their in-progress draft (#783). An inbound
			// user message this session did not submit locally — an extension
			// delivering `sendUserMessage`, e.g. HCOM — is a real non-synthetic prompt
			// that arrives *while* the user may be composing, so it must not touch the
			// draft either.
			if (!event.message.synthetic) {
				this.ctx.updatePendingMessagesDisplay();
				this.ctx.syncComposerState();
			}
		} else if (event.message.role === "developer") {
			// A run-initiating synthetic developer prompt (auto-continue, or a
			// queued follow-up drained inside the current run — plan approval, /goal)
			// starts fresh work without a new agent_start: clear the preceding user
			// prompt's anchor so its rows don't inherit the old turn's span.
			// A deliberate operator action (`.`, `c` continue shortcut) is the turn's own prompt.
			this.#turnUsage.observe(event.message);
		} else if (event.message.role === "fileMention") {
			this.#resetReadGroup();
			this.ctx.addMessageToChat(event.message);
			this.#repositionPendingReply();
		} else if (event.message.role === "assistant") {
			// A streaming component left over from an attempt that never saw its
			// message_end (a mid-stream throw the loop could not pair) must not stay
			// live: one unfinalized block at the transcript frontier blocks history
			// retirement — and therefore transcript layout — forever. Drop it when
			// still removable, and finalize it regardless so it can retire.
			const abandoned = this.ctx.streaming;
			if (abandoned) {
				abandoned.finalized.set(true);
				this.ctx.shell.transcript.remove(abandoned.block);
			}
			this.#finalizeAbandonedPostToolSegments();
			this.#sealOrphanedToolCards(event.message.content.length === 0);
			this.#lastVisibleBlockCount = 0;
			this.#streamedToolCallIdByIndex.clear();
			const view = this.#pendingReply ?? this.ctx.presentAssistant();
			this.#pendingReply = undefined;
			// A reply restored mid-stream (focus) finds its request still live.
			if (!view.request.peek()) {
				const live = this.ctx.viewSession.requests.live;
				if (live && live.endedAt === undefined) view.request.set(live);
			}
			this.ctx.streaming = view;
			this.ctx.streamingMessage = event.message;
			const timeline = splitAssistantMessageToolTimeline(event.message);
			this.#streamingReveal.begin(view, timeline.beforeTools, timeline.hasToolCalls);
		}
	}

	async #handleIrcMessage(event: Extract<AgentSessionEvent, { type: "irc_message" }>): Promise<void> {
		if (!event.message.display) return;
		const signature = customMessageSignature(event.message);
		if (this.#renderedCustomMessages.has(signature)) return;
		this.#renderedCustomMessages.add(signature);
		this.#resetReadGroup();
		this.#closeOpenWait();
		const [block] = this.ctx.addMessageToChat(event.message);
		this.#repositionPendingReply();
		if (!block) return;
		const session = this.ctx.viewSession;
		this.#scheduleIrcExpiry(signature, {
			message: event.message,
			block,
			deadline: Date.now() + IRC_MESSAGE_VISIBLE_TTL_MS,
			session,
			sessionId: session.sessionManager.getSessionId(),
		});
	}

	#clearIrcExpiry(): void {
		for (const { timer } of this.#liveIrcCards.values()) clearTimeout(timer);
		this.#liveIrcCards.clear();
	}

	/** Only remove this exact mounted block, never another view's rows or immutable scrollback. */
	#removeIrcCard({ session, sessionId, block }: IrcCard): void {
		const transcript = this.ctx.shell.transcript;
		if (
			session === this.ctx.viewSession &&
			sessionId === session.sessionManager.getSessionId() &&
			!block.node.disposed &&
			!transcript.retired(block)
		) {
			transcript.remove(block);
		}
	}

	#scheduleIrcExpiry(signature: string, card: IrcCard): void {
		const remaining = card.deadline - Date.now();
		if (remaining <= 0) {
			this.#removeIrcCard(card);
			return;
		}
		const timer = setTimeout(() => {
			this.#liveIrcCards.delete(signature);
			this.#removeIrcCard(card);
		}, remaining);
		timer.unref?.();
		this.#liveIrcCards.set(signature, { card, timer });
		if (this.#liveIrcCards.size > MAX_LIVE_IRC_CARDS) {
			const [oldest, evicted] = this.#liveIrcCards.entries().next().value!;
			clearTimeout(evicted.timer);
			this.#liveIrcCards.delete(oldest);
			this.#removeIrcCard(evicted.card);
		}
	}

	/**
	 * Capture before the focus reset, while scrollback still describes the outgoing view. Timers
	 * stay owned by the controller until reset; each replay attempt binds only the cards it drew.
	 */
	parkIrcExpiry(): ParkedIrcExpiry | undefined {
		if (!this.#liveIrcCards.size) return undefined;
		const transcript = this.ctx.shell.transcript;
		const mounted = transcript.blocks();
		const parked = new Map<string, { card: IrcCard; state: "live" | "history" | "gone" }>();
		for (const [signature, { card }] of this.#liveIrcCards) {
			const { block } = card;
			const gone = block.node.disposed || (!transcript.staged && !mounted.includes(block));
			const state = gone ? "gone" : transcript.retired(block) ? "history" : "live";
			parked.set(signature, { card, state });
		}
		return {
			beginReplay: () => {
				const drawn = new Map<string, TranscriptBlock | undefined>();
				return {
					render: (message, draw) => {
						if (message.role !== "custom") {
							draw();
							return;
						}
						const signature = customMessageSignature(message);
						const notice = parked.get(signature);
						if (
							!notice ||
							notice.card.session !== this.ctx.viewSession ||
							notice.card.sessionId !== notice.card.session.sessionManager.getSessionId() ||
							message.display !== notice.card.message.display ||
							!Bun.deepEquals(message.details, notice.card.message.details) ||
							!Bun.deepEquals(message.content, notice.card.message.content)
						) {
							draw();
							return;
						}
						if (drawn.has(signature)) return;
						const visible =
							notice.state === "history" || (notice.state === "live" && Date.now() < notice.card.deadline);
						drawn.set(signature, visible ? draw()[0] : undefined);
					},
					commit: () => {
						// Deadline may have passed after render() but before a yielded replay committed.
						// Do not arm a timer for a card clipped/replaced during the build.
						const committed = transcript.blocks();
						for (const [signature, { card, state }] of parked) {
							if (
								card.session !== this.ctx.viewSession ||
								card.sessionId !== card.session.sessionManager.getSessionId()
							) {
								continue;
							}
							this.#renderedCustomMessages.add(signature);
							const block = drawn.get(signature);
							if (state !== "live" || !block || block.node.disposed || !committed.includes(block)) continue;
							this.#scheduleIrcExpiry(signature, { ...card, block });
						}
					},
				};
			},
		};
	}

	/**
	 * Resolve the pending open wait block before the next block lands. A
	 * follow-up `wait` call displaces it — the stale "waiting on N jobs" frame
	 * is removed so repeated polls read as one persistent poll, and a card
	 * holding job output hands its run to the new card (returned) — while
	 * anything else seals it in place as final history. Removal is gated on none
	 * of the block's rows having entered native scrollback: rows already on the
	 * tape are immutable visual history, so a scrolled-off card seals instead of
	 * being retracted.
	 */
	#resolveDisplaceablePoll(nextToolName?: string): WaitRun | undefined {
		const previous = this.#displaceablePollComponent;
		if (!previous) return undefined;
		this.#displaceablePollComponent = undefined;
		return settleOpenWait(previous, nextToolName, this.ctx.shell.transcript);
	}

	/**
	 * Track `tool`, a `wait` card its result left open, as the one the next block settles. The card
	 * tracked before it (a parallel `wait` of the same message) seals in place: an untracked open
	 * card would stay live and hold every later block out of terminal scrollback.
	 */
	#adoptOpenWait(tool: PendingTool): void {
		this.#resolveDisplaceablePoll();
		this.#displaceablePollComponent = tool;
	}

	/** Something visible landed below the open wait block: it closes unless it is a bare waiting poll. */
	#closeOpenWait(): void {
		const open = this.#displaceablePollComponent;
		if (open && closeOpenWait(open)) this.#displaceablePollComponent = undefined;
	}

	/** The turn is over: the tracked `todo` snapshot is final. */
	#resolveDisplaceableTodo(): void {
		this.#displaceableTodo?.tool.seal();
		this.#displaceableTodo = undefined;
	}

	/**
	 * Detach both displacement trackers and return whichever components were
	 * live, without touching their animation state. `#handleToolExecutionEnd`
	 * settles a displaceable `wait`/`todo` result out of `pendingTools` into
	 * these trackers instead (see the `displaceableBy` branch there), so
	 * a caller that enumerates only `pendingTools` before replacing the whole
	 * transcript — the collab guest resync (`guest.ts#finalizeSnapshot`) —
	 * misses a still-animated "waiting" card. That caller must fold this
	 * method's result into its own live-block accounting.
	 */
	takeDisplaceableComponents(): PendingTool[] {
		const components: PendingTool[] = [];
		if (this.#displaceablePollComponent) components.push(this.#displaceablePollComponent);
		const todo = this.#displaceableTodo?.tool;
		if (todo && todo !== this.#displaceablePollComponent) components.push(todo);
		this.#displaceablePollComponent = undefined;
		this.#displaceableTodo = undefined;
		return components;
	}

	/**
	 * Adopt a rebuilt-tail todo snapshot as the controller's tracked live
	 * snapshot. Used by rebuild paths (settings/extensions overlay close, focus
	 * attach, /resume) to preserve displacement continuity when a turn is still
	 * active — without this, the next same-turn `todo` update would stack
	 * another panel because the controller's tracker was reset before rebuild.
	 * Drops the candidate when it is no longer a displaceable todo.
	 */
	inheritDisplaceableTodo(tool: PendingTool | null | undefined): void {
		// A rebuilt card is created under its persisted call id.
		this.#displaceableTodo = tool?.call && displaceableBy(tool) === "todo" ? { tool, id: tool.call.id } : undefined;
	}

	/**
	 * Take the displayed, durable prefix's anchors before {@link resetTranscriptAnchors}. A queued
	 * cumulative delta has drawn nothing: reset cancels it, and focus restores the latest snapshot.
	 * Identify transient blocks from the view, not from the agent's (possibly ahead) stream or a
	 * suffix of the tape: durable deliveries can land between a reply and its previews.
	 */
	parkAnchors(): ParkedAnchors | undefined {
		if (
			this.#dispatchInFlight ||
			this.#retryPending ||
			this.#retractedToolCallIds.size ||
			this.#liveIrcCards.size ||
			this.#executionDuringReply ||
			this.#uncommittedToolResults.size ||
			this.#orphanedToolCompletions.size ||
			this.#framesBeforeReturn.size
		) {
			return undefined;
		}
		const transientBlocks = this.#streamBlocks;
		const streaming = this.ctx.streaming;
		if (streaming) {
			const shown = this.ctx.streamingMessage;
			if (!shown || this.ctx.transcriptBlocks.has(shown)) return undefined;
			let checkedGroup: PendingTool | undefined;
			let shownIds: Set<string> | undefined;
			for (const id of this.#streamedToolCallIdByIndex.values()) {
				const tool = this.#toolTimelineComponents.get(id) ?? this.ctx.pendingTools.get(id);
				// Reused call id or a read joining an older group: omitting the block could cut history.
				if (tool && !transientBlocks.has(tool.block)) return undefined;
				if (tool?.group && tool !== checkedGroup) {
					const ids = (shownIds ??= new Set(this.#streamedToolCallIdByIndex.values()));
					if (tool.group.entries().some(read => !ids.has(read.id))) return undefined;
					checkedGroup = tool;
				}
				const segment = this.#postToolAssistantComponents.get(id);
				if (segment && !transientBlocks.has(segment.block)) return undefined;
			}
			transientBlocks.add(streaming.block);
		} else if (transientBlocks.size) {
			return undefined;
		}
		if (this.#pendingReply) transientBlocks.add(this.#pendingReply.block);

		const readArgs = this.#readToolCallArgs;
		const readAssistants = this.#readToolCallAssistantComponents;
		for (const id of readArgs.keys()) {
			const tool = this.ctx.pendingTools.get(id);
			const assistant = readAssistants.get(id);
			if (tool && transientBlocks.has(tool.block)) {
				readArgs.delete(id);
				readAssistants.delete(id);
				continue;
			}
			if (assistant && transientBlocks.has(assistant.block)) readAssistants.delete(id);
			if (!tool && !readAssistants.has(id)) readArgs.delete(id);
		}
		this.#readToolCallArgs = new Map();
		this.#readToolCallAssistantComponents = new Map();
		const todo = this.#displaceableTodo?.tool;
		this.#displaceableTodo = undefined;
		const turnUsage = this.#turnUsage;
		this.#turnUsage = new TurnUsageTally();
		this.#streamBlocks = new Set();
		return {
			todo,
			turnUsage,
			backgroundCallIds: [...this.#backgroundCallIds],
			transientBlocks,
			readArgs,
			readAssistants,
		};
	}

	/**
	 * Re-adopt the anchors of a parked view shown again, as a replay of it would: a still-running
	 * turn keeps its start and `todo` snapshot, an idle one seals the snapshot as final.
	 */
	restoreParkedAnchors(anchors: ParkedAnchors): void {
		this.inheritTurnUsage(anchors.turnUsage);
		if (this.ctx.viewSession.isStreaming) {
			this.inheritDisplaceableTodo(anchors.todo);
			this.#readToolCallArgs = anchors.readArgs;
			this.#readToolCallAssistantComponents = anchors.readAssistants;
		} else {
			// An idle view hands no clock on to the next run, as an idle replay does.
			anchors.turnUsage.dropStaleStart(Number.POSITIVE_INFINITY);
			anchors.todo?.seal();
		}
		this.markBackgroundCalls(anchors.backgroundCallIds);
	}

	/** Whether a later update kept the `todo` snapshot of `toolCallId` as history (its rows were in scrollback). */
	keptTodoSnapshot(toolCallId: string): boolean {
		return this.#todoSnapshotsInHistory.has(toolCallId);
	}

	/**
	 * Install the open turn's tally after replay: its clock keeps a still-running turn's prompt→yield
	 * delta, and only persisted assistant messages have contributed to its totals.
	 */
	inheritTurnUsage(tally: TurnUsageTally): void {
		this.#turnUsage = tally;
	}

	/**
	 * Re-register parked background cards after a transcript rebuild so a
	 * background job's replayed and live progress frames keep routing to the
	 * preserved component. Focus attach clears {@link #backgroundCallIds}
	 * via {@link resetTranscriptAnchors} before the rebuild repopulates it.
	 * Ids whose component did not survive into `pendingTools` are skipped.
	 */
	markBackgroundCalls(toolCallIds: Iterable<string>): void {
		for (const toolCallId of toolCallIds) {
			if (this.ctx.pendingTools.has(toolCallId)) this.#backgroundCallIds.add(toolCallId);
		}
	}

	async #handleNotice(event: Extract<AgentSessionEvent, { type: "notice" }>): Promise<void> {
		const message = event.source ? `${event.source}: ${event.message}` : event.message;
		if (event.level === "error") {
			this.ctx.showError(message);
		} else if (event.level === "warning") {
			this.ctx.showWarning(message);
		} else {
			this.ctx.showStatus(message, noticeFeedback(event.source));
		}
	}

	/**
	 * Speak streamed assistant output as a side effect of the turn. The mode
	 * decides which deltas feed the vocalizer (the vocalizer re-checks enabled):
	 * assistant|all speak text; all also speaks thinking; yield speaks nothing
	 * live (the final message is spoken at turn end).
	 */
	#vocalizeDelta(event: Extract<AgentSessionEvent, { type: "message_update" }>): void {
		if (!cfgSpeechEnabled.get(settings)) return;
		const mode = cfgSpeechMode.get(settings);
		const delta = event.assistantMessageEvent;
		if (delta.type === "text_delta" && (mode === "assistant" || mode === "all")) {
			vocalizer.pushDelta(delta.delta);
		} else if (delta.type === "thinking_delta" && mode === "all") {
			vocalizer.pushDelta(delta.delta);
		}
	}

	/**
	 * End-of-turn vocalization: yield mode speaks the final assistant message in
	 * one shot here (the only mode that is post-hoc); every other mode just makes
	 * sure the live buffer's trailing partial gets flushed.
	 */
	#handleTurnEnd(event: Extract<AgentSessionEvent, { type: "turn_end" }>): void {
		this.#captionStep(event);
		if (!cfgSpeechEnabled.get(settings)) return;
		if (cfgSpeechMode.get(settings) !== "yield") {
			vocalizer.flush();
			return;
		}
		if (event.message.role !== "assistant") return;
		if (event.message.stopReason === "aborted") return; // interrupted: never speak the aborted partial
		const text = extractTextContent(event.message);
		if (text) vocalizer.speak(text);
	}

	/**
	 * Caption the step that just ended on its standalone usage row. Fire-and-forget: the caption shows
	 * whenever the reply arrives, and the reply is saved on the session as a `model_usage` entry attached to
	 * the step, which a rebuilt transcript reads its captions from.
	 */
	#captionStep(event: Extract<AgentSessionEvent, { type: "turn_end" }>): void {
		const message = event.message;
		if (message.role !== "assistant") return;
		const caption = this.#stepCaption;
		this.#stepCaption = undefined;
		if (caption?.timestamp !== message.timestamp) return;
		if (!cfgDisplayStepSummaries.get(settings)) return;
		// A step that called no tool is the run's answer, which the transcript already shows.
		if (event.toolResults.length === 0) return;
		if (message.stopReason === "aborted" || message.stopReason === "error") return;
		if (this.ctx.collabGuest) return;
		const owner = this.ctx.viewSession;
		if (!isLocalAgentSession(owner) || owner.isAborting) return;
		const digest = buildStepDigest(message, event.toolResults, owner.obfuscator);
		void (async () => {
			await owner.settleInFlightMessagePersistence();
			const journal = journalCompletion(owner.sessionManager, { purpose: STEP_SUMMARY_PURPOSE, role: "tiny" });
			const reply = await requestStepSummary(owner, digest, journal);
			if (reply) caption.summary.set(normalizeStepSummary(owner.obfuscator?.deobfuscate(reply) ?? reply));
		})()
			// A caption is best effort: a failure here must not become an unhandled rejection.
			.catch(error => {
				logger.debug("step-summary: caption dropped", {
					error: error instanceof Error ? error.message : String(error),
				});
			});
	}

	async #restartAssistantStream(message: AgentMessage): Promise<void> {
		this.#retractStreamedToolPreviews();
		await this.handleEvent({ type: "message_start", message });
	}

	#retractStreamedToolPreviews(): void {
		// A provider replay can abandon previews without ever executing them.
		// No result will settle those cards; leaving one pins all later history.
		for (const toolCallId of this.#streamedToolCallIdByIndex.values()) {
			if (this.#executionStartedCallIds.has(toolCallId) || this.#backgroundCallIds.has(toolCallId)) continue;
			this.#toolArgsReveal.finish(toolCallId);
			this.#pendingStreamPreviews.delete(toolCallId);
			const component = this.ctx.pendingTools.get(toolCallId);
			if (component) this.#retractToolCardEntry(toolCallId, component);
			const segment = this.#postToolAssistantComponents.get(toolCallId);
			if (segment) {
				segment.finalized.set(true);
				this.ctx.shell.transcript.remove(segment.block);
				this.#postToolAssistantComponents.delete(toolCallId);
			}
		}
		this.#resetReadGroup();
	}

	async #handleMessageUpdate(event: Extract<AgentSessionEvent, { type: "message_update" }>): Promise<void> {
		const generation = this.#dispatchGeneration;
		this.#ensureWorkingLoaderWhileStreaming();
		if (!this.#vocalizedMessageUpdates.delete(event)) {
			this.#vocalizeDelta(event);
		}
		if (event.assistantMessageEvent?.type === "start") {
			await this.#restartAssistantStream(event.message);
		}
		// A focus switch reset the view while the restart was in flight: this
		// update belongs to the previous session's stream.
		if (generation !== this.#dispatchGeneration) return;
		if (event.message.role === "assistant") await this.syncAssistantMessage(event.message);
	}

	/** Resync a cumulative snapshot without replay cleanup or speech side effects. */
	async syncAssistantMessage(message: AssistantMessage): Promise<void> {
		const generation = this.#dispatchGeneration;
		const streaming = this.ctx.streaming;
		if (streaming) {
			// Rendered replies read the effective visibility reactively; the reveal caches it.
			if (this.ctx.noteDisplayableThinkingContent(message)) this.#streamingReveal.resyncVisibility();
			this.ctx.streamingMessage = message;
			const timeline = splitAssistantMessageToolTimeline(this.ctx.streamingMessage);
			this.#streamingReveal.setTarget(timeline.beforeTools, timeline.hasToolCalls);

			const visibleBlockCount = this.ctx.streamingMessage.content.filter(
				content =>
					(content.type === "text" && canonicalizeMessage(content.text)) ||
					(content.type === "thinking" && canonicalizeMessage(content.thinking)),
			).length;
			if (visibleBlockCount > this.#lastVisibleBlockCount) {
				this.#resetReadGroup();
				this.#closeOpenWait();
				this.#lastVisibleBlockCount = visibleBlockCount;
			}

			// Content blocks stream sequentially: a toolCall block can only begin
			// after every preceding thinking/text block has closed, and the
			// reveal's setTarget above force-completes the visible text for
			// toolCall messages. Finalize the assistant block now instead of at
			// message_end so the transcript's commit-safe run can extend through
			// it into the streaming tool preview below — otherwise a long args
			// stream (a big write/edit/eval) sits below a still-live block and
			// can never reach native scrollback: the head of the preview is
			// neither committed nor on screen and the transcript reads as cut.
			if (
				this.ctx.streamingMessage.content.some(content => content.type === "toolCall") &&
				!streaming.finalized.peek()
			) {
				const linkTargets = await refreshAssistantMessageLinkTargets(this.ctx, [timeline.beforeTools]);
				// A focus switch reset the view during link resolution (it waits
				// behind this run): the streaming state below is gone or the next
				// session's, so none of this snapshot may be drawn into it.
				if (generation !== this.#dispatchGeneration || this.ctx.streaming !== streaming) return;
				streaming.linkTargets.set(assistantMessageLinkTargets(timeline.beforeTools, linkTargets));
				streaming.finalized.set(true);
			}
			// Re-key live cards when a provider rewrites a block's id across
			// deltas, so the changed id reuses the existing card instead of
			// spawning a duplicate (#6879).
			this.#reconcileStreamedToolCallIds(this.ctx.streamingMessage.content);
			for (let contentIndex = 0; contentIndex < this.ctx.streamingMessage.content.length; contentIndex++) {
				const content = this.ctx.streamingMessage.content[contentIndex]!;
				if (content.type !== "toolCall") continue;
				const tool = this.ctx.viewSession.getToolByName(content.name);
				const renderToolName = toolRenderName(content.name, tool);
				if (renderToolName === "read") {
					if (!readArgsHaveTarget(content.arguments)) {
						// Args still streaming — defer until path is parseable so we can route to the
						// read group (files and `help://` doc topics) vs a tool card (other internal URLs).
						// Creating either component now would lock the read into the wrong shape.
						continue;
					}
					if (readArgsCollapseIntoGroup(content.arguments)) {
						const existing = this.ctx.pendingTools.get(content.id);
						if (existing) {
							this.#trackReadToolCall(content.id, content.arguments);
							existing.updateArgs(content.arguments, content.id);
						} else if (!this.#toolTimelineComponents.has(content.id)) {
							// A completed read remains in the timeline after leaving pendingTools.
							this.#resolveDisplaceablePoll(renderToolName);
							this.#trackReadToolCall(content.id, content.arguments);
							const newGroup = !this.#lastReadGroup;
							const group = this.#getReadGroup();
							if (newGroup) this.#streamBlocks.add(group.block);
							group.updateArgs(content.arguments, content.id, this.ctx.streamingMessage.timestamp);
							this.ctx.pendingTools.set(content.id, group);
							this.#toolTimelineComponents.set(content.id, group);
							this.#settleHeldCompletionIfPresent(content.id, group);
						}
						continue;
					}
					// Other internal-URL reads fall through to a tool card below.
				}

				// Preserve the raw partial JSON only for renderers that need to surface fields before the JSON object closes.
				// Bash uses this to show inline env assignments during streaming instead of popping them in at completion.
				// While the JSON is still open, ToolArgsRevealController paces the
				// reveal (write/edit/bash previews grow smoothly when a slow provider
				// delivers large batches); once it closes, the final args render
				// as-is — mirroring how assistant text snaps at message_end.
				let renderArgs: Record<string, unknown>;
				const partialJson = getStreamingPartialJson(content);
				const rawInput = content.customWireName !== undefined;
				// `message_update` is cumulative — every update re-lists all blocks
				// of the streaming message — so creation must also be guarded by the
				// timeline map: `pendingTools` loses the id the moment a completion
				// settles the card, and for server-resolved (Cursor) tools that can
				// happen while the message is still streaming. Without the second
				// check the next cumulative update would recreate a card for a call
				// that already finished, permanently pending.
				const isNew = !this.ctx.pendingTools.has(content.id) && !this.#toolTimelineComponents.has(content.id);
				if (partialJson) {
					renderArgs = this.#toolArgsReveal.setTarget(content.id, partialJson, {
						rawInput,
						exposeRawPartialJson: exposesRawPartialJson(renderToolName, rawInput, tool),
						streamingStringKeys: streamingStringKeysForTool(renderToolName, rawInput),
					});
				} else {
					this.#toolArgsReveal.finish(content.id);
					renderArgs = content.arguments;
				}
				if (isNew) {
					const run = this.#resolveDisplaceablePoll(renderToolName);
					this.#resetReadGroup();
					const component = this.#presentToolCard(content.id, renderToolName, renderArgs, tool, run);
					this.#streamBlocks.add(component.block);
					this.#toolArgsReveal.bind(content.id, component);
					// A held completion settles only the new card; its user-facing
					// side effects already ran on first arrival.
					this.#settleHeldCompletionIfPresent(content.id, component);
				} else {
					const component = this.ctx.pendingTools.get(content.id);
					if (component) {
						component.updateArgs(renderArgs, content.id);
						this.#toolArgsReveal.bind(content.id, component);
					}
				}
			}
			for (const [toolCallId, segment] of timeline.afterToolCalls) {
				if (this.#postToolAssistantComponents.get(toolCallId)?.finalized.peek()) continue;
				const closed = toolCallId !== timeline.lastToolCallId;
				const linkTargets = closed ? await refreshAssistantMessageLinkTargets(this.ctx, [segment]) : undefined;
				if (generation !== this.#dispatchGeneration || !this.ctx.streamingMessage) return;
				const component = this.#upsertPostToolAssistantSegment(
					toolCallId,
					segment,
					timeline.contentOffsets.get(toolCallId),
					linkTargets ? assistantMessageLinkTargets(segment, linkTargets) : undefined,
					closed ? undefined : { transient: true },
				);
				if (closed) component?.finalized.set(true);
			}

			// Update working message with the LAST intent-bearing streamed tool
			// call or thinking title. Scanning in reverse skips the redundant
			// intermediate setWorkingMessage calls a forward pass would make
			// (only the last one survives the flush anyway).
			const blocks = this.ctx.streamingMessage.content;
			for (let index = blocks.length - 1; index >= 0; index--) {
				const block = blocks[index];
				if (block?.type === "thinking" && block.titles) {
					const title = latestThinkingTitle(block.thinking);
					if (!title) continue;
					this.#setWorkingToolIntent(undefined, title);
					break;
				}
				if (block?.type !== "toolCall" || this.#hasToolCompletion(block.id)) continue;
				const args = block.arguments;
				if (!args || typeof args !== "object") continue;
				const tool = this.ctx.viewSession.getToolByName(block.name);
				let intent: string | undefined;
				if (INTENT_FIELD in args) {
					intent = workingIntentLabel(args[INTENT_FIELD]);
				} else {
					if (typeof tool?.intent !== "function") continue;
					try {
						intent = normalizeIntent(tool.intent(args as never));
					} catch {
						// intent function must never break the UI
					}
				}
				if (!intent) continue;
				this.#setWorkingToolIntent(block.id, intent);
				break;
			}
		}
	}

	async #handleMessageEnd(event: Extract<AgentSessionEvent, { type: "message_end" }>): Promise<void> {
		if (event.message.role === "toolResult") this.#uncommittedToolResults.delete(event.message.toolCallId);
		// The persistence slot exists before message_end notification, unlike
		// tool_execution_end. Resolve HUD identity only after canonical append.
		if (event.message.role === "toolResult" && event.message.toolName === "todo" && !event.message.isError) {
			const details = event.message.details as { op?: string; phases?: TodoPhase[] } | undefined;
			if (details?.op !== "view" && details?.phases) {
				const owner = this.ctx.viewSession;
				const sessionId = owner.sessionManager.getSessionId();
				const sessionFile = owner.sessionManager.getSessionFile();
				await owner.settleInFlightMessagePersistence();
				if (
					this.ctx.viewSession === owner &&
					owner.sessionManager.getSessionId() === sessionId &&
					owner.sessionManager.getSessionFile() === sessionFile
				) {
					this.ctx.setTodos(owner.getTodoPhases());
				}
			}
		}
		if (event.message.role === "user") {
			// Live steering stays listed until the agent appends it, which follows
			// message_start: drop its Steering chip now.
			this.ctx.updatePendingMessagesDisplay();
			return;
		}
		if (event.message.role === "assistant") this.#releaseIntentAfterReply(event.message);
		const unlockedThinkingVisibility =
			event.message.role === "assistant" && this.ctx.noteDisplayableThinkingContent(event.message);
		if (unlockedThinkingVisibility && this.ctx.streaming) this.#streamingReveal.resyncVisibility();
		if (event.message.role === "assistant" && cfgSpeechEnabled.get(settings)) {
			if (event.message.stopReason === "aborted") {
				// Esc / Ctrl+C / interrupt: stop speaking now and drop the trailing partial.
				vocalizer.clear();
			} else {
				const mode = cfgSpeechMode.get(settings);
				// Speak the last partial sentence of a completed message; yield mode
				// instead speaks the whole final message at turn end.
				if (mode === "assistant" || mode === "all") vocalizer.flush();
			}
		}
		const streaming = this.ctx.streaming;
		if (streaming && event.message.role === "assistant") {
			const generation = this.#dispatchGeneration;
			this.ctx.streamingMessage = event.message;
			this.#streamingReveal.stop();
			this.#toolArgsReveal.flushAll();
			let errorMessage: string | undefined;
			const aborted = this.ctx.streamingMessage.stopReason === "aborted";
			const silentlyAborted = aborted && isSilentAbort(this.ctx.streamingMessage);
			if (aborted && !silentlyAborted) {
				// Resolve the operator-facing label: a user-interrupt (Esc) abort
				// carries USER_INTERRUPT_LABEL on errorMessage (threaded through the
				// AbortController), which is preserved verbatim; any other abort with
				// no threaded reason falls back to the retry-aware generic label.
				// AgentSession.#handleAgentEvent already stamped the SilentAbort flag
				// for expected internal transitions (plan-compact, TTSR rule
				// interruption) before this controller ran, so reaching this branch
				// implies the abort was NOT a silent internal transition.
				errorMessage = resolveAbortLabel(this.ctx.streamingMessage, this.ctx.viewSession.retryAttempt);
				this.ctx.streamingMessage.errorMessage = errorMessage;
			}
			const displayMessage: AssistantMessage = silentlyAborted
				? {
						// Silence the streaming render by downgrading stopReason to "stop" for
						// display only — does NOT mutate the persisted message's stopReason
						// (the structural SilentAbort flag drives replay-side suppression).
						...this.ctx.streamingMessage,
						stopReason: "stop",
					}
				: this.ctx.streamingMessage;
			const displayTimeline = splitAssistantMessageToolTimeline(displayMessage);
			const linkTargets = await refreshAssistantMessageLinkTargets(this.ctx, [displayMessage]);
			if (generation !== this.#dispatchGeneration || this.ctx.streaming !== streaming) return;
			if (!streaming.finalized.peek()) {
				streaming.linkTargets.set(assistantMessageLinkTargets(displayTimeline.beforeTools, linkTargets));
			}
			// The final snapshot can carry a per-index id change no delta ever
			// showed — agent-loop mints and re-keys tool-call ids at `done`, after
			// the last `message_update` — so replay the same reconciliation
			// `#handleMessageUpdate` runs per delta. Without it the pre-mint card
			// is never re-keyed: tool_execution_start mounts a second card under
			// the minted id and the streamed one ghosts until sealed.
			this.#reconcileStreamedToolCallIds(this.ctx.streamingMessage.content);
			batch(() => {
				streaming.transient.set(false);
				streaming.message.set(displayTimeline.beforeTools);
			});

			if (this.ctx.streamingMessage.stopReason !== "aborted" && this.ctx.streamingMessage.stopReason !== "error") {
				for (const [toolCallId, component] of this.ctx.pendingTools.entries()) {
					component.setArgsComplete(toolCallId);
				}
			} else {
				// The turn ended without running these calls. What happens next
				// decides whether their cards should vanish or stay:
				//   • TTSR rewind — known NOW via `isTtsrAbortPending` — re-runs the
				//     turn and re-streams fresh cards, so retract the uncommitted
				//     never-run cards here and swallow the synthetic completions
				//     agent-loop emits for them, else the call renders twice (#6879).
				//   • A plain terminal error/abort, or an auto-retry (whose
				//     supersession is only known later at `auto_retry_start`), must
				//     NOT be retracted here: agent-loop emits a synthetic
				//     `tool_execution_end` right after this that settles each card
				//     into a visible aborted/error result. Leave them so the terminal
				//     failure stays visible; `#handleAutoRetryStart` removes them only
				//     if a retry actually supersedes them (Codex review on #6881).
				const supersededByRewind =
					this.ctx.streamingMessage.stopReason === "aborted" && this.ctx.viewSession.isTtsrAbortPending;
				if (supersededByRewind) {
					streaming.rewound.set(true);
					for (const [toolCallId, tool] of Array.from(this.ctx.pendingTools.entries())) {
						if (this.#backgroundCallIds.has(toolCallId)) continue;
						if (!this.ctx.shell.transcript.retired(tool.block)) {
							this.#retractToolCardEntry(toolCallId, tool);
							this.#retractedToolCallIds.add(toolCallId);
						} else {
							tool.seal();
						}
					}
				}
				// These calls will never run this attempt, so the tracked waiting
				// poll cannot be displaced anymore — freeze it in place.
				this.#resolveDisplaceablePoll();
			}
			// Surface a prompt-cache invalidation: if the previous turn cached a
			// meaningful prefix and this request read none of it back, flag the turn.
			const usage = event.message.usage;
			if (usage.cacheRead + usage.cacheWrite + usage.input > 0) {
				if (cfgDisplayCacheMissMarker.get(settings)) {
					const invalidation = detectCacheInvalidation(this.ctx.lastAssistantUsage, usage);
					if (invalidation) streaming.cacheInvalidation.set(invalidation);
				}
				this.ctx.lastAssistantUsage = usage;
			}
			streaming.servedModelMismatch.set(this.ctx.servedModelTracker.check(event.message));
			streaming.finalized.set(true);
			let lastPostToolAssistantComponent: AssistantView | undefined;
			for (const [toolCallId, segment] of displayTimeline.afterToolCalls) {
				const component = this.#upsertPostToolAssistantSegment(
					toolCallId,
					segment,
					displayTimeline.contentOffsets.get(toolCallId),
					assistantMessageLinkTargets(segment, linkTargets),
				);
				component?.finalized.set(true);
				if (component) lastPostToolAssistantComponent = component;
			}
			const lastAssistant = lastPostToolAssistantComponent ?? streaming;
			this.#lastAssistantComponent = lastAssistant;
			const turnUsage = this.#turnUsage.add(event.message);
			if (turnUsage) lastAssistant.turnUsage.set(turnUsage);
			const request = assistantUsageIsBilled(event.message.usage)
				? requestUsage(event.message, this.#turnUsage.startedAt, usageItems(settings))
				: undefined;
			// Selected items with nothing to show (no cache reads, no ttft) draw no empty row.
			if (request && usageMetrics(request).length > 0) {
				const readCallIds = groupedReadUsageCallIds(event.message);
				const usageAttached =
					readCallIds !== undefined && (this.#lastReadGroup?.group?.attachUsage(readCallIds, request) ?? false);
				if (!usageAttached) {
					this.#resetReadGroup();
					// A usage row below a waiting poll closes its displacement window: the poll stays as history.
					this.#resolveDisplaceablePoll();
					const summary = signal<string | undefined>(undefined);
					presentUsageRow(this.ctx, { ...request, summary });
					this.#stepCaption = { timestamp: event.message.timestamp, summary };
				}
			}
			if (displayMessage === event.message) this.ctx.transcriptBlocks.set(event.message, streaming.block);
			this.ctx.streaming = undefined;
			this.ctx.streamingMessage = undefined;
			this.#streamBlocks.clear();
			this.#executionDuringReply = false;
			// Pin a turn-ending provider error above the editor so it survives
			// transcript scroll and suppress its duplicate inline row. Empty-output
			// errors are known intermediate attempts: hide them entirely while
			// session recovery continues, but retain the component so a terminal
			// retry-cap event can promote its final error into the one banner.
			if (event.message.stopReason === "error" && event.message.errorMessage && !isSilentAbort(event.message)) {
				const recoverableEmptyOutput =
					!event.message.errorMessage.startsWith("Retry budget exhausted") &&
					AIError.is(AIError.classifyMessage(event.message), AIError.Flag.EmptyResponse);
				lastAssistant.errorPinned.set(true);
				this.#pinnedErrorComponent = lastAssistant;
				this.#pinnedError = { message: event.message, text: event.message.errorMessage };
				this.#restorePinnedErrorInline = !recoverableEmptyOutput;
				if (!recoverableEmptyOutput) {
					const usageLimit = AIError.is(AIError.classifyMessage(event.message), AIError.Flag.UsageLimit);
					const model = this.ctx.viewSession.model;
					this.#pinError(
						usageLimit
							? usageLimitLabel(
									event.message.errorMessage,
									event.message.provider,
									model?.provider === event.message.provider ? model.baseUrl : undefined,
								)
							: event.message.errorMessage,
						event.message,
					);
				}
			}
			this.ctx.statusLine.refresh();
		}
	}

	async #handleToolExecutionStart(event: Extract<AgentSessionEvent, { type: "tool_execution_start" }>): Promise<void> {
		if (this.#retractedToolCallIds.has(event.toolCallId)) return;
		if (this.#backgroundCallIds.delete(event.toolCallId)) {
			const prior = this.ctx.pendingTools.get(event.toolCallId);
			if (prior?.backgroundJobIds?.length) this.#displacedJobIds.set(event.toolCallId, prior.backgroundJobIds);
			prior?.seal();
			this.#releasePendingTool(event.toolCallId, prior);
			this.#toolTimelineComponents.delete(event.toolCallId);
		}
		if (this.ctx.streaming || this.#pendingReply) {
			const prior =
				this.ctx.pendingTools.get(event.toolCallId) ?? this.#toolTimelineComponents.get(event.toolCallId);
			if (!prior || this.#streamBlocks.has(prior.block)) this.#executionDuringReply = true;
		}
		this.#ensureWorkingLoaderWhileStreaming();
		const tool = this.ctx.viewSession.getToolByName(event.toolName);
		const renderToolName = toolRenderName(event.toolName, tool);
		if (!this.ctx.session.isAborting && !this.#hasToolCompletion(event.toolCallId)) {
			const intent =
				workingIntentLabel(event.intent ?? (isRecord(event.args) ? event.args[INTENT_FIELD] : undefined)) ??
				(this.#workingIntentCallId === event.toolCallId ? this.#workingIntent : undefined);
			if (intent !== undefined) {
				const running = this.#runningToolIntents.get(event.toolCallId);
				if (running) running.label = intent;
				else this.#runningToolIntents.set(event.toolCallId, { label: intent, order: this.#nextToolIntentOrder++ });
				this.#setWorkingToolIntent(event.toolCallId, intent);
			}
		}
		const run = this.#resolveDisplaceablePoll(renderToolName);
		if (!this.ctx.pendingTools.has(event.toolCallId) && !this.#toolTimelineComponents.has(event.toolCallId)) {
			const stale = this.#priorTurnToolComponents.get(event.toolCallId);
			if (stale) {
				this.#priorTurnToolComponents.delete(event.toolCallId);
				// Never evict a shared read-group card: it may still carry sibling reads.
				if (stale.call && this.ctx.shell.transcript.blocks().includes(stale.block)) {
					this.ctx.shell.transcript.remove(stale.block);
				}
			}
			if (renderToolName === "read" && readArgsCollapseIntoGroup(event.args)) {
				this.#trackReadToolCall(event.toolCallId, event.args);
				const group = this.#getReadGroup();
				group.updateArgs(event.args, event.toolCallId, this.ctx.streamingMessage?.timestamp);
				this.ctx.pendingTools.set(event.toolCallId, group);
				this.#toolTimelineComponents.set(event.toolCallId, group);
				this.#settleHeldCompletionIfPresent(event.toolCallId, group);
				this.#startToolApprovalPreview(event.toolCallId);
				return;
			}

			this.#resetReadGroup();
			const component = this.#presentToolCard(
				event.toolCallId,
				renderToolName,
				renderArgsWithIntent(event.args, event.intent),
				tool,
				run,
			);
			component.setArgsComplete(event.toolCallId);
			component.setExecutionStarted(event.toolCallId);
			this.#executionStartedCallIds.add(event.toolCallId);
			this.#settleHeldCompletionIfPresent(event.toolCallId, component);
		} else {
			// The tool is about to run, so its arguments are final and validated.
			// A pending component created while args streamed (message_update) may
			// still show a mid-reveal prefix — or, when the closing full-args
			// `message_update` never lands (smooth-streaming off leaving the
			// throttled `arguments` stale, an owned-dialect projector, or a
			// superseded/aborted turn that still executes the call), a stale body
			// the result render then freezes at its `…` placeholder. Reconcile the
			// authoritative args here and drop any live reveal so a late tick can't
			// re-truncate them: tool_execution_start is the one event every
			// execution path emits with the full args immediately before the result.
			// Also reuses a card already settled in `#toolTimelineComponents` (when
			// `restoreAssistant` consumed a buffered result ahead of a queued start).
			// That card stays out of `pendingTools`: call ids are unique within a
			// run and the timeline is cleared at agent_start/agent_end, so a
			// timeline-only hit cannot be a fresh execution — its queued
			// update/end duplicate the settled result and are dropped as such.
			this.#toolArgsReveal.finish(event.toolCallId);
			if (renderToolName === "read" && readArgsCollapseIntoGroup(event.args)) {
				this.#trackReadToolCall(event.toolCallId, event.args);
			}
			const component =
				this.ctx.pendingTools.get(event.toolCallId) ?? this.#toolTimelineComponents.get(event.toolCallId);
			if (component) {
				component.updateArgs(renderArgsWithIntent(event.args, event.intent), event.toolCallId);
				component.setArgsComplete(event.toolCallId);
				component.setExecutionStarted(event.toolCallId);
				this.#executionStartedCallIds.add(event.toolCallId);
			}
		}
		this.#startToolApprovalPreview(event.toolCallId);
	}

	async #handleToolExecutionUpdate(
		event: Extract<AgentSessionEvent, { type: "tool_execution_update" }>,
	): Promise<void> {
		const displaced = this.#displacedJobIds.get(event.toolCallId);
		if (displaced && sharesBackgroundJob(displaced, event.partialResult.details)) return;
		const component = this.ctx.pendingTools.get(event.toolCallId);
		if (!matchesJobFrame(component?.backgroundJobIds, event.partialResult.details)) return;
		this.#ensureWorkingLoaderWhileStreaming();
		if (isSettledJobFrame(event.partialResult.details)) {
			// The files a backgrounded call's job changed ride on its settled frame, not the call's result. Its
			// frames outlive `/new` and session switches: draw them only for a call this conversation made.
			const made = this.ctx.viewSession.messages.some(
				message =>
					message.role === "assistant" &&
					message.content.some(part => part.type === "toolCall" && part.id === event.toolCallId),
			);
			if (made) this.ctx.presentFileChanges(event.toolCallId, event.toolName, event.partialResult.details);
		}
		if (component) {
			const parked = this.#backgroundCallIds.has(event.toolCallId);
			const viewportOnly = parked && followsViewportOnly(event.toolName, this.ctx.shell.native());
			if (viewportOnly && this.ctx.shell.transcript.contentInHistory(component.block)) {
				// Its content is in scrollback: later frames would rewrite rows history already holds.
				component.seal();
				this.#releasePendingTool(event.toolCallId, component);
				this.#backgroundCallIds.delete(event.toolCallId);
				return;
			}
			const isFinalAsyncState = isSettledJobFrame(event.partialResult.details);
			// A final async snapshot is terminal only for a parked background
			// block (the call already returned and was kept alive for its jobs).
			// While the call is still executing — a mixed blocking+async task
			// call whose jobs settle before its blocking subset — treat it as a
			// partial frame: `tool_execution_end` still owns the terminal result.
			const isParkedFinal = isFinalAsyncState && parked;
			if (isParkedFinal) {
				settleWithJobFrame(component, event.partialResult, event.toolCallId);
				this.#releasePendingTool(event.toolCallId, component);
				this.#backgroundCallIds.delete(event.toolCallId);
			} else {
				const early = this.#framesBeforeReturn.get(event.toolCallId);
				if (early) trackEarlyJobFrame(early, event);
				else if (
					isFinalAsyncState ||
					(!parked && event.toolName === "task" && asyncJobState(event.partialResult.details) === "running")
				)
					this.#framesBeforeReturn.set(event.toolCallId, [event]);
				const isError = asyncJobState(event.partialResult.details) === "failed";
				component.updateResult({ ...event.partialResult, isError }, !viewportOnly, event.toolCallId);
			}
		}
	}

	#settleHeldCompletionIfPresent(toolCallId: string, component: PendingTool): void {
		const event = this.#orphanedToolCompletions.get(toolCallId);
		if (!event) return;
		this.#orphanedToolCompletions.delete(toolCallId);
		this.#settleHeldCompletion(component, event);
	}

	/**
	 * Attach a held completion to the component that was created for it after
	 * the fact (see {@link #orphanedToolCompletions}) and settle the card.
	 *
	 * Deliberately NOT a re-entry into `#handleToolExecutionEnd`: every
	 * user-facing side effect of that handler — the todo panel refresh, the
	 * failure warning, plan approval, the terminal-title transition — already
	 * ran when the completion first arrived. Replaying the whole handler would
	 * show the same warning twice and re-push an identical `setTodos`. Only the
	 * component half was missed, because the component did not exist yet.
	 */
	#settleHeldCompletion(
		component: PendingTool,
		event: Extract<AgentSessionEvent, { type: "tool_execution_end" }>,
	): void {
		const read = event.toolName === "read" || this.#readToolCallArgs.has(event.toolCallId);
		if (read) this.#inlineReadToolImages(event.toolCallId, event.result);
		this.#applyToolCompletion(component, event);
		this.#forgetToolIntent(event.toolCallId);
		if (read) this.clearReadToolCall(event.toolCallId);
		// Mirrors the displacement bookkeeping in `#handleToolExecutionEnd`:
		// an open wait is tracked until the next block settles it, and a
		// successful snapshot supersedes the previous live panel.
		const displaceable = displaceableBy(component);
		if (displaceable === "wait" && event.toolName === "wait") {
			this.#adoptOpenWait(component);
		} else if (displaceable === "todo" && event.toolName === "todo") {
			this.#adoptTodoSnapshot(component, event.toolCallId);
		}
	}

	/**
	 * A replay may have deferred a grouped read (no post-tool segment) until its result, and its
	 * execution start may have happened off-screen. Only inherited arguments prove this read still
	 * needs a group: a settled timeline card already owns its result.
	 */
	#completeRead(event: Extract<AgentSessionEvent, { type: "tool_execution_end" }>): void {
		const id = event.toolCallId;
		const component = this.ctx.pendingTools.get(id);
		const inlined = this.#inlineReadToolImages(id, event.result);
		if (component) {
			component.updateResult({ ...event.result, isError: event.isError }, false, id);
			this.#releasePendingTool(id, component);
		} else if (!this.#toolTimelineComponents.has(id)) {
			const args = this.#readToolCallArgs.get(id);
			if (args) {
				const content: ToolResultMessage["content"] = event.result.content;
				if (!inlined || content.some(part => part.type === "text")) {
					const group = this.#getReadGroup();
					group.updateArgs(args, id, this.#readToolCallAssistantComponents.get(id)?.message.peek()?.timestamp);
					group.updateResult({ ...event.result, isError: event.isError }, false, id);
					this.#toolTimelineComponents.set(id, group);
				}
			} else if (!inlined) {
				// Completion outran every streamed card. Settle the card when it arrives (#6879).
				this.#orphanedToolCompletions.set(id, event);
				return;
			}
		}
		this.clearReadToolCall(id);
	}

	/**
	 * A successful `todo` snapshot (completed as `toolCallId`) replaces the previous one. Rows of
	 * it already in scrollback stay as history: removing them would rewrite all of it.
	 */
	#adoptTodoSnapshot(tool: PendingTool, toolCallId: string): void {
		const previous = this.#displaceableTodo;
		if (previous && previous.tool !== tool && displaceableBy(previous.tool) !== undefined) {
			previous.tool.seal();
			const transcript = this.ctx.shell.transcript;
			if (!transcript.retired(previous.tool.block)) transcript.remove(previous.tool.block);
			else this.#todoSnapshotsInHistory.add(previous.id);
		}
		this.#displaceableTodo = { tool, id: toolCallId };
	}

	#applyToolCompletion(
		component: PendingTool,
		event: Extract<AgentSessionEvent, { type: "tool_execution_end" }>,
	): void {
		const early = this.#framesBeforeReturn.get(event.toolCallId);
		this.#framesBeforeReturn.delete(event.toolCallId);
		const native = this.ctx.shell.native();
		const ids = backgroundJobIds(event.result.details);
		const latest = early?.findLast(
			frame => frame.toolName === event.toolName && matchesJobFrame(ids, frame.partialResult.details),
		);
		// During focus replay the queued updates can already be in the session snapshot.
		const cached =
			event.toolName === "task" && !latest
				? this.ctx.viewSession.activeToolExecutionUpdates?.().find(update => update.toolCallId === event.toolCallId)
				: undefined;
		const wake = newerTaskFrame(event.toolName, event.result.details, latest ?? cached)?.partialResult;
		const parks = parksAsBackground(event.toolName, event.result.details, native);
		const settled = wake ?? latest?.partialResult;
		if ((parks || wake) && settled && isSettledJobFrame(settled.details)) {
			// The job finished before the call returned: its settled frame, not the
			// `running` start result, is the card's final state.
			settleWithJobFrame(component, settled, event.toolCallId);
			this.#releasePendingTool(event.toolCallId, component);
			this.#backgroundCallIds.delete(event.toolCallId);
			return;
		}
		// A viewport-only card draws its frames as static results, so its rows can retire as shown.
		const partial = (parks || !!wake) && !followsViewportOnly(event.toolName, native);
		component.updateResult(
			{ ...(wake ?? event.result), isError: wake ? false : event.isError },
			partial,
			event.toolCallId,
		);
		if (parks || wake) {
			component.backgroundJobIds = ids;
			component.parkAsBackground();
			// The call returned: its card is final for the transcript (a native terminal still
			// repaints it with the job's frames; a plain one retires it as it stands).
			this.ctx.shell.transcript.settle(component.block);
			this.#backgroundCallIds.add(event.toolCallId);
		} else {
			this.#releasePendingTool(event.toolCallId, component);
			this.#backgroundCallIds.delete(event.toolCallId);
		}
	}

	async #handleToolExecutionEnd(event: Extract<AgentSessionEvent, { type: "tool_execution_end" }>): Promise<void> {
		this.#displacedJobIds.delete(event.toolCallId);
		// `createAbortedToolResult` emits start/end after an error/aborted
		// assistant message. The matching card was deliberately retracted at
		// message_end; consume the completion instead of recreating/updating UI.
		if (this.#retractedToolCallIds.delete(event.toolCallId)) return;
		this.#uncommittedToolResults.add(event.toolCallId);
		this.#executionStartedCallIds.delete(event.toolCallId);
		this.ctx.presentFileChanges(event.toolCallId, event.toolName, event.result.details);
		// A synthetic aborted/error completion (agent-loop's placeholder for a
		// never-run call on a terminal error/abort) settles the card in place so a
		// terminal failure stays visible. Remember it so `#handleAutoRetryStart`
		// can remove it if an auto-retry then supersedes the turn (Codex review on
		// #6881). Capture the live component now — the settle path below drops it
		// from `pendingTools` but leaves it in the transcript.
		const syntheticFailureDetails = event.result.details as { __synthetic?: boolean; source?: string } | undefined;
		const syntheticFailureCard =
			syntheticFailureDetails?.__synthetic === true &&
			(syntheticFailureDetails.source === "assistant_stop_error" ||
				syntheticFailureDetails.source === "assistant_stop_aborted")
				? this.ctx.pendingTools.get(event.toolCallId)
				: undefined;
		// A transient overlay (auto-compaction / auto-retry / handoff) that ran
		// between this tool's start and end could have detached the working
		// loader. `tool_execution_update` already reconciles this so the spinner
		// reappears mid-tool; mirror it here so subagent (`task`) completions —
		// which only fire `tool_execution_end`, never `_update` — do not leave
		// the UI looking idle while the session keeps streaming (#3857).
		this.#ensureWorkingLoaderWhileStreaming();
		this.#forgetToolIntent(event.toolCallId);
		if (event.toolName === "read" || this.#readToolCallArgs.has(event.toolCallId)) {
			this.#completeRead(event);
		} else {
			const component = this.ctx.pendingTools.get(event.toolCallId);
			if (component) {
				this.#applyToolCompletion(component, event);
				const displaceable = displaceableBy(component);
				if (displaceable === "wait" && event.toolName === "wait") {
					this.#adoptOpenWait(component);
				} else if (displaceable === "todo" && event.toolName === "todo") {
					// Successful todo update supersedes the prior live snapshot. A failed
					// follow-up never reaches this branch (errored results are not
					// displaceable), so the last-good panel stays on screen.
					this.#adoptTodoSnapshot(component, event.toolCallId);
				}
			} else if (!this.#toolTimelineComponents.has(event.toolCallId)) {
				// No component yet: the async streamed-block handler lost the race
				// to this completion. Hold the result instead of dropping it. Any
				// tool can finish inside that scheduling window; user-facing side
				// effects below still run now, and `#settleHeldCompletion` later
				// updates only the card.
				this.#orphanedToolCompletions.set(event.toolCallId, event);
			}
		}
		if (syntheticFailureCard) this.#syntheticFailureCards.set(event.toolCallId, syntheticFailureCard);
		this.applyToolEndEffects(event);
	}

	/** A completion hidden by a focus cut still carries todo and plan changes. */
	applyToolEndEffects(event: Extract<AgentSessionEvent, { type: "tool_execution_end" }>): void {
		if (event.toolName === "todo" && !event.isError) {
			const details = event.result.details as { op?: string; phases?: TodoPhase[] } | undefined;
			if (details?.op !== "view" && details?.phases) this.ctx.setTodos(details.phases);
		}
		if (event.toolName === "eval" && hasNestedTodo(event.result.details)) {
			this.ctx.setTodos(this.ctx.viewSession.getTodoPhases());
		}
		if (event.toolName === "todo" && event.isError) {
			const textContent = event.result.content.find(
				(content: { type: string; text?: string }) => content.type === "text",
			)?.text;
			// This text can be a provider error copied verbatim off the wire (the
			// Cursor todo bridge forwards the server's string), so it may carry
			// ANSI escapes, other C0/C1 controls, tabs, newlines, or a line far
			// wider than the terminal. `showWarning` renders through a plain `Text`,
			// which strips none of that — an escape reaches the terminal
			// and can repaint outside the row. `sanitizeText` drops the control
			// sequences (and returns the same reference when there are none),
			// then `previewLine` collapses the remaining whitespace and bounds
			// the width. Sanitizing first matters: truncating before stripping
			// can cut an escape mid-sequence and leave a dangling introducer.
			//
			// This is the render boundary, not the persisted result: the stored
			// error stays full-fidelity for the transcript and for replays.
			const detail = textContent ? previewLine(sanitizeText(textContent), TRUNCATE_LENGTHS.LINE) : "";
			this.ctx.showWarning(
				`Todo update failed${detail ? `: ${detail}` : ". Progress may be stale until todo succeeds."}`,
				{ hideWithToolActivity: true },
			);
		}
		// A submitted plan carries the approval payload as the `propose` details:
		// on a direct `propose` result, or on its execute record in a `bash` run.
		// A failed direct `propose` submitted nothing; a `bash` run is judged by
		// each record's own exit status, not the outer shell status.
		const details =
			event.isError && event.toolName === PROPOSE_COMMAND_NAME
				? undefined
				: planApprovalDetails(proposeDispatchDetails(event.toolName, event.result));
		if (details) {
			// Dispatch the approval WITHOUT blocking the serialized event
			// dispatch chain. `handlePlanApproval` -> `#approvePlan` awaits
			// `session.prompt` for the ENTIRE approved-execution turn; awaiting
			// it here (this handler runs inside `#runSerialized`) would hold the
			// single dispatch link for the whole run, so the run's own
			// agent_start / message_start / tool / coalesced message_update
			// events queue behind it on `#dispatchTail` and the chat stays blank
			// until execution finishes (issue #7684, follow-up to #5688 which
			// only closed the overlay). Detaching frees the link the moment this
			// handler returns; the approval overlay and the turn's live events
			// then render. The approval flow surfaces its own failures via
			// `showError`, so only an unexpected rejection is logged here.
			void this.ctx.handlePlanApproval(details).catch(err => {
				logger.warn("Plan approval dispatch failed", {
					error: err instanceof Error ? err.message : String(err),
				});
			});
		}
	}
	/**
	 * A model loop stopped and the run goes on. Nothing is torn down and the
	 * program status stays `working`: the session's own continuation follows
	 * (`yielded: false`), or queued input, a peer message, a background job or a
	 * child agent resumes it (`yielded: true`), or the run's `agent_end` closes it.
	 */
	async #handleAgentPause(event: Extract<AgentSessionEvent, { type: "agent_pause" }>): Promise<void> {
		this.#dropStalePendingReply();
		if (event.yielded) this.showAsyncWait();
		// The plan-mode reconciler queues a model switch to apply once the current
		// stream ends; the continuation must not run on the old model.
		await this.ctx.flushPendingModelSwitch();
		// Nothing streams now, so a command issued from here mounts immediately;
		// earlier queued panels would otherwise render out of order much later.
		this.ctx.flushPendingCommandOutput();
	}

	async #handleAgentEnd(event: Extract<AgentSessionEvent, { type: "agent_end" }>): Promise<void> {
		this.#dropStalePendingReply();
		const viewIsMain = this.ctx.viewSession === this.ctx.session;
		// Only main's run waits on outside work; a focused worker's end must not consume that stop.
		const stoppedWaiting = viewIsMain && this.#stoppedWaiting;
		if (viewIsMain) this.#stoppedWaiting = false;
		else {
			this.#viewRunning = false;
			if (this.ctx.session.isRunActive) {
				// A focused worker's run ended while main's run goes on: tear down
				// what the viewed worker owns while preserving main's OSC 9;4/7501 `working` status.
				await this.#finishAgentEnd(event, { focusedWorkerEnd: true });
				return;
			}
			// Main is idle: the worker's run was the program's work, and its end settles the status.
			// The latest finished work wins: a main status held while this run showed is dropped.
			this.#heldMainStatus = undefined;
			setRunStatus(this.#settledRunStatus(event, this.#retryPending));
		}
		if (stoppedWaiting) {
			await this.#finishAgentEnd(event, { interrupted: true });
			const running = this.ctx.session.getAsyncJobSnapshot()?.running.length ?? 0;
			if (running > 0) {
				this.ctx.showStatus(
					`Stopped waiting · ${running} background ${running === 1 ? "job" : "jobs"} still running (/jobs)`,
				);
			}
		} else {
			await this.#finishAgentEnd(event);
		}
		reportProgramResume();
		// This run may be extension-started while the main input loop remains
		// asleep. Do not await session-idle from its own event.
		if (this.ctx.shutdownRequested) this.ctx.requestShutdown();
	}

	/**
	 * When the main session's run is paused waiting only on outside sources, the
	 * working row says so and names the jobs and child agents, instead of
	 * repeating the last tool call's intent. The label is live, so a job
	 * cancelled without a wake (`/jobs kill`) leaves the row at once. Shown
	 * when the run yields into the wait (its `agent_pause`, a focus return), and
	 * again by {@link restoreWaitLabel}; the next loop or the run's `agent_end`
	 * takes it over.
	 */
	showAsyncWait(): void {
		const session = this.ctx.session;
		if (this.ctx.viewSession !== session || !this.isAwaitingAsyncWork()) return;
		this.#waitPhase = "async";
		this.ctx.ensureWorkingRow();
		this.ctx.setWorkingMessage(() => formatAsyncWaitLabel(session.wakeSources));
	}

	/**
	 * Put the wait row back after another row (an error, a maintenance step, the
	 * prompt's own settle) came down while the run still waits on outside work or
	 * its advisors. A gap the run did not yield in (a continuation between its
	 * loops) gets no wait label.
	 */
	restoreWaitLabel(): void {
		if (this.#waitPhase === "async") this.showAsyncWait();
		else if (this.#waitPhase === "advisor") this.#showAdvisorWaitLabel();
	}

	#showAdvisorWaitLabel(): void {
		this.ctx.ensureWorkingRow();
		this.ctx.setWorkingMessage(this.#advisorWaitLabel);
	}

	/** The loop is parked until its advisors catch up: the row names that wait, not the last work. */
	#handleAdvisorCatchupStart(event: Extract<AgentSessionEvent, { type: "advisor_catchup_start" }>): void {
		this.#showAdvisorWait(event.advisors);
	}

	#showAdvisorWait(advisors: readonly string[]): void {
		if (this.ctx.session.isAborting) return;
		this.#waitPhase = "advisor";
		this.#advisorWaitLabel = formatAdvisorWaitLabel(advisors);
		this.#showAdvisorWaitLabel();
	}

	/**
	 * Name the main run's advisor wait again when the view returns to it mid-wait:
	 * the `advisor_catchup_start` it missed while another session was shown is not replayed.
	 */
	restoreAdvisorWait(): void {
		const session = this.ctx.session;
		const advisors = session.advisorCatchup;
		if (this.ctx.viewSession !== session || advisors === undefined) return;
		this.#showAdvisorWait(advisors);
	}

	/** The review wait ended: the row names the last work again, or `Working…` after a final reply. */
	#handleAdvisorCatchupEnd(): void {
		if (this.#waitPhase !== "advisor") return;
		this.#waitPhase = undefined;
		if (!this.ctx.session.isAborting) this.ctx.setWorkingMessage(this.#workingIntent);
	}

	/**
	 * A reply without tool calls ends the work the last intent named: the row
	 * falls back to `Working…` for whatever follows (advisor review, maintenance,
	 * a queued follow-up's request) instead of implying that work still runs.
	 */
	#releaseIntentAfterReply(message: AssistantMessage): void {
		if (message.stopReason === "aborted" || message.stopReason === "error") return;
		if (this.#workingIntent === undefined || this.#runningToolIntents.size > 0) return;
		if (message.content.some(block => block.type === "toolCall")) return;
		this.#resetToolIntents();
		if (!this.ctx.session.isAborting && this.#waitPhase === undefined) this.ctx.setWorkingMessage();
	}

	/** The main run is paused waiting only on outside sources, and the interrupt key would end that wait. */
	isAwaitingAsyncWork(): boolean {
		const session = this.ctx.session;
		return session.isRunActive && !session.isStreaming && session.wakeSources !== undefined;
	}

	/**
	 * End a wait on outside work (Esc while {@link isAwaitingAsyncWork}). The
	 * user interrupt ends the paused run with `agent_end` right away; background
	 * results then land in context for the next prompt and the jobs keep running.
	 * That `agent_end` is torn down as user-interrupted and says what still runs.
	 */
	async stopAwaitingAsyncWork(): Promise<void> {
		if (!this.isAwaitingAsyncWork()) return;
		this.#stoppedWaiting = true;
		this.#mainStoppedWaiting = true;
		try {
			await this.ctx.session.abort({ reason: USER_INTERRUPT_LABEL });
		} catch (error) {
			this.#stoppedWaiting = false;
			this.#mainStoppedWaiting = false;
			logger.warn("Ending the background-work wait failed", {
				error: String(error),
			});
		}
	}

	/**
	 * The run status a settled turn leaves: `done` with a result to read,
	 * `error` with the failure, or `idle` when there is nothing new — the user
	 * interrupted, a pending auto-retry will start the turn over (a cancelled
	 * retry leaves the user at the prompt), or a voice call delegated the turn
	 * (the call speaks its answer; no "ready" marker mid-conversation). Reads
	 * the turn's own `agent_end` messages for the reason `sendErrorNotification` does.
	 */
	#settledRunStatus(event: Extract<AgentSessionEvent, { type: "agent_end" }>, retryPending: boolean): RunFlowStatus {
		if (retryPending) return { state: "idle" };
		const last = event.messages.findLast((message): message is AssistantMessage => message.role === "assistant");
		if (last?.stopReason === "error") return { state: "error", msg: last.errorMessage };
		if (!last || last.stopReason === "aborted" || this.ctx.session.activeVoiceCall) return { state: "idle" };
		return { state: "done" };
	}

	async #finishAgentEnd(
		event: Extract<AgentSessionEvent, { type: "agent_end" }>,
		options?: { interrupted?: boolean; focusedWorkerEnd?: boolean },
	): Promise<void> {
		this.#waitPhase = undefined;
		this.#syncTerminalProgress();
		this.ctx.statusLine.markActivityEnd();
		this.#lastAgentEndAt = Date.now();
		this.#streamingReveal.stop();
		this.#toolArgsReveal.flushAll();
		this.ctx.clearWorking("turn");
		if (!options?.focusedWorkerEnd) await this.ctx.flushPendingModelSwitch();
		this.#sealAbandonedForegroundTools();
		this.#readToolCallArgs.clear();
		this.#readToolCallAssistantComponents.clear();
		this.#priorTurnToolComponents = new Map(this.#toolTimelineComponents);
		this.#clearTurnToolCalls();
		this.#resetToolIntents();
		this.#resetReadGroup();
		// The turn is over: nothing else lands this turn, so the waiting poll is
		// final history — seal it instead of letting its spinner tick while idle.
		this.#resolveDisplaceablePoll();
		this.#resolveDisplaceableTodo();
		if (!options?.focusedWorkerEnd) this.ctx.flushPendingCommandOutput();
		this.#lastAssistantComponent = undefined;
		// When the interrupted/failed turn died on a tool call, this replaces the
		// torn-down "Working…" row with the "F5 to Retry" affordance.
		this.ctx.syncRetryHintRow();
		if (options?.focusedWorkerEnd) return;
		// The run yielded: a `/compact` queued behind it runs now. A run the user stopped (Esc, including
		// the loop-mode pause) did not yield: the request goes back to the editor like other queued input.
		if (this.ctx.yieldCompaction) {
			const last = event.messages.findLast((message): message is AssistantMessage => message.role === "assistant");
			const userStopped = options?.interrupted || (last?.stopReason === "aborted" && isUserInterruptAbort(last));
			if (userStopped)
				this.ctx.restoreCompactionQueueToEditor("Run stopped: queued compaction returned to the editor");
			else this.ctx.runYieldCompaction();
		}
		// The user stopped the run themselves: no prediction or toast for it.
		if (options?.interrupted) return;
		if (this.#settledRunStatus(event, this.#retryPending).state === "done") this.composerPrediction.request();
		this.sendErrorNotification(event);
		// A voice call's delegated turn settles quietly (`#settledRunStatus`): no "Complete" toast mid-call.
		if (!this.ctx.session.activeVoiceCall) this.sendCompletionNotification(event);
	}

	/**
	 * Restore the turn's working row when a streaming event lands after a
	 * transient row (compaction, retry) took the status row down. Focus mode
	 * dispatches events for `viewSession`, so key it on that session, not the
	 * main one. A row a maintenance run holds stays.
	 */
	#ensureWorkingLoaderWhileStreaming(): void {
		if (!this.ctx.viewSession.isStreaming) return;
		if (this.ctx.working === "compaction" || this.ctx.working === "retry") return;
		this.ctx.ensureWorkingRow();
	}

	/** The compaction row `session` shows while it compacts, kept so a focus round-trip redraws it unchanged. */
	compactionWorkingSpec(session: AgentViewSession): CompactionWorkingRow | undefined {
		return this.#compactionWorkingSpecs.get(session);
	}

	/** Record the row of a foreground `/compact` running on `session`; it outranks auto-compaction rows. */
	setManualCompactionSpec(session: AgentViewSession, spec: WorkingSpec): void {
		this.#compactionWorkingSpecs.set(session, { kind: "maintenance", spec });
	}

	/** Drop the foreground `/compact` row recorded with `spec`; a newer run's row stays. */
	clearManualCompactionSpec(session: AgentViewSession, spec: WorkingSpec): void {
		const current = this.#compactionWorkingSpecs.get(session);
		if (current?.kind === "maintenance" && current.spec === spec) {
			this.#compactionWorkingSpecs.delete(session);
		}
	}

	/** Drop `session`'s auto-compaction row once it no longer compacts (its end arrived while another view was shown). */
	clearStaleAutoCompactionSpec(session: AgentViewSession): void {
		if (this.#compactionWorkingSpecs.get(session)?.kind === "compaction") {
			this.#compactionWorkingSpecs.delete(session);
		}
	}

	#buildAutoCompactionSpec(event: Extract<AgentSessionEvent, { type: "auto_compaction_start" }>): WorkingSpec {
		const facts = getCompactionPresentation(event);
		const reasonText =
			event.reason === "overflow"
				? "Context overflow detected, "
				: event.reason === "incomplete"
					? "Response incomplete, "
					: event.reason === "idle" && !facts?.trigger
						? "Idle: "
						: "";
		const actionLabel = compactionLabel(
			facts ? facts.method : event.action,
			"running",
			currentTheme().symbols,
			facts?.trigger,
		);
		return {
			label: `${reasonText}${actionLabel}…`,
			startedAt: Date.now(),
			variant: { kind: "compaction" },
			interruptKey: this.ctx.viewInterruptKey(),
		};
	}

	async #handleAutoCompactionStart(
		event: Extract<AgentSessionEvent, { type: "auto_compaction_start" }>,
	): Promise<void> {
		this.composerPrediction.cancel();
		this.#showAutoCompactionRow(event);
		// The session resumes maintenance right after this handler, often with synchronous work
		// (a shake plan, a snapcompact render) that holds the frame timer: paint the row first.
		this.ctx.shell.host?.presentNow();
	}

	#showAutoCompactionRow(event: Extract<AgentSessionEvent, { type: "auto_compaction_start" }>): void {
		// Replaces the turn's row; while a subagent is focused Esc returns to main
		// instead of cancelling (#2819), so the row names no cancel key then.
		if (this.ctx.viewSession === this.ctx.session) {
			const tracked = this.#compactionWorkingSpecs.get(this.ctx.session);
			if (tracked?.kind === "maintenance") return;
			if (tracked?.kind === "compaction") {
				const spec = { ...tracked.spec, interruptKey: this.ctx.viewInterruptKey() };
				this.ctx.showWorking("compaction", spec);
				return;
			}
			const spec = this.#buildAutoCompactionSpec(event);
			this.#compactionWorkingSpecs.set(this.ctx.session, { kind: "compaction", spec });
			this.ctx.showWorking("compaction", spec);
			return;
		}
		this.#viewCompacting = true;
		this.#syncTerminalProgress();
		// `watchCompactionRows` usually recorded this start already; reuse it so the row's clock agrees.
		const view = this.ctx.viewSession;
		const tracked = this.#compactionWorkingSpecs.get(view);
		if (tracked?.kind === "compaction") {
			this.ctx.showWorking("compaction", { ...tracked.spec, interruptKey: this.ctx.viewInterruptKey() });
			return;
		}
		const spec = this.#buildAutoCompactionSpec(event);
		this.#compactionWorkingSpecs.set(view, { kind: "compaction", spec });
		this.ctx.showWorking("compaction", spec);
	}

	/**
	 * Keep a subagent's compaction row current from its own events while it is off screen, so
	 * focusing back after one compaction ended and the next began shows the running one. Once per
	 * session; the session drops the listener when it is disposed. Main is tracked by its run watcher.
	 */
	watchCompactionRows(session: AgentViewSession): void {
		if (session === this.ctx.session || this.#compactionRowsWatched.has(session)) return;
		this.#compactionRowsWatched.add(session);
		session.subscribe(event => {
			if (event.type === "auto_compaction_start") {
				this.#compactionWorkingSpecs.set(session, {
					kind: "compaction",
					spec: this.#buildAutoCompactionSpec(event),
				});
			} else if (event.type === "auto_compaction_end") {
				this.clearStaleAutoCompactionSpec(session);
			}
		});
	}

	async #handleAutoCompactionEnd(event: Extract<AgentSessionEvent, { type: "auto_compaction_end" }>): Promise<void> {
		if (this.ctx.viewSession !== this.ctx.session) {
			this.#viewCompacting = false;
			this.#syncTerminalProgress();
		}
		if (this.#compactionWorkingSpecs.get(this.ctx.viewSession)?.kind === "compaction") {
			this.#compactionWorkingSpecs.delete(this.ctx.viewSession);
		}
		this.ctx.clearWorking("compaction");
		const facts = getCompactionPresentation(event);
		const method = facts ? facts.method : completedCompactionMethod(event.result, event.action);
		const label = (phase: "pending" | "done") =>
			compactionLabel(method, phase, currentTheme().symbols, facts?.trigger);
		if (event.aborted) {
			this.ctx.showStatus(`${label("pending")} cancelled`);
		} else if (event.action === "shake" || event.action === "spotlight") {
			// Model-only edits leave the existing chat and pending reply in place.
			if (event.errorMessage) {
				if (!event.skipped) this.ctx.statusLine.refresh();
				this.ctx.showWarning(event.errorMessage);
			} else if (!event.skipped) {
				this.ctx.lastAssistantUsage = undefined;
				this.ctx.statusLine.refresh();
				this.ctx.showStatus(label("done"), feedback.state);
			}
		} else if (event.result) {
			this.ctx.rebuildChatFromMessages({ reuseRows: true });
			this.ctx.statusLine.refresh();
			if (event.errorMessage) this.ctx.showWarning(event.errorMessage);
			else if (!event.skipped) this.ctx.showStatus(label("done"), feedback.state);
		} else if (event.errorMessage) {
			this.ctx.showWarning(event.errorMessage);
		} else if (event.skipped) {
			// Nothing changed: do not claim a successful compaction or handoff.
		} else if (event.action === "handoff") {
			this.ctx.clearTransientSessionUi();
			this.ctx.lastAssistantUsage = undefined;
			await this.ctx.renderInitialMessages();
			this.ctx.statusLine.refresh();
			await this.ctx.reloadTodos();
			this.ctx.showStatus(label("done"), feedback.state);
		} else {
			this.ctx.showWarning(`${label("pending")} failed; continuing without maintenance`);
		}
		this.ctx.syncComposerState();
		await this.ctx.flushCompactionQueue({ willRetry: event.willRetry });
		this.#ensureWorkingLoaderWhileStreaming();
	}

	async #handleAutoRetryStart(event: Extract<AgentSessionEvent, { type: "auto_retry_start" }>): Promise<void> {
		this.#retryPending = true;
		this.#trackRetrySupersededAssistantComponent(this.#lastAssistantComponent);
		// A retry supersedes the just-failed turn: its assistant + tool calls are
		// pruned from context and re-streamed. Remove the cards that a synthetic
		// aborted/error completion settled in place at message_end so the retry's
		// fresh cards don't render the same call twice (#6879). Only uncommitted
		// cards are removable; one already on the scrollback tape stays as history.
		for (const [toolCallId, tool] of this.#syntheticFailureCards) {
			if (!this.ctx.shell.transcript.retired(tool.block)) this.#retractToolCardEntry(toolCallId, tool);
		}
		this.#syntheticFailureCards.clear();
		// The failed attempt is not the turn's outcome while a retry is pending:
		// unpin its banner and keep its inline error hidden, so a recovered retry
		// leaves no error in the transcript. The retry row names the reason;
		// `auto_retry_end` marks the attempt recovered or superseded, or restores
		// its error when the saga fails without accounting for it.
		const model = this.ctx.viewSession.model;
		const provider = this.#pinnedError?.message.provider ?? model?.provider;
		this.#pinnedErrorComponent = undefined;
		this.#pinnedError = undefined;
		this.#restorePinnedErrorInline = true;
		this.ctx.clearPinnedError();
		const usageLimit =
			event.errorId !== undefined
				? AIError.is(event.errorId, AIError.Flag.UsageLimit)
				: AIError.isUsageLimit(event.errorMessage);
		const startedAt = Date.now();
		// A usage limit's reset counts down with the row instead of freezing at its first reading.
		const resetMs = usageLimit
			? extractProviderRetryHint(
					provider,
					event.errorMessage,
					model?.provider === provider ? model?.baseUrl : undefined,
				)
			: undefined;
		const reason = previewLine(
			sanitizeText(usageLimit ? usageLimitSubject(provider) : event.errorMessage),
			TRUNCATE_LENGTHS.CONTENT,
		);
		// Replaces the turn's row with the countdown.
		this.ctx.showWorking("retry", {
			label: `Retrying (${event.attempt}/${event.maxAttempts})`,
			startedAt,
			variant: {
				kind: "retry",
				attempt: event.attempt,
				max: event.maxAttempts,
				delayMs: event.delayMs,
				reason: reason || undefined,
				...(resetMs !== undefined && resetMs > 0 ? { resetAt: startedAt + resetMs } : {}),
			},
			interruptKey: this.ctx.viewInterruptKey(),
		});
	}

	async #handleAutoRetryEnd(event: Extract<AgentSessionEvent, { type: "auto_retry_end" }>): Promise<void> {
		this.#retryPending = false;
		this.ctx.clearWorking("retry");
		const pinned = this.#pinnedError;
		// The error as the turn ended it, or as the session rewrote it giving up: a spent retry
		// budget reports the former as finalError, an empty-output cap the latter.
		const pinnedError = pinned && (pinned.text === event.finalError ? pinned.text : pinned.message.errorMessage);
		const terminalFailurePinned =
			!event.success &&
			this.#pinnedErrorComponent !== undefined &&
			pinnedError !== undefined &&
			pinnedError === event.finalError;
		let stalePinnedErrorCleared = false;
		if (!event.success && this.#pinnedErrorComponent && !terminalFailurePinned) {
			this.#pinnedErrorComponent.errorPinned.set(false);
			this.#pinnedErrorComponent = undefined;
			this.#pinnedError = undefined;
			this.#restorePinnedErrorInline = true;
			this.ctx.clearPinnedError();
			stalePinnedErrorCleared = true;
		}
		let appliedRetryUpdate = false;
		for (const retryError of event.retryErrors ?? []) {
			const component = this.#takeRetrySupersededAssistantComponent(retryError.persistenceKey);
			if (!component) continue;
			const recovered = component.message.peek();
			if (recovered && retryError.retryRecovery) {
				batch(() => {
					component.errorPinned.set(false);
					component.message.set({
						...recovered,
						retryRecovery: retryError.retryRecovery,
					});
				});
			}
			if (!terminalFailurePinned && this.#pinnedErrorComponent === component) {
				this.#pinnedErrorComponent = undefined;
				this.#pinnedError = undefined;
				this.#restorePinnedErrorInline = true;
			}
			appliedRetryUpdate = true;
		}
		if (!event.success) {
			// Attempts the saga did not account for (a cancelled wait, a failed
			// local continuation) were hidden at `auto_retry_start`; show their errors.
			for (const component of this.#retrySupersededAssistantQueue) {
				if (component !== this.#pinnedErrorComponent) component.errorPinned.set(false);
			}
		}
		if (
			!terminalFailurePinned &&
			!stalePinnedErrorCleared &&
			(appliedRetryUpdate || (event.retryErrors?.length ?? 0) > 0)
		) {
			this.ctx.clearPinnedError();
		}
		this.#clearRetrySupersededAssistantComponents();
		if (!event.success) {
			if (terminalFailurePinned) {
				const terminalError = this.#restorePinnedErrorInline
					? `Retry failed after ${event.attempt} attempts: ${event.finalError || pinnedError || "Unknown error"}`
					: (pinnedError ?? event.finalError);
				if (terminalError && pinned) this.#pinError(terminalError, pinned.message);
				this.#restorePinnedErrorInline = true;
			} else {
				this.ctx.showError(`Retry failed after ${event.attempt} attempts: ${event.finalError || "Unknown error"}`);
			}
		}
		this.#ensureWorkingLoaderWhileStreaming();
	}

	/**
	 * Pins `text`, `message`'s turn-ending error, over the composer, where it outlives the
	 * transcript's scroll. Not in Tern when the reply shows the error itself: Tern draws that copy
	 * (its card, with Retry, Copy error and Switch model) where a terminal hides it while pinned,
	 * so a banner would repeat it.
	 */
	#pinError(text: string, message: AssistantMessage): void {
		if (this.ctx.shell.native() && assistantShowsError(message)) return;
		this.ctx.showPinnedError(text);
	}

	async #handleRetryFallbackApplied(
		event: Extract<AgentSessionEvent, { type: "retry_fallback_applied" }>,
	): Promise<void> {
		this.ctx.showWarning(describeFallbackApplied(event));
	}

	async #handleTtsrTriggered(event: Extract<AgentSessionEvent, { type: "ttsr_triggered" }>): Promise<void> {
		// Consecutive notifications (e.g. per-tool matches from one assistant
		// message) merge into the previous block instead of stacking — only while
		// it is still the transcript tail and none of its rows reached terminal
		// scrollback (a grown block would shift rows already there).
		const previous = this.#lastTtsrNotification;
		const transcript = this.ctx.shell.transcript;
		if (previous && transcript.blocks().at(-1) === previous.block && !transcript.retired(previous.block)) {
			previous.rules.set(mergeRules(previous.rules.peek(), event.rules));
			return;
		}
		const rules = signal<readonly NotificationRule[]>(mergeRules([], event.rules));
		const block = this.ctx.presentEvent(() => ({ type: "ttsr_triggered", rules: rules() }));
		this.#lastTtsrNotification = { block, rules };
	}

	async #handleTodoReminder(event: Extract<AgentSessionEvent, { type: "todo_reminder" }>): Promise<void> {
		this.ctx.presentEvent(() => event);
	}
	async #handleTodoAutoClear(_event: Extract<AgentSessionEvent, { type: "todo_auto_clear" }>): Promise<void> {
		await this.ctx.reloadTodos();
	}

	sendErrorNotification(event: Extract<AgentSessionEvent, { type: "agent_end" }>): void {
		// `AgentSession` defers and coalesces the wire-level `agent_end` while a
		// prompt is still in flight (see `#emitSessionEvent` in agent-session.ts):
		// every mid-retry attempt's own settle is superseded, so this method often
		// sees only ONE `agent_end` for an entire multi-attempt retry saga — which
		// can be the final failure, not an intermediate one. Gate purely on the
		// retry lifecycle (`auto_retry_start`/`auto_retry_end`, which are never
		// deferred) rather than consuming this flag against whichever `agent_end`
		// happens to arrive first: `#retryPending` is true only for the actual
		// window a retry is outstanding, so the settled failure that survives
		// coalescing is never mistaken for a mid-retry blip.
		if (this.#retryPending) return;

		// Warp structured OSC 777 already drives native completion UX when the
		// protocol is negotiated — avoid a second legacy desktop/OSC-9 toast.
		if (isWarpCliAgentProtocolActive()) return;

		const notify = cfgErrorNotify.get(settings);
		if (notify === "off") return;

		// Read the turn's own outcome from `agent_end.messages`, not the mutable
		// active context: a classifier-refusal failure is final (stopReason ===
		// "error") but gets pruned from `viewSession`'s active context before this
		// handler runs (see `#removeAssistantMessageFromActiveContext` in
		// agent-session.ts), so `getLastAssistantMessage()` would see a stale or
		// absent assistant and silently drop the notification.
		const last = event.messages.findLast((message): message is AssistantMessage => message.role === "assistant");
		if (last?.stopReason !== "error") return;

		const sessionName = this.ctx.sessionManager.getSessionName();
		notifyTerminal({
			title: sessionName || "omp",
			body: "Stopped with error",
			type: "error",
			actions: "focus",
		});
	}

	sendCompletionNotification(event: Extract<AgentSessionEvent, { type: "agent_end" }>): void {
		const notify = cfgCompletionNotify.get(settings);
		if (notify === "off") return;

		// Warp structured OSC 777 already drives native completion UX when the
		// protocol is negotiated — avoid a second legacy desktop/OSC-9 toast.
		if (isWarpCliAgentProtocolActive()) return;

		// Read the turn's own outcome from `agent_end.messages`, not the mutable
		// active context (see `sendErrorNotification` above for why `viewSession`'s
		// snapshot can be stale): an aborted or errored turn is not "Task
		// complete", and using the same event `sendErrorNotification` just read
		// keeps the two notifications mutually exclusive for one settled turn.
		const last = event.messages.findLast((message): message is AssistantMessage => message.role === "assistant");
		if (last?.stopReason === "aborted" || last?.stopReason === "error") return;

		const sessionName = this.ctx.sessionManager.getSessionName();
		notifyTerminal({
			title: sessionName || "omp",
			body: "Complete",
			type: "completion",
			actions: "focus",
		});
	}
}
