import { createSyntheticToolResultMessage, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { type AsyncJobManagerApi, formatAsyncJobLabel } from "../async/job-manager";
import { EVAL_STATE_CONTEXT_TYPE, isEvalStateContext } from "../eval/state";
import type { SessionEntry } from "./session-entries";
import type { SessionManager } from "./session-manager";

export const TOOL_EXECUTION_START_CUSTOM_TYPE = "tool_execution_start";
export const SESSION_EXIT_CUSTOM_TYPE = "session_exit";
/** Persisted boundary between activations of a top-level session. */
export const SESSION_ACTIVATION_CUSTOM_TYPE = "session_activation";

/** Record a persisted root session becoming active before it starts new work. */
export function recordSessionActivation(manager: SessionManager): void {
	if (manager.getSessionFile()) manager.appendCustomEntry(SESSION_ACTIVATION_CUSTOM_TYPE);
}

/**
 * Compact projection of tool-call arguments persisted with the start marker.
 * The assistant message already carries the full arguments; this exists only
 * so `appendArgumentSummary` can name the command/path in resume warnings
 * without duplicating whole argument payloads into the session JSONL.
 */
export interface ToolArgumentSummary {
	command?: string;
	path?: string;
}

/** Persisted marker written before a tool implementation starts running. */
export interface ToolExecutionStartData {
	toolCallId: string;
	toolName: string;
	args?: ToolArgumentSummary;
	intent?: string;
	startedAt: string;
}

/** Tool call left without a matching toolResult at the end of a branch. */
export interface PendingToolCallDiagnostic {
	toolCallId?: string;
	toolName: string;
	args?: unknown;
	intent?: string;
	assistantTimestamp?: number;
	startedAt?: string;
}

/** Session shutdown marker written during normal and fatal process teardown. */
export interface SessionExitData {
	reason: string;
	kind: "normal" | "signal" | "fatal" | "process_exit";
	recordedAt: string;
	pendingToolCalls?: PendingToolCallDiagnostic[];
}

interface PendingToolCallRecord extends PendingToolCallDiagnostic {
	key: string;
}

interface ToolCallContent {
	type: "toolCall";
	id?: string;
	name?: string;
	arguments?: unknown;
}

export interface AssistantModelMetadata {
	api: AssistantMessage["api"];
	provider: string;
	model: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object") return false;
	return value !== null;
}
function isPendingToolCallDiagnostic(value: unknown): value is PendingToolCallDiagnostic {
	if (!isObject(value) || typeof value.toolName !== "string") return false;
	if ("toolCallId" in value && typeof value.toolCallId !== "string") return false;
	if ("intent" in value && typeof value.intent !== "string") return false;
	if ("assistantTimestamp" in value && typeof value.assistantTimestamp !== "number") return false;
	if ("startedAt" in value && typeof value.startedAt !== "string") return false;
	return true;
}

function readPendingToolCalls(value: unknown): PendingToolCallDiagnostic[] | undefined {
	if (!Array.isArray(value) || !value.every(isPendingToolCallDiagnostic)) return undefined;
	return value;
}

function readSessionExit(entry: SessionEntry): SessionExitData | undefined {
	if (entry.type !== "custom" || entry.customType !== SESSION_EXIT_CUSTOM_TYPE || !isObject(entry.data)) {
		return undefined;
	}
	const { reason, kind, recordedAt } = entry.data;
	if (
		typeof reason !== "string" ||
		(kind !== "normal" && kind !== "signal" && kind !== "fatal" && kind !== "process_exit") ||
		typeof recordedAt !== "string"
	) {
		return undefined;
	}
	return {
		reason,
		kind,
		recordedAt,
		pendingToolCalls: readPendingToolCalls(entry.data.pendingToolCalls),
	};
}

/**
 * Subagents `omp --restore` goes on with as background jobs, keyed by the id of the
 * parent's `task` call that spawned them. A restored turn whose cut-off batch holds
 * such a call must not replay it: the replay would spawn them a second time.
 */
export type ContinuingSubagents = Readonly<Record<string, readonly string[]>>;

/**
 * The `continuing` subagents spawned by a call of the branch's last tool batch since
 * its last user prompt: the batch a restored turn would otherwise replay.
 */
export function continuingFromLastBatch(entries: readonly SessionEntry[], continuing: ContinuingSubagents): string[] {
	return lastToolBatch(entries)?.callIds.flatMap(id => continuing[id] ?? []) ?? [];
}

/**
 * Whether a call of the branch's last tool batch since its last user prompt started
 * running (a `tool_execution_start` marker follows the batch). Its effects may have
 * landed even when its result did not, so a restored turn must not replay the batch.
 */
export function lastBatchStarted(entries: readonly SessionEntry[]): boolean {
	const batch = lastToolBatch(entries);
	if (!batch) return false;
	const callIds = new Set(batch.callIds);
	for (let index = batch.index + 1; index < entries.length; index++) {
		const marker = readToolExecutionStart(entries[index]!);
		if (marker && callIds.has(marker.toolCallId)) return true;
	}
	return false;
}

/** The branch's last tool batch since its last user prompt: its assistant entry's index and call ids. */
function lastToolBatch(entries: readonly SessionEntry[]): { index: number; callIds: string[] } | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index]!;
		if (entry.type === "reset_boundary") break;
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role === "user") return undefined;
		if (message.role !== "assistant" || !message.content.some(isToolCallContent)) continue;
		const callIds: string[] = [];
		for (const part of message.content) {
			if (part.type === "toolCall") callIds.push(part.id);
		}
		return { index, callIds };
	}
	return undefined;
}

