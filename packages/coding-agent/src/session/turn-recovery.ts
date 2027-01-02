import {
	type Agent,
	AgentBusyError,
	type AgentContinueOptions,
	type AgentMessage,
	isExcludedFromContext,
	isSyntheticToolResultMessage,
	lastContextIndex,
	type ThinkingLevel,
} from "@oh-my-pi/pi-agent-core";
import type {
	AssistantMessage,
	AssistantRetryRecovery,
	AssistantRetryRecoveryKind,
	CodexCompactionContext,
	Effort,
	Model,
	ModelUsageHealth,
	TextContent,
	ToolChoice,
	AnthropicFallbackCreditHandle,
} from "@oh-my-pi/pi-ai";
import { calculateRateLimitBackoffMs, isBillingCapUsageLimit, parseRateLimitReason } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { shouldDropTruncatedThinkingOnlyAssistant } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { extractProviderRetryHint } from "@oh-my-pi/pi-ai/utils/retry-after";
import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import { fallbackCreditTargets } from "@oh-my-pi/pi-catalog/compat/fallback-credit";
import { resolveModelPolicy } from "@oh-my-pi/pi-catalog/compat/resolve";
import { canCacheTurnEndSideTurn } from "@oh-my-pi/pi-catalog/compat/side-turn-cache";
import { isFireworksFastModelId, toFireworksBaseModelId } from "@oh-my-pi/pi-catalog/fireworks-model-id";
import { getModelPricingStatus, routedModelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import {
	getSupportedEfforts,
	mapEffortToAnthropicAdaptiveEffort,
	minimumSupportedEffort,
} from "@oh-my-pi/pi-catalog/model-thinking";
import { notifyTerminal } from "@oh-my-pi/pi-tui/driver/session";
import {
	isUnexpectedSocketCloseMessage,
	logger,
	prompt,
	sleepLong,
	sleepUntil,
	untilAborted,
} from "@oh-my-pi/pi-utils";
import type { SessionModelPreset } from "../config/model-settings";
import { cfgOffline } from "../config/auxiliary-model-policy";
import type { ModelRegistry } from "../config/model-registry";
import { formatModelStringWithRouting, resolveModelOverride } from "../config/model-resolver";

import type { Settings } from "../config/settings";
import type { ExtensionFormDialogResult, ExtensionUIContext } from "../extensibility/extensions";
import type { RetryErrorUpdate } from "../extensibility/shared-events";
import { cfgAskNotify } from "../modes/settings";
import { cfgSpeechEnabled } from "../tts/settings";
import { vocalizer } from "../tts/vocalizer";
import { cardQuestion, fieldQuestions } from "../tools/html-form/data";
import { isEvalStateContext } from "../eval/state";
import emptyStopRetryTemplate from "../prompts/system/empty-stop-retry.md" with { type: "text" };
import malformedFunctionCallRetryTemplate from "../prompts/system/malformed-function-call-retry.md" with { type: "text" };
import schemaEnforcementRetryTemplate from "../prompts/system/schema-enforcement-retry.md" with { type: "text" };
import preciseModeContinueTemplate from "../prompts/system/precise-mode-continue.md" with { type: "text" };
import streamStallContinueTemplate from "../prompts/system/stream-stall-continue.md" with { type: "text" };
import unexpectedStopRetryTemplate from "../prompts/system/unexpected-stop-retry.md" with { type: "text" };
import {
	AUTO_THINKING,
	clampThinkingLevelToCeiling,
	modelSupportsEffortCeiling,
	resolveThinkingLevelForModel,
} from "../thinking/levels";
import { type ConfiguredThinkingLevel } from "../utils/render-utils";
import type { EditModeSetting } from "../edit/settings";
import type { AgentSessionEvent } from "./agent-session-events";
import type { ResetRecoveryResult } from "./codex-auto-reset";
import type {
	EphemeralTurnOptions,
	EphemeralTurnResult,
	InitialRetryFallbackState,
	UsageFallbackConfirmation,
	UsageFallbackConfirmer,
} from "./agent-session-types";
import {
	COMPOSER_PREDICTION_MAX_TOKENS,
	composerPredictionCapFits,
	parseComposerPrediction,
	renderComposerPredictionPrompt,
} from "./composer-prediction";
import { COMPLETION_TEXT_MAX_CHARS, completionRecord } from "./model-usage-journal";
import {
	classifyPreciseStop,
	extractPreciseTurnFacts,
	PRECISE_MAX_CORRECTIONS,
	type PreciseStopVerdict,
} from "./precise-stop-classifier";
import {
	assistantTurnProducedOutput,
	isEmptyAssistantStop,
	isEmptyErrorTurn,
	isUserAuthoredMessage,
	operatorTitleText,
} from "./messages";
import {
	type ActiveRetryFallbackState,
	calculateRetryBackoffDelayMs,
	findRetryFallbackCandidates,
	formatRetryFallbackBaseSelector,
	formatRetryFallbackSelector,
	getRetryFallbackChains,
	getRetryFallbackRevertPolicy,
	parseRetryFallbackSelector,
	type RetryFallbackChains,
	type RetryFallbackResolutionContext,
	type RetryFallbackSelector,
	resolveRetryFallbackChainKey,
	retryFallbackAdmits,
	type ServingModel,
	type PreferredModel,
	validateRetryFallbackChains,
} from "./retry-fallback-chains";
import {
	describeFallbackCause,
	describeUsageFallback,
	earliestUsageReset,
	failedTurnFallbackCause,
	type RetryFallbackCause,
} from "./retry-fallback-reason";
import { demotedReasoningRefusals } from "./provider-refusal";
import {
	type CustomEntry,
	type CustomMessageEntry,
	EPHEMERAL_MODEL_CHANGE_ROLE,
	type ServiceTierChangeEntry,
	type ThinkingLevelChangeEntry,
	type SessionEntry,
} from "./session-entries";
import { USER_TODO_EDIT_CUSTOM_TYPE } from "../tools/todo";
import type { SessionManager } from "./session-manager";
import { isUserQueuedMessage } from "./queued-messages";
import { sameMessageContent, sessionMessagePersistenceKey } from "./turn-persistence";
import { journalJudgmentUsage, judgeGateOpen } from "../judgment";
import { classifyUnexpectedStop, isUnexpectedStopCandidate } from "./unexpected-stop-classifier";
import { UsageResetWait } from "./usage-reset-wait";
import {
	classifyYieldToAsk,
	extractYieldAskForm,
	extractYieldToAskTurn,
	formatYieldAskAnswer,
	YIELD_TO_ASK_EXTRACT_TIMEOUT_MS,
	YIELD_TO_ASK_JUDGE_TIMEOUT_MS,
	YIELD_TO_ASK_MAX_PER_TURN,
} from "./yield-to-ask";

import {
	cfgFeaturesUnexpectedStopDetection,
	cfgFeaturesYieldToAsk,
	cfgRetry,
	cfgRetryEnabled,
	cfgRetryMaxDelayMs,
	cfgRetryModelFallback,
	cfgRetryUsageAwareFallback,
	cfgRetryUsageReservePct,
	cfgRetryUsageReservePolicy,
} from "./settings";

const UNEXPECTED_STOP_MAX_RETRIES = 3;
// Gateway-routed judges can take ~12s (observed: bifrost judge YES at 12.2s
// while the client aborted at 4s, dropping the verdict and skipping the nudge).
// Matches the 15s judgment-adjacent budgets (auth-gateway strict probe,
// auto-graph pick) so a slow-but-healthy verdict still lands.
const UNEXPECTED_STOP_TIMEOUT_MS = 15_000;
const EMPTY_STOP_MAX_RETRIES = 3;
const MALFORMED_FUNCTION_CALL_MAX_RETRIES = 3;
/** Every attempt is a full billed generation, and a schema the model keeps missing rarely starts matching. */
const SCHEMA_ENFORCEMENT_MAX_RETRIES = 3;
const STREAM_STALL_CONTINUE_MAX_RETRIES = 3;
const GENERIC_ABORT_MAX_RETRIES = 2;
const SIBLING_UNBLOCK_BUFFER_MS = 1_000;
/** Bounds best-effort usage-limit bookkeeping so a stalled report or sibling probe cannot hold the terminal agent_end event. */
const USAGE_LIMIT_BOOKKEEPING_TIMEOUT_MS = 3_000;
const NON_WHITESPACE_RE = /\S/;
const USAGE_PREFLIGHT_BLOCKED_PREFIX = "Usage preflight blocked:";
const STREAM_STALL_ERROR_RE = /stream stall/i;
const HTTP2_STREAM_RESET_ERROR_RE =
	/stream closed with error code\s+nghttp2_(?:internal_error|refused_stream)|nghttp2_(?:internal_error|refused_stream)|HTTP2(?:StreamReset|RefusedStream)/i;
// Gateway/provider closes a stream mid-generation without its terminal chunk
// (openai-completions "finish_reason", openai/azure responses "terminal
// response event", Codex "terminal completion event", Cursor "turnEnded" —
// an HTTP/2 reset can settle as the stream end rather than the RST error).
// Same transport-failure class as the stall/reset entries: retriable, and
// eligible for preserved-turn continuation on resolved tool turns.
const PREMATURE_STREAM_CLOSE_ERROR_RE =
	/(?:stream closed before a (?:finish_reason|terminal response event)|Codex stream ended before terminal completion event|Cursor stream ended before turnEnded)/i;
// A gateway's in-band error frame standing in for a cut upstream stream
// (`code=upstream_stream_truncated`, as Codex and Anthropic diagnostics render
// it): the transport, not the model, ended the turn.
const GATEWAY_STREAM_TRUNCATION_ERROR_RE = /\bcode=upstream_stream_truncated\b/;

/**
 * Bare abort sentinels with no provider reason: our own `"Request was aborted"`
 * plus Node/Bun `AbortError`s (`"The operation was aborted"`) surfaced by
 * transports when an internal (non-caller) abort fires.
 */
const GENERIC_ABORT_MESSAGES: Record<string, true> = {
	"Request was aborted": true,
	"Request was aborted.": true,
	"The operation was aborted": true,
	"The operation was aborted.": true,
};

function hasNonWhitespace(value: string): boolean {
	return NON_WHITESPACE_RE.test(value);
}

/**
 * End of the conversation in `messages`, before trailing context-only messages:
 * eval runtime snapshots (appended at startup and on display-context rebuilds),
 * deliveries folded in without a turn — e.g. an `async-result` landing while a
 * user interrupt suppresses auto-resume — and rows kept out of context (`!!`
 * runs, excluded extension rows). They trail a failed turn without ending it.
 * A user-authored custom prompt that reaches the model is conversation.
 */
function conversationEnd(messages: readonly AgentMessage[]): number {
	let end = messages.length;
	while (end > 0) {
		const message = messages[end - 1];
		if (!isExcludedFromContext(message) && (message.role !== "custom" || isUserAuthoredMessage(message))) break;
		end--;
	}
	return end;
}

function syntheticToolResultTailStart(messages: readonly AgentMessage[]): number {
	let index = conversationEnd(messages);
	while (index > 0 && isSyntheticToolResultMessage(messages[index - 1])) {
		index--;
	}
	return index;
}

/**
 * Index of the assistant turn ending at `tail` (a context index), looking back
 * over the synthetic results the loop paired with its unrun tool calls. A real
 * result means a call ran, so a mixed tail never resolves to the turn.
 */
function failedTurnStart(messages: readonly AgentMessage[], tail: number): number {
	let index = tail;
	while (index > 0 && isSyntheticToolResultMessage(messages[index])) index--;
	const assistant = messages[index];
	if (index === tail || assistant?.role !== "assistant") return index;
	const callIds = new Set(assistant.content.flatMap(block => (block.type === "toolCall" ? [block.id] : [])));
	for (let i = index + 1; i <= tail; i++) {
		const result = messages[i];
		if (result.role !== "toolResult" || !callIds.has(result.toolCallId)) return tail;
	}
	return index;
}

function retryableAssistantTurnEnd(messages: readonly AgentMessage[]): number | undefined {
	const turnEnd = syntheticToolResultTailStart(messages);
	const message = messages[turnEnd - 1];
	if (message?.role !== "assistant") return undefined;
	if (message.stopReason !== "error" && message.stopReason !== "aborted") return undefined;
	return turnEnd;
}
/** An assistant turn cut off before any text or tool call; no provider replays it. */
function isCutOffAssistant(message: AgentMessage): boolean {
	return message.role === "assistant" && shouldDropTruncatedThinkingOnlyAssistant(message);
}

/**
 * The last prompt in `messages[0, end)` that no replayed assistant turn has
 * answered yet: a user prompt, or the operator's `.`/`c` continue directive.
 */
function unansweredPrompt(messages: readonly AgentMessage[], end: number): AgentMessage | undefined {
	for (let index = end - 1; index >= 0; index--) {
		const message = messages[index];
		if (message.role === "assistant") {
			if (!isCutOffAssistant(message)) return undefined;
		} else if (isUserQueuedMessage(message) || (message.role === "developer" && message.userInitiated === true)) {
			return message;
		}
	}
	return undefined;
}

/** A result the loop wrote for a call it skipped rather than ran: a pending soft tool requirement refused it, so nothing failed. */
function isSkippedToolResult(message: AgentMessage): boolean {
	return isSyntheticToolResultMessage(message) && message.details?.source === "assistant_stop_skipped";
}

/** Whether `messages` ends in a failed/aborted turn whose most recent activity was a tool call. */
function abortedToolCallTail(messages: readonly AgentMessage[]): boolean {
	const turnEnd = retryableAssistantTurnEnd(messages);
	if (turnEnd === undefined) return false;
	// Synthetic tool results only ever trail a turn that emitted tool calls.
	if (isSyntheticToolResultMessage(messages[turnEnd])) return true;
	const beforeTurn = messages[turnEnd - 2];
	return beforeTurn?.role === "toolResult" && beforeTurn.isError === true && !isSkippedToolResult(beforeTurn);
}
/**
 * Index of the first trailing failed tool result to strip for a tool replay,
 * or undefined when the tail does not qualify.
 *
 * Qualifies when the transcript ends in a fully failed/aborted tool batch
 * whose anchor assistant turn completed with runnable arguments
 * (`toolUse`/`stop`) — optionally followed by an aborted boundary with no tool
 * calls of its own (a live Esc; a restored session has already dropped it).
 * Stripping from the returned index leaves that assistant as the transcript
 * tail, which `Agent.continue()` resumes by re-executing the calls. A
 * partially successful batch never qualifies: re-running a completed call
 * would repeat its side effects. Synthetic placeholder tails never qualify
 * either — their anchor is the aborted turn itself and its arguments may be
 * truncated, so those are re-generated via a fresh model call instead. Nor
 * does a batch the loop skipped rather than ran (a pending soft tool
 * requirement refused it): replaying it would run what the loop refused. Nor
 * does a tail carrying a delivery other than an eval snapshot: the strip
 * would erase it from history, while a fresh model call keeps it in context.
 */
function toolReplayStart(messages: readonly AgentMessage[]): number | undefined {
	let end = conversationEnd(messages);
	for (let i = end; i < messages.length; i++) {
		if (!isEvalStateContext(messages[i])) return undefined;
	}
	const tail = messages[end - 1];
	if (tail?.role === "assistant") {
		if (tail.stopReason !== "aborted" && tail.stopReason !== "error") return undefined;
		if (tail.content.some(block => block.type === "toolCall")) return undefined;
		end -= 1;
	}
	let start = end;
	while (start > 0 && messages[start - 1].role === "toolResult") start--;
	if (start === end) return undefined;
	const anchor = messages[start - 1];
	if (anchor?.role !== "assistant") return undefined;
	if (anchor.stopReason !== "toolUse" && anchor.stopReason !== "stop") return undefined;
	const callIds = new Set<string>();
	for (const block of anchor.content) {
		if (block.type === "toolCall") callIds.add(block.id);
	}
	if (end - start !== callIds.size) return undefined;
	for (let i = start; i < end; i++) {
		const result = messages[i];
		if (result.role !== "toolResult" || result.isError !== true || !callIds.has(result.toolCallId)) {
			return undefined;
		}
		if (isSkippedToolResult(result)) return undefined;
	}
	return start;
}

/**
 * Newest `service_tier_change` inside the doomed entry's subtree, if any. A user
 * tier choice (e.g. `/fast` off) landing while a rollback's synchronization
 * awaited sits inside that subtree and `discardEntryDurably()` only reparents
 * direct metadata children, so the newest entry must be re-journaled on the
 * surviving branch or a resume restores the pre-rollback tier.
 */
function newestSubtreeServiceTier(sessionManager: SessionManager, entryId: string): ServiceTierChangeEntry | undefined {
	if (typeof sessionManager.getEntries !== "function" || typeof sessionManager.getEntry !== "function") {
		return undefined;
	}
	const root = sessionManager.getEntry(entryId);
	if (!root) return undefined;
	// Descendants of `entryId` via the parent chain, in journal order.
	const descendantIds = new Set([entryId]);
	let grew = true;
	while (grew) {
		grew = false;
		for (const entry of sessionManager.getEntries()) {
			if (!descendantIds.has(entry.id) && entry.parentId != null && descendantIds.has(entry.parentId)) {
				descendantIds.add(entry.id);
				grew = true;
			}
		}
	}
	let newest: ServiceTierChangeEntry | undefined;
	for (const entry of sessionManager.getEntries()) {
		if (entry.id !== entryId && descendantIds.has(entry.id) && entry.type === "service_tier_change") {
			newest = entry;
		}
	}
	return newest;
}

/**
 * Re-journal a preserved tier choice on the surviving branch only when no newer
 * tier entry has already survived there. A user tier selection landing while
 * `discardEntryDurably()` awaited appends its own entry (or is reparented as a
 * direct metadata child) onto the surviving branch, so replaying the preserved
 * snapshot on top of it would journal the older choice last and a resume would
 * restore it over the user's newer selection. Journal order is the comparison
 * surface — the append path has no monotonic clock — and the preserved entry is
 * excluded by object identity because it lived in the discarded subtree.
 */
function rejournalledTierIsStale(sessionManager: SessionManager, preserved: ServiceTierChangeEntry): boolean {
	if (typeof sessionManager.getEntries !== "function") return false;
	const entries = sessionManager.getEntries();
	// Journal order is the only comparison surface. Only entries the surviving
	// branch appended AFTER the preserved one count as a newer surviving choice:
	// older entries predate the preserved selection, and entries inside the
	// discarded subtree are still visible in the in-memory journal but will not
	// survive the discard, so neither may suppress re-journaling.
	const preservedIndex = entries.indexOf(preserved);
	const startIndex = preservedIndex === -1 ? 0 : preservedIndex + 1;
	for (let i = startIndex; i < entries.length; i++) {
		const entry = entries[i];
		if (entry !== preserved && entry.type === "service_tier_change") return true;
	}
	return false;
}

/** Type guard for the persisted user todo-edit entries a rollback must preserve. */
function isUserTodoEditEntry(entry: SessionEntry): entry is CustomEntry {
	return entry.type === "custom" && entry.customType === USER_TODO_EDIT_CUSTOM_TYPE;
}

/**
 * `user_todo_edit` custom entries inside the doomed entry's subtree, in journal
 * order. An RPC `set_todos` update landing while a rollback's
 * `syncAfterModelChange()` awaited sits inside that subtree, and
 * `discardEntryDurably()` reparents only direct metadata children, so the
 * accepted edits would fall off the active branch and `TodoTracker` would
 * reload the pre-rollback list, losing the user's changes on resume.
 */
function subtreeUserTodoEdits(sessionManager: SessionManager, entryId: string): CustomEntry[] {
	if (typeof sessionManager.getEntries !== "function" || typeof sessionManager.getEntry !== "function") {
		return [];
	}
	const root = sessionManager.getEntry(entryId);
	if (!root) return [];
	// Descendants of `entryId` via the parent chain, in journal order.
	const descendantIds = new Set([entryId]);
	let grew = true;
	while (grew) {
		grew = false;
		for (const entry of sessionManager.getEntries()) {
			if (!descendantIds.has(entry.id) && entry.parentId != null && descendantIds.has(entry.parentId)) {
				descendantIds.add(entry.id);
				grew = true;
			}
		}
	}
	const edits: CustomEntry[] = [];
	for (const entry of sessionManager.getEntries()) {
		if (entry.id !== entryId && descendantIds.has(entry.id) && isUserTodoEditEntry(entry)) {
			edits.push(entry);
		}
	}
	return edits;
}

/**
 * Whether any `user_todo_edit` already survived the discard after the newest
 * preserved one: a user edit landing while `discardEntryDurably()` awaited
 * appends its own surviving entry, so replaying the preserved snapshot over it
 * would restore an older list on resume.
 */
function preservedTodoEditsAreStale(sessionManager: SessionManager, preserved: CustomEntry[]): boolean {
	if (preserved.length === 0 || typeof sessionManager.getEntries !== "function") return false;
	const entries = sessionManager.getEntries();
	const preservedSet = new Set(preserved.map(entry => entry.id));
	let newestIndex = -1;
	for (let i = 0; i < entries.length; i++) {
		if (preservedSet.has(entries[i].id)) newestIndex = i;
	}
	for (let i = newestIndex + 1; i < entries.length; i++) {
		if (!preservedSet.has(entries[i].id) && isUserTodoEditEntry(entries[i])) return true;
	}
	return false;
}

/**
 * Newest `thinking_level_change` inside the doomed entry's subtree, in journal
 * order. A user effort selection landing while a restore's synchronization
 * awaited sits inside that subtree, and `discardEntryDurably()` reparents only
 * direct metadata children, so the newer selection must be re-journaled on the
 * surviving branch or a resume restores the cancelled transaction's saved
 * level over it.
 */
/**
 * Rebuild the journaled value for a preserved `model_preset` entry: its preset
 * name plus any role / default-thinking-level edits it carried, so a
 * re-journal replays the full accepted choice instead of only the preset name.
 * Returns `null` for an edit recorded on no preset with no accompanying edits.
 */
function restoredPresetValue(entry: SessionEntry): SessionModelPreset | null {
	const presetEntry = entry as Extract<SessionEntry, { type: "model_preset" }>;
	const restored: SessionModelPreset = {};
	if (presetEntry.preset !== null) restored.preset = presetEntry.preset;
	if (presetEntry.roles !== undefined) restored.roles = presetEntry.roles;
	if (presetEntry.defaultThinkingLevel !== undefined) restored.defaultThinkingLevel = presetEntry.defaultThinkingLevel;
	return Object.keys(restored).length === 0 ? null : restored;
}

/**
 * Newest `model_preset` inside the doomed entry's subtree, if any. A preset
 * edit (`editSessionModelRole()` or an SDK `setModelPreset()`) landing while a
 * rollback's synchronization awaited is journaled below that subtree's thinking
 * entry, and `discardEntryDurably()` reparents only direct metadata children,
 * so the entry would fall off the active branch and a resume would restore the
 * pre-rollback preset, losing the user's accepted preset or role edit.
 */
function newestSubtreeModelPreset(sessionManager: SessionManager, entryId: string): SessionEntry | undefined {
	if (typeof sessionManager.getEntries !== "function" || typeof sessionManager.getEntry !== "function") {
		return undefined;
	}
	const root = sessionManager.getEntry(entryId);
	if (!root) return undefined;
	// Descendants of `entryId` via the parent chain, in journal order.
	const descendantIds = new Set([entryId]);
	let grew = true;
	while (grew) {
		grew = false;
		for (const entry of sessionManager.getEntries()) {
			if (!descendantIds.has(entry.id) && entry.parentId != null && descendantIds.has(entry.parentId)) {
				descendantIds.add(entry.id);
				grew = true;
			}
		}
	}
	let newest: SessionEntry | undefined;
	for (const entry of sessionManager.getEntries()) {
		if (entry.id !== entryId && descendantIds.has(entry.id) && entry.type === "model_preset") {
			newest = entry;
		}
	}
	return newest;
}

/**
 * Whether any `model_preset` entry already survived the discard after the
 * newest preserved one: a preset edit landing while `discardEntryDurably()`
 * awaited appends its own surviving entry, so replaying the preserved snapshot
 * over it would restore the older preset on resume. Journal order is the
 * comparison surface, and the preserved entry is excluded by object identity
 * because it lived in the discarded subtree.
 */
function rejournalledPresetIsStale(sessionManager: SessionManager, preserved: SessionEntry): boolean {
	// `discardEntryDurably()` reparents direct metadata children, so a preserved
	// entry appended at the subtree's leaf can survive the discard on the active
	// branch; re-journaling it again would duplicate the choice. A survived entry
	// already owns the journal, so treat it as stale (no re-journal needed).
	if (typeof (sessionManager as unknown as { getBranch?: () => SessionEntry[] }).getBranch === "function") {
		if (sessionManager.getBranch().some(entry => entry.id === preserved.id)) return true;
	}
	if (typeof sessionManager.getEntries !== "function") return false;
	const entries = sessionManager.getEntries();
	const preservedIndex = entries.indexOf(preserved);
	const startIndex = preservedIndex === -1 ? 0 : preservedIndex + 1;
	for (let i = startIndex; i < entries.length; i++) {
		if (entries[i] !== preserved && entries[i].type === "model_preset") return true;
	}
	return false;
}

function newestSubtreeThinkingLevel(
	sessionManager: SessionManager,
	entryId: string,
): ThinkingLevelChangeEntry | undefined {
	if (typeof sessionManager.getEntries !== "function" || typeof sessionManager.getEntry !== "function") {
		return undefined;
	}
	const root = sessionManager.getEntry(entryId);
	if (!root) return undefined;
	// Descendants of `entryId` via the parent chain, in journal order.
	const descendantIds = new Set([entryId]);
	let grew = true;
	while (grew) {
		grew = false;
		for (const entry of sessionManager.getEntries()) {
			if (!descendantIds.has(entry.id) && entry.parentId != null && descendantIds.has(entry.parentId)) {
				descendantIds.add(entry.id);
				grew = true;
			}
		}
	}
	let newest: ThinkingLevelChangeEntry | undefined;
	for (const entry of sessionManager.getEntries()) {
		if (entry.id !== entryId && descendantIds.has(entry.id) && entry.type === "thinking_level_change") {
			newest = entry;
		}
	}
	return newest;
}

/**
 * Whether any `thinking_level_change` already survived the discard after the
 * newest preserved one: a user effort selection landing while
 * `discardEntryDurably()` awaited appends its own surviving entry, so
 * replaying the preserved level over it would restore an older choice on
 * resume. Journal order is the comparison surface, and the preserved entry is
 * excluded by object identity because it lived in the discarded subtree.
 */
function rejournalledLevelIsStale(sessionManager: SessionManager, preserved: ThinkingLevelChangeEntry): boolean {
	if (typeof sessionManager.getEntries !== "function") return false;
	const entries = sessionManager.getEntries();
	const preservedIndex = entries.indexOf(preserved);
	const startIndex = preservedIndex === -1 ? 0 : preservedIndex + 1;
	for (let i = startIndex; i < entries.length; i++) {
		const entry = entries[i];
		if (entry !== preserved && entry.type === "thinking_level_change") return true;
	}
	return false;
}

/** Result shape shared with automatic maintenance recovery. */
export interface RecoveryCompactionResult {
	continuationScheduled: boolean;
	automaticContinuationBlocked?: boolean;
	historyRewritten?: boolean;
}

type RequestBodyReadTimeoutRecovery = "not-applicable" | "handled-retry" | "handled-terminal";

/**
 * Where streamed text goes: `buffered` until the run settles, `committed` as it streams, or `discardable`: streamed
 * to a consumer that drops a failed attempt (`--mode json`), so it does not block a replay.
 */
export type TextOutputSink = "buffered" | "committed" | "discardable";

/**
 * Whether the model's output never matched a strict tool schema (Anthropic
 * `schema_enforcement_failed`), so nothing in the turn may run. The reason moves
 * to `category` when the agent loop drops an unfinished call.
 */
function isSchemaEnforcementFailure({ stopDetails }: AssistantMessage): boolean {
	return stopDetails?.type === "schema_enforcement_failed" || stopDetails?.category === "schema_enforcement_failed";
}

/** Capabilities borrowed from the owning AgentSession. */
export interface TurnRecoveryHost {
	agent: Agent;
	sessionManager: SessionManager;
	settings: Settings;
	modelRegistry: ModelRegistry;
	configWarnings: string[];
	model(): Model | undefined;
	/**
	 * Whether the live context fits `model`'s usable window. `excludedMessage`
	 * identifies a failed assistant turn that will be removed before retrying, so
	 * selection judges the request that will actually be sent. See
	 * `SessionMaintenance.contextFitsModel`.
	 */
	contextFitsModel(model: Model, excludedMessage?: AssistantMessage): boolean;
	textOutput(): TextOutputSink;
	thinkingLevel(): ThinkingLevel | undefined;
	configuredThinkingLevel(): ConfiguredThinkingLevel | undefined;
	setThinkingLevel(level: ConfiguredThinkingLevel | undefined): void;
	/** Hard per-session effort ceiling on `model`; fallback recovery must never raise thinking above it. */
	thinkingLevelCeiling(model: Model): Effort | undefined;
	/** The session never switches to a retry fallback model (a per-call `model` subagent). */
	modelFallbackDisabled?(): boolean;
	isDisposed(): boolean;
	isStreaming(): boolean;
	isCompacting(): boolean;
	abortInProgress(): boolean;
	streamingEditAbortTriggered(): boolean;
	promptGeneration(): number;
	promptSequence(): number;
	/**
	 * Live post-prompt abort signal; aborted when the user interrupts (Esc),
	 * the turn is superseded, or the session is torn down. The unexpected-stop
	 * judge wait links its timeout to this signal so a slow verdict never
	 * blocks the abort drain. Optional so partial test stubs that never reach
	 * the judge path need not provide it.
	 */
	unexpectedStopAbortSignal?(): AbortSignal;
	sessionId(): string;
	emitSessionEvent(event: AgentSessionEvent, options?: { detachExtensions?: boolean }): Promise<void>;
	scheduleAgentContinue(
		options: AgentContinueOptions & {
			source: string;
			delayMs?: number;
			generation?: number;
			shouldContinue?: () => boolean;
			/** Called when the scheduled continuation is dropped without running. */
			onSkip?: () => void;
			onError?: (error: unknown) => void;
		},
	): void;
	waitForSessionMessagePersistence(message: AssistantMessage): Promise<void>;
	appendSessionMessage(message: AssistantMessage): void;
	persistedAssistantEntryId(message: AssistantMessage): string | undefined;
	sessionMessageAlreadyPersisted(message: AssistantMessage): boolean;
	setModelWithProviderSessionReset(model: Model): Promise<void>;
	/** Edit mode resolved for the active model and settings, captured before a fallback swap. */
	resolveActiveEditMode(): EditModeSetting;
	/**
	 * Makes the new model's request head current after a swap: its kept head while its cache is
	 * warm (a return from a fallback hop), else a fold for it.
	 */
	reconcileHead(): Promise<void>;
	/** A forced head-fold event (account failover): held head changes fold at the next request. */
	forceHeadFold(): Promise<void>;
	resetCurrentResponsesProviderSession(reason: string): void;
	/**
	 * Spend an eligible saved reset for the blocked provider pool.
	 * `activeBlockUnblockAtMs` is the absolute unblock time parsed from the live
	 * usage-limit error and never substitutes for live grant eligibility.
	 */
	maybeAutoRedeemReset(activeBlockUnblockAtMs?: number): Promise<ResetRecoveryResult>;
	runAutoCompaction(
		reason: "overflow" | "threshold" | "idle" | "incomplete",
		willRetry: boolean,
		options?: {
			autoContinue?: boolean;
			triggerContextTokens?: number;
			suppressContinuation?: boolean;
			suppressHandoff?: boolean;
			phase?: CodexCompactionContext["phase"];
			terminalTextAnswer?: boolean;
			/** Skip `snapcompact` — a byte/payload-limit 413 recovery must not
			 *  retry with an even larger, media-heavy request (#11482). */
			excludeMediaMethods?: boolean;
		},
	): Promise<RecoveryCompactionResult>;
	shakeForRequestBodyReadTimeout(generation: number): Promise<boolean>;
	/** Run a persisted leaf move, carrying the bash state and the live model preset to where the branch continues. */
	withBranchTransition<T>(operation: () => T): T;
	preciseModeEnabled?(): boolean;
	canPromptYieldAsk?(): boolean;
	yieldAskUI?(): ExtensionUIContext | undefined;
	agentKind?(): "main" | "sub";
	hasQueuedMessages?(): boolean;
	runEphemeralTurn?(args: EphemeralTurnOptions): Promise<EphemeralTurnResult>;
	ephemeralMaxTokensPreservesRequest?(): boolean;
	emitNotice?(level: "info" | "warning" | "error", message: string, source?: string): void;
}

/** Result of inspecting a text-only turn end for a prose yield that belongs in an interactive `ask` form. */
export type YieldToAskOutcome = "handled" | "superseded" | "pass";

/** Construction-time retry state restored from model selection. */
export interface TurnRecoveryOptions {
	initialRetryFallback?: InitialRetryFallbackState;
	/** Skip construction-time fallback-chain validation; the owner runs {@link TurnRecovery.validateRetryFallbackChains}. */
	deferFallbackChainValidation?: boolean;
	/**
	 * Override for the unexpected-stop judge verdict budget (default 15s).
	 * Test seam so the slow-verdict boundary runs in milliseconds instead of
	 * seconds; production never sets it.
	 */
	unexpectedStopJudgeTimeoutMs?: number;
}

type PendingRetryError = {
	entryId: string;
	persistenceKey: string;
	recovery: AssistantRetryRecoveryKind;
	attempt: number;
	note: string;
};

/** How a retry saga's pending error entries are annotated when it closes. */
type RetryErrorCompletion = { status: "recovered"; supersedingMessage: AssistantMessage } | { status: "superseded" };

/** The `auto_retry_end` a closing retry saga publishes; its `retryErrors` come from the close itself. */
type RetrySagaEnd = Omit<Extract<AgentSessionEvent, { type: "auto_retry_end" }>, "type" | "retryErrors">;

/** How {@link TurnRecovery.handleRetryableError} may recover a failed turn. */
type RetryPolicyOptions = {
	allowModelFallback?: boolean;
	fireworksFastFallback?: boolean;
	hardErrorFallback?: boolean;
	preserveFailedTurn?: boolean;
};

type UsageLimitOutcome = {
	switchedCredential: boolean;
	retryAfterMs: number;
	retryAtMs: number | undefined;
	blockedUntilMs: number | undefined;
	priorBlockedUntilMs: number | undefined;
	priorBlockedUntilTimed: boolean | undefined;
	reportResetAtMs: number | undefined;
};

/** Request-time provider for the main Agent; not serialized into session history. */
export const kUsageLimitRequestProvider = Symbol("usage-limit-request-provider");
type IssuedProviderAssistantMessage = AssistantMessage & { [kUsageLimitRequestProvider]?: string };

/** Owns terminal-stop recovery, automatic retries, and fallback routing. */
export class TurnRecovery {
	readonly #host: TurnRecoveryHost;
	readonly #unexpectedStopJudgeTimeoutMs: number;
	#retryAbortController: AbortController | undefined;
	#retryAttempt = 0;
	/**
	 * `abortRetry()` reached an open saga outside a wait (before its backoff, with its
	 * continuation queued, or with the retried request in flight): no further attempt
	 * may start. Reset when the next saga starts.
	 */
	#retryCancelRequested = false;
	/** Identifies the latest scheduled retry continuation; a newer one or a new saga invalidates it. */
	#retryContinuation = 0;
	#closingRetry: { settled: Promise<void>; releaseExtensionWait: () => void } | undefined;
	/** Fallback candidates the context-fit guard skipped while handling the current retryable error. */
	#contextFitRejections: string[] = [];
	#genericAbortStreak = 0;
	/**
	 * Selectors a classifier refusal has already moved off in the current retry saga; see the walk
	 * bound below. Cleared in `resolveRetry()`, which every end of a saga goes through (an answer,
	 * the exhausted budget, a cancelled wait, an abort), so no turn inherits another turn's walk.
	 */
	readonly #refusalWalkTried = new Set<string>();
	/**
	 * Routed model and effective thinking level a fallback hop has already left
	 * in the current retry saga (see {@link #fallbackWalkKey}). A failed model's
	 * suppression cooldown can expire while the saga is still running, so a
	 * chain that points back at it (`A -> B -> A`) would be walked again; each
	 * switch also resets the retry budget, so the budget alone cannot end that
	 * walk. Cleared in `resolveRetry()`, which every end of a saga goes through.
	 */
	readonly #fallbackWalkTried = new Set<string>();
	/** Per-model account walk allowance, snapshotted once and cleared when the retry saga ends. */
	readonly #accountPolicyRotationsRemaining = new Map<string, number>();
	#requestBodyReadTimeoutRecoveryPromptSequence: number | undefined;
	#retryPromise: Promise<void> | undefined;
	#retryResolve: (() => void) | undefined;
	#activeRetryFallback: ActiveRetryFallbackState | undefined;
	#fallbackGeneration = 0;
	/** Generation epoch produced by the latest effort-only external selection, when still current. */
	#effortOnlyGeneration: number | undefined;
	#activeFallbackCreditRedemption?: {
		targetSelector: string;
		handle: AnthropicFallbackCreditHandle;
	};
	#usageReserveApproval: { model: string; sessionId: string } | undefined;
	#pendingRetryErrors: PendingRetryError[] = [];
	#usageLimitOutcomes = new WeakMap<AssistantMessage, Promise<UsageLimitOutcome>>();
	/** Latest known unblock time (epoch ms) of a usage-limit failure, by provider; never a heuristic guess. */
	#usageLimitResetAt = new Map<string, number>();
	#emptyStopRetryCount = 0;
	#unexpectedStopRetryCount = 0;
	#preciseCorrectionCount = 0;
	#lastPrecisePrediction: string | undefined;
	#yieldAskCount = 0;
	#yieldAskAbortController: AbortController | undefined;
	#malformedFunctionCallRetryCount = 0;
	#streamStallContinueCount = 0;
	#acceptTerminalEmptyStopForPrompt = false;
	// Three fields sit near the word "serve" and are deliberately distinct:
	// `#activeRetryFallback.served` gates the one-shot `retry_fallback_succeeded`
	// event for the current arm, `#fallbackRouted` says how the CURRENT model was
	// reached, and `#lastServed` is the session's attribution. A fallback flipping
	// to served does not by itself move attribution — only a settled turn does.
	/**
	 * Attribution of the newest turn that produced output, tagged with the
	 * session it belongs to. A switch changes the session id even when both
	 * sessions are unsaved and their file paths are `undefined`.
	 */
	#lastServed: { attribution: ServingModel; sessionId: string } | undefined;
	/**
	 * Identity of the model an explicit pick moved the session to, until a turn
	 * settles; anchored like {@link #lastServed}. It never moves attribution:
	 * {@link servingModel} adds it as `picked` while the session still runs it.
	 */
	#picked: { identity: string; sessionId: string } | undefined;
	/** Memoized {@link servingModel} answer carrying {@link #picked}. */
	#pickedCache:
		| { base: ServingModel; model: Model; level: ThinkingLevel | undefined; value: ServingModel }
		| undefined;
	/**
	 * Session whose current model was reached by fallback routing rather than by
	 * the configured primary, or `undefined` when it was not. Tracked separately
	 * from {@link #activeRetryFallback} because the Fireworks Fast degrade swaps
	 * models without arming a chain, and anchored like {@link #lastServed}:
	 * switching transcripts in place must not describe a fresh session's model
	 * with how the previous one was routed.
	 */
	#fallbackRoutedFor: string | undefined;
	/**
	 * Session whose requests leave other models' reasoning out instead of
	 * replaying it as text, after a `reasoning_extraction` refusal of a request
	 * that carried it. Anchored like {@link #fallbackRoutedFor}.
	 */
	#demotedReasoningOmittedFor: string | undefined;
	/**
	 * `provider/id` of models that refused other models' reasoning in that
	 * session. Models the catalog marks as running the classifier are covered by
	 * policy; this covers the rest, such as Claude behind a gateway id the
	 * taxonomy does not recognize.
	 */
	#demotedReasoningRefusedModels = new Set<string>();
	/**
	 * Session whose branch was last checked for such a refusal, so a resumed
	 * session restores {@link #demotedReasoningOmittedFor} once instead of
	 * resending the reasoning and paying for the same refusal again.
	 */
	#demotedReasoningRestoredFor: string | undefined;
	/**
	 * Model that already retried a reasoning-extraction refusal in this saga.
	 */
	#reasoningRefusalRetriedModel?: Model;
	/** Memoized bootstrap answer, for the window before anything has served. */
	#bootstrapCache:
		| { model: Model; level: ThinkingLevel | undefined; routed: boolean; value: ServingModel }
		| undefined;
	/**
	 * Fallback-chain warnings pushed to `configWarnings` by startup validation,
	 * tracked so a post-discovery re-check can retract the ones discovery
	 * resolved (#10048).
	 */
	#fallbackChainWarnings = new Set<string>();
	/** Whether startup validation deferred any warning pending in-flight discovery (#10048). */
	#pendingDiscoveryDeferredValidation = false;
	/** Whether startup fallback-chain validation has run; later checks go through the post-discovery reconcile. */
	#fallbackChainsValidated = false;

	constructor(host: TurnRecoveryHost, options: TurnRecoveryOptions = {}) {
		this.#host = host;
		this.#unexpectedStopJudgeTimeoutMs = options.unexpectedStopJudgeTimeoutMs ?? UNEXPECTED_STOP_TIMEOUT_MS;
		if (options.initialRetryFallback) {
			this.#activeRetryFallback = {
				...options.initialRetryFallback,
				lastAppliedFallbackThinkingLevel: host.configuredThinkingLevel(),
				pinned: options.initialRetryFallback.pinned ?? false,
			};
			this.#markFallbackRouted();
		}
		if (!options.deferFallbackChainValidation) this.validateRetryFallbackChains();
	}

	/** Current automatic retry attempt. */
	get attempt(): number {
		return this.#retryAttempt;
	}

	/** Promise settled when the active retry saga finishes. */
	get retryPromise(): Promise<void> | undefined {
		return this.#retryPromise;
	}

	/** Whether the CURRENT session's model was reached by fallback routing. */
	get #fallbackRouted(): boolean {
		return (
			this.#fallbackRoutedFor !== undefined && this.#fallbackRoutedFor === this.#host.sessionManager.getSessionId()
		);
	}

	#markFallbackRouted(): void {
		this.#fallbackRoutedFor = this.#host.sessionManager.getSessionId();
	}

	/**
	 * Model this session's produced work is attributed to.
	 *
	 * A model switch is a routing decision, not evidence the target can produce
	 * anything: a candidate that errors on its first request produced none of the
	 * turns already in this session. So attribution only ever names a model that
	 * has settled a turn here, and a switch — into a fallback, back to a restored
	 * primary, or anywhere else — moves it only once the new model answers.
	 *
	 * Before anything has served there is no earlier work to miscredit, so the
	 * configured model is both the only available answer and a safe one.
	 */
	get servingModel(): ServingModel | undefined {
		const served = this.#lastServed;
		if (served && served.sessionId === this.#host.sessionManager.getSessionId()) {
			return this.#withPick(served.attribution);
		}
		const model = this.#host.model();
		if (!model) return undefined;
		// Polled per streaming event and per render, so the pre-first-turn window
		// must not format a selector on every call.
		const level = this.#host.thinkingLevel();
		const cached = this.#bootstrapCache;
		if (cached && cached.model === model && cached.level === level && cached.routed === this.#fallbackRouted) {
			return cached.value;
		}
		const value: ServingModel = {
			selector: formatRetryFallbackSelector(model, level),
			modelIdentity: formatModelStringWithRouting(model),
			thinkingLevel: level,
			isFallback: this.#fallbackRouted,
			contextWindow: model.contextWindow,
		};
		this.#bootstrapCache = { model, level, routed: this.#fallbackRouted, value };
		return value;
	}

	/**
	 * An explicit selection (model selector, `/switch`, `agent://<id>/model`) landed on the
	 * current model. Until it answers, {@link servingModel} still names the model that served
	 * and carries the pick as `picked`.
	 */
	notePickedModel(): void {
		const model = this.#host.model();
		this.#picked = model && {
			identity: formatModelStringWithRouting(model),
			sessionId: this.#host.sessionManager.getSessionId(),
		};
		this.#pickedCache = undefined;
	}

	/**
	 * `base` with the pending pick, while the session still runs the picked model and it is
	 * not the one that served. A fallback or automatic swap since the pick moved the session
	 * off it, so nothing picked is pending then.
	 */
	#withPick(base: ServingModel): ServingModel {
		const picked = this.#picked;
		const model = this.#host.model();
		if (!picked || !model || picked.sessionId !== this.#host.sessionManager.getSessionId()) return base;
		// Polled per streaming event and per render: format only when an input changed.
		const level = this.#host.thinkingLevel();
		const cached = this.#pickedCache;
		if (cached && cached.base === base && cached.model === model && cached.level === level) return cached.value;
		const identity = formatModelStringWithRouting(model);
		const value: ServingModel =
			identity !== picked.identity || identity === base.modelIdentity
				? base
				: {
						...base,
						picked: {
							selector: formatRetryFallbackSelector(model, level),
							modelIdentity: identity,
							thinkingLevel: level,
						},
					};
		this.#pickedCache = { base, model, level, value };
		return value;
	}

	/**
	 * Carries attribution onto a new session id that continues this conversation.
	 *
	 * The session-id anchor assumes a new id means an unrelated transcript, which
	 * holds for `/new` and for resuming something else. A fork breaks that
	 * assumption on purpose: it clones the transcript and keeps running the same
	 * recovery state under a fresh id. Dropping attribution there would bootstrap
	 * an unproven fallback as the primary and re-credit it with the work the
	 * previous model did — the very bug the anchor exists to prevent.
	 *
	 * Only state belonging to `previousSessionId` moves, so an id left behind by
	 * an earlier switch stays expired.
	 */
	reanchorServedAttribution(previousSessionId: string): void {
		const sessionId = this.#host.sessionManager.getSessionId();
		if (this.#lastServed?.sessionId === previousSessionId) {
			this.#lastServed = { ...this.#lastServed, sessionId };
		}
		if (this.#picked?.sessionId === previousSessionId) {
			this.#picked = { ...this.#picked, sessionId };
		}
		if (this.#fallbackRoutedFor === previousSessionId) {
			this.#fallbackRoutedFor = sessionId;
		}
		if (this.#demotedReasoningOmittedFor === previousSessionId) {
			this.#demotedReasoningOmittedFor = sessionId;
		}
	}

	/** Resets per-prompt recovery counters and terminal-stop acceptance. */
	resetForNewPrompt(): void {
		this.#emptyStopRetryCount = 0;
		this.#unexpectedStopRetryCount = 0;
		this.#preciseCorrectionCount = 0;
		this.#lastPrecisePrediction = undefined;
		this.#yieldAskCount = 0;
		this.#malformedFunctionCallRetryCount = 0;
		this.#streamStallContinueCount = 0;
		this.#acceptTerminalEmptyStopForPrompt = false;
		this.#activeFallbackCreditRedemption = undefined;
	}

	/** Resets precise-mode auto-correction tracking (on abort or mode exit). */
	resetPreciseCorrectionCount(): void {
		this.#preciseCorrectionCount = 0;
		this.#lastPrecisePrediction = undefined;
	}

	/** Sets whether one terminal empty stop is accepted for the current prompt. */
	setAcceptTerminalEmptyStop(accept: boolean): void {
		this.#acceptTerminalEmptyStopForPrompt = accept;
	}

	/** Consumes any queued Anthropic fallback credit handle for the retry turn. */
	consumeActiveFallbackCreditRedemption(targetModel?: Model): AnthropicFallbackCreditHandle | undefined {
		const active = this.#activeFallbackCreditRedemption;
		if (!active) return undefined;
		if (targetModel && `${targetModel.provider}/${targetModel.id}` !== active.targetSelector) {
			return undefined;
		}
		this.#activeFallbackCreditRedemption = undefined;
		if (Date.now() >= active.handle.expiresAt) {
			return undefined;
		}
		return active.handle;
	}

	/**
	 * Whether a request to `model` leaves other models' reasoning out of its
	 * input: this session turned it off after a refusal (in this process, or
	 * recorded on the branch it resumed), and `model`'s classifier refuses
	 * reasoning replayed as text, per the catalog or because it refused it.
	 */
	omitsDemotedReasoning(model: Model): boolean {
		const sessionManager = this.#host.sessionManager;
		const sessionId = sessionManager.getSessionId();
		if (this.#demotedReasoningRestoredFor !== sessionId) {
			this.#demotedReasoningRestoredFor = sessionId;
			const refusedModels = demotedReasoningRefusals(sessionManager.getBranchView());
			if (refusedModels.size > 0) {
				this.#demotedReasoningOmittedFor = sessionId;
				this.#demotedReasoningRefusedModels = refusedModels;
			}
		}
		return this.#omitsDemotedReasoningFor(model, sessionId);
	}

	#omitsDemotedReasoningFor(model: Model, sessionId: string): boolean {
		return (
			this.#demotedReasoningOmittedFor === sessionId &&
			(resolveCatalogPolicy(model).classifierCotExtraction === true ||
				this.#demotedReasoningRefusedModels.has(`${model.provider}/${model.id}`))
		);
	}

	/**
	 * Records which model produced this turn, re-arms the one-shot Responses
	 * request-body-timeout recovery, marks an active fallback as having served,
	 * then closes a successful retry saga and annotates recovered persisted
	 * errors.
	 */
	async onAssistantSettledSuccessfully(message: AssistantMessage): Promise<void> {
		if (!assistantTurnProducedOutput(message)) {
			return;
		}
		// A turn that produced output is forward progress: later history growth is
		// new, so the next exact full-replay body-read timeout gets its own single
		// shake-and-retry. Back-to-back timeouts never reach this point, so the
		// one-shot bound on an unchanged-request loop is unaffected.
		this.#requestBodyReadTimeoutRecoveryPromptSequence = undefined;
		const model = this.#host.model();
		if (model) {
			const level = this.#host.thinkingLevel();
			this.#lastServed = {
				attribution: {
					selector: formatRetryFallbackSelector(model, level),
					modelIdentity: formatModelStringWithRouting(model),
					thinkingLevel: level,
					isFallback: this.#fallbackRouted,
					contextWindow: model.contextWindow,
				},
				sessionId: this.#host.sessionManager.getSessionId(),
			};
			// The pick answered, or a later swap served instead: attribution is current again.
			this.#picked = undefined;
			this.#pickedCache = undefined;
		}
		// Independent of the retry saga below: a usage-aware fallback is applied
		// before a request without ever incrementing `#retryAttempt`, and it still
		// owns every turn it serves. Gating this on the saga left such a fallback
		// permanently unproven, hiding it from observers for the whole session.
		if (this.#activeRetryFallback && !this.#activeRetryFallback.served && model) {
			this.#activeRetryFallback.served = true;
			await this.#host.emitSessionEvent({
				type: "retry_fallback_succeeded",
				model:
					this.#lastServed?.attribution.selector ?? formatRetryFallbackSelector(model, this.#host.thinkingLevel()),
				role: this.#activeRetryFallback.role,
			});
		}
		if (this.#retryAttempt === 0) {
			return;
		}
		await this.#closeRetrySaga(
			{ success: true, attempt: this.#retryAttempt },
			{ retryErrors: { status: "recovered", supersedingMessage: message } },
		);
	}

	/** Closes a failed retry saga when no compaction continuation took ownership. */
	async onErrorSettledWithoutRetry(message: AssistantMessage, compaction: RecoveryCompactionResult): Promise<void> {
		if (message.stopReason !== "error" || this.#retryAttempt === 0 || compaction.continuationScheduled) return;
		const attempt = this.#retryAttempt;
		this.#retryAttempt = 0;
		await this.#host.emitSessionEvent({
			type: "auto_retry_end",
			success: false,
			attempt,
			finalError: message.errorMessage,
		});
		this.#clearPendingRetryErrors();
	}

	/** Persists an otherwise skipped terminal empty error turn. */
	persistTerminalEmptyErrorTurn(message: AssistantMessage): Promise<void> {
		return this.#persistTerminalEmptyErrorTurn(message);
	}

	/** Handles empty terminal assistant turns and schedules bounded recovery. */
	handleEmptyAssistantStop(message: AssistantMessage): Promise<"continue" | "terminal" | undefined> {
		return this.#handleEmptyAssistantStop(message);
	}

	/** Classifies suspicious terminal stops and schedules bounded recovery. */
	handleUnexpectedAssistantStop(message: AssistantMessage): Promise<boolean> {
		return this.#handleUnexpectedAssistantStop(message);
	}

	/**
	 * In `/precise` mode, predict the likely user follow-up and ask Jev whether
	 * the turn cut corners; schedules bounded auto-continuation before the run
	 * settles and marks the session done.
	 */
	handlePreciseModeStop(message: AssistantMessage): Promise<boolean> {
		return this.#handlePreciseModeStop(message);
	}

	/** Whether a turn-end yield-to-ask check or dialog is currently active. */
	get hasPendingYieldAsk(): boolean {
		return this.#yieldAskAbortController !== undefined;
	}

	/**
	 * Synchronously abort any in-flight yield-to-ask classification, extraction,
	 * or mounted form dialog (e.g., when the operator sends a new prompt or aborts).
	 */
	cancelPendingYieldAsk(): boolean {
		const controller = this.#yieldAskAbortController;
		if (!controller) return false;
		this.#yieldAskAbortController = undefined;
		controller.abort("superseded");
		return true;
	}

	/**
	 * Continue past a provider-rejected function call that the replay-based
	 * retry declined. Gemini reports `MALFORMED_FUNCTION_CALL` when the model
	 * transcribes the call as text (`call:default_api:read{…}`, a tool_code
	 * fence) instead of emitting a structured call; the text is already
	 * rendered, so {@link isRetryableError} refuses to replay the turn and the
	 * session stopped on a pinned error. Nothing ran and nothing needs
	 * replaying: keep the failed turn in context so the model sees its own
	 * output, append a corrective developer message, and resume. An Anthropic
	 * schema enforcement failure after committed text takes the same path. Bounded
	 * per prompt; past the cap the error surfaces as before.
	 */
	handleMalformedFunctionCallStop(message: AssistantMessage): boolean {
		if (message.stopReason !== "error") return false;
		const id = this.#classifyRetryMessage(message);
		const schemaEnforcementFailure = isSchemaEnforcementFailure(message);
		if (!schemaEnforcementFailure && !AIError.is(id, AIError.Flag.MalformedFunctionCall)) {
			this.#malformedFunctionCallRetryCount = 0;
			return false;
		}
		if (this.#host.abortInProgress() || this.#host.isDisposed()) return false;

		this.#malformedFunctionCallRetryCount++;
		if (this.#malformedFunctionCallRetryCount > MALFORMED_FUNCTION_CALL_MAX_RETRIES) {
			logger.warn("Assistant kept emitting malformed function calls after retry cap", {
				attempts: this.#malformedFunctionCallRetryCount - 1,
				model: message.model,
				provider: message.provider,
			});
			this.#malformedFunctionCallRetryCount = 0;
			return false;
		}

		logger.info("Malformed function call; continuing with corrective reminder", {
			attempt: this.#malformedFunctionCallRetryCount,
			model: message.model,
			provider: message.provider,
		});
		this.#host.agent.appendMessage({
			role: "developer",
			content: [
				{
					type: "text",
					text: prompt.render(
						schemaEnforcementFailure ? schemaEnforcementRetryTemplate : malformedFunctionCallRetryTemplate,
						{
							retryCount: this.#malformedFunctionCallRetryCount,
							maxRetries: MALFORMED_FUNCTION_CALL_MAX_RETRIES,
						},
					),
				},
			],
			attribution: "agent",
			timestamp: Date.now(),
		});
		this.#host.scheduleAgentContinue({
			source: "malformed-function-call-retry",
			generation: this.#host.promptGeneration(),
		});
		return true;
	}

	/**
	 * Continue past a mid-stream transport failure (idle stall, HTTP/2 reset,
	 * premature close, socket closed mid-body) that hit a text-only turn after
	 * its text rendered. {@link isRetryableError} refuses to replay committed
	 * text, and {@link classifyResolvedInterruptedToolTurn} only resumes turns
	 * with tool calls, so the session used to stop on a pinned error. Resuming
	 * from the trailing assistant message would be a prefill, which newer Claude
	 * models reject: keep the partial turn in context, append a developer
	 * reminder to pick up where the text stopped, and continue. The turn is marked
	 * `continued`, which hides its error; {@link persistContinuedTurn} saves the mark.
	 * Honors `retry.enabled`; bounded per prompt, past the cap the error surfaces as before.
	 * A socket close counts here but not for tool turns: without tool calls there
	 * is no executed side effect whose resumption policy it could change. So does a
	 * Codex native-lane steer rejection: the server dropped the response over our
	 * own `response.steer`, and the rejected steer drains as ordinary input next.
	 */
	handleCommittedTextStreamStall(message: AssistantMessage): boolean {
		const id = this.#classifyRetryMessage(message);
		const socketClosed =
			message.stopReason === "error" &&
			AIError.retriable(id) &&
			!this.#host.streamingEditAbortTriggered() &&
			isUnexpectedSocketCloseMessage(message.errorMessage ?? "");
		if (!socketClosed && !AIError.isCodexSteerRejection(message) && !this.#isMidStreamTransportFailure(message, id)) {
			this.#streamStallContinueCount = 0;
			return false;
		}
		if (!this.autoRetryEnabled || this.#host.abortInProgress() || this.#host.isDisposed()) return false;
		if (this.#host.textOutput() === "buffered") return false;
		let hasText = false;
		for (const block of message.content) {
			if (block.type === "toolCall" || block.type === "image" || block.type === "anthropicServerTool") return false;
			if (block.type === "text" && hasNonWhitespace(block.text)) hasText = true;
		}
		if (!hasText) return false;

		this.#streamStallContinueCount++;
		if (this.#streamStallContinueCount > STREAM_STALL_CONTINUE_MAX_RETRIES) {
			logger.warn("Stream kept stalling after committed text past retry cap", {
				attempts: this.#streamStallContinueCount - 1,
				model: message.model,
				provider: message.provider,
			});
			this.#streamStallContinueCount = 0;
			return false;
		}

		logger.info("Stream failed after committed text; continuing with resume reminder", {
			attempt: this.#streamStallContinueCount,
			model: message.model,
			provider: message.provider,
			errorMessage: message.errorMessage,
		});
		message.retryRecovery = {
			kind: "auto-retry",
			status: "continued",
			attempt: this.#streamStallContinueCount,
		};
		this.#host.agent.appendMessage({
			role: "developer",
			content: [
				{
					type: "text",
					text: prompt.render(streamStallContinueTemplate, {
						retryCount: this.#streamStallContinueCount,
						maxRetries: STREAM_STALL_CONTINUE_MAX_RETRIES,
					}),
				},
			],
			attribution: "agent",
			timestamp: Date.now(),
		});
		this.#host.scheduleAgentContinue({
			source: "stream-stall-continue",
			generation: this.#host.promptGeneration(),
		});
		return true;
	}

	/**
	 * Saves the `continued` mark {@link handleCommittedTextStreamStall} left on `message`, so a
	 * reloaded transcript does not bring back the error of a turn the session carried on from.
	 */
	async persistContinuedTurn(message: AssistantMessage): Promise<void> {
		await this.#host.waitForSessionMessagePersistence(message);
		const entry = this.#persistedAssistantEntry(message);
		if (entry?.type !== "message" || entry.message.role !== "assistant") return;
		entry.message.retryRecovery = message.retryRecovery;
		await this.#host.sessionManager.rewriteEntries();
	}

	/** Removes a persisted failed assistant turn after its persistence slot settles; returns the dropped branch entry id. */
	dropPersistedAssistantTurn(message: AssistantMessage): Promise<string | undefined> {
		return this.#dropPersistedAssistantTurn(message);
	}

	/** Runs recovery compaction and restores the failed turn when no rewrite occurs. */
	runRecoveryCompactionWithRollback(
		reason: "overflow" | "incomplete",
		message: AssistantMessage,
		options: {
			autoContinue: boolean;
			triggerContextTokens?: number;
			excludeMediaMethods?: boolean;
			suppressContinuation?: boolean;
		},
	): Promise<RecoveryCompactionResult> {
		return this.#runRecoveryCompactionWithRollback(reason, message, options);
	}

	/**
	 * Restores the configured primary after fallback cooldown expiry.
	 * @param signal cancels the wait for the primary's credential; an abort leaves the model as it is.
	 * @returns true when the active model was actually switched back to the
	 * primary, so callers can re-run the pre-send context-fit check against the
	 * reverted (possibly smaller) window before issuing the next request.
	 * @param signal cancels the in-flight usage probe; an aborted restore keeps
	 * the cooldown and leaves the active fallback in place.
	 */
	maybeRestoreRetryFallbackPrimary(signal?: AbortSignal): Promise<boolean> {
		return this.#maybeRestoreRetryFallbackPrimary(signal);
	}

	/**
	 * When the provider said its usage limit lifts, from the newest usage-limit failure on
	 * `provider`: the error's retry-after hint (merged with the stored credential block) or the
	 * usage report's window reset. Undefined once that moment passed or when only a guess exists.
	 */
	usageLimitResetAt(provider: string, nowMs = Date.now()): number | undefined {
		const at = this.#usageLimitResetAt.get(provider);
		return at !== undefined && at > nowMs ? at : undefined;
	}

	#noteUsageLimitResetAt(provider: string, parsedRetryAfterMs: number | undefined, outcome: UsageLimitOutcome): void {
		const at =
			parsedRetryAfterMs !== undefined
				? (outcome.blockedUntilMs ?? Date.now() + parsedRetryAfterMs)
				: outcome.reportResetAtMs;
		if (at !== undefined) this.#usageLimitResetAt.set(provider, at);
	}

	/** Applies model fallback policy from live usage health before a turn starts. */
	maybeApplyUsageAwareFallback(signal: AbortSignal, confirmer?: UsageFallbackConfirmer): Promise<boolean> {
		return this.#maybeApplyUsageAwareFallback(signal, confirmer);
	}

	/** Applies automatic retry, credential rotation, and model fallback policy. */
	handleRetryableError(message: AssistantMessage, options?: RetryPolicyOptions): Promise<boolean> {
		return this.#handleRetryableError(message, options);
	}

	/**
	 * Records a usage-limit failure before replay eligibility decides whether the
	 * failed turn may be discarded. Returns whether credential recovery switched
	 * the active account.
	 */
	async recordUsageLimitOutcome(message: AssistantMessage): Promise<boolean> {
		if (message.stopReason !== "error") return false;
		const id = this.#classifyRetryMessage(message);
		const activeModel = this.#host.model();
		if (!activeModel || !AIError.is(id, AIError.Flag.UsageLimit)) return false;
		if (AIError.isSignedContentRejection(activeModel.api, message)) return false;
		// Only the request-time provider proves a delayed error belongs to the old pool.
		const requestProvider = (message as IssuedProviderAssistantMessage)[kUsageLimitRequestProvider];
		if (requestProvider !== undefined && requestProvider !== activeModel.provider) return false;

		let recorded = this.#usageLimitOutcomes.get(message);
		if (!recorded) {
			const errorMessage = message.errorMessage || "Unknown error";
			const parsedRetryAfterMs = this.#parseRetryAfterMsFromError(errorMessage);
			const retryAfterMs = parsedRetryAfterMs ?? calculateRateLimitBackoffMs(parseRateLimitReason(errorMessage));
			recorded = (async (): Promise<UsageLimitOutcome> => {
				// This runs on the agent_end path: a stalled usage report or
				// sibling probe must never hold the run's terminal event. Bound the
				// bookkeeping and treat a timeout as "no usage report", so the
				// retry policy falls back to the retry-after hint.
				const bookkeepingTimeout = AbortSignal.timeout(USAGE_LIMIT_BOOKKEEPING_TIMEOUT_MS);
				try {
					const outcome = await this.#host.modelRegistry.authStorage.limits.markReached(
						activeModel.provider,
						this.#host.sessionId(),
						{
							retryAfterMs,
							// Provider-stated timing only when the error text parsed;
							// the 30-minute fallback is a guess.
							providerTimed: parsedRetryAfterMs !== undefined,
							modelScoped: AIError.isModelScopedLimit(message),
							baseUrl: activeModel.baseUrl,
							modelId: activeModel.id,
							signal: bookkeepingTimeout,
						},
					);
					const recordedOutcome: UsageLimitOutcome = {
						switchedCredential: outcome.switched,
						retryAfterMs,
						retryAtMs: outcome.retryAtMs,
						blockedUntilMs: outcome.blockedUntilMs,
						priorBlockedUntilMs: outcome.priorBlockedUntilMs,
						priorBlockedUntilTimed: outcome.priorBlockedUntilTimed,
						reportResetAtMs: outcome.reportResetAtMs,
					};
					this.#noteUsageLimitResetAt(activeModel.provider, parsedRetryAfterMs, recordedOutcome);
					return recordedOutcome;
				} catch (error) {
					if (!bookkeepingTimeout.aborted) throw error;
					const recordedOutcome: UsageLimitOutcome = {
						switchedCredential: false,
						retryAfterMs,
						retryAtMs: undefined,
						blockedUntilMs: undefined,
						priorBlockedUntilMs: undefined,
						priorBlockedUntilTimed: undefined,
						reportResetAtMs: undefined,
					};
					this.#noteUsageLimitResetAt(activeModel.provider, parsedRetryAfterMs, recordedOutcome);
					return recordedOutcome;
				}
			})();
			this.#usageLimitOutcomes.set(message, recorded);
		}
		return (await recorded).switchedCredential;
	}

	/** Prompts after transient overlap with a prior agent run. `onClaimed` fires synchronously
	 *  right after a successful `agent.prompt` claim (before the run is awaited), letting the
	 *  caller mark the exact moment its own run went live. */
	promptAgentWithIdleRetry(
		messages: AgentMessage[],
		options?: { toolChoice?: ToolChoice },
		onClaimed?: () => void,
	): Promise<void> {
		return this.#promptAgentWithIdleRetry(messages, options, onClaimed);
	}

	/** Parses provider retry and rate-limit reset hints into a delay. */
	parseRetryAfterMsFromError(errorMessage: string): number | undefined {
		return this.#parseRetryAfterMsFromError(errorMessage);
	}

	/**
	 * The model a refusal walk records: `provider/id` without the thinking level, so the current
	 * selector (`…:high`) and the bare chain entries naming the same model match.
	 */
	#refusalWalkKey(selector: string): string {
		const parsed = parseRetryFallbackSelector(selector, this.#host.modelRegistry);
		return parsed ? formatRetryFallbackBaseSelector(parsed) : selector;
	}

	/** Resolve the pending retry promise; the saga is over, and so is its fallback walk. */
	resolveRetry(): void {
		this.#refusalWalkTried.clear();
		this.#fallbackWalkTried.clear();
		this.#reasoningRefusalRetriedModel = undefined;
		this.#accountPolicyRotationsRemaining.clear();
		if (this.#retryResolve) {
			this.#retryResolve();
			this.#retryResolve = undefined;
			this.#retryPromise = undefined;
		}
	}

	/**
	 * Ends a retry saga: records its outcome in the session (the terminal empty
	 * error turn, the annotations on the attempts it retried), publishes
	 * `auto_retry_end`, then resets the saga and resolves `retryPromise`.
	 * Publishing and releasing run in `finally`, so a session write that throws
	 * (a full disk, an unwritable transcript) still ends the saga before its
	 * error propagates. Left pending, `retryPromise` keeps the in-flight prompt
	 * waiting for a retry that never runs: the session reports streaming for
	 * good and queues every later message as a steer that never drains.
	 */
	async #closeRetrySaga(
		end: RetrySagaEnd,
		record: { terminalTurn?: AssistantMessage; retryErrors?: RetryErrorCompletion },
	): Promise<void> {
		const settled = Promise.withResolvers<void>();
		const extensionWaitReleased = Promise.withResolvers<void>();
		this.#closingRetry = { settled: settled.promise, releaseExtensionWait: extensionWaitReleased.resolve };
		if (this.#host.abortInProgress()) extensionWaitReleased.resolve();
		let retryErrors: RetryErrorUpdate[] | undefined;
		try {
			if (record.terminalTurn) await this.persistTerminalEmptyErrorTurn(record.terminalTurn);
			if (record.retryErrors) retryErrors = await this.#markPendingRetryErrors(record.retryErrors);
		} finally {
			try {
				const delivery = this.#host.emitSessionEvent({
					type: "auto_retry_end",
					...end,
					...(retryErrors ? { retryErrors } : {}),
				});
				const released = extensionWaitReleased.promise.then(() => {
					// Abort stopped waiting on extension observers; nothing awaits this delivery any more.
					delivery.catch(error => {
						logger.warn("Retry end extension delivery failed after abort", {
							error: error instanceof Error ? error.message : String(error),
						});
					});
				});
				await Promise.race([delivery, released]);
			} finally {
				this.#clearPendingRetryErrors();
				this.#retryAttempt = 0;
				this.#closingRetry = undefined;
				this.resolveRetry();
				settled.resolve();
			}
		}
	}

	#clearPendingRetryErrors(): void {
		this.#pendingRetryErrors = [];
	}

	/**
	 * Durably record a terminal empty error turn (`stopReason: "error"` with no
	 * substantive content) that `#persistSessionMessageIfMissing` skipped, so the
	 * session JSONL keeps a record of why the run stopped instead of ending at the
	 * last tool result. A no-op for non-empty/non-error turns and idempotent via
	 * the already-persisted guard; the turn is dropped from active context by the
	 * caller (or `isProviderRefusalMessage`/`isEmptyErrorTurn` filters) so it is
	 * never replayed on the wire. Used by the retry-lifecycle dead-ends and the
	 * non-retry terminal error tail.
	 */
	async #persistTerminalEmptyErrorTurn(message: AssistantMessage): Promise<void> {
		await this.#host.waitForSessionMessagePersistence(message);
		if (!isEmptyErrorTurn(message)) return;
		if (this.#host.sessionMessageAlreadyPersisted(message)) return;
		this.#host.appendSessionMessage(message);
	}

	#retryRecoveryKind(
		id: number,
		switchedCredential: boolean,
		switchedModel: boolean,
		delayMs: number,
	): AssistantRetryRecoveryKind {
		if (switchedCredential) return "credential";
		if (switchedModel) return "model";
		if (AIError.is(id, AIError.Flag.UsageLimit) && delayMs > 0) return "wait";
		return "plain";
	}

	#retryRecoveryNote(recovery: AssistantRetryRecoveryKind, rateLimited: boolean): string {
		const parts: string[] = [];
		if (rateLimited) {
			parts.push("rate-limited");
		} else if (recovery === "plain") {
			parts.push("error");
		}
		if (recovery === "credential") {
			parts.push("switched account");
		} else if (recovery === "model") {
			parts.push("switched model");
		} else if (recovery === "wait") {
			parts.push("waited");
		}
		parts.push("retried");
		return parts.join("; ");
	}

	/** The branch entry that holds `message`; undefined when it was never persisted. */
	#persistedAssistantEntry(message: AssistantMessage): SessionEntry | undefined {
		const persistenceKey = sessionMessagePersistenceKey(message);
		if (!persistenceKey) return undefined;
		return this.#host.sessionManager
			.getBranchView()
			.findLast(
				entry =>
					entry.type === "message" &&
					entry.message.role === "assistant" &&
					sessionMessagePersistenceKey(entry.message) === persistenceKey &&
					(sameMessageContent(entry.message, message) || this.#isSameAssistantMessage(entry.message, message)),
			);
	}

	async #recordPendingRetryError(
		message: AssistantMessage,
		id: number,
		options: { switchedCredential: boolean; switchedModel: boolean; delayMs: number },
	): Promise<void> {
		await this.persistTerminalEmptyErrorTurn(message);
		const persistenceKey = sessionMessagePersistenceKey(message);
		const branchEntry = this.#persistedAssistantEntry(message);
		if (!persistenceKey || !branchEntry) return;
		if (this.#pendingRetryErrors.some(error => error.entryId === branchEntry.id)) return;
		const rateLimited = AIError.is(id, AIError.Flag.UsageLimit);
		const recovery = this.#retryRecoveryKind(id, options.switchedCredential, options.switchedModel, options.delayMs);
		const note = this.#retryRecoveryNote(recovery, rateLimited);
		this.#pendingRetryErrors.push({
			entryId: branchEntry.id,
			persistenceKey,
			recovery,
			attempt: this.#retryAttempt,
			note,
		});
	}

	async #markPendingRetryErrors(completion: RetryErrorCompletion): Promise<RetryErrorUpdate[]> {
		if (this.#pendingRetryErrors.length === 0) return [];
		const branch = this.#host.sessionManager.getBranchView();
		const branchById = new Map<string, SessionEntry>();
		for (const entry of branch) {
			branchById.set(entry.id, entry);
		}
		const retryErrors: RetryErrorUpdate[] = [];
		for (const pending of this.#pendingRetryErrors) {
			let entry = branchById.get(pending.entryId);
			if (entry?.type !== "message" || entry.message.role !== "assistant") {
				entry = branch.findLast(
					candidate =>
						candidate.type === "message" &&
						candidate.message.role === "assistant" &&
						sessionMessagePersistenceKey(candidate.message) === pending.persistenceKey,
				);
			}
			if (entry?.type !== "message" || entry.message.role !== "assistant") continue;
			let retryRecovery: AssistantRetryRecovery;
			if (completion.status === "recovered") {
				retryRecovery = {
					kind: "auto-retry",
					status: "recovered",
					attempt: pending.attempt,
					recoveredAt: new Date().toISOString(),
					recovery: pending.recovery,
					note: pending.note,
					supersededBy: {
						timestamp: completion.supersedingMessage.timestamp,
						...(completion.supersedingMessage.responseId === undefined
							? {}
							: { responseId: completion.supersedingMessage.responseId }),
						provider: completion.supersedingMessage.provider,
						model: completion.supersedingMessage.model,
					},
				};
			} else {
				retryRecovery = {
					kind: "auto-retry",
					status: "superseded",
					attempt: pending.attempt,
					recovery: pending.recovery,
					note: pending.note,
				};
			}
			entry.message.retryRecovery = retryRecovery;
			retryErrors.push({
				entryId: entry.id,
				persistenceKey: pending.persistenceKey,
				note: retryRecovery.note,
				retryRecovery,
			});
		}
		if (retryErrors.length > 0) {
			await this.#host.sessionManager.rewriteEntries();
		}
		return retryErrors;
	}

	#isRecoverableProviderEmptyOutput(message: AssistantMessage): boolean {
		if (message.stopReason !== "error") return false;
		const id = this.#classifyRetryMessage(message);
		if (!AIError.is(id, AIError.Flag.EmptyResponse)) return false;
		return message.content.every(
			block => block.type === "thinking" || (block.type === "text" && !hasNonWhitespace(block.text)),
		);
	}

	async #handleEmptyAssistantStop(assistantMessage: AssistantMessage): Promise<"continue" | "terminal" | undefined> {
		const providerEmptyOutput = this.#isRecoverableProviderEmptyOutput(assistantMessage);
		if (!isEmptyAssistantStop(assistantMessage) && !providerEmptyOutput) {
			this.#emptyStopRetryCount = 0;
			return undefined;
		}

		if (this.#acceptTerminalEmptyStopForPrompt && assistantMessage.stopReason === "stop") {
			this.#acceptTerminalEmptyStopForPrompt = false;
			this.#discardAcceptedTerminalEmptyStop(assistantMessage);
			this.#emptyStopRetryCount = 0;
			return undefined;
		}

		this.#emptyStopRetryCount++;
		if (this.#emptyStopRetryCount > EMPTY_STOP_MAX_RETRIES) {
			const attempts = this.#emptyStopRetryCount - 1;
			this.#emptyStopRetryCount = 0;
			const outputTokens = assistantMessage.usage.output;
			const outputTokensExcludingKnownReasoning = Math.max(
				0,
				outputTokens - (assistantMessage.usage.reasoningTokens ?? 0),
			);
			let finalError: string;
			if (providerEmptyOutput) {
				finalError = "Assistant returned no final output after retry cap; try switching models";
			} else if (outputTokensExcludingKnownReasoning > 0 && assistantMessage.content.length === 0) {
				// Report the usage without inferring why no deliverable content arrived.
				const reasoningTokens = assistantMessage.usage.reasoningTokens;
				const reasoningDetail =
					reasoningTokens === undefined
						? ""
						: ` (${reasoningTokens} reasoning token${reasoningTokens === 1 ? "" : "s"})`;
				finalError = `Assistant returned an empty stop after retry cap; provider reported ${outputTokens} output token${outputTokens === 1 ? "" : "s"}${reasoningDetail}, but no text or tool calls were delivered. Usage alone does not establish the cause`;
			} else {
				finalError =
					"Assistant returned empty stop after retry cap; try switching models or `/shake images` to remove archived frames";
			}
			assistantMessage.errorMessage = finalError;
			if (providerEmptyOutput) assistantMessage.errorId = AIError.create();
			logger.warn(finalError, {
				attempts,
				model: assistantMessage.model,
				provider: assistantMessage.provider,
				outputTokens,
			});
			await this.#host.emitSessionEvent({
				type: "auto_retry_end",
				success: false,
				attempt: this.#retryAttempt > 0 ? this.#retryAttempt : attempts,
				finalError,
			});
			this.#clearPendingRetryErrors();
			this.#retryAttempt = 0;
			this.resolveRetry();
			// A turn with no actionable output carries no transcript value, while its
			// provider usage can anchor the next prompt at the full failed-request size
			// and re-trigger compaction at the same boundary. Remove every capped
			// empty output; toolUse orphans still need this for Anthropic history.
			await this.#dropAssistantTurnDurably(assistantMessage);
			return "terminal";
		}
		// The reparented leaf must be durably persisted before the retry continues:
		// the loader rebuilds the active branch from the last physical entry, so an
		// in-memory-only reparent lets the empty stop resurface on reload or after
		// a mid-retry process kill.
		await this.#dropAssistantTurnDurably(assistantMessage);
		this.#host.agent.appendMessage({
			role: "developer",
			content: [{ type: "text", text: this.#emptyStopRetryReminder() }],
			attribution: "agent",
			timestamp: Date.now(),
		});
		logger.info("Empty-stop retry scheduled", {
			attempt: this.#emptyStopRetryCount,
			maxAttempts: EMPTY_STOP_MAX_RETRIES,
			model: assistantMessage.model,
			provider: assistantMessage.provider,
			stopReason: assistantMessage.stopReason,
			durationMs: assistantMessage.duration,
			ttftMs: assistantMessage.ttft,
			errorMessage: assistantMessage.errorMessage,
			errorStatus: assistantMessage.errorStatus,
			outputTokens: assistantMessage.usage.output,
		});
		this.#host.scheduleAgentContinue({
			source: "empty-stop-retry",
			generation: this.#host.promptGeneration(),
		});
		return "continue";
	}

	#emptyStopRetryReminder(): string {
		return prompt.render(emptyStopRetryTemplate, {
			retryCount: this.#emptyStopRetryCount,
			maxRetries: EMPTY_STOP_MAX_RETRIES,
		});
	}
	async #handleUnexpectedAssistantStop(assistantMessage: AssistantMessage): Promise<boolean> {
		const mode = cfgFeaturesUnexpectedStopDetection.get(this.#host.settings);
		if (mode === "none") {
			return false;
		}
		if (!isUnexpectedStopCandidate(assistantMessage)) {
			this.#unexpectedStopRetryCount = 0;
			return false;
		}

		const text = assistantMessage.content
			.filter((content): content is TextContent => content.type === "text")
			.map(content => content.text)
			.join("\n");

		// A thinking-only terminal turn has no visible assistant message, so both
		// mechanical and smart modes retry it directly, whether or not the provider
		// exposed its reasoning text. Only a turn with visible text is gated on the
		// mode and the judge. Tool-call turns never reach this path:
		// isUnexpectedStopCandidate excludes them, including forced tools.
		if (hasNonWhitespace(text)) {
			if (mode === "mechanical") {
				this.#unexpectedStopRetryCount = 0;
				return false;
			}
			// This turn answers a stop nudge, which demands the next tool call or
			// the final answer. Visible text without a tool call is that final
			// answer; judging it again only chains no-op "nothing more to add" turns.
			if (this.#unexpectedStopRetryCount > 0) {
				this.#unexpectedStopRetryCount = 0;
				return false;
			}
			const controller = new AbortController();
			const timeout = setTimeout(() => controller.abort(), this.#unexpectedStopJudgeTimeoutMs);
			// Esc/session teardown must interrupt the extended judge wait: link the
			// live session abort so abort() drains agent_end maintenance instead of
			// blocking on a verdict the user no longer wants.
			const sessionSignal = this.#host.unexpectedStopAbortSignal?.();
			const onSessionAbort = (): void => controller.abort();
			sessionSignal?.addEventListener("abort", onSessionAbort, { once: true });
			const stop = { message: text, request: this.#latestOperatorRequest() };
			let classification: boolean | undefined;
			try {
				classification = await classifyUnexpectedStop(stop, {
					settings: this.#host.settings,
					registry: this.#host.modelRegistry,
					sessionId: this.#host.sessionId(),
					model: this.#host.model() ?? undefined,
					metadataResolver: (provider: string) => this.#host.agent.metadataForProvider(provider),
					onUsage: journalJudgmentUsage(this.#host.sessionManager),
					telemetry: this.#host.agent.telemetry,
					signal: controller.signal,
				});
			} finally {
				clearTimeout(timeout);
				sessionSignal?.removeEventListener("abort", onSessionAbort);
			}

			// The classifier maps aborts to undefined (no-retry); a session abort
			// during the wait must also skip the retry counter and the nudge.
			if (classification !== true || sessionSignal?.aborted === true) {
				this.#unexpectedStopRetryCount = 0;
				return false;
			}
		}

		this.#unexpectedStopRetryCount++;
		if (this.#unexpectedStopRetryCount > UNEXPECTED_STOP_MAX_RETRIES) {
			logger.warn("Assistant returned unexpected stop after retry cap", {
				attempts: this.#unexpectedStopRetryCount - 1,
				model: assistantMessage.model,
				provider: assistantMessage.provider,
			});
			this.#unexpectedStopRetryCount = 0;
			return false;
		}

		this.#host.agent.appendMessage({
			role: "developer",
			content: [{ type: "text", text: this.#unexpectedStopRetryReminder() }],
			attribution: "agent",
			timestamp: Date.now(),
		});
		this.#host.scheduleAgentContinue({
			source: "unexpected-stop-retry",
			generation: this.#host.promptGeneration(),
		});
		return true;
	}

	/** The operator's latest typed request, which a text-only stop is judged against. */
	#latestOperatorRequest(): string | undefined {
		const messages = this.#host.agent.state.messages;
		for (let i = messages.length - 1; i >= 0; i--) {
			const request = operatorTitleText(messages[i]!);
			if (request !== undefined) return request;
		}
		return undefined;
	}

	#unexpectedStopRetryReminder(): string {
		return prompt.render(unexpectedStopRetryTemplate, {
			retryCount: this.#unexpectedStopRetryCount,
			maxRetries: UNEXPECTED_STOP_MAX_RETRIES,
		});
	}

	async #handlePreciseModeStop(assistantMessage: AssistantMessage): Promise<boolean> {
		if (!this.#host.preciseModeEnabled?.()) return false;
		if (this.#host.agentKind?.() === "sub") return false;
		if (assistantMessage.stopReason !== "stop") return false;
		if (assistantMessage.content.some(block => block.type === "toolCall")) return false;
		if (this.#host.hasQueuedMessages?.() || this.#host.abortInProgress() || this.#host.isDisposed()) {
			return false;
		}
		if (this.#preciseCorrectionCount >= PRECISE_MAX_CORRECTIONS) {
			logger.info("Precise mode reached correction cap; letting turn settle", {
				corrections: this.#preciseCorrectionCount,
				maxCorrections: PRECISE_MAX_CORRECTIONS,
			});
			this.resetPreciseCorrectionCount();
			return false;
		}
		const model = this.#host.model();
		const runEphemeralTurn = this.#host.runEphemeralTurn;
		if (!model || !runEphemeralTurn || !canCacheTurnEndSideTurn(model)) return false;

		const extracted = extractPreciseTurnFacts(this.#host.agent.state.messages, assistantMessage);
		if (!extracted) {
			this.resetPreciseCorrectionCount();
			return false;
		}

		const generation = this.#host.promptGeneration();
		const sessionSignal = this.#host.unexpectedStopAbortSignal?.();
		const isSuperseded = (): boolean =>
			sessionSignal?.aborted === true ||
			this.#host.abortInProgress() ||
			this.#host.isDisposed() ||
			this.#host.promptGeneration() !== generation ||
			!this.#host.preciseModeEnabled?.() ||
			this.#host.hasQueuedMessages?.() === true;

		const leafId = this.#host.sessionManager.getLeafId();
		const sessionId = this.#host.sessionManager.getSessionId();
		const predictionController = new AbortController();
		const predictionTimeout = setTimeout(() => predictionController.abort(), this.#unexpectedStopJudgeTimeoutMs);
		const onPredictionAbort = (): void => predictionController.abort();
		sessionSignal?.addEventListener("abort", onPredictionAbort, { once: true });

		let prediction: string | undefined;
		try {
			const capFits = composerPredictionCapFits({
				model,
				thinkingLevel: this.#host.thinkingLevel(),
				ephemeralMaxTokensPreservesRequest: () => this.#host.ephemeralMaxTokensPreservesRequest?.() === true,
			});
			const { replyText } = await runEphemeralTurn({
				promptText: renderComposerPredictionPrompt(false),
				maxTokens: capFits ? COMPOSER_PREDICTION_MAX_TOKENS : undefined,
				minimizeEffort: true,
				signal: predictionController.signal,
				onUsage: usageMessage => {
					try {
						const completion = completionRecord(undefined, usageMessage);
						if (usageMessage.stopReason === "stop" && usageMessage.content.length > 0) {
							const text = usageMessage.content
								.filter((block): block is TextContent => block.type === "text")
								.map(block => block.text)
								.join("\n");
							if (text.length <= COMPLETION_TEXT_MAX_CHARS) completion.reply = text;
						}
						this.#host.sessionManager.appendModelUsage(
							{
								purpose: "precise-prediction",
								api: usageMessage.api,
								provider: usageMessage.provider,
								model: usageMessage.model,
								usage: usageMessage.usage,
								stopReason: usageMessage.stopReason,
								errorMessage: usageMessage.errorMessage,
								duration: usageMessage.duration,
								ttft: usageMessage.ttft,
								conversationReadAt: usageMessage.timestamp,
								completion,
							},
							{ sessionId, parentId: leafId },
						);
					} catch (error) {
						logger.debug("precise-mode: failed to persist prediction usage", { error: String(error) });
					}
				},
			});
			prediction = parseComposerPrediction(replyText);
		} catch (error) {
			if (!predictionController.signal.aborted) {
				logger.debug("precise-mode: prediction turn failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
			return false;
		} finally {
			clearTimeout(predictionTimeout);
			sessionSignal?.removeEventListener("abort", onPredictionAbort);
		}

		if (isSuperseded()) {
			this.resetPreciseCorrectionCount();
			return false;
		}
		if (!prediction) {
			this.resetPreciseCorrectionCount();
			return false;
		}
		const normalizedPrediction = prediction.toLowerCase();
		if (normalizedPrediction === this.#lastPrecisePrediction) {
			logger.debug("precise-mode: identical prediction repeated; stopping to avoid loop", { prediction });
			this.resetPreciseCorrectionCount();
			return false;
		}

		const judgeController = new AbortController();
		const judgeTimeout = setTimeout(() => judgeController.abort(), this.#unexpectedStopJudgeTimeoutMs);
		const onJudgeAbort = (): void => judgeController.abort();
		sessionSignal?.addEventListener("abort", onJudgeAbort, { once: true });

		let verdict: PreciseStopVerdict | undefined;
		try {
			verdict = await classifyPreciseStop(
				{
					userRequest: extracted.userRequest,
					assistantReply: extracted.assistantReply,
					turnFacts: extracted.turnFacts,
					prediction,
				},
				{
					settings: this.#host.settings,
					registry: this.#host.modelRegistry,
					sessionId: this.#host.sessionId(),
					model,
					metadataResolver: (provider: string) => this.#host.agent.metadataForProvider(provider),
					onUsage: journalJudgmentUsage(this.#host.sessionManager),
					telemetry: this.#host.agent.telemetry,
					signal: judgeController.signal,
				},
			);
		} finally {
			clearTimeout(judgeTimeout);
			sessionSignal?.removeEventListener("abort", onJudgeAbort);
		}

		if (isSuperseded() || !verdict?.shouldContinue) {
			this.resetPreciseCorrectionCount();
			return false;
		}

		this.#preciseCorrectionCount++;
		this.#lastPrecisePrediction = normalizedPrediction;
		const reminder = prompt.render(preciseModeContinueTemplate, {
			prediction,
			attempt: this.#preciseCorrectionCount,
			maxAttempts: PRECISE_MAX_CORRECTIONS,
		});
		this.#host.agent.appendMessage({
			role: "developer",
			content: [{ type: "text", text: reminder }],
			attribution: "agent",
			timestamp: Date.now(),
		});
		this.#host.emitNotice?.(
			"info",
			`Precise mode (${this.#preciseCorrectionCount}/${PRECISE_MAX_CORRECTIONS}): ${prediction}`,
			"precise",
		);
		this.#host.scheduleAgentContinue({
			source: "precise-mode",
			generation,
		});
		return true;
	}

	/**
	 * Classify a text-only turn end with Jev, extract a succinct `ask` form with
	 * `@smol`, and present it before the run settles or is marked complete.
	 */
	async handleYieldToAskStop(assistantMessage: AssistantMessage): Promise<YieldToAskOutcome> {
		const mode = cfgFeaturesYieldToAsk.get(this.#host.settings);
		const model = this.#host.model();
		if (!judgeGateOpen(mode, this.#host.settings, this.#host.modelRegistry, model)) return "pass";
		if (this.#host.agentKind?.() === "sub") return "pass";
		if (!this.#host.canPromptYieldAsk?.()) return "pass";
		const ui = this.#host.yieldAskUI?.();
		const formDialog = ui?.formDialog?.bind(ui);
		if (!formDialog) return "pass";
		if (assistantMessage.stopReason !== "stop") return "pass";
		if (assistantMessage.content.some(block => block.type === "toolCall")) return "pass";
		if (this.#host.hasQueuedMessages?.() || this.#host.abortInProgress() || this.#host.isDisposed()) {
			return "pass";
		}
		if (this.#yieldAskCount >= YIELD_TO_ASK_MAX_PER_TURN) {
			logger.debug("yield-to-ask: reached consecutive ask cap; letting turn settle", {
				count: this.#yieldAskCount,
				max: YIELD_TO_ASK_MAX_PER_TURN,
			});
			return "pass";
		}

		const extractedTurn = extractYieldToAskTurn(this.#host.agent.state.messages, assistantMessage);
		if (!extractedTurn) return "pass";

		const generation = this.#host.promptGeneration();
		const sessionSignal = this.#host.unexpectedStopAbortSignal?.();
		const yieldAskController = new AbortController();
		this.#yieldAskAbortController = yieldAskController;

		const isSuperseded = (): boolean =>
			yieldAskController.signal.aborted ||
			sessionSignal?.aborted === true ||
			this.#host.abortInProgress() ||
			this.#host.isDisposed() ||
			this.#host.promptGeneration() !== generation ||
			this.#host.hasQueuedMessages?.() === true;

		const askSignal = sessionSignal
			? AbortSignal.any([sessionSignal, yieldAskController.signal])
			: yieldAskController.signal;

		try {
			const judgeBudgetMs = Math.min(this.#unexpectedStopJudgeTimeoutMs, YIELD_TO_ASK_JUDGE_TIMEOUT_MS);
			const judgeController = new AbortController();
			const judgeTimeout = setTimeout(() => judgeController.abort(), judgeBudgetMs);
			const judgeSignal = AbortSignal.any([askSignal, judgeController.signal]);
			let verdict;
			try {
				verdict = await classifyYieldToAsk(extractedTurn, {
					settings: this.#host.settings,
					registry: this.#host.modelRegistry,
					sessionId: this.#host.sessionId(),
					model,
					metadataResolver: (provider: string) => this.#host.agent.metadataForProvider(provider),
					onUsage: journalJudgmentUsage(this.#host.sessionManager),
					telemetry: this.#host.agent.telemetry,
					signal: judgeSignal,
				});
			} finally {
				clearTimeout(judgeTimeout);
			}

			if (isSuperseded()) return "superseded";
			if (!verdict?.shouldExtract) return "pass";

			const extractBudgetMs = Math.min(this.#unexpectedStopJudgeTimeoutMs, YIELD_TO_ASK_EXTRACT_TIMEOUT_MS);
			const extractController = new AbortController();
			const extractTimeout = setTimeout(() => extractController.abort(), extractBudgetMs);
			const extractSignal = AbortSignal.any([askSignal, extractController.signal]);
			let extractedForm;
			try {
				extractedForm = await extractYieldAskForm(extractedTurn, {
					settings: this.#host.settings,
					registry: this.#host.modelRegistry,
					sessionId: this.#host.sessionId(),
					activeProvider: model?.provider,
					usageLedger: this.#host.sessionManager,
					signal: extractSignal,
				});
			} finally {
				clearTimeout(extractTimeout);
			}

			if (isSuperseded()) return "superseded";
			if (!extractedForm) return "pass";

			if (cfgAskNotify.get(this.#host.settings) !== "off") {
				notifyTerminal({
					title: "omp",
					body: "Waiting for input",
					type: "ask",
					urgency: "normal",
					actions: "focus",
				});
			}
			if (cfgSpeechEnabled.get(this.#host.settings)) {
				const questions = fieldQuestions(extractedForm.form);
				const namedFields = extractedForm.form.fields.filter(field => field.name);
				const namedCards = extractedForm.form.cards.filter(card => card.name);
				const spoken = [
					...namedFields.map(field => questions.get(field) ?? field.name),
					...namedCards.map(cardQuestion),
				]
					.filter(Boolean)
					.join("\n");
				if (spoken) vocalizer.speak(spoken);
			}

			let answered: ExtensionFormDialogResult | undefined;
			try {
				// No auto-submit timeout: a synthetic ask must never auto-approve side effects if the user steps away.
				answered = await untilAborted(askSignal, () =>
					formDialog(extractedForm.html, {
						timeout: undefined,
						signal: askSignal,
						acceptImages: true,
					}),
				);
			} catch (error) {
				if (error instanceof Error && error.name === "AbortError") return "superseded";
				logger.debug("yield-to-ask: form dialog failed", {
					error: error instanceof Error ? error.message : String(error),
				});
				return "pass";
			}

			if (isSuperseded()) return "superseded";
			if (!answered) return "pass";

			const formatted = formatYieldAskAnswer(extractedForm.form, answered);
			if (!formatted) return "pass";

			this.#yieldAskCount++;
			this.#host.agent.followUp({
				role: "user",
				content: [{ type: "text", text: formatted.text }, ...formatted.images],
				timestamp: Date.now(),
			});
			this.#host.scheduleAgentContinue({
				source: "yield-ask",
				generation,
			});
			return "handled";
		} finally {
			if (this.#yieldAskAbortController === yieldAskController) {
				this.#yieldAskAbortController = undefined;
			}
		}
	}

	removeAssistantMessageFromActiveContext(
		assistantMessage: AssistantMessage,
		reason = "assistant-context-cleanup",
	): void {
		const messages = this.#host.agent.state.messages;
		// Rows kept out of context may trail the failed turn; they stay, the turn goes.
		const index = lastContextIndex(messages);
		const lastMessage = messages[index];
		// Synthetic results for its unrun tool calls trail the turn; drop them with it.
		const start = failedTurnStart(messages, index);
		const candidate = messages[start];
		const lastAssistant: AssistantMessage | undefined = candidate?.role === "assistant" ? candidate : undefined;
		if (lastAssistant !== undefined && this.#isSameAssistantMessage(lastAssistant, assistantMessage)) {
			this.#host.agent.replaceMessages(messages.toSpliced(start, index - start + 1));
			return;
		}
		// A miss means the failed turn is still in active context (or was never
		// there); log just enough to explain why the identity check failed.
		logger.debug("agent active context assistant removal missed", {
			reason,
			lastRole: lastMessage?.role,
			candidateTimestamp: assistantMessage.timestamp,
			lastTimestamp: lastAssistant?.timestamp,
			candidateStopReason: assistantMessage.stopReason,
			lastStopReason: lastAssistant?.stopReason,
		});
	}

	/**
	 * Drop a recoverable assistant turn from the persisted session branch once a
	 * recovery path (context promotion or compaction) is committed. Waits for the
	 * in-flight `message_end` persistence slot first so the branch entry exists
	 * before we reparent past it. Active context removal is the caller's
	 * responsibility — recovery paths clear it eagerly so the retry never
	 * replays the failed turn, while no-recovery paths leave the persisted entry
	 * (and the user-visible transcript line) in place.
	 */
	async #dropPersistedAssistantTurn(assistantMessage: AssistantMessage): Promise<string | undefined> {
		await this.#host.waitForSessionMessagePersistence(assistantMessage);
		return this.discardAssistantTurn(assistantMessage);
	}

	/**
	 * Drop the failed turn from active context and the persisted branch, then
	 * durably persist the reparented leaf so the empty stop cannot resurface on
	 * reload or after a mid-retry process kill.
	 */
	async #dropAssistantTurnDurably(assistantMessage: AssistantMessage): Promise<void> {
		const droppedEntryId = await this.#dropPersistedAssistantTurn(assistantMessage);
		if (droppedEntryId) await this.#host.sessionManager.discardEntryDurably(droppedEntryId);
	}

	/**
	 * Drop the failed assistant turn from persisted history, run
	 * {@link #runAutoCompaction} for an `overflow` / `incomplete` recovery, and
	 * restore the assistant entry if compaction did not actually commit
	 * anything (no usable model/preparation, hook cancel, compaction error,
	 * or a no-progress automatic-continuation block before any summary was
	 * written).
	 *
	 * Compaction has to see a clean branch — otherwise its `prepareCompaction`
	 * pass would keep the failed turn in the kept region and the retry would
	 * replay it. But a return that was not paired with a fresh compaction
	 * summary or a successful history rewrite means no recovery is in progress,
	 * even if queued user input gets drained next. Restoring the failed turn
	 * before that continuation preserves the visible stop reason and rebuilds the
	 * active assistant tail that `Agent.continue()` needs to dequeue follow-ups.
	 */
	async #runRecoveryCompactionWithRollback(
		reason: "overflow" | "incomplete",
		assistantMessage: AssistantMessage,
		options: {
			autoContinue: boolean;
			triggerContextTokens?: number;
			excludeMediaMethods?: boolean;
			suppressContinuation?: boolean;
		},
	): Promise<RecoveryCompactionResult> {
		const compactionEntryBefore = this.#host.sessionManager.getLatestCompaction();
		await this.dropPersistedAssistantTurn(assistantMessage);
		const result = await this.#host.runAutoCompaction(reason, true, {
			autoContinue: options.autoContinue,
			triggerContextTokens: options.triggerContextTokens,
			phase: "mid_turn",
			excludeMediaMethods: options.excludeMediaMethods,
			suppressContinuation: options.suppressContinuation,
		});
		const compactionEntryAfter = this.#host.sessionManager.getLatestCompaction();
		if (result.historyRewritten !== true && compactionEntryAfter === compactionEntryBefore) {
			this.#restoreFailedAssistantTurn(assistantMessage);
		}
		return result;
	}

	#restoreFailedAssistantTurn(assistantMessage: AssistantMessage): void {
		if (!isEmptyErrorTurn(assistantMessage)) this.#host.sessionManager.appendMessage(assistantMessage);
		const lastMessage = this.#host.agent.state.messages.at(-1);
		if (
			lastMessage?.role === "assistant" &&
			this.#isSameAssistantMessage(lastMessage as AssistantMessage, assistantMessage)
		) {
			return;
		}
		this.#host.agent.appendMessage(assistantMessage);
	}

	#discardAcceptedTerminalEmptyStop(assistantMessage: AssistantMessage): void {
		const branch = this.#host.sessionManager.getBranchView();
		const branchIndex = branch.findLastIndex(
			entry =>
				entry.type === "message" &&
				entry.message.role === "assistant" &&
				this.#isSameAssistantMessage(entry.message, assistantMessage),
		);
		const branchEntry = branchIndex >= 0 ? branch[branchIndex] : undefined;
		// A branch entry's parent is the entry before it on the branch.
		const parentEntry =
			branchEntry?.parentId === null || branchEntry?.parentId === undefined ? undefined : branch[branchIndex - 1];
		const prunePrompt = parentEntry?.type === "custom_message";

		this.removeAssistantMessageFromActiveContext(assistantMessage, "accepted-terminal-empty-stop");
		const messages = this.#host.agent.state.messages;
		const promptIndex = lastContextIndex(messages);
		if (prunePrompt && messages[promptIndex]?.role === "custom") {
			this.#host.agent.replaceMessages(messages.toSpliced(promptIndex, 1));
		}

		if (!branchEntry) return;
		this.#cutBranchBefore(branch, prunePrompt ? branchIndex - 1 : branchIndex);
		this.#host.sessionManager.appendCustomEntry("accepted-terminal-empty-stop");
	}

	/**
	 * Move the persisted leaf to the parent of `branch[cutIndex]`, dropping that entry and the rest of the
	 * branch, then re-append the rows kept out of context that trailed it: they belong to the transcript,
	 * not to the discarded turn, and active context keeps them too.
	 */
	#cutBranchBefore(branch: readonly SessionEntry[], cutIndex: number): void {
		const parentId = branch[cutIndex]!.parentId;
		const kept = branch
			.slice(cutIndex + 1)
			.filter(
				(entry): entry is CustomMessageEntry =>
					entry.type === "custom_message" && entry.excludeFromContext === true,
			);
		this.#host.withBranchTransition(() => {
			if (parentId === null) {
				this.#host.sessionManager.resetLeaf();
			} else {
				this.#host.sessionManager.branch(parentId);
			}
		});
		for (const entry of kept) {
			this.#host.sessionManager.appendCustomMessageEntry(
				entry.customType,
				entry.content,
				entry.display,
				entry.details,
				entry.attribution,
				new Date(entry.timestamp).getTime(),
				true,
			);
		}
	}

	/**
	 * Drop an assistant turn from BOTH the live agent context and the persisted
	 * session branch (reparenting the leaf to the turn's parent), so a discarded
	 * turn does not resurface on reload. Used for empty/reasoning-only stops and
	 * the Gemini header-runaway interrupt, which must not replay a partial,
	 * loop-fueling thinking block.
	 */
	discardAssistantTurn(assistantMessage: AssistantMessage): string | undefined {
		this.removeAssistantMessageFromActiveContext(assistantMessage);

		const branch = this.#host.sessionManager.getBranchView();
		const branchEntry = this.#assistantBranchEntry(branch, assistantMessage);
		if (!branchEntry) {
			return undefined;
		}
		this.#cutBranchBefore(branch, branch.indexOf(branchEntry));
		return branchEntry.id;
	}

	/** The branch entry persisting `message`: its recorded entry id, else the last assistant entry with the same content. */
	#assistantBranchEntry(branch: readonly SessionEntry[], message: AssistantMessage): SessionEntry | undefined {
		const persistedEntryId = this.#host.persistedAssistantEntryId(message);
		return (
			(persistedEntryId === undefined
				? undefined
				: branch.find(
						entry =>
							entry.id === persistedEntryId && entry.type === "message" && entry.message.role === "assistant",
					)) ??
			branch.findLast(
				entry =>
					entry.type === "message" &&
					entry.message.role === "assistant" &&
					this.#isSameAssistantMessage(entry.message as AssistantMessage, message),
			)
		);
	}

	/** Index of the last assistant message in `messages` that is `message`, or -1. */
	#assistantIndex(messages: readonly AgentMessage[], message: AssistantMessage): number {
		for (let i = messages.length - 1; i >= 0; i--) {
			const candidate = messages[i];
			if (candidate.role === "assistant" && this.#isSameAssistantMessage(candidate, message)) return i;
		}
		return -1;
	}

	#isSameAssistantMessage(left: AssistantMessage, right: AssistantMessage): boolean {
		return (
			left === right ||
			(left.timestamp === right.timestamp &&
				left.provider === right.provider &&
				left.model === right.model &&
				left.stopReason === right.stopReason &&
				left.errorMessage === right.errorMessage &&
				Bun.hash(JSON.stringify(left.content)) === Bun.hash(JSON.stringify(right.content)))
		);
	}

	/**
	 * Classify retry decisions against the active session model. Test stream
	 * shims and provider adapters can emit generic assistant metadata, but retry
	 * policy belongs to the model that was actually requested for this turn.
	 */
	#classifyRetryMessage(message: AssistantMessage): number {
		const activeModel = this.#host.model();
		if (!activeModel || message.api === activeModel.api) {
			return AIError.classifyMessage(message);
		}

		const id = AIError.classifyMessage({
			api: activeModel.api,
			errorId: message.errorId,
			errorMessage: message.errorMessage,
			errorStatus: message.errorStatus,
			errorRequiresCompaction: message.errorRequiresCompaction,
		});
		message.errorId = id;
		return id;
	}

	#isUsagePreflightBlocked(message: AssistantMessage): boolean {
		return message.errorMessage?.startsWith(USAGE_PREFLIGHT_BLOCKED_PREFIX) === true;
	}
	/**
	 * Retry an empty, reason-less provider abort: a turn with no content that
	 * carries the generic sentinel (bare `abort()`), whether the provider
	 * finalized it as `stopReason: "aborted"` or leaked it as `stopReason:
	 * "error"` (a stalled/dropped stream reported as an error rather than an
	 * abort — issue #5375). Only fires while the session is neither aborting nor
	 * tearing down. A user/lifecycle abort (`#abortInProgress`), a dispose-driven
	 * abort (`#isDisposed`), or a session-induced streaming-edit guard abort
	 * (`StreamingEditGuard.abortTriggered` — failed-patch
	 * preview) is deliberate and MUST settle the turn instead: routing it through
	 * retry would orphan `#retryPromise` on a continuation the guard skips
	 * (hanging the in-flight `prompt()`) or silently undo the guard's intended
	 * abort. Deliberate user interrupts (`UserInterrupt`) and silent aborts carry
	 * their own marker, not the generic sentinel, so they never match here.
	 */
	isRetryableReasonlessAbort(message: AssistantMessage): boolean {
		if (
			(message.stopReason !== "aborted" && message.stopReason !== "error") ||
			// A `fallback` boundary is bookkeeping, not output: a stream aborted
			// right after a mid-turn server-side fallback persists `[fallback]`,
			// which is as replay-safe to retry as an empty turn (`isEmptyErrorTurn`
			// already counts the marker as no output).
			message.content.some(block => block.type !== "fallback") ||
			this.#host.abortInProgress() ||
			this.#host.isDisposed() ||
			this.#host.streamingEditAbortTriggered()
		) {
			return false;
		}

		const id = this.#classifyRetryMessage(message);
		if (message.stopReason === "aborted" && AIError.is(id, AIError.Flag.Abort)) return true;
		if (message.errorMessage === undefined || !Object.hasOwn(GENERIC_ABORT_MESSAGES, message.errorMessage)) {
			return false;
		}

		message.errorId = AIError.create(AIError.Flag.Abort);
		return true;
	}

	/**
	 * Own the exact Responses request-body-read timeout so terminal special outcomes
	 * cannot fall through to the generic 408 replay path.
	 */
	async handleResponsesRequestBodyReadTimeout(message: AssistantMessage): Promise<RequestBodyReadTimeoutRecovery> {
		if (message.stopReason !== "error" || !AIError.isResponsesRequestBodyReadTimeout(message)) {
			return "not-applicable";
		}
		const generation = this.#host.promptGeneration();
		const promptSequence = this.#host.promptSequence();
		const replayUnsafe = this.#hasReplayUnsafeOutput(message);
		const terminal = (): RequestBodyReadTimeoutRecovery => {
			if (!replayUnsafe) this.removeAssistantMessageFromActiveContext(message, "request-body-timeout-terminal");
			return "handled-terminal";
		};
		const retrySettings = cfgRetry.get(this.#host.settings);
		if (
			this.#requestBodyReadTimeoutRecoveryPromptSequence === promptSequence ||
			!retrySettings.enabled ||
			retrySettings.maxRetries <= this.#retryAttempt ||
			this.#host.isDisposed() ||
			this.#host.abortInProgress() ||
			this.#host.isCompacting() ||
			replayUnsafe
		) {
			return terminal();
		}

		this.#requestBodyReadTimeoutRecoveryPromptSequence = promptSequence;
		const shook = await this.#host.shakeForRequestBodyReadTimeout(generation);
		if (
			!shook ||
			this.#host.promptGeneration() !== generation ||
			this.#host.isDisposed() ||
			this.#host.abortInProgress()
		) {
			return terminal();
		}
		return (await this.#handleRetryableError(message, { allowModelFallback: false })) ? "handled-retry" : terminal();
	}

	/**
	 * Check if an error is retryable (transient errors, usage limits, or
	 * account-scoped policy denials that can rotate credentials).
	 * Context overflow is NOT retryable (handled by compaction instead).
	 */
	isRetryableError(message: AssistantMessage): boolean {
		if (message.stopReason !== "error") return false;
		if (this.#isUsagePreflightBlocked(message)) return false;
		if (AIError.isResponsesRequestBodyReadTimeout(message)) return false;
		if (AIError.isSignedContentRejection(this.#host.model()?.api, message)) return false;

		const id = this.#classifyRetryMessage(message);
		// Context overflow is handled by compaction, not retry.
		const contextWindow = this.#host.model()?.contextWindow ?? 0;
		if (AIError.isContextOverflow(message, contextWindow)) return false;

		// Credential rotation and classifier fallbacks are safe only before
		// committed text, images, tool calls, or server tools. Thinking-only
		// output remains replay-safe. A classifier refusal, malformed-function
		// response, or retriable transport error (the provider stream died
		// mid-turn after a complete tool call — e.g. a socket close — and every
		// emitted call was paired with a synthetic `executed: false` result) may
		// also be replayed when every emitted tool call is paired with positive
		// proof that it never executed.
		const replaySafeUnexecutedTools =
			(this.isClassifierRefusal(message) ||
				AIError.is(id, AIError.Flag.MalformedFunctionCall) ||
				AIError.retriable(id)) &&
			this.#unexecutedToolCallsReplaySafe(message);
		if (this.#hasReplayUnsafeOutput(message) && !replaySafeUnexecutedTools) return false;
		if (AIError.is(id, AIError.Flag.AccountPolicy) || this.isClassifierRefusal(message)) return true;
		// Admitted only so the retry handler can walk the fallback chain; it treats the
		// flag as this model's spent budget and never replays the same model.
		if (AIError.is(id, AIError.Flag.RetriesExhausted)) return true;
		return AIError.retriable(id);
	}

	/**
	 * True when every emitted tool call provably never executed and no other
	 * replay-unsafe output exists. The caller restricts this exception to
	 * classifier refusals, malformed-function responses, and retriable
	 * transport errors.
	 *
	 * Gemini can report `MALFORMED_FUNCTION_CALL` after streaming an earlier,
	 * well-formed call. Anthropic classifiers can likewise refuse after a call.
	 * The agent loop pairs each emitted-but-unrun call with a synthetic
	 * `executed: false` result, which proves `tool.execute()` never ran.
	 *
	 * Any uncertainty keeps the replay veto in place: the assistant must exist
	 * in state, every call must have a later synthetic result, every result must
	 * say `executed === false`, and the turn must contain no image, server tool,
	 * or committed non-whitespace text.
	 */
	#unexecutedToolCallsReplaySafe(message: AssistantMessage): boolean {
		const emittedToolCallIds = new Set<string>();
		for (const block of message.content) {
			if (block.type === "toolCall") {
				emittedToolCallIds.add(block.id);
				continue;
			}
			if (block.type === "image" || block.type === "anthropicServerTool") return false;
			if (block.type === "text" && this.#textReplayUnsafe(block.text)) return false;
		}
		if (emittedToolCallIds.size === 0) return false;

		// The errored assistant message is NOT the tail of state: the agent loop
		// appends the synthetic results after it before the turn ends, so locate it
		// by walking backwards exactly as `classifyResolvedInterruptedToolTurn` does.
		const messages = this.#host.agent.state.messages;
		const assistantIndex = this.#assistantIndex(messages, message);
		if (assistantIndex < 0) return false;

		const unexecutedToolCallIds = new Set<string>();
		for (let i = assistantIndex + 1; i < messages.length; i++) {
			const candidate = messages[i];
			if (candidate.role !== "toolResult" || !emittedToolCallIds.has(candidate.toolCallId)) continue;
			// Every result for an emitted call is inspected, not just the first: a
			// real result anywhere in the tail means the tool ran.
			if (!isSyntheticToolResultMessage(candidate) || candidate.details?.executed !== false) return false;
			unexecutedToolCallIds.add(candidate.toolCallId);
		}
		return unexecutedToolCallIds.size === emittedToolCallIds.size;
	}

	/**
	 * Classify a reasonless abort, idle stream stall, HTTP/2 stream reset, or
	 * premature stream close whose emitted tool calls all have results. The failed
	 * assistant/tool-result pair stays in context so continuation cannot replay
	 * completed side effects; synthetic results tell the next turn that an
	 * unexecuted call must be reissued.
	 */
	classifyResolvedInterruptedToolTurn(message: AssistantMessage): "reasonless-abort" | "stream-stall" | undefined {
		const id = this.#classifyRetryMessage(message);
		const genericAbort =
			message.errorMessage !== undefined && Object.hasOwn(GENERIC_ABORT_MESSAGES, message.errorMessage);
		const reasonlessAbort =
			(message.stopReason === "aborted" || message.stopReason === "error") &&
			!this.#host.abortInProgress() &&
			!this.#host.isDisposed() &&
			!this.#host.streamingEditAbortTriggered() &&
			((message.stopReason === "aborted" && AIError.is(id, AIError.Flag.Abort)) || genericAbort);
		if (!reasonlessAbort && !this.#isMidStreamTransportFailure(message, id)) return undefined;
		if (reasonlessAbort && genericAbort) message.errorId = AIError.create(AIError.Flag.Abort);

		// Idle stall and HTTP/2 RST both close the Cursor Connect stream:
		// the lazy watchdog aborts the request signal, and cursor.ts then
		// calls `h2Request.close()`. There is no in-flight server exec to
		// race, so unmarked MCP/todo blocks can continue once every emitted
		// call has a matching result. A reasonless abort ends the turn and
		// the agent loop pairs leftover calls with `executed: false`.
		const resolvedToolCallIds: string[] = [];
		for (const block of message.content) {
			if (block.type !== "toolCall") continue;
			resolvedToolCallIds.push(block.id);
		}
		if (resolvedToolCallIds.length === 0) return undefined;

		const messages = this.#host.agent.state.messages;
		const assistantIndex = this.#assistantIndex(messages, message);
		if (assistantIndex < 0) return undefined;

		const unresolvedToolCallIds = new Set(resolvedToolCallIds);
		for (let i = assistantIndex + 1; i < messages.length; i++) {
			const candidate = messages[i];
			if (candidate.role === "toolResult") unresolvedToolCallIds.delete(candidate.toolCallId);
		}
		if (unresolvedToolCallIds.size > 0) return undefined;
		return reasonlessAbort ? "reasonless-abort" : "stream-stall";
	}

	/**
	 * Mid-generation transport death: the local idle watchdog's stream stall, an
	 * HTTP/2 stream reset, a dropped WebSocket or delta tunnel, a gateway close
	 * without the terminal event, or a truncated stream envelope. A premature
	 * close (no finish_reason/terminal event) and an envelope that never reached
	 * its terminal frame — including a
	 * gateway's in-band `error` frame, which the provider reports as the same
	 * envelope truncation — are the same failure class as a stall or reset.
	 * Resets and closes are ignored while a deliberate abort, disposal, or
	 * streaming-edit abort owns the stream.
	 */
	#isMidStreamTransportFailure(message: AssistantMessage, id: number): boolean {
		if (message.stopReason !== "error" || !AIError.retriable(id)) return false;
		const errorMessage = message.errorMessage ?? "";
		if (STREAM_STALL_ERROR_RE.test(errorMessage)) return true;
		if (this.#host.abortInProgress() || this.#host.isDisposed() || this.#host.streamingEditAbortTriggered()) {
			return false;
		}
		return (
			AIError.isStreamEnvelopeTruncationText(errorMessage) ||
			AIError.isTransientStreamDropError(errorMessage) ||
			HTTP2_STREAM_RESET_ERROR_RE.test(errorMessage) ||
			AIError.PYTHON_HTTP2_STREAM_RESET_PATTERN.test(errorMessage) ||
			AIError.PYTHON_HTTP_INCOMPLETE_CHUNK_PATTERN.test(errorMessage) ||
			PREMATURE_STREAM_CLOSE_ERROR_RE.test(errorMessage)
		);
	}
	/**
	 * Retried turns remove the failed assistant message from active context.
	 * Thinking-only partials are safe to discard and replay: reasoning models
	 * routinely stall after long thinking with no visible output, and duplicated
	 * thinking display is materially lower harm than duplicated final text.
	 * Whitespace-only, buffered and discardable text are likewise safe since
	 * nothing meaningful stays with the user. Committed text, generated images,
	 * server tools, and retained tool calls are NOT safe: each has already
	 * rendered or may have side effects, so replaying the turn can duplicate
	 * user-visible output or work.
	 */
	#hasReplayUnsafeOutput(message: AssistantMessage): boolean {
		return message.content.some(
			block =>
				block.type === "toolCall" ||
				block.type === "image" ||
				block.type === "anthropicServerTool" ||
				(block.type === "text" && this.#textReplayUnsafe(block.text)),
		);
	}

	/** Text the user has already seen and keeps: replaying the turn would duplicate it. */
	#textReplayUnsafe(text: string): boolean {
		return this.#host.textOutput() === "committed" && hasNonWhitespace(text);
	}

	/**
	 * Known provider routes can repeatedly close after completing an expensive
	 * reasoning phase. One retry covers a transient edge failure; the normal
	 * ten-retry budget would otherwise replay the same reasoning cycle unchanged.
	 */
	#isBoundedThinkingStreamClose(message: AssistantMessage): boolean {
		if (!message.content.some(block => block.type === "thinking" && block.thinking.trim().length > 0)) {
			return false;
		}
		const errorMessage = message.errorMessage ?? "";
		return (
			(message.provider === "openrouter" &&
				/server_error:\s*stream closed with reason:\s*error/i.test(errorMessage)) ||
			(message.provider === "github-copilot" &&
				message.model === "grok-4.6" &&
				message.api === "openai-responses" &&
				/OpenAI responses stream closed before a terminal response event was received/i.test(errorMessage))
		);
	}
	/**
	 * First-attempt mid-stream transport drop with streamed progress: the socket
	 * died, or a gateway reported the upstream stream truncated, after the model
	 * had already emitted reasoning or tool calls, so the failure says nothing
	 * about model health — retry the same model once before consulting the
	 * fallback chain. A drop with no streamed content keeps the immediate
	 * fallback (a different route may genuinely help), as do later attempts.
	 * Never applies once the retry budget is spent (e.g. `retry.maxRetries: 0`):
	 * there is no same-model retry left, so the fallback-chain consult is the
	 * only recovery. Mirrors the stall handler's socket check, extended to turns
	 * with tool calls.
	 */
	#isFirstAttemptMidStreamTransportDrop(
		message: AssistantMessage,
		id: number,
		retryBudgetExhausted: boolean,
	): boolean {
		if (this.#retryAttempt !== 1 || retryBudgetExhausted) return false;
		if (message.stopReason !== "error" || !AIError.retriable(id)) return false;
		if (this.#host.streamingEditAbortTriggered()) return false;
		const errorMessage = message.errorMessage ?? "";
		if (
			!isUnexpectedSocketCloseMessage(errorMessage) &&
			!AIError.isTransientStreamDropError(errorMessage) &&
			!GATEWAY_STREAM_TRUNCATION_ERROR_RE.test(errorMessage)
		) {
			return false;
		}
		return message.content.some(
			block =>
				(block.type === "thinking" && block.thinking.trim().length > 0) ||
				block.type === "toolCall" ||
				(block.type === "text" && block.text.trim().length > 0),
		);
	}

	/** Checks whether a provider error represents a classifier refusal. */
	isClassifierRefusal(message: AssistantMessage): boolean {
		if (message.stopReason !== "error") return false;
		const stopType = message.stopDetails?.type;
		return stopType === "refusal" || stopType === "sensitive";
	}

	#getRetryFallbackResolutionContext(): RetryFallbackResolutionContext {
		return {
			chains: this.#getRetryFallbackChains(),
			getModelRole: role => this.#host.settings.getModelRole(role),
			modelLookup: this.#host.modelRegistry,
		};
	}
	#getRetryFallbackChains(): RetryFallbackChains {
		return getRetryFallbackChains(this.#host.settings);
	}

	/**
	 * Validate configured fallback chains, logging each warning and appending it
	 * to `configWarnings`. Runs once: at construction unless deferred by the owner.
	 */
	validateRetryFallbackChains(): void {
		if (this.#fallbackChainsValidated) return;
		this.#fallbackChainsValidated = true;
		let deferred = false;
		validateRetryFallbackChains(
			this.#host.settings,
			this.#host.modelRegistry,
			message => {
				logger.warn(message);
				this.#fallbackChainWarnings.add(message);
				this.#host.configWarnings.push(message);
			},
			{
				isDiscoveryPending: provider => {
					const pending = this.#host.modelRegistry.isProviderDiscoveryPending(provider);
					if (pending) deferred = true;
					return pending;
				},
			},
		);
		this.#pendingDiscoveryDeferredValidation = deferred;
	}

	/** Whether startup fallback-chain validation deferred any warning pending in-flight discovery (#10048). */
	hasPendingDiscoveryDeferredFallbackValidation(): boolean {
		return this.#pendingDiscoveryDeferredValidation;
	}

	/**
	 * Re-run fallback-chain validation once background discovery has settled and
	 * reconcile `configWarnings`. Startup validation suppresses "unknown model"
	 * warnings for selectors whose config-declared discovery provider had not yet
	 * populated the registry (a cold cache after `omp update` bumps the discovery
	 * namespace, #10048). With discovery done, drop any startup warning discovery
	 * resolved and surface warnings for selectors that stayed unknown.
	 *
	 * @returns true when `configWarnings` changed and the header must rebuild.
	 */
	revalidateRetryFallbackChainsAfterDiscovery(): boolean {
		const definitive = new Set<string>();
		validateRetryFallbackChains(this.#host.settings, this.#host.modelRegistry, message => definitive.add(message));
		this.#pendingDiscoveryDeferredValidation = false;
		let changed = false;
		for (const message of Array.from(this.#fallbackChainWarnings)) {
			if (definitive.has(message)) continue;
			const index = this.#host.configWarnings.indexOf(message);
			if (index !== -1) {
				this.#host.configWarnings.splice(index, 1);
				changed = true;
			}
			this.#fallbackChainWarnings.delete(message);
		}
		for (const message of definitive) {
			if (this.#fallbackChainWarnings.has(message)) continue;
			logger.warn(message);
			this.#fallbackChainWarnings.add(message);
			this.#host.configWarnings.push(message);
			changed = true;
		}
		return changed;
	}

	#canRestorePrimary(active: ActiveRetryFallbackState): boolean {
		return (
			!active.pinned &&
			getRetryFallbackRevertPolicy(this.#host.settings) === "cooldown-expiry" &&
			(active.usageResetAt === undefined ||
				(this.#fallbackRouted && cfgRetryUsageAwareFallback.get(this.#host.settings)))
		);
	}

	/** Clears fallback ownership after an explicit model change or a restore. */
	clearActiveRetryFallback(): void {
		this.#fallbackGeneration += 1;
		this.#activeRetryFallback = undefined;
		this.#fallbackRoutedFor = undefined;
	}

	/** Ends a usage fallback when a new session starts; a rate-limit fallback still returns after its cooldown. */
	clearActiveUsageFallback(): void {
		if (this.#activeRetryFallback?.usageResetAt !== undefined) this.clearActiveRetryFallback();
	}

	/**
	 * Advances the fallback epoch after a manual effort-only selection (`/model`
	 * effort pickers, `cycleThinkingLevel`). A manual effort change lands without
	 * a model swap, so `clearActiveRetryFallback`'s model-ownership reset does not
	 * run; without this epoch advance, cancellation rollback windows that awaited
	 * across the selection read the same generation, judge themselves still
	 * owners, and journal the cancelled hop's saved effort over the user's newer
	 * choice. Advancing the epoch alone keeps the active fallback recorded while
	 * every stale rollback bails out and preserves the newer selection.
	 */
	noteExternalThinkingSelection(): void {
		this.#fallbackGeneration += 1;
		// Mark this epoch as effort-only: the generation advanced without a model
		// change, so a restore guard may finish its transaction instead of treating
		// the bump as a newer model choice taking over the session.
		this.#effortOnlyGeneration = this.#fallbackGeneration;
	}

	/** Checks cooldowns against fresh usage evidence when the failure was quota-related. */
	async isRetryFallbackSelectorSuppressed(
		selector: RetryFallbackSelector,
		signal?: AbortSignal,
		sessionIdOverride?: string,
	): Promise<boolean> {
		return this.#host.modelRegistry.isSelectorSuppressedWithRecovery(selector.raw, {
			sessionId: sessionIdOverride ?? this.#host.sessionId(),
			reserveFraction: cfgRetryUsageReservePct.get(this.#host.settings) / 100,
			signal,
		});
	}

	/**
	 * The primary model an active retry fallback stands in for: the model the
	 * session normally goes back to (on resume, which starts on the role's own
	 * model unless it is usage-limited, and under the default `cooldown-expiry`
	 * revert policy for an unpinned fallback), so it must read whatever the
	 * fallback writes.
	 */
	retryFallbackPrimary(): Model | undefined {
		const active = this.#activeRetryFallback;
		if (!active) return undefined;
		const selector = parseRetryFallbackSelector(active.originalSelector, this.#host.modelRegistry);
		return selector && this.#host.modelRegistry.find(selector.provider, selector.id);
	}

	/** Records the cooldown that should suppress a failing selector. */
	noteRetryFallbackCooldown(
		currentSelector: string,
		retryAfterMs: number | undefined,
		errorMessage: string,
		usageLimitFailureTime?: number,
		sessionIdOverride?: string,
	): void {
		let cooldownMs = retryAfterMs;
		if (!cooldownMs || cooldownMs <= 0) {
			const reason = parseRateLimitReason(errorMessage);
			cooldownMs = reason === "UNKNOWN" ? 5 * 60 * 1000 : calculateRateLimitBackoffMs(reason);
		}
		this.#host.modelRegistry.suppressSelector(
			currentSelector,
			Date.now() + cooldownMs,
			usageLimitFailureTime,
			sessionIdOverride ?? this.#host.sessionId(),
		);
	}

	/**
	 * Map the failing model selector to the chain key that owns it, by
	 * specificity: an exact model-selector key, then a `provider/*` wildcard,
	 * then a model role whose current assignment matches, then `default`.
	 * Model-oriented keys win over roles so a chain follows the model across
	 * role reassignments.
	 */
	resolveRetryFallbackRole(
		currentSelector: string,
		currentModel: Model | null | undefined = this.#host.model(),
		roleHint?: string,
	): string | undefined {
		return resolveRetryFallbackChainKey(
			this.#getRetryFallbackResolutionContext(),
			currentSelector,
			currentModel,
			roleHint ?? this.#liveRetryRoleHint(currentModel),
		);
	}

	/**
	 * Chain keys to consult for the active model, most specific walk first: the
	 * chain that owns the current fallback walk, then the chain the CURRENT model
	 * owns when that is a different key.
	 *
	 * The second key is what makes a chain reachable from the end of another one.
	 * `#activeRetryFallback.role` is pinned at the first hop and never
	 * re-resolved, so a session that lands on the last entry of one chain has no
	 * candidate left and retries the same model until the budget is gone — even
	 * when that entry is itself a chain key with its own fallbacks configured
	 * (`anthropic/claude-opus-5 -> … -> runinfra/deepseek-v4-pro`, whose own
	 * `runinfra/deepseek-v4-pro -> openrouter/deepseek/…` chain was unreachable).
	 *
	 * Two keys is the whole walk per attempt. Chains that point at each other
	 * alternate models instead of looping in place; the walk itself is bounded
	 * per saga by `#fallbackWalkTried`, because every hop resets the retry
	 * budget and a failed model's cooldown may expire before the next hop.
	 */
	retryFallbackChainKeys(
		currentSelector: string,
		currentModel: Model | null | undefined = this.#host.model(),
		options?: { pinnedRole?: string; roleHint?: string },
	): string[] {
		// An explicitly supplied pin (even undefined) belongs to a separate owner, e.g. an advisor;
		// never inherit the main session's active fallback role for it.
		const pinned = options && "pinnedRole" in options ? options.pinnedRole : this.#activeRetryFallback?.role;
		const current = this.resolveRetryFallbackRole(currentSelector, currentModel, options?.roleHint);
		if (!pinned) return current ? [current] : [];
		return current && current !== pinned ? [pinned, current] : [pinned];
	}

	/**
	 * Live session role for chain lookup, provided its assignment still matches the active model.
	 * Temporary switches record the `fallback` role; skipping them keeps the assigned role (e.g. a
	 * subagent's own, possibly empty, chain) once the session is back on that role's model.
	 */
	#liveRetryRoleHint(currentModel: Model | null | undefined): string | undefined {
		const role = this.#host.sessionManager?.getLastModelChangeRole?.({ skipEphemeral: true });
		if (!role || !currentModel) return undefined;
		const configured = this.#host.settings.getModelRole(role);
		if (!configured) return undefined;
		const resolved = resolveModelOverride([configured], this.#host.modelRegistry, this.#host.settings);
		return resolved.model && routedModelsAreEqual(resolved.model, currentModel) ? role : undefined;
	}

	/** Finds fallback candidates that follow the active selector. */
	findRetryFallbackCandidates(
		role: string,
		currentSelector: string,
		currentModel: Model | null | undefined = this.#host.model(),
		options?: { wrapAround?: boolean },
	): RetryFallbackSelector[] {
		const candidates = findRetryFallbackCandidates(
			this.#getRetryFallbackResolutionContext(),
			role,
			currentSelector,
			currentModel,
			options,
		);
		if (!cfgOffline.get(this.#host.settings)) return candidates;
		const provider = this.#host.model()?.provider;
		return candidates.filter(candidate => provider !== undefined && candidate.provider === provider);
	}

	#modelUsageHealth(model: Model, signal?: AbortSignal): Promise<ModelUsageHealth> {
		return this.#host.modelRegistry.authStorage.health.model(model.provider, {
			modelId: model.id,
			sessionId: this.#host.sessionId(),
			baseUrl: model.baseUrl,
			reserveFraction: cfgRetryUsageReservePct.get(this.#host.settings) / 100,
			signal,
		});
	}

	async #maybeApplyUsageAwareFallback(signal: AbortSignal, confirmer?: UsageFallbackConfirmer): Promise<boolean> {
		if (!cfgRetryUsageAwareFallback.get(this.#host.settings)) return false;
		const currentModel = this.#host.model();
		if (!currentModel) return false;
		const sessionId = this.#host.sessionManager.getSessionId();
		const currentSelector = formatRetryFallbackSelector(currentModel, this.#host.thinkingLevel());
		let health: ModelUsageHealth;
		try {
			health = await this.#modelUsageHealth(currentModel, signal);
		} catch (error) {
			if (signal.aborted || !routedModelsAreEqual(this.#host.model(), currentModel)) return false;
			logger.debug("Usage-aware runtime preflight failed open", {
				provider: currentModel.provider,
				model: currentModel.id,
				error: String(error),
			});
			return false;
		}
		if (signal.aborted || !routedModelsAreEqual(this.#host.model(), currentModel)) return false;
		const selectedAccount = health.accounts.find(account => account.selected);
		if (health.state === "healthy") {
			// A healthy sibling does not end the selected account's reserve episode.
			if (selectedAccount?.state === "healthy") this.#usageReserveApproval = undefined;
			if (
				// An explicit pin survives reserve recovery: release only automatic
				// warm affinities when a sibling is healthy.
				!this.#host.modelRegistry.authStorage.sessions.isExplicit(currentModel.provider, this.#host.sessionId()) &&
				selectedAccount &&
				selectedAccount.state !== "healthy" &&
				health.accounts.some(account => account.state === "healthy")
			) {
				this.#host.modelRegistry.authStorage.sessions.release(currentModel.provider, this.#host.sessionId());
			}
			return false;
		}
		// Missing quota data is not evidence that the reserve episode ended.
		if (health.state === "unknown") return false;
		if (health.state !== "reserve") this.#usageReserveApproval = undefined;

		const reservePolicy = cfgRetryUsageReservePolicy.get(this.#host.settings);
		if (reservePolicy === "fail-closed") {
			const condition = health.state === "reserve" ? "reserve reached" : "usage depleted";
			throw new Error(
				`${USAGE_PREFLIGHT_BLOCKED_PREFIX} ${condition} for ${currentSelector}; reserve policy is fail-closed.`,
			);
		}
		if (
			reservePolicy === "confirm" &&
			health.state === "reserve" &&
			this.#usageReserveApproval?.sessionId === sessionId &&
			this.#usageReserveApproval.model === formatModelStringWithRouting(currentModel)
		) {
			return false;
		}
		if (!cfgRetryModelFallback.get(this.#host.settings) || this.#host.modelFallbackDisabled?.()) return false;

		const fallback = await this.#findKeyedRetryFallback(currentSelector, currentModel, signal);
		if (!fallback) return false;

		let shouldFallback = health.state === "depleted" || reservePolicy === "auto" || !confirmer;
		if (!shouldFallback && health.state === "reserve" && confirmer) {
			const remainingFraction =
				selectedAccount?.remainingFraction ??
				health.accounts.reduce<number | undefined>((minimum, account) => {
					if (account.remainingFraction === undefined) return minimum;
					return minimum === undefined ? account.remainingFraction : Math.min(minimum, account.remainingFraction);
				}, undefined);
			shouldFallback = await this.#confirmUsageFallback(
				confirmer,
				{
					from: currentSelector,
					to: fallback.selector.raw,
					remainingPercent: remainingFraction === undefined ? undefined : Math.max(0, remainingFraction * 100),
				},
				signal,
			);
			if (
				signal.aborted ||
				this.#host.sessionManager.getSessionId() !== sessionId ||
				!routedModelsAreEqual(this.#host.model(), currentModel)
			)
				return false;
		}
		if (!shouldFallback) {
			// Auto thinking changes effort between turns, not the coding-plan quota.
			this.#usageReserveApproval = { model: formatModelStringWithRouting(currentModel), sessionId };
			return false;
		}
		this.#usageReserveApproval = undefined;
		// A first hop leaves the model the session returns to; a later hop keeps the original's terms.
		const returns =
			!this.#activeRetryFallback && getRetryFallbackRevertPolicy(this.#host.settings) === "cooldown-expiry";
		return this.applyRetryFallbackCandidate(fallback.role, fallback.selector, currentSelector, {
			usageResetAt: earliestUsageReset(health, Date.now()) ?? null,
			apiKey: fallback.apiKey,
			signal,
			cause: {
				trigger: "usage-preflight",
				reason: describeUsageFallback(health, cfgRetryUsageReservePct.get(this.#host.settings), returns),
			},
		});
	}

	/**
	 * Switches off a model whose provider has no usable credential onto the first
	 * keyed fallback candidate. Unpinned, so the primary is restored once its
	 * credential returns.
	 */
	async applyMissingCredentialFallback(signal: AbortSignal): Promise<boolean> {
		if (!cfgRetryModelFallback.get(this.#host.settings) || this.#host.modelFallbackDisabled?.()) return false;
		const currentModel = this.#host.model();
		if (!currentModel) return false;
		const currentSelector = formatRetryFallbackSelector(currentModel, this.#host.thinkingLevel());
		const fallback = await this.#findKeyedRetryFallback(currentSelector, currentModel, signal);
		if (!fallback) return false;
		return this.applyRetryFallbackCandidate(fallback.role, fallback.selector, currentSelector, {
			apiKey: fallback.apiKey,
			signal,
			cause: { trigger: "missing-credential", reason: `no credential for ${currentModel.provider}` },
		});
	}

	/** First keyed, eligible fallback candidate; undefined when none or when the walk went stale. */
	async #findKeyedRetryFallback(
		currentSelector: string,
		currentModel: Model,
		signal: AbortSignal,
	): Promise<{ role: string; selector: RetryFallbackSelector; apiKey: string } | undefined> {
		const stale = () => signal.aborted || !routedModelsAreEqual(this.#host.model(), currentModel);
		for (const role of this.retryFallbackChainKeys(currentSelector, currentModel)) {
			for (const candidate of this.findRetryFallbackCandidates(role, currentSelector, currentModel)) {
				if (await this.isRetryFallbackSelectorSuppressed(candidate, signal)) continue;
				const resolved = resolveModelOverride([candidate.raw], this.#host.modelRegistry, this.#host.settings);
				const candidateModel = resolved.model ?? this.#host.modelRegistry.find(candidate.provider, candidate.id);
				if (!candidateModel || !this.#host.modelRegistry.hasConfiguredAuth(candidateModel)) continue;
				if (cfgOffline.get(this.#host.settings) && candidateModel.provider !== currentModel.provider) continue;
				const ceiling = this.#host.thinkingLevelCeiling(candidateModel);
				if (ceiling !== undefined && !modelSupportsEffortCeiling(candidateModel, ceiling)) continue;
				// Skip a candidate whose window cannot hold the live context so we
				// never switch onto an oversized request (issue #8065).
				if (!this.#host.contextFitsModel(candidateModel)) continue;
				try {
					const candidateHealth = await this.#modelUsageHealth(candidateModel, signal);
					if (stale()) return undefined;
					if (candidateHealth.state === "depleted" || candidateHealth.state === "reserve") continue;
					if (candidateHealth.state === "healthy") {
						const selected = candidateHealth.accounts.find(account => account.selected);
						if (
							// An explicit pin survives reserve recovery: release only automatic
							// warm affinities when a sibling is healthy.
							!this.#host.modelRegistry.authStorage.sessions.isExplicit(
								candidateModel.provider,
								this.#host.sessionId(),
							) &&
							selected &&
							selected.state !== "healthy" &&
							candidateHealth.accounts.some(account => account.state === "healthy")
						) {
							this.#host.modelRegistry.authStorage.sessions.release(
								candidateModel.provider,
								this.#host.sessionId(),
							);
						}
					}
				} catch {
					if (stale()) return undefined;
					// Unknown usage fails open for an otherwise valid fallback.
				}
				if (stale()) return undefined;
				let apiKey: string | undefined;
				try {
					apiKey = await this.#host.modelRegistry.getApiKey(candidateModel, this.#host.sessionId(), { signal });
				} catch {
					if (stale()) return undefined;
					continue;
				}
				if (stale()) return undefined;
				if (!apiKey) continue;
				return { role, selector: candidate, apiKey };
			}
		}
		return undefined;
	}

	async #confirmUsageFallback(
		confirmer: UsageFallbackConfirmer,
		confirmation: UsageFallbackConfirmation,
		signal: AbortSignal,
	): Promise<boolean> {
		if (signal.aborted) return false;
		const aborted = Promise.withResolvers<boolean>();
		const onAbort = () => aborted.resolve(false);
		signal.addEventListener("abort", onAbort, { once: true });
		try {
			return await Promise.race([confirmer(confirmation, signal), aborted.promise]);
		} finally {
			signal.removeEventListener("abort", onAbort);
		}
	}

	/**
	 * Whether applying `candidate` at `selector`'s thinking level would leave the
	 * request unchanged: the same routed model identity (provider, id AND the
	 * `@upstream` route `formatModelStringWithRouting` preserves) and the same
	 * effective thinking level after the ceiling clamp in
	 * {@link applyRetryFallbackCandidate} and the per-model clamp in
	 * `setThinkingLevel`. A different route or a different effective level is a
	 * real change of request and stays eligible.
	 */
	#isNoOpRetryFallback(candidate: Model, selector: RetryFallbackSelector): boolean {
		const active = this.#host.model();
		if (!active || formatModelStringWithRouting(candidate) !== formatModelStringWithRouting(active)) return false;
		const configured = this.#host.configuredThinkingLevel();
		const requested = selector.thinkingLevel ?? configured;
		if (requested === AUTO_THINKING || configured === AUTO_THINKING) return requested === configured;
		const effective = resolveThinkingLevelForModel(
			candidate,
			clampThinkingLevelToCeiling(candidate, requested, this.#host.thinkingLevelCeiling(candidate)),
		);
		return effective === configured;
	}

	async applyRetryFallbackCandidate(
		role: string,
		selector: RetryFallbackSelector,
		currentSelector: string,
		options: {
			pinFallback?: boolean;
			usageResetAt?: number | null;
			apiKey?: string;
			signal?: AbortSignal;
			cause: RetryFallbackCause;
		},
	): Promise<boolean> {
		const generation = this.#fallbackGeneration;
		const resolved = resolveModelOverride([selector.raw], this.#host.modelRegistry, this.#host.settings);
		const candidate = resolved.model ?? this.#host.modelRegistry.find(selector.provider, selector.id);
		if (!candidate) {
			throw new Error(`Retry fallback model not found: ${selector.raw}`);
		}
		if (cfgOffline.get(this.#host.settings) && candidate.provider !== this.#host.model()?.provider) return false;
		const apiKey =
			options.apiKey ??
			(await this.#host.modelRegistry.getApiKey(candidate, this.#host.sessionId(), { signal: options.signal }));
		if (options.signal?.aborted || generation !== this.#fallbackGeneration) return false;
		if (!apiKey) {
			throw new Error(`No API key for retry fallback ${selector.raw}`);
		}

		// Capture the configured selector (auto-aware) so a fallback chain preserves
		// `auto` instead of collapsing it to the level it resolved to this turn.
		const currentThinkingLevel = this.#host.configuredThinkingLevel();
		const requestedThinkingLevel = selector.thinkingLevel ?? currentThinkingLevel;
		// A fallback selector's explicit level (or the carried level after the
		// replacement model's floor clamp) must never exceed the session's
		// per-spawn effort ceiling.
		const nextThinkingLevel =
			requestedThinkingLevel === AUTO_THINKING
				? requestedThinkingLevel
				: clampThinkingLevelToCeiling(
						candidate,
						requestedThinkingLevel,
						this.#host.thinkingLevelCeiling(candidate),
					);
		const candidateSelector = formatModelStringWithRouting(candidate);
		const previousModel = this.#host.model();
		// Capture the edit mode under the outgoing model so the base system prompt
		// can be re-synced once the swap commits — `edit.modelVariants` and other
		// model-dependent prompt policy would otherwise stay pinned to the
		// chain-head model after an auto-fallback (issue #11983).
		// Mark routing BEFORE the swap: `setModelWithProviderSessionReset` moves the
		// model and fans `model_changed` out to subscribers synchronously, and a
		// listener reading attribution in that window must already see the incoming
		// candidate as fallback-routed. Attribution itself is safe regardless — it
		// names the last model that served, which this swap has not changed.
		const routedBeforeSwap = this.#fallbackRoutedFor;
		const servedBeforeSwap = this.#activeRetryFallback?.served;
		const activeFallbackBefore = this.#activeRetryFallback
			? {
					lastAppliedFallbackThinkingLevel: this.#activeRetryFallback.lastAppliedFallbackThinkingLevel,
					pinned: this.#activeRetryFallback.pinned,
				}
			: undefined;
		this.#markFallbackRouted();
		if (this.#activeRetryFallback) this.#activeRetryFallback.served = false;
		await this.#host.setModelWithProviderSessionReset(candidate);
		// An effort-only epoch bump landing during the swap await advances
		// `#fallbackGeneration` without replacing the model: the candidate is
		// installed and this apply still owns the transaction, so continue
		// instead of abandoning it — but skip the effort write below, since the
		// user's newer selection must survive. A genuine model replacement also
		// advances the epoch; the `model() !== candidate` guard below rejects it.
		// An effort-only epoch bump plus cancellation: the candidate is still
		// installed and unrecorded, so this continuation must finish the model
		// transaction (journal, attribution, synchronization) instead of
		// returning and stranding the session on a model whose cooldown-based
		// restoration can never fire. A genuine replacement still aborts here.
		const effortOnlyEpochBump = generation !== this.#fallbackGeneration && this.#host.model() === candidate;
		if (generation !== this.#fallbackGeneration && options.signal?.aborted && !effortOnlyEpochBump) return false;
		if (options.signal?.aborted && !effortOnlyEpochBump) {
			this.#fallbackRoutedFor = routedBeforeSwap;
			if (this.#activeRetryFallback) this.#activeRetryFallback.served = servedBeforeSwap;
			if (previousModel && this.#host.model() === candidate) {
				await this.#host.setModelWithProviderSessionReset(previousModel);
			}
			return false;
		}
		if (this.#host.model() !== candidate) {
			this.#fallbackRoutedFor = routedBeforeSwap;
			if (this.#activeRetryFallback) this.#activeRetryFallback.served = servedBeforeSwap;
			return false;
		}
		const appendedModelChangeId = this.#host.sessionManager.appendModelChange(
			candidateSelector,
			EPHEMERAL_MODEL_CHANGE_ROLE,
			{
				fallback: { from: currentSelector, ...options.cause },
			},
		);
		this.#host.settings.getStorage()?.recordModelUsage(candidateSelector);
		// Only the fallback selector's level is written when this apply still owns
		// the effort: an effort-only epoch bump already put the user's newer
		// selection in place, and writing `nextThinkingLevel` over it would
		// journal an older value and mark it fallback-applied.
		if (generation === this.#fallbackGeneration) this.#host.setThinkingLevel(nextThinkingLevel);
		if (!this.#activeRetryFallback) {
			this.#activeRetryFallback = {
				role,
				originalSelector: currentSelector,
				originalThinkingLevel: currentThinkingLevel,
				lastAppliedFallbackThinkingLevel: nextThinkingLevel,
				pinned: options.pinFallback === true,
				usageResetAt: options.usageResetAt,
			};
		} else {
			this.#activeRetryFallback.lastAppliedFallbackThinkingLevel = nextThinkingLevel;
			this.#activeRetryFallback.pinned = this.#activeRetryFallback.pinned || options.pinFallback === true;
		}
		// Fold held head drift for the installed candidate: the head machinery re-renders
		// model-dependent prompt policy per model, so a hop keeps the rendered bytes stable.
		await this.#host.reconcileHead();
		if (options.signal?.aborted || generation !== this.#fallbackGeneration) {
			// Cancellation or an explicit model change landed while the post-swap
			// synchronization awaited. Roll back only what this apply still owns:
			// a generation change means a newer explicit selection owns the model,
			// and reinstating the old fallback there would overwrite the user's
			// choice, so leave that newer state untouched — except an effort-only
			// epoch bump: it advances `#fallbackGeneration` without replacing the
			// model, so the candidate above is still installed but unrecorded (no
			// `model_change` journal, no `#activeRetryFallback` attribution), and
			// abandoning it there would strand the session on a model whose
			// cooldown-based restoration can never fire. The model transaction is
			// still this continuation's to finish: complete the apply below
			// without touching the effort the user's newer selection put in place.
			const effortOnlyBump = generation !== this.#fallbackGeneration && this.#host.model() === candidate;
			if (effortOnlyBump) {
				// Journaling, usage recording and attribution above already recorded
				// this apply with the fallback selector's level
				// (`lastAppliedFallbackThinkingLevel === nextThinkingLevel`, never the
				// user's newer selection — cooldown-expiry restore treats
				// `current === lastApplied` as fallback-owned and would otherwise
				// overwrite the user's effort with the original level). The user's
				// newer effort is live; finish by emitting the applied event only.
				await this.#host.emitSessionEvent({
					type: "retry_fallback_applied",
					from: currentSelector,
					to: selector.raw,
					role,
					reason: describeFallbackCause(options.cause),
				});
				return true;
			}
			if (
				options.signal?.aborted &&
				generation === this.#fallbackGeneration &&
				previousModel !== undefined &&
				this.#host.model() === candidate
			) {
				this.#fallbackRoutedFor = routedBeforeSwap;
				if (this.#activeRetryFallback) {
					if (activeFallbackBefore) {
						this.#activeRetryFallback.served = servedBeforeSwap;
						this.#activeRetryFallback.lastAppliedFallbackThinkingLevel =
							activeFallbackBefore.lastAppliedFallbackThinkingLevel;
						this.#activeRetryFallback.pinned = activeFallbackBefore.pinned;
					} else {
						this.#activeRetryFallback = undefined;
					}
				}
				// Restore the model before its thinking level: `setThinkingLevel` clamps
				// against the active model, so restoring `currentThinkingLevel` while the
				// candidate is still active silently drops a reasoning-capable primary's
				// configured effort and the model restore never reapplies it.
				await this.#host.setModelWithProviderSessionReset(previousModel);
				// The model restore's reconciliation awaited: this is a fresh ownership
				// window. An explicit selection landing in that window advances
				// `#fallbackGeneration` and installs the newer model and its configured
				// effort; applying the cancelled turn's saved effort on top would journal
				// an older value over the user's newer choice.
				if (generation !== this.#fallbackGeneration || this.#host.model() !== previousModel) return false;
				// Reapply the surviving hop's effort before the durable discard:
				// `setThinkingLevel` appends its journal entry while the cancelled hop's
				// `model_change` is still the branch tip, so the durable discard removes
				// this write along with the doomed branch. Writing it after the discard
				// left a fresh ordinary `thinking_level_change` on the surviving branch,
				// which `buildSessionContext()` reads as a non-fallback effort selection
				// and a later resume would restore the primary at the surviving hop's
				// effort instead of the session's original one. The level clamps against
				// the active model, and the previous model is already reinstated here, so
				// the entry matches what the surviving hop journaled.
				this.#host.setThinkingLevel(currentThinkingLevel);
				// A user service-tier choice (e.g. Fast toggled off) landing while the
				// synchronization awaited lives inside the subtree this discard removes;
				// `discardEntryDurably()` preserves only direct metadata children, so a
				// tier entry below the hop's `thinking_level_change` would fall off the
				// active branch and a resume would restore the pre-rollback tier.
				const preservedTier = newestSubtreeServiceTier(this.#host.sessionManager, appendedModelChangeId);
				// Concurrent `set_todos` edits accepted during the rollback's
				// synchronization are direct children of thinking/metadata entries in
				// this subtree; capture them so they can be re-journaled after the
				// discard instead of falling off the active branch.
				const preservedTodoEdits = subtreeUserTodoEdits(this.#host.sessionManager, appendedModelChangeId);
				// A preset edit (`editSessionModelRole()` or an SDK `setModelPreset()`) accepted
				// while the rollback's synchronization awaited is journaled below the hop's
				// thinking entry in this subtree; capture it so it can be re-journaled on the
				// surviving branch after the discard instead of falling off the active branch.
				const preservedPreset = newestSubtreeModelPreset(this.#host.sessionManager, appendedModelChangeId);
				// Durably discard the cancelled fallback `model_change`: moving only the
				// in-memory leaf is lost on reload, because the loader selects the last
				// physical journal entry and would resurrect the cancelled selection.
				await this.#host.sessionManager.discardEntryDurably(appendedModelChangeId);
				// Re-journal the preserved tier choice on the surviving branch (live
				// state already holds it; this only keeps replay faithful) — unless a
				// newer tier entry already survived the discard: the user's selection
				// landing while the discard awaited owns the journal, and replaying the
				// preserved snapshot over it would restore the older tier on resume.
				if (preservedTier && !rejournalledTierIsStale(this.#host.sessionManager, preservedTier)) {
					this.#host.sessionManager.appendServiceTierChange(preservedTier.serviceTier);
				}
				// Re-journal the preserved todo edits on the surviving branch (live
				// state already holds the user's list; this only keeps replay
				// faithful) — unless a newer todo edit already survived the discard:
				// the user's selection landing while the discard awaited owns the
				// journal, and replaying the preserved snapshot over it would restore
				// an older list on resume. This preservation is independent of model
				// ownership: a manual `setModel()` landing during the discard's awaited
				// rewrite owns the model, but the user's accepted edits are live user
				// state whose journal must survive the discard regardless.
				if (
					preservedTodoEdits.length > 0 &&
					!preservedTodoEditsAreStale(this.#host.sessionManager, preservedTodoEdits)
				) {
					for (const edit of preservedTodoEdits) {
						this.#host.sessionManager.appendCustomEntry(USER_TODO_EDIT_CUSTOM_TYPE, edit.data);
					}
				}
				// Re-journal the preserved preset choice on the surviving branch (live
				// state already holds it; this only keeps replay faithful) — unless a
				// newer preset entry already survived the discard: a preset edit landing
				// while the discard awaited owns the journal, and replaying the preserved
				// snapshot over it would restore the older preset on resume.
				if (preservedPreset && !rejournalledPresetIsStale(this.#host.sessionManager, preservedPreset)) {
					this.#host.sessionManager.appendModelPreset(restoredPresetValue(preservedPreset));
				}
				// The durable discard awaited: a manual `setModel()` landing in that
				// window advances `#fallbackGeneration` and installs the user's model.
				// The ownership check ran before the await, so recheck the generation and
				// the active model here; a newer explicit selection owns both the model
				// and its effort, and the cancelled hop's saved level must not overwrite
				// it.
				if (generation !== this.#fallbackGeneration || this.#host.model() !== previousModel) return false;
				// The pre-swap synchronization may already have committed the candidate's
				// base prompt (edit-mode or inline-descriptor change) before cancellation
				// landed. The model restore reconciles archive/think-tool state only, so
				// rebuild here to put the previous model's prompt surface back.
				// The rebuild awaits: forward a model-specific ownership predicate so a
				// stale rebuild (a newer selection landing mid-render) is rejected before
				// it can journal the cancelled hop's prompt surface over newer state.
				// The model comparison, not `#fallbackGeneration`: an effort-only change
				// advances the generation without scheduling another synchronization, so
				// gating on the generation would skip this rebuild and leave the restored
				// model carrying the cancelled candidate's edit-mode/template prompt.
				// Reconcile the restored previous model's head: the head machinery owns the
				// per-model prompt surface, so this puts the previous model's bytes back after
				// the cancelled candidate's switch.
				await this.#host.reconcileHead();
			}
			return false;
		}
		await this.#host.emitSessionEvent({
			type: "retry_fallback_applied",
			from: currentSelector,
			to: selector.raw,
			role,
			reason: describeFallbackCause(options.cause),
		});
		return true;
	}

	async #tryRetryModelFallback(
		currentSelector: string,
		failedMessage: AssistantMessage,
		signal: AbortSignal,
		options?: {
			/** Provider whose quota is spent: its priced models are skipped, its zero-rate models stay candidates. */
			exhaustedQuotaProvider?: string;
			pinFallback?: boolean;
			preserveFailedTurn?: boolean;
			wrapAround?: boolean;
			/** This hop is a classifier-refusal walk, which visits each model at most once per turn. */
			refusalWalk?: boolean;
			/** The retry policy retries the failed model if this hop does not switch. */
			sameModelRetryAvailable?: boolean;
		},
	): Promise<boolean> {
		signal.throwIfAborted();
		const generation = this.#fallbackGeneration;
		const latestAssistant = options?.preserveFailedTurn
			? failedMessage
			: this.#host.agent.state.messages.findLast(
					(message): message is AssistantMessage => message.role === "assistant" && message !== failedMessage,
				);
		// Permitted redemption targets are catalog policy on the refused model.
		const creditHandle = failedMessage.fallbackCreditHandle;
		const failedModel = creditHandle
			? this.#host.modelRegistry.find(failedMessage.provider, failedMessage.model)
			: undefined;
		const creditTargets = failedModel ? fallbackCreditTargets(failedModel) : [];
		// Deferring a sibling Anthropic candidate below is only worth it while
		// another attempt on the model that signed the replayed thinking follows:
		// the active model is that model, and the retry policy will retry it. Any
		// other failure — on a model that did not sign the thinking, or one the
		// policy does not retry (a refusal, a policy denial, a non-retryable error,
		// a wait past the delay cap, a spent budget) — has no source model to go
		// back to, so deferring left the whole chain untried and ended the turn.
		// Under retry.rateLimitWalksChain a rate limit on the signer counts as no
		// attempt too: the retry re-hits the same cap, while a chain entry may sit
		// under a different one.
		const sourceModel = this.#host.model();
		const signerRetryRemains =
			options?.sameModelRetryAvailable === true &&
			latestAssistant !== undefined &&
			!!sourceModel &&
			sourceModel.provider === latestAssistant.provider &&
			sourceModel.id === latestAssistant.model;
		// The request shape this hop leaves, keyed the way `#isNoOpRetryFallback`
		// compares a candidate: the configured level (auto included), never the
		// level `auto` happened to resolve to for this turn. Captured before any
		// swap so the applied candidate's thinking level cannot leak into the key.
		const leftKey = sourceModel
			? this.#fallbackWalkKey(sourceModel, this.#host.configuredThinkingLevel())
			: undefined;
		for (const role of this.retryFallbackChainKeys(currentSelector)) {
			for (const selector of this.findRetryFallbackCandidates(role, currentSelector, undefined, options)) {
				const suppressed = await this.isRetryFallbackSelectorSuppressed(selector, signal);
				signal.throwIfAborted();
				if (generation !== this.#fallbackGeneration) return false;
				if (suppressed) continue;
				if (options?.refusalWalk && this.#refusalWalkTried.has(formatRetryFallbackBaseSelector(selector))) continue;
				const resolved = resolveModelOverride([selector.raw], this.#host.modelRegistry, this.#host.settings);
				const candidate = resolved.model ?? this.#host.modelRegistry.find(selector.provider, selector.id);
				if (!candidate) continue;
				if (cfgOffline.get(this.#host.settings) && candidate.provider !== sourceModel?.provider) continue;
				// A model this saga already left is not a fresh chance: its failure was
				// not the cooldown's, so re-entering it only re-runs the same failed
				// request while the switch resets the retry budget (`A -> B -> A`).
				// `wrapAround` is the long-usage-limit last resort: it deliberately
				// revisits earlier cross-provider entries, whose cooldowns keep those
				// revisits finite instead of this walk set.
				if (
					!options?.wrapAround &&
					this.#fallbackWalkTried.has(this.#fallbackWalkKey(candidate, selector.thinkingLevel))
				)
					continue;
				// A candidate that would leave the request exactly as it is — same
				// routed model, same effective thinking level — is not a switch, and
				// must never be applied: `findRetryFallbackCandidates` excludes the
				// current model by selector STRING, while what gets applied is what
				// `resolveModelOverride` resolves that string to, clamped. When those
				// disagree, the swap "succeeds" onto the failing request, the caller
				// sets `switchedModel`, and the retry budget is reset to 1 on every
				// failure — an unbounded retry loop against a model that cannot work.
				if (this.#isNoOpRetryFallback(candidate, selector)) continue;
				// A provider quota bills only priced models; OpenCode Go's free models keep
				// answering once its usage limit is reached (issue #23359).
				if (
					options?.exhaustedQuotaProvider === candidate.provider &&
					getModelPricingStatus(candidate) === "fixed"
				) {
					continue;
				}
				// Redeeming Anthropic fallback credit replays the refused request's frozen
				// body; the server validates thinking blocks across the boundary itself
				// using the credit token.
				const canRedeemFallbackCredit =
					creditHandle !== undefined &&
					candidate.api === "anthropic-messages" &&
					candidate.provider === failedMessage.provider &&
					creditTargets.includes(candidate.id) &&
					Date.now() < creditHandle.expiresAt;
				// Anthropic signatures and redacted blocks are model-bound, while the
				// latest assistant response must remain byte-identical. While another
				// attempt on the model that signed them is still allowed, prefer it to a
				// same-provider model switch, which satisfies neither constraint; a later
				// cross-provider candidate's message transform can demote the foreign
				// thinking safely. A refusal, an account-policy denial, a non-retryable
				// error, a wait past `retry.maxDelayMs` or a spent budget makes no such
				// attempt, and, when `retry.rateLimitWalksChain` is on, a rate limit on
				// the signer makes only a futile one, so the chain moves to the
				// candidate.
				// A classifier refusal is one of those: the source model declines the same
				// request again, and Anthropic's documented retry for a refusal resends
				// the history unchanged on another Claude model, which drops the thinking
				// blocks it cannot read (preserved thinking, "Switching models
				// mid-conversation").
				// While the refusal's fallback credit can still be redeemed, only its
				// targets pass, so an earlier non-target entry cannot forfeit the credit.
				// An Anthropic-compatible proxy that will not verify a sibling model's
				// signature is covered by the transport, not by skipping the hop: the
				// `Invalid signature in thinking block` 400 escalates to a retry that
				// replays no thinking and succeeds, and the session stops replaying it
				// afterwards.
				const creditLive =
					creditHandle !== undefined && creditTargets.length > 0 && Date.now() < creditHandle.expiresAt;
				const refusalKeepsCredit = options?.refusalWalk === true && creditLive;
				if (
					(signerRetryRemains || refusalKeepsCredit) &&
					!canRedeemFallbackCredit &&
					candidate.api === "anthropic-messages" &&
					latestAssistant?.api === "anthropic-messages" &&
					latestAssistant.provider === candidate.provider &&
					latestAssistant.model !== candidate.id &&
					latestAssistant.content.some(
						block =>
							(block.type === "thinking" && Boolean(block.thinkingSignature?.trim())) ||
							block.type === "redactedThinking",
					)
				) {
					continue;
				}
				// A candidate whose effort floor exceeds the per-spawn ceiling would be
				// clamped UP past the cap by its model floor — skip it entirely.
				const ceiling = this.#host.thinkingLevelCeiling(candidate);
				if (ceiling !== undefined && !modelSupportsEffortCeiling(candidate, ceiling)) continue;
				// Skip a candidate whose window cannot hold the retry context. The
				// failed assistant is excluded only when retry removes it; preserved
				// unexecuted-tool turns remain part of the request (issue #8065).
				if (!this.#host.contextFitsModel(candidate, options?.preserveFailedTurn ? undefined : failedMessage)) {
					this.#contextFitRejections.push(`${candidate.provider}/${candidate.id}`);
					continue;
				}
				// A session restricted to an OAuth account pool throws for a provider
				// none of its pooled accounts can serve; that candidate is unavailable,
				// exactly like one without a credential.
				let apiKey: string | undefined;
				try {
					apiKey = await this.#host.modelRegistry.getApiKey(candidate, this.#host.sessionId(), { signal });
					signal.throwIfAborted();
					if (generation !== this.#fallbackGeneration) return false;
				} catch (error) {
					if (!(error instanceof AIError.MissingApiKeyError)) throw error;
				}
				if (!apiKey) continue;
				const previousEditMode = this.#host.resolveActiveEditMode();
				const previousSystemPrompt = [...this.#host.agent.state.systemPrompt];
				const previousTools = [...this.#host.agent.state.tools];
				const previousWireTools = this.#host.agent.wireTools?.tools;
				const applied = await this.applyRetryFallbackCandidate(role, selector, currentSelector, {
					...options,
					apiKey,
					signal,
					cause: failedTurnFallbackCause(failedMessage),
				});
				// Redemption replays the refused request's frozen `system` and `tools`. If the
				// swap rebuilt either, the fallback model would be prompted with, and call tools
				// through, a surface the agent no longer runs: send a fresh request instead.
				const { systemPrompt, tools } = this.#host.agent.state;
				const requestSurfaceUnchanged =
					this.#host.resolveActiveEditMode() === previousEditMode &&
					Bun.deepEquals(systemPrompt, previousSystemPrompt) &&
					tools.length === previousTools.length &&
					tools.every((tool, index) => tool === previousTools[index]) &&
					Bun.deepEquals(this.#host.agent.wireTools?.tools, previousWireTools);
				if (
					applied &&
					options?.pinFallback === true &&
					creditHandle !== undefined &&
					canRedeemFallbackCredit &&
					requestSurfaceUnchanged
				) {
					this.#activeFallbackCreditRedemption = {
						targetSelector: `${candidate.provider}/${candidate.id}`,
						handle: creditHandle,
					};
				}
				if (applied && leftKey) this.#fallbackWalkTried.add(leftKey);
				return applied;
			}
		}

		return false;
	}

	/**
	 * Identity of one fallback-walk request shape: the routed model plus the
	 * thinking level a request to it would run at, resolved the same way
	 * {@link #isNoOpRetryFallback} compares a candidate — the configured level
	 * (`auto` stays `auto`) unless the chain entry pins one. A hop that leaves a
	 * model at a level is never routed back to that same shape in the saga; the
	 * same model at a different level is a genuinely different request.
	 */
	#fallbackWalkKey(model: Model, requestedThinkingLevel: ConfiguredThinkingLevel | undefined): string {
		const configured = this.#host.configuredThinkingLevel();
		const requested = requestedThinkingLevel ?? configured;
		if (requested !== AUTO_THINKING && configured !== AUTO_THINKING) {
			const effective = resolveThinkingLevelForModel(
				model,
				clampThinkingLevelToCeiling(model, requested, this.#host.thinkingLevelCeiling(model)),
			);
			return `${formatModelStringWithRouting(model)}:${effective ?? ""}`;
		}
		return `${formatModelStringWithRouting(model)}:${requested === configured ? AUTO_THINKING : requested}`;
	}

	/** The active model when it is a Fireworks Fast (`-fast`) variant, else undefined. */
	#activeFireworksFastModel(): Model | undefined {
		const model = this.#host.model();
		return model?.provider === "fireworks" && isFireworksFastModelId(model.id) ? model : undefined;
	}

	/**
	 * True when the current turn failed on a Fireworks Fast (`-fast`) model in a
	 * way that should degrade to the reliable base (Standard) model. Fast is a
	 * speed-optimized router with no SLA, so any *pre-content* failure — a
	 * transient overload/5xx or a hard "router/model not found / unsupported" —
	 * is worth retrying on the base id. Skips failures the base model shares:
	 * context overflow (compaction's job), usage limits and auth errors (same
	 * account/key), and turns that already emitted any replay-unsafe output.
	 * Requires the base model to exist in the registry.
	 */
	isFireworksFastFallbackEligible(message: AssistantMessage): boolean {
		const model = this.#activeFireworksFastModel();
		if (!model) return false;
		if (message.stopReason !== "error") return false;
		if (this.#isUsagePreflightBlocked(message)) return false;
		if (this.#hasReplayUnsafeOutput(message)) return false;
		// A content refusal/sensitivity stop is the model's decision, not a route
		// failure — switching to the base model would just re-trigger it.
		if (this.isClassifierRefusal(message)) return false;
		const id = this.#classifyRetryMessage(message);
		if (AIError.isContextOverflow(message, model.contextWindow ?? 0)) return false;
		if (AIError.is(id, AIError.Flag.UsageLimit)) return false;
		if (AIError.is(id, AIError.Flag.AuthFailed)) return false;
		// A thinking loop is the model's behavior, not a router fault: a base-model swap cannot fix it (issue #8760).
		if (AIError.is(id, AIError.Flag.ThinkingLoop)) return false;
		// Byte/media budget 413s fail identically on the base model — swapping cannot fix them (#9235).
		if (AIError.isPayloadRejection(message)) return false;
		return this.#host.modelRegistry.find("fireworks", toFireworksBaseModelId(model.id)) !== undefined;
	}

	/**
	 * True when a turn failed with a hard (non-retryable) provider error but a
	 * configured `retry.fallbackChains` entry covers the active model: the same
	 * model is not worth retrying, yet a DIFFERENT model is a fresh chance, so
	 * the chain is consulted before the error becomes final. Skips failures a
	 * model switch cannot fix or must not replay: cancellations (abort-flavored
	 * errors are not model faults), context overflow the live context actually
	 * exhibits (compaction's job), classifier refusals (chain consult is handled
	 * on the retryable path with `pinFallback`), and turns that already emitted
	 * replay-unsafe output.
	 */
	isHardErrorFallbackEligible(message: AssistantMessage): boolean {
		if (message.stopReason !== "error") return false;
		if (this.#isUsagePreflightBlocked(message)) return false;
		const model = this.#host.model();
		if (!model) return false;
		if (AIError.isSignedContentRejection(model.api, message)) return false;
		const retrySettings = cfgRetry.get(this.#host.settings);
		if (!retrySettings.enabled || !retrySettings.modelFallback) return false;
		if (this.isClassifierRefusal(message)) return false;
		const id = this.#classifyRetryMessage(message);
		if (AIError.is(id, AIError.Flag.Abort) || AIError.is(id, AIError.Flag.UserInterrupt)) return false;
		if (!retryFallbackAdmits(retrySettings.fallbackOn, AIError.is(id, AIError.Flag.UsageLimit))) return false;
		// Text-ambiguous overflows waive the veto; usage-backed do not — see AIError.isTextAmbiguousContextOverflow (#9235).
		const contextWindow = model.contextWindow ?? 0;
		const textAmbiguousOverflow = AIError.isTextAmbiguousContextOverflow(id, message, contextWindow);
		if (
			!textAmbiguousOverflow &&
			AIError.isContextOverflow(message, contextWindow) &&
			!this.#overflowTextContradictedByFit(message, model, contextWindow)
		) {
			return false;
		}
		if (this.#hasReplayUnsafeOutput(message)) return false;
		const currentSelector = formatRetryFallbackSelector(model, this.#host.thinkingLevel());
		return this.retryFallbackChainKeys(currentSelector).some(
			role => this.findRetryFallbackCandidates(role, currentSelector).length > 0,
		);
	}

	/**
	 * An overflow known only from error text while the live context fits the
	 * model's usable window. The provider rejected the request for another
	 * reason (e.g. a local server's memory guard saying "prompt too large"), so
	 * compaction cannot help but a different model can.
	 */
	#overflowTextContradictedByFit(message: AssistantMessage, model: Model, contextWindow: number): boolean {
		if (message.errorRequiresCompaction === true) return false;
		if (contextWindow <= 0) return false;
		if (AIError.isUsageBackedContextOverflow(message, contextWindow)) return false;
		// Judge the text alone: a provider that attached the overflow flag itself keeps compaction.
		const textEvidence = {
			stopReason: message.stopReason,
			errorMessage: message.errorMessage,
			errorStatus: message.errorStatus,
		};
		if (!AIError.isContextOverflow(textEvidence)) return false;
		return this.#host.contextFitsModel(model, message);
	}

	/**
	 * Switch the active model from a Fireworks Fast (`-fast`) variant to its base
	 * (Standard) id and stick there for the rest of the session — the auto
	 * fallback that makes Fast a safe default. Returns false when the current
	 * model is not a fast variant, the base id is missing, or it has no key.
	 */
	async #tryFireworksFastFallback(currentSelector: string, failedMessage: AssistantMessage): Promise<boolean> {
		const model = this.#activeFireworksFastModel();
		if (!model) return false;
		const baseModel = this.#host.modelRegistry.find("fireworks", toFireworksBaseModelId(model.id));
		if (!baseModel) return false;
		const apiKey = await this.#host.modelRegistry.getApiKey(baseModel, this.#host.sessionId());
		if (!apiKey) return false;
		const baseSelector = formatModelStringWithRouting(baseModel);
		// A capability degrade is fallback routing too, even though it arms no
		// chain: the base model must not be reported as the configured primary.
		this.#markFallbackRouted();
		await this.#host.setModelWithProviderSessionReset(baseModel);
		const cause = failedTurnFallbackCause(failedMessage);
		this.#host.sessionManager.appendModelChange(baseSelector, EPHEMERAL_MODEL_CHANGE_ROLE, {
			fallback: { from: currentSelector, ...cause },
		});
		this.#host.settings.getStorage()?.recordModelUsage(baseSelector);
		await this.#host.reconcileHead();
		await this.#host.emitSessionEvent({
			type: "retry_fallback_applied",
			from: currentSelector,
			to: baseSelector,
			role: "fireworks-fast",
			// The loop, not the Fast tier, ended the turn: say why, and that the tier still changes.
			reason:
				cause.trigger === "agent-loop"
					? `${describeFallbackCause(cause)?.replace(/\.?$/, ".")} Retrying on the Standard tier.`
					: "Request rejected by the Fast tier. Retrying on the Standard tier.",
		});
		return true;
	}

	async #maybeRestoreRetryFallbackPrimary(signal?: AbortSignal): Promise<boolean> {
		if (signal?.aborted) return false;
		const active = this.#activeRetryFallback;
		if (!active || !this.#canRestorePrimary(active)) return false;

		const { originalSelector: originalSelectorRaw, originalThinkingLevel, lastAppliedFallbackThinkingLevel } = active;
		const originalSelector = parseRetryFallbackSelector(originalSelectorRaw, this.#host.modelRegistry);
		if (!originalSelector) {
			// Defensive: the stored selector is always produced by
			// `formatRetryFallbackSelector`, so it should never fail to parse. If it
			// somehow does, nothing is restored and the session keeps running on the
			// fallback — so drop the chain record but NOT `#fallbackRouted`, whose
			// clearing would report the fallback's remaining turns as the primary.
			this.#activeRetryFallback = undefined;
			return false;
		}

		const activeFallback = this.#activeRetryFallback;
		const currentModel = this.#host.model();
		if (!currentModel) return false;
		const currentSelector = formatRetryFallbackSelector(currentModel, this.#host.thinkingLevel());
		if (currentSelector === originalSelector.raw) {
			if (
				!(await this.isRetryFallbackSelectorSuppressed(originalSelector, signal)) &&
				this.#activeRetryFallback === activeFallback
			) {
				this.clearActiveRetryFallback();
			}
			return false;
		}
		if (await this.isRetryFallbackSelectorSuppressed(originalSelector, signal)) return false;
		if (this.#activeRetryFallback !== activeFallback || !routedModelsAreEqual(this.#host.model(), currentModel))
			return false;

		const resolvedPrimary = resolveModelOverride(
			[originalSelector.raw],
			this.#host.modelRegistry,
			this.#host.settings,
		);
		const primaryModel =
			resolvedPrimary.model ?? this.#host.modelRegistry.find(originalSelector.provider, originalSelector.id);
		if (!primaryModel) return false;
		if (cfgOffline.get(this.#host.settings) && primaryModel.provider !== currentModel.provider) return false;
		// Quota can return before its reported reset (a redeemed reset, a new account) or stay spent after it
		// (another window), so only a healthy reading decides. The reading comes from cached usage reports.
		if (active.usageResetAt !== undefined) {
			let health: ModelUsageHealth;
			try {
				health = await this.#modelUsageHealth(primaryModel, signal);
			} catch (error) {
				if (signal?.aborted) throw error;
				logger.debug("Usage recovery check failed; keeping the fallback", { error: String(error) });
				return false;
			}
			if (signal?.aborted || this.#activeRetryFallback !== active || this.#host.model() !== currentModel)
				return false;
			if (health.state !== "healthy") {
				active.usageResetAt = earliestUsageReset(health, Date.now()) ?? null;
				return false;
			}
		}
		// The run's abort cancels the lookup; a lookup it rejects ends the turn as that abort.
		const apiKey = await this.#host.modelRegistry.getApiKey(primaryModel, this.#host.sessionId(), { signal });
		if (!apiKey) return false;
		// The lookup awaited: an abort, or an explicit model choice since then wins.
		if (signal?.aborted || this.#activeRetryFallback !== active || this.#host.model() !== currentModel) {
			return false;
		}

		const currentThinkingLevel = this.#host.configuredThinkingLevel();
		if (
			signal?.aborted ||
			this.#activeRetryFallback !== activeFallback ||
			!routedModelsAreEqual(this.#host.model(), currentModel)
		)
			return false;
		const thinkingToApply =
			currentThinkingLevel === lastAppliedFallbackThinkingLevel ? originalThinkingLevel : currentThinkingLevel;
		const primarySelector = formatModelStringWithRouting(primaryModel);
		// Clear before the swap: `setModelWithProviderSessionReset` and
		// `setThinkingLevel` both notify subscribers, and an observer reading
		// attribution in that window would see the restored primary still tagged
		// as fallback-served.
		const routedBeforeSwap = this.#fallbackRoutedFor;
		this.clearActiveRetryFallback();
		const generation = this.#fallbackGeneration;
		await this.#host.setModelWithProviderSessionReset(primaryModel);
		const effortOnlyBump =
			generation !== this.#fallbackGeneration && this.#effortOnlyGeneration === this.#fallbackGeneration;
		// A generation bump that is not effort-only is a manual `setModel()` (which
		// may even re-select the primary): its newer choice owns the session.
		if ((generation !== this.#fallbackGeneration && !effortOnlyBump) || this.#host.model() !== primaryModel) {
			return false;
		}
		// An effort-only external selection during the swap await advances
		// `#fallbackGeneration` via `noteExternalThinkingSelection()` without
		// replacing the just-installed primary. Returning here would leave the
		// session with fallback ownership cleared, no journaled primary
		// `model_change`, and the fallback's prompt surface; finish the restore
		// transaction and keep the newer effort instead of overwriting it.
		if (signal?.aborted) {
			this.#activeRetryFallback = activeFallback;
			this.#fallbackRoutedFor = routedBeforeSwap;
			await this.#host.setModelWithProviderSessionReset(currentModel);
			return false;
		}
		const primaryChangeEntryId = this.#host.sessionManager.appendModelChange(
			primarySelector,
			EPHEMERAL_MODEL_CHANGE_ROLE,
		);
		this.#host.settings.getStorage()?.recordModelUsage(primarySelector);
		this.#host.setThinkingLevel(effortOnlyBump ? this.#host.configuredThinkingLevel() : thinkingToApply);
		// The plain comparison: a hop kept the primary's prompt, so this is a no-op, unless a rebuild
		// while on the fallback rendered the fallback's policy, which the primary must not keep.
		// Fold held head drift for the restored primary: the head machinery owns the
		// per-model prompt surface and keeps a restore to a warm head byte-stable.
		await this.#host.reconcileHead();
		if (signal?.aborted) {
			// The swap landed but the prompt was cancelled while the post-swap
			// synchronization awaited: restore the fallback selection so a cancelled
			// prompt never leaves the primary selected and persisted. A manual
			// `setModel()` completing while the synchronization awaited advances
			// `#fallbackGeneration` and owns the session, so leave its newer
			// selection in place instead of rolling it back to the stale fallback.
			const stillEffortOnly = this.#effortOnlyGeneration === this.#fallbackGeneration;
			if ((generation !== this.#fallbackGeneration && !stillEffortOnly) || this.#host.model() !== primaryModel) {
				return false;
			}
			this.#activeRetryFallback = activeFallback;
			this.#fallbackRoutedFor = routedBeforeSwap;
			await this.#host.setModelWithProviderSessionReset(currentModel);
			// The model restore's reconciliation awaited: this is a fresh ownership
			// and liveness check. A manual change landing in that window installs
			// a different model and owns the session, so leave its newer
			// selection in place instead of rolling it back to the stale fallback.
			const discardEffortOnly = this.#effortOnlyGeneration === this.#fallbackGeneration;
			if ((generation !== this.#fallbackGeneration && !discardEffortOnly) || this.#host.model() !== currentModel) {
				return false;
			}
			// Reapply the fallback's effort before the durable discard: `setThinkingLevel`
			// appends its journal entry on the primary-restore branch that the discard is
			// about to remove. Writing it after the discard would leave a fresh ordinary
			// `thinking_level_change` on the surviving branch, which `buildSessionContext()`
			// reads as a non-fallback effort selection and a later resume would restore the
			// primary at the fallback's effort. The level clamps against the active model,
			// and the fallback model is already reinstated here, so the entry matches what
			// the fallback hop journaled.
			// An effort-only user selection landing while the synchronization awaited
			// journaled its newer level inside the subtree this discard removes; the
			// stillEffortOnly/discardEffortOnly exceptions above let this rollback
			// continue precisely so that selection survives, so capture it and
			// re-journal it after the discard instead of writing this transaction's
			// saved fallback level over it (live and journaled).
			// The preservation predicate must use the CURRENT effort-selection epoch,
			// not the pre-synchronization `effortOnlyBump` snapshot: a selection
			// landing while `reconcileHead()` awaited advances `#effortOnlyGeneration`
			// after `effortOnlyBump` was computed, and gating on the stale snapshot
			// would write this transaction's saved fallback level over the user's
			// newer choice (live and journaled).
			const preservedUserLevel = stillEffortOnly
				? newestSubtreeThinkingLevel(this.#host.sessionManager, primaryChangeEntryId)
				: undefined;
			if (!preservedUserLevel) this.#host.setThinkingLevel(currentThinkingLevel);
			// A user service-tier choice (e.g. Fast toggled off) landing while the
			// synchronization awaited lives inside the subtree this discard removes;
			// capture it so it can be re-journaled on the surviving branch after the
			// discard, keeping replay faithful to the user's newer selection.
			const preservedTier = newestSubtreeServiceTier(this.#host.sessionManager, primaryChangeEntryId);
			// Concurrent `set_todos` edits accepted during the rollback's
			// synchronization live inside this subtree; capture them for
			// re-journaling on the surviving branch after the discard.
			const preservedTodoEdits = subtreeUserTodoEdits(this.#host.sessionManager, primaryChangeEntryId);
			// A preset edit accepted while the rollback's synchronization awaited is
			// journaled below the thinking entry in this subtree; capture it so it can
			// be re-journaled on the surviving branch after the discard instead of
			// falling off the active branch.
			const preservedPreset = newestSubtreeModelPreset(this.#host.sessionManager, primaryChangeEntryId);
			// Durably discard the restore attempt's journal entries (the primary's
			// ordinary `model_change`, the thinking-level writes under it, and the
			// them on the branch cleared `preFallbackThinking` in
			// `buildSessionContext()`, so a session closed and resumed later selected
			// the primary at the fallback's effort: the trailing ordinary
			// `thinking_level_change` persisted the fallback's level onto the primary
			// even though the live-effort rollback succeeded. Discarding restores the
			// fallback hop's provenance, so resume still restores the primary at its
			// original effort. Moving only the in-memory leaf is lost on reload,
			// because the loader selects the last physical journal entry.
			await this.#host.sessionManager.discardEntryDurably(primaryChangeEntryId);
			// Re-journal the preserved tier choice on the surviving branch (live
			// state already holds it; this only keeps replay faithful) — unless a
			// newer tier entry already survived the discard: the user's selection
			// landing while the discard awaited owns the journal, and replaying the
			// preserved snapshot over it would restore the older tier on resume.
			if (preservedTier && !rejournalledTierIsStale(this.#host.sessionManager, preservedTier)) {
				this.#host.sessionManager.appendServiceTierChange(preservedTier.serviceTier);
			}
			// Re-journal the preserved todo edits on the surviving branch (live
			// state already holds the user's list; this only keeps replay
			// faithful) — unless a newer todo edit already survived the discard.
			// This preservation is independent of model ownership: a manual
			// `setModel()` landing during the discard's awaited rewrite owns the
			// model, but the user's accepted edits are live user state whose
			// journal must survive the discard regardless of which selection won.
			if (
				preservedTodoEdits.length > 0 &&
				!preservedTodoEditsAreStale(this.#host.sessionManager, preservedTodoEdits)
			) {
				for (const edit of preservedTodoEdits) {
					this.#host.sessionManager.appendCustomEntry(USER_TODO_EDIT_CUSTOM_TYPE, edit.data);
				}
			}
			// Re-journal the preserved preset choice on the surviving branch (live
			// state already holds it; this only keeps replay faithful) — unless a
			// newer preset entry already survived the discard: a preset edit landing
			// while the discard awaited owns the journal, and replaying the preserved
			// snapshot over it would restore the older preset on resume.
			if (preservedPreset && !rejournalledPresetIsStale(this.#host.sessionManager, preservedPreset)) {
				this.#host.sessionManager.appendModelPreset(restoredPresetValue(preservedPreset));
			}
			// Re-journal the user's newer effort selection captured before the
			// discard: its entry lived inside the removed subtree, and the saved
			// fallback level must not replace it on the surviving branch.
			if (preservedUserLevel && !rejournalledLevelIsStale(this.#host.sessionManager, preservedUserLevel)) {
				this.#host.sessionManager.appendThinkingLevelChange(
					preservedUserLevel.thinkingLevel ?? undefined,
					preservedUserLevel.configured ?? undefined,
				);
			}
			// The durable discard awaited: a manual `setModel()` landing in that
			// window installs a different model and owns the session; an effort-only
			// bump leaves the fallback reinstated, so this continuation still owns
			// the rollback. A newer explicit selection owns both the model and its
			// effort, and the fallback's saved level must not overwrite it.
			if (this.#host.model() !== currentModel) return false;
			// The pre-cancellation synchronization may already have committed the
			// primary's base prompt (edit-mode or inline-descriptor change). The
			// fallback model restore reconciles archive/think-tool state only, so
			// rebuild here to put the fallback's prompt surface back; otherwise the
			// next request keeps the primary's editing/tool instructions. The
			// rebuild awaits: forward a model-specific ownership predicate so a stale
			// rebuild is rejected before commit. The model comparison, not
			// `#fallbackGeneration`: an effort-only change advances the generation
			// without scheduling another synchronization, so gating on the generation
			// would skip this rebuild and leave the restored fallback carrying the
			// primary's editing/tool instructions.
			// Reconcile the reinstated fallback model's head: the head machinery owns the
			// per-model prompt surface, so this puts the fallback's bytes back after the
			// cancelled restore's switch.
			await this.#host.reconcileHead();
			return false;
		}
		if (active.usageResetAt !== undefined) {
			await this.#host.emitSessionEvent({
				type: "notice",
				level: "info",
				message: `Back on ${primarySelector}: its usage recovered.`,
			});
		}
		return true;
	}

	/**
	 * The model a usage fallback stands in for while the session runs the fallback, or
	 * `undefined` when no usage fallback is active.
	 */
	get preferredModel(): PreferredModel | undefined {
		const active = this.#activeRetryFallback;
		if (active?.usageResetAt === undefined || !this.#fallbackRouted) return undefined;
		const selector = parseRetryFallbackSelector(active.originalSelector, this.#host.modelRegistry);
		if (!selector) return undefined;
		return {
			selector: formatRetryFallbackBaseSelector(selector),
			returns: this.#canRestorePrimary(active),
			resetsAt: active.usageResetAt ?? undefined,
		};
	}

	#parseRetryAfterMsFromError(errorMessage: string): number | undefined {
		// Single call into the provider-aware parser: it merges every supported
		// form (account resets, retry-after-ms, legacy retry-after /
		// x-ratelimit-reset text) by longest-wins, so a shorter reset phrase
		// can never shadow a longer retry signal carried in the same message.
		const model = this.#host.model();
		return extractProviderRetryHint(model?.provider, errorMessage, model?.baseUrl);
	}

	/**
	 * Handle retryable errors with exponential backoff, credential rotation, and
	 * model-fallback chains. Also entered for NON-retryable errors when a switch
	 * is the recovery (`fireworksFastFallback`, `hardErrorFallback`): then a
	 * successful model switch retries immediately, and a failed switch surfaces
	 * the error without a same-model backoff retry.
	 * @returns true if retry was initiated, false if max retries exceeded or disabled
	 */
	async #handleRetryableError(message: AssistantMessage, options?: RetryPolicyOptions): Promise<boolean> {
		try {
			return await this.#applyRetryPolicy(message, options);
		} catch (error) {
			// The policy's dead ends close their own saga through
			// #closeRetrySaga, so a write that throws there has already closed
			// it. A throw anywhere else on the way, such as recording an attempt
			// before its retry is scheduled, leaves the saga open, and nothing
			// else would close it.
			if (this.#retryPromise) {
				await this.#closeRetrySaga(
					{ success: false, attempt: this.#retryAttempt, finalError: message.errorMessage },
					{},
				);
			}
			throw error;
		}
	}

	/**
	 * The retry policy {@link #handleRetryableError} applies. A throw outside
	 * its dead ends leaves the saga for the caller to close.
	 */
	async #applyRetryPolicy(message: AssistantMessage, options?: RetryPolicyOptions): Promise<boolean> {
		const retrySettings = cfgRetry.get(this.#host.settings);
		if (this.#host.abortInProgress() || this.#host.isDisposed()) return false;
		// The Fireworks Fast→base degrade is an intrinsic model-selection safety net,
		// not a retry loop, so it runs even when the user disabled retries: it switches
		// the model once and lets the base turn proceed.
		if (!retrySettings.enabled && !options?.fireworksFastFallback) return false;
		const classifierRefusal = this.isClassifierRefusal(message);

		const generation = this.#host.promptGeneration();
		if (this.#retryCancelRequested && this.#retryAttempt > 0) {
			// The user cancelled this saga while its retried request was in flight: end it with that failure.
			await this.#closeRetrySaga(
				{ success: false, attempt: this.#retryAttempt, finalError: message.errorMessage },
				{ terminalTurn: message },
			);
			return false;
		}
		if (this.#retryAttempt === 0) {
			this.#genericAbortStreak = 0;
			this.#retryCancelRequested = false;
			this.#retryContinuation++;
		}
		this.#retryAttempt++;
		this.#genericAbortStreak =
			message.errorMessage !== undefined && Object.hasOwn(GENERIC_ABORT_MESSAGES, message.errorMessage)
				? this.#genericAbortStreak + 1
				: 0;

		// Create retry promise on first attempt so waitForRetry() can await it
		// Ensure only one promise exists (avoid orphaned promises from concurrent calls)
		if (!this.#retryPromise) {
			const { promise, resolve } = Promise.withResolvers<void>();
			this.#retryPromise = promise;
			this.#retryResolve = resolve;
		}

		// All attempts on the current model are spent. Don't fail yet: the
		// fallback chain below gets one last consult. Credential rotation can
		// consume the entire budget without the fallback branch ever running
		// (every rotation sets switchedCredential and skips it), so without
		// this last resort a provider-wide usage cap never fails over to the
		// configured chain.
		const errorMessage = message.errorMessage || "Unknown error";
		const id = this.#classifyRetryMessage(message);
		// Capture the quota failure time before any recovery await: a healthy usage
		// snapshot fetched during the redemption retry loop must still qualify as
		// evidence newer than the failure when a fallback cooldown is recorded.
		const quotaFailureAtMs = AIError.is(id, AIError.Flag.UsageLimit) ? Date.now() : undefined;
		// Stencil has already tried the upstream chain. Allow one fresh generation, not ten
		// repeats of a multi-minute wait. Rate limits keep their own reset and rotation policy.
		const stencilFailure =
			message.provider === "stencil" &&
			message.errorStatus !== 429 &&
			!AIError.is(id, AIError.Flag.UsageLimit) &&
			(AIError.is(id, AIError.Flag.Transient) || AIError.is(id, AIError.Flag.Timeout));
		// Discarded whole and resent, so its unrun calls are never preserved below.
		const schemaEnforcementFailure = isSchemaEnforcementFailure(message);
		const maxRetries =
			stencilFailure || this.#isBoundedThinkingStreamClose(message)
				? Math.min(retrySettings.maxRetries, 1)
				: schemaEnforcementFailure
					? Math.min(retrySettings.maxRetries, SCHEMA_ENFORCEMENT_MAX_RETRIES)
					: retrySettings.maxRetries;
		// The transport already spent this model's retry budget on the status:
		// no same-model replay, but the fallback chain still gets its turn.
		const transportRetriesExhausted = AIError.is(id, AIError.Flag.RetriesExhausted);
		const retryBudgetExhausted =
			transportRetriesExhausted ||
			this.#retryAttempt > maxRetries ||
			this.#genericAbortStreak > GENERIC_ABORT_MAX_RETRIES;
		const requestProvider = (message as IssuedProviderAssistantMessage)[kUsageLimitRequestProvider];
		const oldProviderLimitFor = (model: Model | undefined): boolean =>
			requestProvider !== undefined &&
			model !== undefined &&
			AIError.is(id, AIError.Flag.UsageLimit) &&
			requestProvider !== model.provider;
		const preserveFailedTurn =
			options?.preserveFailedTurn === true ||
			(!schemaEnforcementFailure &&
				(classifierRefusal || AIError.is(id, AIError.Flag.MalformedFunctionCall) || AIError.retriable(id)) &&
				this.#unexecutedToolCallsReplaySafe(message));
		const rateLimitReason = parseRateLimitReason(errorMessage);
		// A rate limit is a cap the next attempt on this model re-hits, so
		// retry.rateLimitWalksChain lets it skip the signed-thinking deferral in
		// #tryRetryModelFallback and walk the chain at once. A chain entry may sit
		// under a different cap; when it shares this one, its own failure walks the
		// chain on. Off (the default) the deferral holds for a rate limit too.
		const sourceRateLimited =
			retrySettings.rateLimitWalksChain &&
			(message.errorStatus === 429 || rateLimitReason === "RATE_LIMIT_EXCEEDED");
		const staleOpenAIResponsesReplayError = AIError.is(id, AIError.Flag.StaleResponsesItem);
		const accountPolicyDenial = AIError.is(id, AIError.Flag.AccountPolicy);
		let recordedUsageLimitOutcome = await this.#usageLimitOutcomes.get(message);
		let staleUsageLimit = oldProviderLimitFor(this.#host.model());
		if (staleUsageLimit) recordedUsageLimitOutcome = undefined;
		const limitedModel = this.#host.model();
		// Created before the reset lookup below so a login that lands during it still ends the wait.
		const usageResetWait =
			AIError.is(id, AIError.Flag.UsageLimit) && !staleUsageLimit && limitedModel
				? new UsageResetWait(this.#host.modelRegistry.authStorage, {
						provider: limitedModel.provider,
						modelId: limitedModel.id,
						sessionId: this.#host.sessionId(),
					})
				: undefined;
		let parsedRetryAfterMs = staleUsageLimit ? undefined : this.#parseRetryAfterMsFromError(errorMessage);
		let delayMs = staleOpenAIResponsesReplayError
			? 0
			: calculateRetryBackoffDelayMs(retrySettings.baseDelayMs, this.#retryAttempt);
		// Transient rate/concurrency caps stay on the same credential, but must
		// honor their reason-specific windows. The default exponential base
		// (≈500ms, capped at 8s) otherwise re-hits the cap and burns the retry
		// budget before either window can clear. An explicit provider
		// retry-after is authoritative in both directions, so the heuristic
		// window only applies when the error carries no parsed timing.
		if (
			!staleOpenAIResponsesReplayError &&
			!AIError.is(id, AIError.Flag.UsageLimit) &&
			parsedRetryAfterMs === undefined &&
			(rateLimitReason === "CONCURRENT_LIMIT" ||
				rateLimitReason === "RATE_LIMIT_EXCEEDED" ||
				(rateLimitReason === "MODEL_CAPACITY_EXHAUSTED" &&
					(AIError.isUsageLimitStatus(message.errorStatus) ||
						/\b(?:429|MODEL_CAPACITY_EXHAUSTED|MODEL_CAPACITY_EXCEEDED|resource.?exhausted)\b/i.test(
							errorMessage,
						))))
		) {
			const reasonBackoffMs = calculateRateLimitBackoffMs(rateLimitReason);
			if (reasonBackoffMs > delayMs) delayMs = reasonBackoffMs;
		}
		let switchedCredential = false;
		let poolUnavailableReason: string | undefined;
		let switchedModel = false;
		this.#contextFitRejections = [];
		// Set when a usage-limit error pinned the wait to credential
		// availability — suppresses the generic retry-after bump below.
		let usageLimitWaitMs: number | undefined;
		let siblingAvailabilityWaitMs =
			recordedUsageLimitOutcome?.retryAtMs === undefined
				? undefined
				: Math.max(0, recordedUsageLimitOutcome.retryAtMs - Date.now()) + SIBLING_UNBLOCK_BUFFER_MS;

		if (staleOpenAIResponsesReplayError) {
			this.#host.resetCurrentResponsesProviderSession("stale replay error");
		}

		// Rotation can spend the same-route retry budget before the last account
		// hits its quota. Past the budget only a confirmed reset may continue: a
		// rotation that keeps claiming a usable sibling would otherwise retry forever.
		if (!staleOpenAIResponsesReplayError && recordedUsageLimitOutcome) {
			const rotated = recordedUsageLimitOutcome.switchedCredential && !retryBudgetExhausted;
			let restored = false;
			if (!rotated) {
				const resetAbortController = this.#armRetryWait();
				const startedAtMs = Date.now();
				const unblockAtMs = parsedRetryAfterMs === undefined ? undefined : startedAtMs + parsedRetryAfterMs;
				try {
					for (let attempt = 0; ; attempt++) {
						const result = await this.#host.maybeAutoRedeemReset(unblockAtMs);
						resetAbortController.signal.throwIfAborted();
						if (result.restored) {
							restored = true;
							break;
						}
						if (result.retryAfterMs === undefined || attempt >= maxRetries) break;
						// Only retry the safe eligibility read, never the reset mutation or
						// model request. Respect provider pacing within the configured wait cap.
						const readDelayMs = Math.max(
							1_000,
							result.retryAfterMs,
							calculateRetryBackoffDelayMs(retrySettings.baseDelayMs, attempt + 1),
						);
						if (retrySettings.maxDelayMs > 0 && Date.now() - startedAtMs + readDelayMs > retrySettings.maxDelayMs)
							break;
						await sleepLong(readDelayMs, resetAbortController.signal);
					}
				} catch (error) {
					if (!resetAbortController.signal.aborted) throw error;
					if (this.#retryAbortController !== resetAbortController) return false;
					return this.#endCancelledRetry();
				} finally {
					if (this.#retryAbortController === resetAbortController) this.#retryAbortController = undefined;
				}
			}
			if (rotated || restored) {
				switchedCredential = true;
				delayMs = 0;
			} else {
				// No sibling credential is usable right now. Wait for whichever
				// comes first: the current account's actual unblock deadline, or
				// the earliest moment a temporarily blocked sibling frees up
				// (e.g. a 60s post-401 block or a 5-min usage-probe block) — the
				// next attempt's getApiKey re-ranks and picks it up. Without the
				// sibling minimum, one short-lived sibling block escalates a
				// recoverable situation into the provider's multi-hour wait and
				// trips the fail-fast cap below.
				// The deadline merges every independent provider signal by
				// longest-wins (mirroring extractRetryHint): the error-text hint
				// (or heuristic fallback when hintless), the credential block
				// the mark call persisted, and — when the usage report is a
				// complete authority — its own reset, which replaces the
				// heuristic instead of sleeping a guess.
				usageLimitWaitMs = recordedUsageLimitOutcome.retryAfterMs;
				if (recordedUsageLimitOutcome.reportResetAtMs !== undefined && parsedRetryAfterMs === undefined) {
					// A hintless error can still carry an authoritative
					// usage-report window: it replaces THIS call's 30-minute
					// heuristic guess in both directions — sleeping the guess
					// past a shorter reported reset overshoots, and vice
					// versa.
					usageLimitWaitMs = Math.max(0, recordedUsageLimitOutcome.reportResetAtMs - Date.now());
				}
				if (
					recordedUsageLimitOutcome.priorBlockedUntilMs !== undefined &&
					recordedUsageLimitOutcome.priorBlockedUntilTimed === true
				) {
					// The merged deadline below masks a pre-existing block
					// shorter than this call's heuristic fallback (longest-wins
					// in the mark). The prior deadline is that block's own
					// provenance — an earlier response's provider-stated
					// window — and must survive this call's heuristic guess:
					// waking before it retries a still-blocked credential. A
					// prior deadline that was itself only a heuristic guess
					// carries no such authority and must not extend the wait
					// past an authoritative report window.
					const priorRemainingMs = Math.max(0, recordedUsageLimitOutcome.priorBlockedUntilMs - Date.now());
					if (priorRemainingMs > usageLimitWaitMs) usageLimitWaitMs = priorRemainingMs;
				}
				if (recordedUsageLimitOutcome.blockedUntilMs !== undefined) {
					// The stored deadline merges every mark call for this
					// credential (longest-wins). Only a deadline past what
					// THIS call requested — a longer report window, or a
					// longer block an earlier sibling-session response stored
					// for the shared credential — may override the wait:
					// retrying before the credential's actual unblock time
					// re-hits the cap, but this call's own heuristic
					// contribution must not re-inflate over the authoritative
					// report window above.
					const requestedBlockedUntilMs = Date.now() + (recordedUsageLimitOutcome.retryAfterMs ?? 0);
					if (recordedUsageLimitOutcome.blockedUntilMs > requestedBlockedUntilMs) {
						const blockedRemainingMs = Math.max(0, recordedUsageLimitOutcome.blockedUntilMs - Date.now());
						if (blockedRemainingMs > usageLimitWaitMs) usageLimitWaitMs = blockedRemainingMs;
					}
				}
				if (siblingAvailabilityWaitMs !== undefined && siblingAvailabilityWaitMs < usageLimitWaitMs) {
					usageLimitWaitMs = siblingAvailabilityWaitMs;
				}
				if (usageLimitWaitMs > delayMs) {
					delayMs = usageLimitWaitMs;
				}
			}
		}

		const currentModel = this.#host.model();
		// The model may have changed while the quota reset lookup awaited.
		if (!staleUsageLimit && oldProviderLimitFor(currentModel)) {
			staleUsageLimit = true;
			recordedUsageLimitOutcome = undefined;
			parsedRetryAfterMs = undefined;
			usageLimitWaitMs = undefined;
			siblingAvailabilityWaitMs = undefined;
			switchedCredential = false;
			delayMs = calculateRetryBackoffDelayMs(retrySettings.baseDelayMs, this.#retryAttempt);
		}
		const allowModelFallback = options?.allowModelFallback !== false && !this.#host.modelFallbackDisabled?.();
		const currentSelector = currentModel
			? formatRetryFallbackSelector(currentModel, this.#host.thinkingLevel())
			: undefined;
		if (accountPolicyDenial && currentModel) {
			const accountPolicyKey = `${currentModel.provider}/${currentModel.id}`;
			const rotationsRemaining =
				this.#accountPolicyRotationsRemaining.get(accountPolicyKey) ??
				Math.max(0, this.#host.modelRegistry.authStorage.credentials.list(currentModel.provider).length - 1);
			this.#accountPolicyRotationsRemaining.set(accountPolicyKey, Math.max(0, rotationsRemaining - 1));
			// `rotate` may sleep out a sibling's short block; register its signal
			// as the retry controller so `abortRetry()` cancels that wait exactly
			// like the backoff sleep below.
			const rotateAbortController = this.#armRetryWait();
			try {
				const rotation = await this.#host.modelRegistry.authStorage.limits.rotate(
					currentModel.provider,
					this.#host.sessionId(),
					{
						error: message.errorClassificationMessage ?? errorMessage,
						modelId: currentModel.id,
						baseUrl: currentModel.baseUrl,
						signal: rotateAbortController.signal,
						waitForSibling: rotationsRemaining > 0,
						credentialId: message.credentialId,
					},
				);
				switchedCredential = rotation.switched;
				poolUnavailableReason = rotation.poolUnavailableReason;
				// Rotation is advisory: expired blocks or a repeatedly offered sibling
				// must not retry beyond one pool traversal in this saga.
				switchedCredential &&= rotationsRemaining > 0;
			} catch (error) {
				if (!rotateAbortController.signal.aborted) throw error;
				if (this.#retryAbortController !== rotateAbortController) return false;
				return this.#endCancelledRetry();
			} finally {
				if (this.#retryAbortController === rotateAbortController) this.#retryAbortController = undefined;
			}
			if (switchedCredential) delayMs = 0;
		}
		// Another account's prompt cache starts cold: the retry may fold held head changes for free.
		if (switchedCredential) await this.#host.forceHeadFold();
		// A thinking-loop failure is not a provider failure: the model looped even
		// after pi-ai's loop guard cut it and continued. Walking `fallbackChains`
		// (or parking the selector on a cooldown) would swap a healthy planning
		// turn to another family based on chain contents, not model health (issue
		// #8760). Keep it on the same model; the retry budget still bounds a
		// genuinely stuck stream.
		const thinkingLoop = AIError.is(id, AIError.Flag.ThinkingLoop);
		// A Codex steering rejection answers our own `response.steer`, not the
		// model's health, and the provider already stopped steering the session:
		// replay on the same model while same-model retries remain. Once the
		// budget is spent, the chain keeps its last-resort consult.
		const sameModelSteerReplay =
			!retryBudgetExhausted && AIError.isCodexSteerRejection({ api: currentModel?.api, errorMessage });
		const effectiveUsageLimitWaitMs =
			usageLimitWaitMs ??
			(siblingAvailabilityWaitMs === undefined
				? (recordedUsageLimitOutcome?.retryAfterMs ?? parsedRetryAfterMs)
				: Math.min(
						recordedUsageLimitOutcome?.retryAfterMs ?? parsedRetryAfterMs ?? Infinity,
						siblingAvailabilityWaitMs,
					));
		// A disabled cap permits any wait, but must not prefer a multi-hour one over a
		// usable fallback model: the preference keeps the default cap as its bound.
		const siblingPreferenceMaxMs =
			retrySettings.maxDelayMs > 0 ? retrySettings.maxDelayMs : cfgRetryMaxDelayMs.default;
		const waitForSiblingCredential =
			!retryBudgetExhausted &&
			siblingAvailabilityWaitMs !== undefined &&
			effectiveUsageLimitWaitMs !== undefined &&
			effectiveUsageLimitWaitMs <= siblingPreferenceMaxMs;
		const longUsageLimitFallback =
			currentModel !== undefined &&
			resolveModelPolicy(currentModel).catalog.longUsageLimitFallback === true &&
			retrySettings.maxDelayMs > 0 &&
			effectiveUsageLimitWaitMs !== undefined &&
			effectiveUsageLimitWaitMs > retrySettings.maxDelayMs &&
			/\bGoUsageLimitError\b/.test(errorMessage) &&
			(!this.#hasReplayUnsafeOutput(message) || this.#unexecutedToolCallsReplaySafe(message));

		// Fail-fast cap: if the provider asks us to wait longer than
		// retry.maxDelayMs and we have no fallback credential or model to
		// switch to, surface the error instead of sleeping. Defends against
		// 3-hour Anthropic rate-limit windows that would otherwise leave a
		// subagent (or interactive session) silently hung. The original
		// assistant error message is preserved in agent state so the caller
		// can act on it.
		// Opt-out: retry.waitForUsageReset lets a provider-stated usage-limit
		// reset (Flag.UsageLimit — 5h/weekly quota windows, CN 使用上限, spend
		// caps, … on any provider) sleep past the cap. Gated on authoritative
		// provider timing: either a parsed reset hint from the error text, or
		// a complete usage-report window (every exhausted limit carries a
		// future reset). Usage-limit errors with neither fall back to the
		// 30-minute QUOTA_EXHAUSTED heuristic, and sleeping on that for a
		// permanent error (402 balance, dead spend cap) would hold the session
		// through repeated heuristic sleeps instead of surfacing it. Bounded
		// by the stated wait so an unrelated large backoff cannot sneak
		// through.
		const maxDelayMs = retrySettings.maxDelayMs;
		// An out-of-credit account has no reset to wait for. Even when the
		// 30-minute quota heuristic fits the cap, only a fallback can recover it.
		const billingCap = !staleUsageLimit && isBillingCapUsageLimit(message.errorStatus, errorMessage);
		const exceedsDelayCap = (waitMs: number): boolean => {
			const waitForUsageReset =
				retrySettings.waitForUsageReset === true &&
				recordedUsageLimitOutcome !== undefined &&
				(parsedRetryAfterMs !== undefined || recordedUsageLimitOutcome.reportResetAtMs !== undefined) &&
				effectiveUsageLimitWaitMs !== undefined &&
				waitMs <= effectiveUsageLimitWaitMs;
			return maxDelayMs > 0 && waitMs > maxDelayMs && !waitForUsageReset;
		};

		// A `reasoning_extraction` refusal of a request that replayed other models'
		// reasoning as text: resend it once on this model without that reasoning,
		// and leave it out for the rest of the session, before walking the chain.
		// A refusal of a request that carried none would only be refused again.
		// The category itself proves the classifier, whatever the model id says.
		const sessionId = this.#host.sessionManager.getSessionId();
		const stripDemotedReasoning =
			classifierRefusal &&
			!retryBudgetExhausted &&
			message.stopDetails?.category === "reasoning_extraction" &&
			(message.demotedReasoningBlocks ?? 0) > 0 &&
			currentModel !== undefined &&
			!this.#omitsDemotedReasoningFor(currentModel, sessionId);
		if (stripDemotedReasoning) {
			if (this.#demotedReasoningOmittedFor !== sessionId) this.#demotedReasoningRefusedModels = new Set();
			this.#demotedReasoningOmittedFor = sessionId;
			this.#demotedReasoningRefusedModels.add(`${currentModel.provider}/${currentModel.id}`);
			delayMs = 0;
			logger.info("Classifier refused other models' reasoning replayed as text; retrying without it", {
				model: `${currentModel.provider}/${currentModel.id}`,
				demotedReasoningBlocks: message.demotedReasoningBlocks,
			});
		}

		// Retry an interrupted sample once before consulting the operator's fallback chain.
		const previouslyRetried = this.#reasoningRefusalRetriedModel;
		const resampleMidStreamRefusal =
			classifierRefusal &&
			!retryBudgetExhausted &&
			!stripDemotedReasoning &&
			!previouslyRetried &&
			message.stopDetails?.category === "reasoning_extraction" &&
			message.content.some(
				block =>
					block.type === "toolCall" ||
					(block.type === "thinking" && hasNonWhitespace(block.thinking)) ||
					(block.type === "text" && hasNonWhitespace(block.text)),
			);
		if (resampleMidStreamRefusal) {
			delayMs = 0;
			logger.info("Classifier refused a turn mid-stream; resampling it on the same model", {
				model: currentModel ? `${currentModel.provider}/${currentModel.id}` : undefined,
			});
		}

		if (stripDemotedReasoning || resampleMidStreamRefusal) this.#reasoningRefusalRetriedModel = currentModel;

		if (
			!staleOpenAIResponsesReplayError &&
			!switchedCredential &&
			!stripDemotedReasoning &&
			!resampleMidStreamRefusal &&
			currentSelector
		) {
			// The retry budget bounds same-model retries against a failing provider. A
			// classifier refusal is not that: retrying the same model reproduces a refusal
			// of the request itself (the mid-stream kind is resampled above), and
			// the next model in the chain is one request away and often answers. Stopping
			// the walk at the budget ends the turn with models left untried.
			//
			// The budget was also what terminated the walk: `retryFallbackChainKeys`
			// consults the current model's own chain as well as the pinned one, so chains
			// that name each other alternate rather than loop in place, and every hop used
			// to spend an attempt. The walk is bounded here instead — a refusal visits any
			// one model at most once per turn, so A -> B -> A terminates whatever the
			// chains say. Outside refusals `#fallbackWalkTried` bounds the same walk at
			// the hop itself, so an expired cooldown cannot route back to a failed model
			// once its switch has reset the retry budget.
			const refusalWalkKey = this.#refusalWalkKey(currentSelector);
			const refusalWalkRepeats = classifierRefusal && this.#refusalWalkTried.has(refusalWalkKey);
			if (
				allowModelFallback &&
				retrySettings.modelFallback &&
				retryFallbackAdmits(retrySettings.fallbackOn, AIError.is(id, AIError.Flag.UsageLimit)) &&
				!staleUsageLimit &&
				!thinkingLoop &&
				!sameModelSteerReplay &&
				(!waitForSiblingCredential || billingCap) &&
				!refusalWalkRepeats &&
				!this.#isFirstAttemptMidStreamTransportDrop(message, id, retryBudgetExhausted)
			) {
				if (classifierRefusal) {
					this.#refusalWalkTried.add(refusalWalkKey);
				} else {
					// A usage-limit wait already knows when this provider can serve
					// the session again (report reset, merged credential block,
					// sibling unblock); cooling down for less sends the revert back
					// to a still-exhausted primary. A switched credential means a
					// sibling is free now, and that wait covers only the spent one.
					const usageCooldownMs = recordedUsageLimitOutcome?.switchedCredential ? undefined : usageLimitWaitMs;
					const quotaFailureTime = quotaFailureAtMs;
					this.noteRetryFallbackCooldown(
						currentSelector,
						usageCooldownMs ?? parsedRetryAfterMs,
						errorMessage,
						quotaFailureTime,
					);
				}
				if (this.#host.abortInProgress() || this.#host.promptGeneration() !== generation) {
					return this.#endCancelledRetry();
				}
				const fallbackAbortController = new AbortController();
				this.#retryAbortController?.abort();
				this.#retryAbortController = fallbackAbortController;
				try {
					switchedModel = await this.#tryRetryModelFallback(
						currentSelector,
						message,
						fallbackAbortController.signal,
						{
							exhaustedQuotaProvider: longUsageLimitFallback ? currentModel.provider : undefined,
							pinFallback: classifierRefusal,
							refusalWalk: classifierRefusal,
							preserveFailedTurn,
							wrapAround: longUsageLimitFallback,
							// Deferring a chain candidate only pays when the code below makes
							// another attempt on this model. Each term is a branch below that,
							// with no switch, ends the turn instead: a spent budget, a refusal
							// or account-policy denial, a hard-error or Fast-degrade consult the
							// classifier would not retry, a wait past the fail-fast cap, or,
							// under `retry.rateLimitWalksChain`, a rate limit on this model.
							sameModelRetryAvailable:
								!retryBudgetExhausted &&
								!sourceRateLimited &&
								!classifierRefusal &&
								!accountPolicyDenial &&
								!(
									(options?.fireworksFastFallback || options?.hardErrorFallback) &&
									!this.isRetryableError(message)
								) &&
								!billingCap &&
								!exceedsDelayCap(
									usageLimitWaitMs === undefined && parsedRetryAfterMs && parsedRetryAfterMs > delayMs
										? parsedRetryAfterMs
										: delayMs,
								),
						},
					);
					fallbackAbortController.signal.throwIfAborted();
				} catch (error) {
					if (!fallbackAbortController.signal.aborted) throw error;
					if (this.#retryAbortController !== fallbackAbortController) return false;
					return this.#endCancelledRetry();
				} finally {
					if (this.#retryAbortController === fallbackAbortController) this.#retryAbortController = undefined;
				}
			}
			// Auto fallback from a Fireworks Fast variant to its base model. Independent
			// of the role-fallback setting: it's intrinsic to the Fast contract (speed
			// best-effort, degrade to Standard on failure) and triggers on hard router
			// errors the generic retry classifier would otherwise reject.
			if (!switchedModel && allowModelFallback && options?.fireworksFastFallback) {
				switchedModel = await this.#tryFireworksFastFallback(currentSelector, message);
			}
			if (switchedModel) {
				delayMs = 0;
			} else if (usageLimitWaitMs === undefined && parsedRetryAfterMs && parsedRetryAfterMs > delayMs) {
				delayMs = parsedRetryAfterMs;
			}
		}

		// The provider stopped during reasoning, not before generation. If the configured chain
		// cannot take over, give this request one smaller reasoning budget without rewriting history.
		let firstRequestEffort: AgentContinueOptions["firstRequestEffort"];
		if (
			classifierRefusal &&
			message.stopDetails?.category === "reasoning_extraction" &&
			this.#retryAttempt === 2 &&
			!retryBudgetExhausted &&
			!switchedModel &&
			!switchedCredential &&
			!stripDemotedReasoning &&
			currentModel &&
			previouslyRetried &&
			routedModelsAreEqual(currentModel, previouslyRetried) &&
			message.content.length > 0 &&
			message.content.every(b => b.type === "thinking" || b.type === "redactedThinking")
		) {
			const current = this.#host.agent.state.thinkingLevel;
			const floor = minimumSupportedEffort(currentModel);
			if (
				current &&
				floor &&
				current !== floor &&
				!this.#host.agent.state.disableReasoning &&
				!currentModel.thinking?.unverified &&
				getSupportedEfforts(currentModel).includes(current) &&
				(currentModel.thinking?.mode !== "anthropic-adaptive" ||
					mapEffortToAnthropicAdaptiveEffort(currentModel, current) !==
						mapEffortToAnthropicAdaptiveEffort(currentModel, floor))
			) {
				firstRequestEffort = { model: currentModel, effort: floor };
				delayMs = 0;
				logger.info("Reasoning-only refusal repeated; using lower effort on one request", {
					model: currentModel.id,
					effort: floor,
				});
			}
		}

		const terminalCause = poolUnavailableReason ? `${errorMessage}\n\n${poolUnavailableReason}` : errorMessage;
		const reasoningRefusal = classifierRefusal && message.stopDetails?.category === "reasoning_extraction";
		const terminalError = reasoningRefusal
			? `${terminalCause}\n\nUse /handoff --local to save your task and recorded tool activity for a fresh session without another model call.`
			: terminalCause;

		// Log the skips even when recovery waits or succeeds without a final error.
		const fitSkipped =
			this.#contextFitRejections.length > 0
				? `Fallback skipped for context fit: ${this.#contextFitRejections.join(", ")}.`
				: undefined;
		if (fitSkipped) logger.warn(fitSkipped, { sessionId });
		const withFitSkipped = (error: string): string => (fitSkipped ? `${error}\n\n${fitSkipped}` : error);
		if (retryBudgetExhausted && staleUsageLimit) {
			// The spent attempts and their backoff belong to the replaced provider.
			// Give the selected model its first request without inheriting the old
			// provider's fail-fast cap or reset window.
			this.#retryAttempt = 1;
			delayMs = 0;
		} else if (retryBudgetExhausted) {
			if (!switchedModel && !switchedCredential) {
				const attempt = this.#retryAttempt - 1;
				// A transport-exhausted failure was never retried here; its own message already says what happened.
				message.errorMessage =
					transportRetriesExhausted && attempt === 0
						? terminalError
						: `Retry budget exhausted after ${attempt} ${attempt === 1 ? "retry" : "retries"}: ${terminalError}`;
				await this.#closeRetrySaga(
					{ success: false, attempt, finalError: withFitSkipped(terminalError) },
					{ terminalTurn: message, retryErrors: { status: "superseded" } },
				);
				return false;
			}
			// A fallback model gets a fresh retry budget. Credential rotation
			// instead keeps the cumulative attempt count while bypassing the
			// same-route budget: every distinct account must be tried first.
			if (switchedModel) {
				this.#retryAttempt = 1;
				this.#genericAbortStreak = 0;
			}
		}
		if (
			(classifierRefusal || accountPolicyDenial) &&
			!switchedCredential &&
			!switchedModel &&
			!stripDemotedReasoning &&
			!resampleMidStreamRefusal &&
			!firstRequestEffort
		) {
			if (poolUnavailableReason || reasoningRefusal) message.errorMessage = terminalError;
			// A prior attempt in this saga already announced `auto_retry_start`
			// (retryAttempt was incremented for each call to this method, so > 1
			// means at least one earlier attempt started the loop) but this
			// attempt is not going to retry — the saga must close with its own
			// `auto_retry_end` so subscribers tracking retry-outstanding state
			// (e.g. suppressing a duplicate error toast) don't stay latched on
			// an announcement that never resolves.
			if (this.#retryAttempt > 1) {
				await this.#closeRetrySaga(
					{ success: false, attempt: this.#retryAttempt - 1, finalError: withFitSkipped(terminalError) },
					{ terminalTurn: message },
				);
			}
			this.#retryAttempt = 0;
			this.resolveRetry();
			return false;
		}
		// A fallback switch was the whole reason we entered (Fast→base degrade or
		// a hard-error chain consult) but it could not happen (e.g. no candidate
		// has a credential). Don't fall through to backing-off and retrying the
		// failing model for an error the generic classifier wouldn't retry —
		// surface it instead.
		if (
			(options?.fireworksFastFallback || options?.hardErrorFallback) &&
			!switchedModel &&
			!this.isRetryableError(message)
		) {
			// Same auto_retry_end backstop as the classifier-refusal branch above.
			if (this.#retryAttempt > 1) {
				await this.#closeRetrySaga(
					{ success: false, attempt: this.#retryAttempt - 1, finalError: withFitSkipped(errorMessage) },
					{ terminalTurn: message },
				);
			}
			this.#retryAttempt = 0;
			this.resolveRetry();
			return false;
		}

		// The fail-fast cap (`exceedsDelayCap`, defined above the chain consult).
		if (!switchedCredential && !switchedModel && (billingCap || exceedsDelayCap(delayMs))) {
			const attempt = this.#retryAttempt;
			this.#retryAttempt = 0;
			await this.#closeRetrySaga(
				{
					success: false,
					attempt,
					// A billing cap has no wait to report — the account is out of
					// money — so the message the user acts on is the provider's own.
					finalError: billingCap
						? errorMessage
						: `${delayMs === parsedRetryAfterMs ? "Provider requested" : "Retry requires"} ${Math.ceil(delayMs)}ms wait, exceeds retry.maxDelayMs (${maxDelayMs}ms).${fitSkipped ? ` ${fitSkipped}` : ""} Original error: ${errorMessage}`,
				},
				{ terminalTurn: message },
			);
			return false;
		}

		await this.#recordPendingRetryError(message, id, { switchedCredential, switchedModel, delayMs });
		// Quota resets elapse while the machine sleeps; capture the deadline before event delivery.
		const usageResetDeadline = AIError.is(id, AIError.Flag.UsageLimit) ? Date.now() + delayMs : undefined;

		await this.#host.emitSessionEvent({
			type: "auto_retry_start",
			attempt: this.#retryAttempt,
			maxAttempts: maxRetries,
			delayMs,
			errorMessage,
			errorId: message.errorId,
		});
		if (this.#retryCancelRequested || this.#host.abortInProgress() || this.#host.promptGeneration() !== generation) {
			return this.#endCancelledRetry();
		}

		// Resolved stream-stall tools and proven-unexecuted malformed/refused
		// calls keep their assistant/result pair. Continuation then sees explicit
		// synthetic results and cannot repeat a side effect.
		if (!preserveFailedTurn) {
			this.removeAssistantMessageFromActiveContext(message, "auto-retry");
		}

		this.#maybeInjectMalformedFunctionCallRedirect(id, maxRetries, preserveFailedTurn, switchedModel);

		// Quota waits follow the wall clock; ordinary backoff stays monotonic.
		const retryAbortController = this.#armRetryWait();
		try {
			if (usageResetDeadline !== undefined && usageResetWait && !staleUsageLimit) {
				await usageResetWait.until(usageResetDeadline, retryAbortController.signal);
			} else if (usageResetDeadline !== undefined) {
				await sleepUntil(usageResetDeadline, retryAbortController.signal);
			} else {
				await sleepLong(delayMs, retryAbortController.signal);
			}
		} catch {
			if (this.#retryAbortController !== retryAbortController) {
				return false;
			}
			// Aborted during sleep - emit end event so UI can clean up
			return this.#endCancelledRetry();
		}
		if (this.#retryAbortController === retryAbortController) {
			this.#retryAbortController = undefined;
		}

		// The identity-keyed removal above can miss when a context rebuild
		// recreated the failed turn's message object between settle and retry
		// (fresh identity, same failed tail — issue #5382). Agent.continue()
		// rejects any assistant tail, so a missed removal fails the scheduled
		// retry locally before a provider request is ever made. Re-check the
		// tail after the backoff (covering rebuilds during the sleep too) and
		// strip a still-failed assistant tail by position. Never when preserving
		// the failed turn — the kept turn ends in synthetic tool results that
		// continue() accepts — and never once a newer prompt owns the session.
		if (!preserveFailedTurn && this.#host.promptGeneration() === generation) {
			this.#stripFailedAssistantTail();
		}

		const continuation = ++this.#retryContinuation;
		// Retry via continue() outside the agent_end event callback chain. A
		// continuation that still fails locally must close the retry saga —
		// otherwise auto_retry_end never fires, retryPromise stays pending, and
		// the in-flight prompt() (and the TUI retry indicator) hang forever.
		this.#host.scheduleAgentContinue({
			source: "automatic-retry",
			firstRequestEffort,
			delayMs: 1,
			generation,
			shouldContinue: () =>
				this.#retryContinuation === continuation && !this.#retryCancelRequested && this.#retryAttempt > 0,
			// A dropped continuation (cancel, newer prompt, abort, compaction) leaves nothing to end the saga.
			onSkip: () => {
				if (this.#retryContinuation !== continuation || this.#retryAttempt === 0) return;
				void this.#endCancelledRetry({ detachExtensions: true }).catch(error =>
					logger.error("Closing a retry saga after its continuation was skipped threw", {
						error: error instanceof Error ? error.message : String(error),
					}),
				);
			},
			onError: error =>
				void this.#failRetryAfterLocalContinueError(message, error).catch(failure =>
					logger.error("Closing a retry saga after a failed local continuation threw", {
						error: failure instanceof Error ? failure.message : String(failure),
					}),
				),
		});

		return true;
	}

	/**
	 * A wait owned by the current retry saga, cancelled by `abortRetry()`; already
	 * aborted when a cancel arrived before the wait began.
	 */
	#armRetryWait(): AbortController {
		const controller = new AbortController();
		this.#retryAbortController?.abort();
		this.#retryAbortController = controller;
		if (this.#retryCancelRequested) controller.abort();
		return controller;
	}

	/** Closes the retry saga after a cancel; a no-op once another path closed it. */
	async #endCancelledRetry(options?: { detachExtensions?: boolean }): Promise<false> {
		const attempt = this.#retryAttempt;
		if (attempt === 0) return false;
		this.#retryAttempt = 0;
		this.#retryAbortController = undefined;
		await this.#host.emitSessionEvent(
			{ type: "auto_retry_end", success: false, attempt, finalError: "Retry cancelled" },
			options,
		);
		this.#clearPendingRetryErrors();
		this.resolveRetry();
		return false;
	}

	/**
	 * Positional backstop for {@link removeAssistantMessageFromActiveContext}:
	 * when the identity check missed, the failed assistant turn is still the
	 * active tail (ahead of any synthetic results for its unrun tool calls) and
	 * the scheduled continue() would reject or replay it. An
	 * error/aborted-stopped assistant tail is never legal continuation input
	 * and no recovery path wants it replayed on the wire, so drop it by
	 * position; any healthy tail is left untouched.
	 */
	#stripFailedAssistantTail(): void {
		const messages = this.#host.agent.state.messages;
		const index = lastContextIndex(messages);
		const start = failedTurnStart(messages, index);
		const tail = messages[start];
		if (tail?.role !== "assistant") return;
		if (tail.stopReason !== "error" && tail.stopReason !== "aborted") return;
		logger.debug("agent active context failed assistant tail stripped positionally", {
			stopReason: tail.stopReason,
			timestamp: tail.timestamp,
		});
		this.#host.agent.replaceMessages(messages.toSpliced(start, index - start + 1));
	}

	/**
	 * Close the retry saga when the scheduled continue() failed locally (no
	 * provider request was made). Mirrors the other retry dead-ends: emit the
	 * closing `auto_retry_end` so subscribers stop showing retry progress, and
	 * resolve the retry promise so the in-flight prompt() unwinds (issue #5382).
	 */
	async #failRetryAfterLocalContinueError(message: AssistantMessage, error: unknown): Promise<void> {
		if (this.#retryAttempt === 0) return;
		const attempt = this.#retryAttempt;
		this.#retryAttempt = 0;
		const localError = error instanceof Error ? error.message : String(error);
		await this.#closeRetrySaga(
			{
				success: false,
				attempt,
				finalError: `Retry continuation failed locally: ${localError}. Original error: ${message.errorMessage ?? "Unknown error"}`,
			},
			{ terminalTurn: message },
		);
	}

	#maybeInjectMalformedFunctionCallRedirect(
		id: number,
		maxRetries: number,
		preserveFailedTurn: boolean,
		switchedModel: boolean,
	): void {
		if (!AIError.is(id, AIError.Flag.MalformedFunctionCall)) return;
		if (preserveFailedTurn || switchedModel) return;
		const reminder = prompt.render(malformedFunctionCallRetryTemplate, {
			retryCount: this.#retryAttempt,
			maxRetries,
		});
		this.#host.agent.appendMessage({
			role: "developer",
			content: [{ type: "text", text: reminder }],
			attribution: "agent",
			timestamp: Date.now(),
		});
	}

	/**
	 * Cancel in-progress retry.
	 */
	abortRetry(): void {
		this.#retryAbortController?.abort();
		if (this.#retryAttempt > 0) this.#retryCancelRequested = true;
		if (this.#host.abortInProgress()) this.#closingRetry?.releaseExtensionWait();
		this.resolveRetry();
	}

	/** Settles a retry abandoned after its wait, once session abort has drained the work. */
	async finishAbortedRetry(): Promise<void> {
		// Wait for a completed attempt to publish its result before the next prompt can retry.
		await this.#closingRetry?.settled;
		// An interrupted wait owns its end event.
		if (this.#retryAttempt > 0 && !this.#retryAbortController) {
			await this.#endCancelledRetry({ detachExtensions: true });
		}
	}

	async #promptAgentWithIdleRetry(
		messages: AgentMessage[],
		options?: { toolChoice?: ToolChoice },
		onClaimed?: () => void,
	): Promise<void> {
		const deadline = Date.now() + 30_000;
		for (;;) {
			// A claim whose synchronous prefix throws (busy agent, missing
			// model) returns an already-rejected promise. Probe for that
			// before firing `onClaimed`: a busy-retry parked behind an
			// autonomous run must not report that run's streaming as ours
			// going live. The rejection handler rethrows, so the error
			// still surfaces at the await below.
			let claimFailed = false;
			try {
				const claim = this.#host.agent.prompt(messages, options).then(undefined, error => {
					claimFailed = true;
					throw error;
				});
				// One microtask turn: an already-rejected promise's reaction
				// job is queued ahead of this await's continuation, so
				// `claimFailed` is settled by the time we resume.
				await Promise.resolve();
				if (!claimFailed) onClaimed?.();
				await claim;
				return;
			} catch (err) {
				if (!(err instanceof AgentBusyError)) {
					throw err;
				}
				if (Date.now() >= deadline) {
					throw new Error("Timed out waiting for prior agent run to finish before prompting.");
				}
				await this.#host.agent.waitForIdle();
			}
		}
	}

	/** Whether auto-retry is currently in progress */
	get isRetrying(): boolean {
		return this.#retryPromise !== undefined;
	}

	/** Whether auto-retry is enabled */
	get autoRetryEnabled(): boolean {
		return cfgRetryEnabled.get(this.#host.settings);
	}

	/**
	 * Toggle auto-retry. When `persist` is false (the default) the change is a
	 * session-scoped runtime override rather than a durable global write, so the
	 * `set_auto_retry` RPC command configures only its own session instead of
	 * mutating the machine-global `config.yml`.
	 */
	setAutoRetryEnabled(enabled: boolean, persist = false): void {
		if (persist) {
			cfgRetryEnabled.set(this.#host.settings, enabled);
			cfgRetryEnabled.clearOverride(this.#host.settings);
		} else {
			cfgRetryEnabled.override(this.#host.settings, enabled);
		}
	}
	/**
	 * Whether the transcript tail is a failed/aborted assistant turn whose most
	 * recent activity was a tool call: synthetic placeholder results trail the
	 * failed turn (stream died mid-tool-call), or the message right before the
	 * aborted boundary is an errored/aborted tool result (Esc landed during
	 * tool execution). Drives the TUI's idle "F5 to Retry" status row;
	 * {@link retry} is the matching action.
	 */
	hasAbortedToolCallTail(prunedTerminalFailure?: AssistantMessage): boolean {
		const active = this.#host.agent.state.messages;
		if (prunedTerminalFailure) {
			if (prunedTerminalFailure.stopReason !== "error" && prunedTerminalFailure.stopReason !== "aborted")
				return false;
			if (prunedTerminalFailure.content.some(block => block.type === "toolCall")) return true;
			const tail = active[conversationEnd(active) - 1];
			return tail?.role === "toolResult" && tail.isError && !isSkippedToolResult(tail);
		}
		if (abortedToolCallTail(active)) return true;
		// A trailing assistant message is authoritative for a live session: a
		// settled successful turn leaves nothing to retry.
		if (active[conversationEnd(active) - 1]?.role === "assistant") return false;
		// A restored session omits the failed turn (and its synthetic results)
		// from provider context, so — mirroring retry() — the persisted display
		// transcript decides whether a retryable tool-call tail exists.
		return abortedToolCallTail(this.#retryTranscript());
	}

	/** A failed turn may be absent from provider context, but one before /clear is not retryable. */
	#retryTranscript(): AgentMessage[] {
		return this.#host.sessionManager.buildSessionContext({ transcript: true, collapseCompactedHistory: true })
			.messages;
	}
	/**
	 * Manually retry the last failed assistant turn.
	 * Removes the error message from active agent state when present and
	 * re-attempts with a fresh retry budget.
	 *
	 * A stream that stalls or aborts mid-tool-call ends the turn with
	 * `stopReason: "error" | "aborted"` and then appends one synthetic
	 * {@link isSyntheticToolResultMessage tool_result} per emitted tool call to
	 * preserve the provider's tool_use/tool_result pairing (see
	 * `createAbortedToolResult` in `agent-loop.ts`). Those placeholders trail the
	 * failed assistant turn, so the retry lookback walks back over them before
	 * checking the assistant message; it strips both the placeholders and the
	 * failed turn before re-attempting.
	 *
	 * A restored session deliberately omits failed assistant turns from provider
	 * context. In that case, the persisted display transcript remains the source
	 * of truth for whether the current branch has a retryable failed tail.
	 * `prunedTerminalFailure` retains a live failure omitted from both histories;
	 * its context is already ready for continuation and must not be stripped again.
	 *
	 * When the failure is a fully failed/aborted tool batch with complete
	 * arguments (see {@link toolReplayStart}), the retry strips the failed
	 * results (and the aborted boundary) instead of the whole turn, leaving the
	 * tool-calling assistant as the tail — the continuation then re-executes
	 * the same tool calls directly rather than paying a model call to re-issue
	 * them.
	 *
	 * `replayTools: false` never replays: the model answers from the failed results.
	 *
	 * @returns true if retry was initiated, false if no failed turn to retry or agent is busy
	 */
	async retry(prunedTerminalFailure?: AssistantMessage, options?: { replayTools?: boolean }): Promise<boolean> {
		if (this.#host.isStreaming() || this.#host.isCompacting() || this.isRetrying) return false;

		const replayTools = options?.replayTools !== false;
		const messages = this.#host.agent.state.messages;
		const activeTurnEnd = prunedTerminalFailure ? undefined : retryableAssistantTurnEnd(messages);
		if (activeTurnEnd !== undefined) {
			const replayStart = replayTools ? toolReplayStart(messages) : undefined;
			if (replayStart !== undefined) {
				await this.#stripForToolReplay(messages, replayStart);
			} else {
				// Remove the failed/aborted assistant message plus its synthetic tool
				// results (same as auto-retry does before re-attempting), keeping the
				// trailing context deliveries the continuation is sent with.
				this.#host.agent.replaceMessages([
					...messages.slice(0, activeTurnEnd - 1),
					...messages.slice(conversationEnd(messages)),
				]);
			}
		} else if (!prunedTerminalFailure) {
			// A restored session already dropped the failed assistant turn (and its
			// paired synthetic tool results) from provider context, so the persisted
			// display transcript is the source of truth for a retryable failed tail.
			if (retryableAssistantTurnEnd(this.#retryTranscript()) === undefined) return false;
			// The boundary is already gone from active context; when the intact
			// failed batch is still the tail, replay the tools directly.
			const replayStart = replayTools ? toolReplayStart(messages) : undefined;
			if (replayStart !== undefined) await this.#stripForToolReplay(messages, replayStart);
		}

		// Reset retry budget for a fresh attempt
		this.#retryAttempt = 0;

		// Re-attempt the turn
		this.#host.scheduleAgentContinue({ source: "manual-retry", delayMs: 1 });

		return true;
	}
	/**
	 * Ready a bare resume of the prompt the model still owes a reply — an Esc or
	 * a failure cut its turn off before any text or tool call. Drops the trailing
	 * cut-off turns from active context, as {@link retry} drops a failed turn (no
	 * provider replays them anyway), so `Agent.continue()` answers the prompt as is.
	 *
	 * @returns the prompt to resume; undefined while busy, or when an assistant
	 * turn already answers the last prompt.
	 */
	prepareResume(): AgentMessage | undefined {
		if (this.#host.isStreaming() || this.#host.isCompacting() || this.isRetrying) return undefined;
		const messages = this.#host.agent.state.messages;
		const end = conversationEnd(messages);
		let tail = end;
		while (tail > 0 && isCutOffAssistant(messages[tail - 1])) tail--;
		const prompt = unansweredPrompt(messages, tail);
		if (prompt && tail < end) {
			this.#host.agent.replaceMessages([...messages.slice(0, tail), ...messages.slice(end)]);
		}
		return prompt;
	}
	/**
	 * Strip the failed tool batch (and any aborted boundary) for a tool replay:
	 * reparent the persisted leaf onto the anchor assistant entry — so the
	 * dropped results cannot resurface on reload or pair duplicate toolCallIds
	 * on replay — then cut the active context to the same point. Trailing eval
	 * snapshots go too: none may sit between the calls and their re-run results.
	 */
	async #stripForToolReplay(messages: readonly AgentMessage[], replayStart: number): Promise<void> {
		const tail = messages[conversationEnd(messages) - 1];
		if (tail?.role === "assistant") {
			try {
				await this.#host.waitForSessionMessagePersistence(tail);
			} catch (err) {
				logger.debug("Tool replay: boundary persistence wait failed", {
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}
		const anchor = messages[replayStart - 1] as AssistantMessage;
		const branch = this.#host.sessionManager.getBranchView();
		const anchorEntry = this.#assistantBranchEntry(branch, anchor);
		if (anchorEntry) {
			this.#host.withBranchTransition(() => {
				this.#host.sessionManager.branch(anchorEntry.id);
			});
		}
		this.#host.agent.replaceMessages(messages.slice(0, replayStart));
	}
}