/** Why an interrupted-turn abort record ends a turn its process never finished. */
export const INTERRUPTED_TURN_ERROR = "Previous OMP process exited before completing the turn.";

/** How exit recovery reads a branch whose last process may have died without recording its exit. */
export interface InterruptedTurnOptions {
	/**
	 * The branch's writer is gone even without a `session_exit` after its tail (a
	 * crash, SIGKILL or power loss records none): `omp --restore` says so.
	 */
	assumeExit?: boolean;
	/** Consume a newest-first branch, stopping once its exit, tail and model are known. */
	newestFirst?: boolean;
}

/** A turn its process left unfinished: the branch's last message and when the process ended. */
interface UnfinishedTurn {
	tail: AgentMessage;
	previousAssistant: AssistantMessage | undefined;
	recordedAt: string;
}

/**
 * Index of the branch's tail: its last `message` entry, or -1. An eval runtime snapshot
 * that follows a completed answer (an assistant `stop`) is not the tail when nothing
 * that could start a turn came after that answer: an idle context rebuild (compaction,
 * pruning) persists one after a finished turn without starting another, so the answer
 * is the tail. Any other snapshot stays the tail, so a request that overflow recovery
 * was retrying (after Esc and `/retry`) still counts as unfinished, and so does a custom
 * message prompt (an extension's `triggerTurn`, which is a `custom_message` entry, not a
 * `message`) before or after the snapshot. A custom message after an answer with no
 * snapshot is not the tail, as before. A command the user ran (`!`, `$`) is never the
 * tail: it neither starts nor ends a turn, so a turn that had finished before it stays
 * finished (`!omp update` then `/restart` reruns nothing). A `/clear` boundary ends the
 * scan like such a finished answer: earlier entries never form the tail.
 */
function findTailIndex(entries: readonly SessionEntry[]): number {
	let snapshotIndex = -1;
	let customPrompt = false;
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index]!;
		if (entry.type === "reset_boundary") return customPrompt ? snapshotIndex : -1;
		if (entry.type === "custom_message") {
			if (entry.customType !== EVAL_STATE_CONTEXT_TYPE && !entry.excludeFromContext) customPrompt = true;
			continue;
		}
		if (entry.type !== "message") continue;
		if (entry.message.role === "bashExecution" || entry.message.role === "pythonExecution") continue;
		if (isEvalStateContext(entry.message)) {
			if (snapshotIndex < 0) snapshotIndex = index;
			continue;
		}
		const finished = entry.message.role === "assistant" && entry.message.stopReason === "stop";
		return snapshotIndex >= 0 && (customPrompt || !finished) ? snapshotIndex : index;
	}
	return snapshotIndex;
}

/**
 * The turn a branch's last process left unfinished: a non-terminal message tail
 * ({@link findTailIndex}: a prompt or tool results the model never answered, tool calls
 * without results) followed by a process exit, recorded or (with `assumeExit`) assumed.
 * A recorded normal exit with nothing pending, a terminal assistant tail, and tool
 * results that close an aborted or failed turn leave nothing unfinished.
 */
function findUnfinishedTurn(
	entries: Iterable<SessionEntry>,
	options?: InterruptedTurnOptions,
): UnfinishedTurn | undefined {
	let exitIndex = -1;
	let exit: SessionExitData | undefined;
	let tailIndex = -1;
	let tail: AgentMessage | undefined;
	let snapshotIndex = -1;
	let snapshot: AgentMessage | undefined;
	let customPrompt = false;
	let lastFinished = false;
	let sawReset = false;
	let previousAssistant: AssistantMessage | undefined;
	const newestFirst = options?.newestFirst;
	let index = 0;
	for (const entry of entries) {
		if (entry.type === "reset_boundary") {
			if (newestFirst) {
				sawReset = true;
				break;
			}
			exitIndex = -1;
			exit = undefined;
			tailIndex = -1;
			tail = undefined;
			snapshotIndex = -1;
			snapshot = undefined;
			customPrompt = false;
			lastFinished = false;
			sawReset = true;
			previousAssistant = undefined;
			index++;
			continue;
		}
		const candidate = readSessionExit(entry);
		if (candidate && (!newestFirst || !exit)) {
			exitIndex = index;
			exit = candidate;
			if (newestFirst && !tail && !snapshot && exit.kind === "normal" && !exit.pendingToolCalls?.length) {
				return undefined;
			}
		}
		if (entry.type === "custom_message") {
			if ((!newestFirst || !tail) && entry.customType !== EVAL_STATE_CONTEXT_TYPE && !entry.excludeFromContext) {
				customPrompt = true;
			}
		} else if (entry.type === "message") {
			if (entry.message.role === "bashExecution" || entry.message.role === "pythonExecution") {
				index++;
				continue;
			}
			if (isEvalStateContext(entry.message)) {
				if (!newestFirst || (!tail && !snapshot)) {
					snapshotIndex = index;
					snapshot = entry.message;
				}
			} else if (!newestFirst || !tail) {
				tailIndex = index;
				tail = entry.message;
				if (!newestFirst) {
					snapshotIndex = -1;
					snapshot = undefined;
					customPrompt = false;
					sawReset = false;
				}
				lastFinished = entry.message.role === "assistant" && entry.message.stopReason === "stop";
				if (newestFirst && snapshotIndex < 0) {
					// Any exit not seen yet is older than this tail and cannot close it.
					if (!exit && !options?.assumeExit) return undefined;
					if (tail.role === "assistant" && !tail.content.some(isToolCallContent)) return undefined;
				}
			}
			if (entry.message.role === "assistant" && (!newestFirst || !previousAssistant)) {
				previousAssistant = entry.message;
			}
		}
		if (newestFirst && tail && previousAssistant && snapshotIndex < 0) break;
		index++;
	}
	if (snapshotIndex >= 0 && (customPrompt || (!sawReset && !lastFinished))) {
		tailIndex = snapshotIndex;
		tail = snapshot;
	}
	if (!tail) return undefined;
	if (!exit || (newestFirst ? tailIndex < exitIndex : tailIndex > exitIndex)) {
		if (!options?.assumeExit) return undefined;
		exit = { reason: "restore", kind: "process_exit", recordedAt: new Date().toISOString() };
	} else if (exit.kind === "normal" && !exit.pendingToolCalls?.length) {
		return undefined;
	}
	if (tail.role === "assistant" && !tail.content.some(isToolCallContent)) return undefined;
	if (
		tail.role === "toolResult" &&
		(previousAssistant?.stopReason === "error" || previousAssistant?.stopReason === "aborted")
	) {
		return undefined;
	}
	return { tail, previousAssistant, recordedAt: exit.recordedAt };
}

/** Whether `message` is the record exit recovery closed an unfinished turn with. */
export function isInterruptedTurnAbort(message: AgentMessage): boolean {
	return (
		message.role === "assistant" &&
		message.stopReason === "aborted" &&
		message.errorMessage === INTERRUPTED_TURN_ERROR
	);
}

/** Whether `entry` is a persisted eval runtime snapshot, in either entry form. */
function isEvalSnapshotEntry(entry: SessionEntry): boolean {
	if (entry.type === "message") return isEvalStateContext(entry.message);
	return entry.type === "custom_message" && entry.customType === EVAL_STATE_CONTEXT_TYPE;
}

/**
 * Whether the interrupted-turn abort at `abortIndex` is a false one: written by exit
 * recovery in releases that read a trailing idle eval snapshot as an unfinished tail.
 * Exit recovery writes its aborts without `completedAt`, which every live assistant
 * message gets, so an abort a live shutdown wrote is always genuine. A recovery abort
 * is false only when the record it follows is an eval snapshot (exits and other
 * bookkeeping between them aside) and the branch up to that snapshot, read as
 * {@link findUnfinishedTurn} reads it, had no turn to go on with.
 */
function isFalseAbortAfterSnapshot(entries: readonly SessionEntry[], abortIndex: number): boolean {
	const abort = entries[abortIndex]!;
	if (abort.type !== "message" || abort.message.role !== "assistant" || abort.message.completedAt !== undefined) {
		return false;
	}
	for (let index = abortIndex - 1; index >= 0; index--) {
		const entry = entries[index]!;
		if (entry.type === "reset_boundary") break;
		if (entry.type !== "message" && entry.type !== "custom_message") continue;
		if (!isEvalSnapshotEntry(entry)) return false;
		return !hasRestorableTurn(entries.slice(0, index + 1));
	}
	return false;
}

/**
 * Whether `omp --restore` has a turn to go on with on this branch: one its last
 * process left unfinished ({@link findUnfinishedTurn}, the exit assumed), or one exit
 * recovery already closed that nothing followed, not even a normal exit, unless that
 * abort only closed an idle eval snapshot ({@link isFalseAbortAfterSnapshot}).
 */
export function hasRestorableTurn(entries: readonly SessionEntry[]): boolean {
	const tailIndex = findTailIndex(entries);
	if (tailIndex < 0) return false;
	for (let index = entries.length - 1; index > tailIndex; index--) {
		if (readSessionExit(entries[index]!)?.kind === "normal") return false;
	}
	const tail = entries[tailIndex]!;
	if (tail.type === "message" && isInterruptedTurnAbort(tail.message)) {
		return !isFalseAbortAfterSnapshot(entries, tailIndex);
	}
	return findUnfinishedTurn(entries, { assumeExit: true }) !== undefined;
}

/**
 * createInterruptedTurnAbortMessage returns a terminal assistant record when
 * the latest persisted process exit follows a non-terminal conversation tail
 * ({@link findUnfinishedTurn}; with `assumeExit`, also when no exit was recorded).
 */
export function createInterruptedTurnAbortMessage(
	entries: Iterable<SessionEntry>,
	fallbackModel?: AssistantModelMetadata,
	options?: InterruptedTurnOptions,
): AssistantMessage | undefined {
	const turn = findUnfinishedTurn(entries, options);
	if (!turn) return undefined;
	const model = turn.previousAssistant ?? fallbackModel;
	if (!model) return undefined;

	const recordedAt = Date.parse(turn.recordedAt);
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.model,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "aborted",
		errorMessage: INTERRUPTED_TURN_ERROR,
		timestamp: Number.isFinite(recordedAt) ? recordedAt : Date.now(),
	};
}

/** Whether a persisted process exit follows the branch's last message. */
export function sessionExitFollowsLastMessage(entries: Iterable<SessionEntry>): boolean {
	let follows = false;
	for (const entry of entries) {
		if (entry.type === "message" || entry.type === "reset_boundary") follows = false;
		else if (readSessionExit(entry)) follows = true;
	}
	return follows;
}

/** Pairs unresolved calls at the end of an interrupted turn with result messages. */
export function createInterruptedToolResults(
	entries: Iterable<SessionEntry>,
	context: "process-exit" | "fork" = "process-exit",
): ToolResultMessage[] {
	let tail: AgentMessage | undefined;
	let assistant: AssistantMessage | undefined;
	const pending = new Map<string, PendingToolCallRecord>();
	for (const entry of entries) {
		if (entry.type === "reset_boundary") {
			tail = undefined;
			assistant = undefined;
			pending.clear();
			continue;
		}
		if (entry.type === "message") {
			tail = entry.message;
			if (entry.message.role === "assistant") assistant = entry.message;
			applyMessageEntry(pending, entry.message);
		} else {
			const marker = readToolExecutionStart(entry);
			if (marker) applyToolExecutionStart(pending, marker);
		}
	}
	if (!assistant || (context !== "fork" && tail?.role !== "assistant" && tail?.role !== "toolResult")) return [];
	const pendingById = pending;
	const results: ToolResultMessage[] = [];
	for (const call of assistant.content) {
		if (call.type !== "toolCall" || !pendingById.has(call.id)) continue;
		const diagnostic = pendingById.get(call.id);
		if (context === "fork" && assistant.stopReason === "length" && diagnostic?.startedAt === undefined) {
			// A length stop retains its never-executed guard only without
			// persisted evidence that the parent entered tool execution.
			results.push(createSyntheticToolResultMessage(call, "length"));
			continue;
		}
		results.push({
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			content: [
				{
					type: "text",
					text:
						context === "fork"
							? "Owned by the parent session, which may still be running this tool; its outcome is unknown."
							: "Previous OMP process exited before this tool returned; its outcome is unknown.",
				},
			],
			isError: true,
			timestamp: Date.now(),
		});
	}
	return results;
}

function isToolCallContent(value: unknown): value is ToolCallContent {
	if (!isObject(value)) return false;
	return value.type === "toolCall" && (typeof value.name === "string" || typeof value.id === "string");
}

/** Character cap for each summarized argument field. */
const ARGUMENT_SUMMARY_MAX_CHARS = 200;

function truncateSummaryField(value: string): string {
	return value.length > ARGUMENT_SUMMARY_MAX_CHARS ? `${value.slice(0, ARGUMENT_SUMMARY_MAX_CHARS)}…` : value;
}

/**
 * Project full tool-call arguments down to the fields the pending-tool-call
 * resume warning actually renders (`command`/`path`), truncated. Returns
 * `undefined` when the arguments carry neither, so callers can omit `args`
 * entirely instead of persisting an empty object.
 */
export function summarizeToolArguments(args: unknown): ToolArgumentSummary | undefined {
	if (!isObject(args)) return undefined;
	const summary: ToolArgumentSummary = {};
	if (typeof args.command === "string" && args.command.length > 0) {
		summary.command = truncateSummaryField(args.command);
	}
	if (typeof args.path === "string" && args.path.length > 0) {
		summary.path = truncateSummaryField(args.path);
	}
	return summary.command !== undefined || summary.path !== undefined ? summary : undefined;
}

/**
 * When each tool call among `entries` began running (wall-clock ms), by call id, from its
 * `tool_execution_start` marker: a transcript rebuild times the replayed call's run from it.
 */
export function toolExecutionStartTimes(entries: readonly SessionEntry[]): Map<string, number> {
	const starts = new Map<string, number>();
	for (const entry of entries) {
		const start = readToolExecutionStart(entry);
		if (!start) continue;
		const at = Date.parse(start.startedAt);
		if (Number.isFinite(at)) starts.set(start.toolCallId, at);
	}
	return starts;
}

function readToolExecutionStart(entry: SessionEntry): ToolExecutionStartData | undefined {
	if (entry.type !== "custom" || entry.customType !== TOOL_EXECUTION_START_CUSTOM_TYPE) return undefined;
	const data = entry.data;
	if (!isObject(data)) return undefined;
	if (typeof data.toolCallId !== "string" || typeof data.toolName !== "string") return undefined;
	const startedAt = typeof data.startedAt === "string" ? data.startedAt : entry.timestamp;
	const result: ToolExecutionStartData = {
		toolCallId: data.toolCallId,
		toolName: data.toolName,
		startedAt,
	};
	// Legacy sessions persisted full argument objects; project them down.
	if ("args" in data) {
		const args = summarizeToolArguments(data.args);
		if (args) result.args = args;
	}
	if (typeof data.intent === "string") result.intent = data.intent;
	return result;
}

function appendAssistantToolCalls(pending: Map<string, PendingToolCallRecord>, message: AgentMessage): void {
	if (message.role !== "assistant") return;
	const content = Array.isArray(message.content) ? message.content : [];
	const toolCalls: PendingToolCallRecord[] = [];
	for (let index = 0; index < content.length; index++) {
		const part = content[index];
		if (!isToolCallContent(part)) continue;
		const toolName = part.name ?? "unknown";
		const key = part.id ?? `assistant:${message.timestamp ?? "unknown"}:${index}:${toolName}`;
		const record: PendingToolCallRecord = {
			key,
			toolName,
		};
		if (typeof message.timestamp === "number") record.assistantTimestamp = message.timestamp;
		if (part.id) record.toolCallId = part.id;
		if ("arguments" in part) record.args = part.arguments;
		toolCalls.push(record);
	}
	pending.clear();
	for (const toolCall of toolCalls) pending.set(toolCall.key, toolCall);
}

function applyToolExecutionStart(pending: Map<string, PendingToolCallRecord>, marker: ToolExecutionStartData): void {
	const existing = pending.get(marker.toolCallId);
	if (existing) {
		existing.startedAt = marker.startedAt;
		// The assistant message carries the full arguments; the marker only has
		// the command/path projection. Keep the richer copy when present.
		existing.args ??= marker.args;
		if (marker.intent) existing.intent = marker.intent;
		return;
	}
	const record: PendingToolCallRecord = {
		key: marker.toolCallId,
		toolCallId: marker.toolCallId,
		toolName: marker.toolName,
		args: marker.args,
		startedAt: marker.startedAt,
	};
	if (marker.intent) record.intent = marker.intent;
	pending.set(marker.toolCallId, record);
}

function applyMessageEntry(pending: Map<string, PendingToolCallRecord>, message: AgentMessage): void {
	if (message.role === "toolResult") {
		const toolCallId = typeof message.toolCallId === "string" ? message.toolCallId : undefined;
		if (toolCallId) pending.delete(toolCallId);
		return;
	}
	appendAssistantToolCalls(pending, message);
}

/**
 * Finds tool calls left pending at the end of a session branch. With newest-first
 * input, only the suffix through the last assistant is needed: it resets pending
 * calls, and replaying that suffix preserves marker/result order and diagnostics.
 */
export function collectPendingToolCalls(
	entries: Iterable<SessionEntry>,
	options?: { newestFirst?: boolean },
): PendingToolCallDiagnostic[] {
	let list: readonly SessionEntry[];
	if (options?.newestFirst) {
		const tail: SessionEntry[] = [];
		for (const entry of entries) {
			tail.push(entry);
			if (entry.type === "message" && entry.message.role === "assistant") break;
		}
		list = tail.reverse();
	} else {
		list = Array.isArray(entries) ? entries : [...entries];
	}
	const pending = new Map<string, PendingToolCallRecord>();
	// Every assistant message replaces the pending set, so the scan starts at the last one
	// (or after the last /clear boundary): reading an earlier message's content would load
	// stowed history back from the cold store.
	let start = list.length - 1;
	while (start >= 0) {
		const entry = list[start]!;
		if (entry.type === "reset_boundary") {
			start++;
			break;
		}
		if (entry.type === "message" && entry.message.role === "assistant") {
			break;
		}
		start--;
	}
	for (let index = Math.max(start, 0); index < list.length; index++) {
		const entry = list[index]!;
		if (entry.type === "message") {
			applyMessageEntry(pending, entry.message);
			continue;
		}
		const marker = readToolExecutionStart(entry);
		if (marker) applyToolExecutionStart(pending, marker);
	}
	return [...pending.values()].map(({ key: _key, ...toolCall }) => toolCall);
}

function appendArgumentSummary(parts: string[], args: unknown): void {
	if (!isObject(args)) return;
	const command = args.command;
	if (typeof command === "string" && command.length > 0) {
		parts.push(`command \`${command}\``);
		return;
	}
	const path = args.path;
	if (typeof path === "string" && path.length > 0) parts.push(`path \`${path}\``);
}

function formatPendingToolCall(call: PendingToolCallDiagnostic): string {
	const parts = [call.toolName];
	if (call.toolCallId) parts.push(call.toolCallId);
	appendArgumentSummary(parts, call.args);
	return parts.join(" ");
}

/** Builds the resume warning shown when a prior branch ended mid-tool-call. */
export function describePendingToolCalls(
	entries: Iterable<SessionEntry>,
	options?: { newestFirst?: boolean },
): string | undefined {
	const pending = collectPendingToolCalls(entries, options);
	if (pending.length === 0) return undefined;
	const formatted = pending.map(formatPendingToolCall).join(", ");
	const noun = pending.length === 1 ? "tool call" : "tool calls";
	return `Previous session ended while ${pending.length} ${noun} remained pending: ${formatted}. The prior OMP process exited before recording tool result(s).`;
}

function isSettledJobStatus(status: unknown): boolean {
	return status === "completed" || status === "failed" || status === "cancelled";
}

function forgetSettledJob(value: unknown, running: Map<string, string>, delivered = false): void {
	if (!isObject(value)) return;
	const id = typeof value.id === "string" ? value.id : typeof value.jobId === "string" ? value.jobId : undefined;
	if (id && (delivered || isSettledJobStatus(value.status))) running.delete(id);
}

/** Remove jobs whose persisted delivery/snapshot already established a terminal outcome. */
function forgetSettledJobDetails(details: unknown, running: Map<string, string>, delivered = false): void {
	if (!isObject(details)) return;
	if (Array.isArray(details.jobs)) {
		for (const job of details.jobs) forgetSettledJob(job, running, delivered);
	}
	if (delivered) forgetSettledJob(details, running, true);
	if (!isObject(details.proc)) return;
	if (Array.isArray(details.proc.jobs)) {
		for (const job of details.proc.jobs) forgetSettledJob(job, running);
	}
	forgetSettledJob(details.proc.job, running);
}

/**
 * Recreate terminal rows for background bash jobs the previous process left
 * without a persisted outcome. Leaving these ids absent makes a replayed `wait`
 * and `proc://` falsely report that the jobs never existed, while the previous
 * process may have exited abruptly (e.g. SIGKILL) before stopping external
 * subprocesses, so the job's outcome is reported as unknown rather than
 * guaranteed terminated. Ordinary async-result, wait/cancel and proc snapshots
 * settle their rows and prevent a false process-exit failure.
 */
export function restoreTerminatedBashJobs(
	entries: readonly SessionEntry[],
	manager: AsyncJobManagerApi,
	ownerId: string | undefined,
): void {
	const commands = new Map<string, string>();
	const running = new Map<string, string>();
	const start = entries.findLastIndex(entry => entry.type === "reset_boundary") + 1;
	for (let index = start; index < entries.length; index++) {
		const entry = entries[index]!;
		if (entry.type === "custom_message") {
			if (entry.customType === "async-result") forgetSettledJobDetails(entry.details, running, true);
			continue;
		}
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role === "assistant") {
			const content = Array.isArray(message.content) ? message.content : [];
			for (const call of content) {
				if (call.type !== "toolCall" || call.name !== "bash" || !isObject(call.arguments)) continue;
				if (typeof call.arguments.command === "string") {
					const label = formatAsyncJobLabel(call.arguments.command);
					if (label.length > 0) commands.set(call.id, label);
				}
			}
			continue;
		}
		if (message.role === "toolResult") {
			const details = message.details;
			if ((message.toolName === "bash" || message.toolName === "eval") && isObject(details)) {
				if (Array.isArray(details.backgroundJobs)) {
					for (const job of details.backgroundJobs) {
						if (isObject(job) && typeof job.id === "string") {
							running.set(job.id, typeof job.label === "string" && job.label ? job.label : job.id);
						}
					}
				}
				const async = details.async;
				if (
					message.toolName === "bash" &&
					isObject(async) &&
					async.type === "bash" &&
					typeof async.jobId === "string"
				) {
					if (async.state === "running") {
						running.set(async.jobId, commands.get(message.toolCallId) ?? async.jobId);
					} else if (isSettledJobStatus(async.state)) {
						running.delete(async.jobId);
					}
				}
			}
			forgetSettledJobDetails(details, running);
			continue;
		}
		if (message.role === "custom" && message.customType === "async-result") {
			forgetSettledJobDetails(message.details, running, true);
		}
	}

	for (const [id, label] of running) {
		if (manager.getJob(id)) continue;
		manager.publishFailed(
			"bash",
			label,
			`Previous OMP process exited before background job ${id} delivered its final result; its outcome is unknown. Its subprocess may still be running or may have partially completed — verify before rerunning.`,
			{ id, ownerId },
		);
	}
}
