import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import {
	customMessageEntryMessage,
	isUserRequestEntry,
	liveTranscriptEntryMessage,
	textContent,
	transcriptEntryMessage,
} from "./transcript/transcript-entry";
import { TurnUsageTally, type TurnUsageState } from "../modes/view-model/overlays/usage-row";
import { readColdTransiently } from "./cold-store";
import { jobResultOf, matchesJobFrame, replayJob } from "./transcript/tool-execution";
import { LIVE_DELEGATION_MESSAGE_TYPE, LIVE_TRANSCRIPT_ENTRY_TYPE } from "./transcript/messages";
import { titleTextFromSkillPrompt } from "./transcript/skill-title-input";
import { diagnosticTranscriptMessage } from "./diagnostic-transcript";
import {
	canReplayRemoteCompaction,
	getAnthropicCompactionPayload,
	isTurnStartEntry,
} from "@oh-my-pi/pi-agent-core/compaction";
import { V2_RETAINED_MESSAGE_TOKEN_BUDGET } from "@oh-my-pi/pi-agent-core/compaction/compaction-v2-streaming";
import {
	coerceServiceTierByFamily,
	type Model,
	type TextContent,
	type ToolResultMessage,
	type Usage,
	type OpenAIResponsesHistoryPayload,
	type ServiceTierByFamily,
} from "@oh-my-pi/pi-ai";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { isRecord } from "@oh-my-pi/pi-utils";
import * as prompt from "@oh-my-pi/pi-utils/prompt";
import {
	createBranchSummaryMessage,
	createCompactionSummaryMessage,
	createCustomMessage,
	INTERRUPTED_THINKING_MESSAGE_TYPE,
	isEmptyErrorTurn,
	isUserAuthoredMessage,
	isUserWrittenPrompt,
	liveVoiceScopeChange,
	PLAN_MODE_CONTEXT_MESSAGE_TYPE,
	PREWALK_PLAN_MESSAGE_TYPE,
	REWIND_REPORT_MESSAGE_TYPE,
	VIBE_MODE_CONTEXT_MESSAGE_TYPE,
} from "./messages";
import { CONTEXT_NOTES_ENTRY_TYPE, getContextNotes, renderContextNotes } from "./context-notes";
import { projectShakeBranch, SHAKE_DELTA_TYPE } from "./shake-delta";
import { IDLE_COMPACTION_MARKER_MESSAGE_TYPE, isIdleCompactionMarkerInfo } from "./compaction/labels";
import { createCompactionMarker, pairedIdleCompaction } from "./transcript/idle-compaction-marker";
import { isEvalStateContext } from "../eval/state";
import retainedPromptsTemplate from "../prompts/system/retained-prompts.md" with { type: "text" };
import {
	type CompactionEntry,
	type CustomMessageEntry,
	EPHEMERAL_MODEL_CHANGE_ROLE,
	resolveSessionLeafId,
	type SessionEntry,
	type SessionMessageEntry,
} from "./session-entries";

// #4470 crash artifacts had legacy frames (no shape metadata) with 17 frames,
// ~306k archive chars, and ~1.5M truncated chars. Current snapcompact frames
// carry shape metadata; only legacy archives with frame payload risk get this
// conservative LLM-payload guard, and transcript rendering remains intact.
const LEGACY_SNAPCOMPACT_FRAME_COUNT_GUARD = 16;
const LEGACY_SNAPCOMPACT_ARCHIVE_TEXT_GUARD = 250_000;
const LEGACY_SNAPCOMPACT_TRUNCATED_CHARS_GUARD = 1_000_000;
const SUPERSEDED_COMPACTION_SUMMARY = "[Superseded compaction summary elided after a newer compaction]";
const SUPERSEDED_COMPACTION_SHORT_SUMMARY = "Superseded compaction elided";

function isRolloverRequestEntry(entry: SessionEntry): boolean {
	return (
		isUserRequestEntry(entry) ||
		(entry.type === "custom_message" &&
			entry.customType === "irc:incoming" &&
			isRecord(entry.details) &&
			entry.details.fromParent === true)
	);
}

function isRolloverInterjection(entry: SessionEntry): boolean {
	return entry.type === "message"
		? isInterjection(entry.message)
		: entry.type === "custom_message" && isInterjection(entry);
}

function isInterjection(message: AgentMessage | CustomMessageEntry): boolean {
	if ("role" in message && message.role === "user") {
		// Parent-agent steers can be standalone assignments, not edits to a human request.
		return message.steering === true && message.attribution !== "agent";
	}
	// A user-invoked skill can also be queued as a steer. Unmarked custom
	// requests (including idle parent IRC and collab) still open a turn.
	return "details" in message && isRecord(message.details) && message.details.steering === true;
}

/** The first conversational row after a cut decides whether the previous request still belongs. */
export function transcriptTurn(message: AgentMessage): "request" | "continuation" | undefined {
	// Speech is display-only. A delegation, however, starts coding work or
	// steers the current request when the voice controller found the agent busy.
	if (message.role === "custom" && message.customType === LIVE_DELEGATION_MESSAGE_TYPE) {
		return isRecord(message.details) && message.details.whileBusy === true ? "continuation" : "request";
	}
	if (
		isUserAuthoredMessage(message) ||
		(message.role === "custom" &&
			message.customType === "irc:incoming" &&
			isRecord(message.details) &&
			message.details.fromParent === true)
	) {
		return isInterjection(message) ? "continuation" : "request";
	}
	if (message.role === "assistant" || message.role === "toolResult") return "continuation";
}

/**
 * The initiating request, always kept whole, then the newest interjections that fit `maxTokens` on their
 * own: a request larger than the budget must not crowd out the cancellation that narrows it.
 */
function fitRolloverReplay(
	request: SessionEntry | undefined,
	interjectionsOldestFirst: readonly SessionEntry[],
	maxTokens: number,
): SessionEntry[] {
	const tokens = (entry: SessionEntry) => {
		const message =
			entry.type === "message"
				? entry.message
				: entry.type === "custom_message"
					? customMessageEntryMessage(entry)
					: undefined;
		const text = message ? userWrittenText(message)?.trim() : undefined;
		return text ? Math.ceil(text.length / 4) : 0;
	};
	const kept: SessionEntry[] = [];
	let remaining = maxTokens;
	for (let i = interjectionsOldestFirst.length - 1; i >= 0 && remaining > 0; i--) {
		const cost = tokens(interjectionsOldestFirst[i]);
		if (cost > remaining) break;
		kept.push(interjectionsOldestFirst[i]);
		remaining -= cost;
	}
	kept.reverse();
	return request ? [request, ...kept] : kept;
}

function hasLegacySnapcompactFrames(archive: snapcompact.Archive): boolean {
	return archive.frames.some(frame => frame.font === undefined && frame.variant === undefined);
}

function snapcompactFrameDataBytes(
	archive: snapcompact.Archive,
	resolveFrameData: BuildSessionContextOptions["resolveFrameData"],
): number {
	if (!resolveFrameData) return snapcompact.frameDataBytes(archive.frames);
	let total = 0;
	for (const frame of archive.frames) total += resolveFrameData(frame.data)?.bytes ?? frame.data.length;
	return total;
}

function hasCrashRiskSnapcompactFramePayload(
	archive: snapcompact.Archive,
	resolveFrameData: BuildSessionContextOptions["resolveFrameData"],
): boolean {
	return (
		archive.frames.length >= LEGACY_SNAPCOMPACT_FRAME_COUNT_GUARD ||
		snapcompactFrameDataBytes(archive, resolveFrameData) >= snapcompact.DEFAULT_FRAME_DATA_BYTES_BUDGET
	);
}

function hasCrashRiskSnapcompactArchiveSize(archive: snapcompact.Archive): boolean {
	return (
		archive.frames.length >= LEGACY_SNAPCOMPACT_FRAME_COUNT_GUARD ||
		archive.truncatedChars >= LEGACY_SNAPCOMPACT_TRUNCATED_CHARS_GUARD ||
		(snapcompact.archiveSourceText(archive)?.length ?? 0) >= LEGACY_SNAPCOMPACT_ARCHIVE_TEXT_GUARD
	);
}

function isCrashRiskLegacySnapcompactArchive(
	archive: snapcompact.Archive,
	resolveFrameData: BuildSessionContextOptions["resolveFrameData"],
): boolean {
	return (
		hasLegacySnapcompactFrames(archive) &&
		hasCrashRiskSnapcompactFramePayload(archive, resolveFrameData) &&
		hasCrashRiskSnapcompactArchiveSize(archive)
	);
}

/** Byte budget and frame resolution for one archive's prompt blocks, as context rebuilding applies them. */
export function snapcompactHistoryBlockOptions(
	archive: snapcompact.Archive,
	options: BuildSessionContextOptions | undefined,
): snapcompact.HistoryBlockOptions {
	const resolveFrameData = options?.resolveFrameData;
	if (options?.transcript) return resolveFrameData ? { resolveFrameData } : {};
	if (isCrashRiskLegacySnapcompactArchive(archive, resolveFrameData)) {
		return { maxFrameDataBytes: 0, ...(resolveFrameData ? { resolveFrameData } : {}) };
	}
	return {
		maxFrameDataBytes: options?.maxFrameDataBytes ?? snapcompact.DEFAULT_FRAME_DATA_BYTES_BUDGET,
		...(resolveFrameData ? { resolveFrameData } : {}),
	};
}

interface ReplayUsage {
	readonly turn: TurnUsageState;
	readonly previous: Usage | undefined;
}

export interface SessionContext {
	messages: AgentMessage[];
	/** User and assistant messages the live limit hid since the last reset, excluding pinned rows. */
	hiddenTranscriptMessages?: number;
	/** Canonical events consumed by a focus replay but absent from its displayed rows. */
	replaySources?: {
		readonly original: ReadonlyMap<number, AgentMessage>;
		readonly hidden: readonly AgentMessage[];
	};
	/** Temporary display rows above a terminal divider, until a fresh request starts. */
	terminalPinCount?: number;
	/** Complete turn state at gaps in the bounded display transcript, keyed by the next visible index. */
	usageBefore?: ReadonlyMap<number, ReplayUsage>;
	thinkingLevel?: string;
	/** Configured thinking selector (`"auto"` or a concrete level) from the latest change. */
	configuredThinkingLevel?: string;
	/** Whether the path records a thinking choice other than a retry-fallback hop's. */
	hasSavedThinkingEntry?: boolean;
	serviceTier?: ServiceTierByFamily;
	/** Model roles: { default: "provider/modelId", small: "provider/modelId", ... } */
	models: Record<string, string>;
	/** Names of TTSR rules that have been injected this session */
	injectedTtsrRules: string[];
	/** Active mode (e.g. "plan") or "none" if no special mode is active */
	mode: string;
	/** Mode-specific data from the last mode_change entry */
	modeData?: Record<string, unknown>;
	/**
	 * Array parallel to messages, indicating which assistant turns should
	 * have their prompt-cache misses suppressed/explained (because a model,
	 * compaction, or plan-mode transition directly preceded them).
	 * Only populated in transcript mode.
	 */
	cacheMissExplainedAt?: boolean[];
	/**
	 * A model/compaction/plan-mode reset follows the last assistant turn, so the
	 * next live turn's prompt-cache miss is explained. Only set in transcript mode.
	 */
	nextCacheMissExplained?: boolean;
}

/** Lists session model strings to try when restoring, in fallback order. */
export function getRestorableSessionModels(
	models: Readonly<Record<string, string>>,
	lastModelChangeRole: string | undefined,
): string[] {
	const defaultModel = models.default;
	if (
		!lastModelChangeRole ||
		lastModelChangeRole === "default" ||
		lastModelChangeRole === EPHEMERAL_MODEL_CHANGE_ROLE
	) {
		return defaultModel ? [defaultModel] : [];
	}

	const roleModel = models[lastModelChangeRole];
	if (!roleModel) return defaultModel ? [defaultModel] : [];
	if (!defaultModel || roleModel === defaultModel) return [roleModel];
	return [roleModel, defaultModel];
}

export function getLatestCompactionEntry(entries: readonly SessionEntry[]): CompactionEntry | null {
	for (let i = entries.length - 1; i >= 0; i--) {
		if (entries[i].type === "compaction") {
			return entries[i] as CompactionEntry;
		}
	}
	return null;
}

export interface BuildSessionContextOptions {
	/**
	 * Build the display transcript instead of the LLM context. By default this
	 * preserves every path entry with compactions inline; set
	 * `collapseCompactedHistory` for the live TUI surface to render only the
	 * latest compacted tail.
	 */
	transcript?: boolean;
	/** In transcript mode, return public display copies for inspection instead of provider-private reasoning. */
	diagnosticTranscript?: boolean;
	/** In transcript mode, elide entries replaced by the latest compaction. */
	collapseCompactedHistory?: boolean;
	/** In the interactive replay only, project finished voice turns from journal metadata. */
	includeLiveTranscript?: boolean;
	/** Recent logical compactions to keep inline for a live transcript. Zero or omitted keeps all. */
	compactionHistoryLimit?: number;
	/** Only a focus handoff needs to reconcile live events against the original rows. */
	collectReplaySources?: boolean;
	/** A matching completion rules out a stale job snapshot, but not a live task wake. */
	keepBackgroundResult?: (result: ToolResultMessage, recorded?: boolean) => boolean;
	/**
	 * IDs emitted by the current run. They can include completed calls. A live
	 * rebuild keeps unpaired calls from this set until their results arrive.
	 */
	inFlightToolCallIds?: ReadonlySet<string>;
	/** Price and resolve persisted snapcompact frame payloads on demand. */
	resolveFrameData?: (data: string) => snapcompact.LazyFrameData | undefined;
	/** Archive frame bytes the LLM context attaches: the active model's {@link snapcompact.frameDataBytesBudget}
	 *  (unset: {@link snapcompact.DEFAULT_FRAME_DATA_BYTES_BUDGET}). */
	maxFrameDataBytes?: number;
	/**
	 * The model that reads this context. A compaction whose provider-native
	 * payload it cannot replay summarizes nothing for it (the stored summary is a
	 * placeholder), so the context stands on the previous boundary it can read
	 * and re-expands the history behind the unreadable one. Ignored for
	 * transcripts.
	 */
	model?: Model;
	/**
	 * Token budget for user-written prompts kept as plain text beside a snapcompact
	 * archive (`compaction.v2RetainedMessageBudget`). Unset: {@link V2_RETAINED_MESSAGE_TOKEN_BUDGET}.
	 * A compaction that saved {@link RETAINED_PROMPT_BUDGET_KEY} keeps at most that many.
	 */
	retainedMessageTokenBudget?: number;
}

/**
 * Compaction `preserveData` key holding the retained-prompt token budget a snapcompact
 * pass left room for under the compaction trigger, after sizing its frames.
 */
export const RETAINED_PROMPT_BUDGET_KEY = "snapcompactRetainedPromptBudget";

/** The retained-prompt budget a compaction saved, if any. */
function savedRetainedPromptBudget(preserveData: Record<string, unknown> | undefined): number | undefined {
	const budget = preserveData?.[RETAINED_PROMPT_BUDGET_KEY];
	return typeof budget === "number" && Number.isFinite(budget) ? Math.max(0, budget) : undefined;
}

/** Options for `AgentSession.buildTranscriptSessionContext` (via `SessionProviderBoundary`). */
export interface TranscriptSessionContextOptions extends Pick<
	BuildSessionContextOptions,
	| "collapseCompactedHistory"
	| "compactionHistoryLimit"
	| "keepBackgroundResult"
	| "includeLiveTranscript"
	| "collectReplaySources"
> {
	/**
	 * Keep the unpaired tool calls of the turn the agent loop is still executing,
	 * so a mid-turn rebuild keeps them routable. Calls left unpaired by earlier
	 * turns are stripped either way. Pass while the viewed session streams.
	 */
	keepInFlightToolCalls?: boolean;
}

/**
 * Display-only marker set on transcript assistant messages whose dangling
 * `toolCall` blocks were stripped (no paired result on the resolved path —
 * failed/retried turns, results on sibling branches). The TUI renders a
 * placeholder row from it so the turn's activity never silently vanishes.
 */
export interface StrippedToolCallsMarker {
	strippedToolCalls?: number;
}

/**
 * Build the session context from entries using tree traversal.
 * If leafId is provided, walks from that entry to root.
 * Handles compaction and branch summaries along the path.
 */
function snapcompactHistoryBlocksForContext(
	archive: snapcompact.Archive | undefined,
	options: BuildSessionContextOptions | undefined,
) {
	if (!archive) return undefined;
	if (options?.transcript && options.collapseCompactedHistory) return undefined;
	return snapcompact.historyBlocks(archive, snapcompactHistoryBlockOptions(archive, options));
}

/**
 * User-written text from the summarized span `[start, end)`, kept as plain text
 * beside a snapcompact archive. The archive's frames can drop chronological middle
 * content, so these messages are read back from the session path, newest first,
 * under the V2 retained-message token budget (~4 characters per token). A prompt
 * that the archive's text edges also show verbatim can appear twice: matching it
 * against the serialized edges would need the serializer's exact section bounds.
 * The prompts render through retained-prompts.md, which labels them as user instructions and marks a cut.
 */
function retainedUserTextBlock(
	path: readonly SessionEntry[],
	start: number,
	end: number,
	maxTokens: number = V2_RETAINED_MESSAGE_TOKEN_BUDGET,
): TextContent | undefined {
	const kept: string[] = [];
	let remaining = maxTokens;
	let truncated = false;
	for (let i = end - 1; i >= start; i--) {
		const entry = path[i];
		const message =
			entry.type === "message"
				? entry.message
				: entry.type === "custom_message"
					? customMessageEntryMessage(entry)
					: undefined;
		const text = message ? userWrittenText(message)?.trim() : undefined;
		if (!text) continue;
		if (remaining <= 0) {
			truncated = true;
			break;
		}
		const tokens = Math.ceil(text.length / 4);
		if (tokens <= remaining) {
			kept.push(text);
			remaining -= tokens;
			continue;
		}
		// Cut at the budget, never inside a surrogate pair.
		const cut = remaining * 4;
		const unit = text.charCodeAt(cut - 1);
		kept.push(text.slice(0, unit >= 0xd800 && unit <= 0xdbff ? cut - 1 : cut));
		remaining = 0;
		truncated = true;
	}
	if (kept.length === 0) return undefined;
	return { type: "text", text: prompt.render(retainedPromptsTemplate, { prompts: kept.reverse(), truncated }) };
}

/**
 * The retained-prompt block {@link buildSessionContext} will put beside a snapcompact
 * archive appended at the end of `path` that keeps entries from `firstKeptEntryId`:
 * the user prompts after the latest reset boundary and before the kept region.
 * Frame planners charge it against the room under the compaction trigger.
 */
export function pendingRetainedPromptsBlock(
	path: readonly SessionEntry[],
	firstKeptEntryId: string,
	maxTokens?: number,
): TextContent | undefined {
	let start = 0;
	let end = path.length;
	for (let i = 0; i < path.length; i++) {
		const entry = path[i];
		if (entry.type === "reset_boundary") start = i + 1;
		else if (entry.id === firstKeptEntryId) end = i;
	}
	return retainedUserTextBlock(path, start, Math.max(start, end), maxTokens);
}

/** The text of a prompt the user wrote: never agent-sent, synthetic, or excluded from context. */
function userWrittenText(message: AgentMessage): string | undefined {
	if (!isUserWrittenPrompt(message)) return undefined;
	if (message.role === "user") return textContent(message.content, "\n");
	if (message.role !== "custom") return undefined;
	// A `/skill:` prompt keeps the user's arguments, not the expanded SKILL.md body.
	return titleTextFromSkillPrompt(message) ?? textContent(message.content, "\n");
}

/** Reads validated OpenAI Responses replacement history from a compaction entry. */
export function getOpenAiRemoteCompactionPayload(
	compaction: Pick<CompactionEntry, "preserveData"> | null | undefined,
): OpenAIResponsesHistoryPayload | undefined {
	const candidate = compaction?.preserveData?.openaiRemoteCompaction;
	if (!isRecord(candidate)) return undefined;
	if (typeof candidate.provider !== "string" || candidate.provider.length === 0) return undefined;
	if (!Array.isArray(candidate.replacementHistory) || !candidate.replacementHistory.every(isRecord)) return undefined;
	return {
		type: "openaiResponsesHistory",
		provider: candidate.provider,
		items: candidate.replacementHistory,
	};
}

/** Session entries that replay as transcript messages: persisted messages and custom messages. */
export type TranscriptEntry = SessionMessageEntry | CustomMessageEntry;

export function isTranscriptEntry(entry: SessionEntry): entry is TranscriptEntry {
	return entry.type === "message" || entry.type === "custom_message";
}

/**
 * The newest compaction on `path` that `model` can read (see
 * {@link BuildSessionContextOptions.model}), or null when there is none.
 * Without a model the newest compaction is the boundary.
 */
export function getReadableCompactionEntry(
	path: readonly SessionEntry[],
	model: Model | undefined,
): CompactionEntry | null {
	for (let i = path.length - 1; i >= 0; i--) {
		const entry = path[i];
		if (entry.type !== "compaction") continue;
		if (!model || canReplayRemoteCompaction(entry.preserveData, model)) return entry;
	}
	return null;
}

/** The live window treats hidden eval snapshots written at compaction as part of the same
 * rescue. Full transcripts keep their original rule that the two markers must be adjacent. */
function replacedSnapcompact(path: readonly SessionEntry[], index: number, bounded: boolean): boolean {
	const entry = path[index];
	if (entry.type !== "compaction" || entry.method !== "snapcompact") return false;
	let parent = entry.id;
	for (let i = index + 1; i < path.length; i++) {
		const next = path[i];
		if (next.parentId !== parent) return false;
		if (next.type === "compaction") {
			return (
				next.method === "snapcompact" &&
				next.firstKeptEntryId === entry.firstKeptEntryId &&
				next.tokensBefore === entry.tokensBefore
			);
		}
		if (!bounded || !isTranscriptEntry(next)) return false;
		const snapshot = transcriptEntryMessage(next);
		if (!isEvalStateContext(snapshot) || snapshot.display) return false;
		parent = next.id;
	}
	return false;
}

/** Match only live starts on this branch. Forward order lets a later completion
 * or a reused call ID supersede the old start without indexing the whole journal. */
function activeBackgroundResults(
	path: readonly SessionEntry[],
	floor: number,
	start: number,
	keep: BuildSessionContextOptions["keepBackgroundResult"],
): Map<string, number> {
	const active = new Map<string, number>();
	if (!keep) return active;
	for (let i = floor; i < path.length && (i < start || active.size); i++) {
		const entry = path[i];
		if (entry.type === "message") {
			const message = entry.message;
			if (message.role === "toolResult") {
				if (i < start && keep(message)) active.set(message.toolCallId, i);
				else active.delete(message.toolCallId);
			} else if (active.size && message.role === "assistant") {
				for (const block of message.content) if (block.type === "toolCall") active.delete(block.id);
			}
		} else if (active.size && entry.type === "custom") {
			const job = jobResultOf(entry);
			if (!job) continue;
			const index = active.get(job.toolCallId);
			const call = index === undefined ? undefined : path[index];
			if (
				call?.type === "message" &&
				call.message.role === "toolResult" &&
				call.message.toolName === job.toolName &&
				matchesJobFrame(replayJob(call.message).ids, job.result.details) &&
				!keep(call.message, true)
			) {
				active.delete(job.toolCallId);
			}
		}
	}
	return active;
}

/** First entry of the visible suffix, excluding individual pins from earlier turns. */
export function transcriptWindowStart(path: readonly SessionEntry[], limit: number): number {
	if (!Number.isSafeInteger(limit) || limit <= 0) return 0;
	for (let i = path.length - 1; i >= 0; i--) {
		const entry = path[i];
		if (entry.type === "reset_boundary") return i + 1;
		if (entry.type === "compaction" && !replacedSnapcompact(path, i, true) && --limit === 0) return i;
	}
	return 0;
}

/** Only the live view is bounded. An interrupted turn may span many compactions:
 * carry individual requests and calls across the cut, never the entire intervening span. */
function transcriptWindow(
	path: readonly SessionEntry[],
	options: BuildSessionContextOptions,
	reset: number,
): { start: number; pinned: Map<number, SessionEntry>; terminal?: boolean } | undefined {
	const limit = options.compactionHistoryLimit ?? 0;
	if (!Number.isSafeInteger(limit) || limit <= 0) return undefined;
	const pinned = new Map<number, SessionEntry>();
	const floor = reset + 1;
	const start = transcriptWindowStart(path, limit);
	if (start === floor) return { start, pinned };

	// Visible results need their calls even when the calls precede the cut.
	const needed = new Set(options.inFlightToolCallIds);
	let first: "request" | "continuation" | undefined;
	for (let i = path.length - 1; i >= start; i--) {
		const entry = path[i];
		if (!isTranscriptEntry(entry)) continue;
		const message = transcriptEntryMessage(entry);
		if (!message) continue;
		first = transcriptTurn(message) ?? first;
		if (message.role === "toolResult") {
			needed.add(message.toolCallId);
		} else if (message.role === "assistant") {
			for (const block of message.content) if (block.type === "toolCall") needed.delete(block.id);
		}
	}

	let needRequest = first !== "request";
	let terminal = first === undefined;
	let keepLastAnswer = terminal;
	// Walking backwards, a steer can precede discovery of the late call it belongs to.
	const deferredSteers: number[] = [];
	// A detached call has already returned. Only retain its running snapshot
	// when there is a matching call on this branch and the job is still active.
	const background = activeBackgroundResults(path, floor, start, options.keepBackgroundResult);
	for (let i = start - 1; i >= floor && (needRequest || needed.size || background.size); i--) {
		const entry = path[i];
		if (
			entry.type === "custom_message" ||
			(entry.type === "message" && (entry.message.role === "user" || entry.message.role === "custom"))
		) {
			if (!needRequest && !needed.size) continue;
			const message = transcriptEntryMessage(entry);
			const request = message && transcriptTurn(message);
			if (!request) continue;
			if (!needRequest) {
				if (request === "continuation") deferredSteers.push(i);
				else deferredSteers.length = 0;
				continue;
			}
			pinned.set(i, entry);
			needRequest = request === "continuation";
			keepLastAnswer = false;
		} else if (entry.type === "message" && entry.message.role === "toolResult") {
			// Run IDs include completed calls. Walk backwards so an old result cannot
			// cancel a newer, unanswered call that reused its ID.
			needed.delete(entry.message.toolCallId);
		} else if (entry.type === "message" && entry.message.role === "assistant") {
			const message = entry.message;
			const keepText = keepLastAnswer && message.stopReason === "stop";
			keepLastAnswer = false;
			if (!keepText && !needed.size && !background.size) continue;
			// A final answer can share its row with both completed and pending calls.
			const before = needed.size;
			const original = message.content;
			const content = original.filter(block => {
				if (block.type !== "toolCall") return keepText;
				const result = background.get(block.id);
				if (result === undefined) return needed.delete(block.id);
				pinned.set(result, path[result]);
				background.delete(block.id);
				return true;
			});
			if (!content.length) continue;
			pinned.set(i, content.length === original.length ? entry : { ...entry, message: { ...message, content } });
			if (needed.size < before) {
				for (const steer of deferredSteers) pinned.set(steer, path[steer]);
				deferredSteers.length = 0;
				terminal = false;
				needRequest = true;
			}
		}
	}
	return { start, pinned, terminal };
}

export function buildSessionContext(
	entries: SessionEntry[],
	leafId?: string | null,
	byId?: Map<string, SessionEntry>,
	options?: BuildSessionContextOptions,
): SessionContext {
	// Build uuid index if not available
	if (!byId) {
		byId = new Map<string, SessionEntry>();
		for (const entry of entries) {
			byId.set(entry.id, entry);
		}
	}

	// An explicit null or a replayed clear marker selects no active branch.
	const resolvedLeafId = leafId === undefined ? resolveSessionLeafId(entries) : leafId;
	if (resolvedLeafId === null) {
		return {
			messages: [],
			thinkingLevel: "off",
			serviceTier: undefined,
			models: {},
			injectedTtsrRules: [],
			mode: "none",
		};
	}
	let leaf = byId.get(resolvedLeafId);
	if (!leaf && leafId !== undefined) {
		// An explicitly requested leaf is unavailable: use the replayed leaf, never a trailing usage marker.
		const replayedLeafId = resolveSessionLeafId(entries);
		leaf = replayedLeafId === null ? undefined : byId.get(replayedLeafId);
	}
	if (!leaf) {
		return {
			messages: [],
			thinkingLevel: "off",
			serviceTier: undefined,
			models: {},
			injectedTtsrRules: [],
			mode: "none",
		};
	}

	// Walk from leaf to root, collecting path. Corrupt/pre-fix files can contain
	// parent cycles; stop at the first repeat so session load is bounded.
	const path: SessionEntry[] = [];
	const seenPathIds = new Set<string>();
	let current: SessionEntry | undefined = leaf;
	while (current && !seenPathIds.has(current.id)) {
		seenPathIds.add(current.id);
		path.push(current);
		current = current.parentId ? byId.get(current.parentId) : undefined;
	}
	path.reverse();
	return buildBranchContext(options?.transcript ? path : projectShakeBranch(path), options);
}

/** Build messages from an ordered branch: original entries for a transcript, projected entries for model context. */
export function buildBranchContext(
	path: readonly SessionEntry[],
	options?: BuildSessionContextOptions,
): SessionContext {
	// Extract settings and find compaction
	let thinkingLevel: string | undefined = "off";
	let configuredThinkingLevel: string | undefined;
	let serviceTier: ServiceTierByFamily | undefined;
	const models: Record<string, string> = {};
	let compaction: CompactionEntry | null = null;
	const injectedTtsrRulesSet = new Set<string>();
	let mode = "none";
	let modeData: Record<string, unknown> | undefined;
	// Track whether an explicit `model_change` with role="default" has been
	// seen on this path. Once a user (or the agent itself) records an
	// explicit default, later assistant-message inference must NOT overwrite
	// it: temporary fallbacks (retry fallback, context promotion) and
	// server-side model downgrades both produce assistant messages tagged
	// with the wrong model id, which previously clobbered the user's pick on
	// resume (issue #849).
	let hasExplicitDefaultModel = false;
	// A retry-fallback hop is ephemeral: resume and revival restore the
	// pre-fallback model, so the thinking level the hop applied (a chain entry's
	// `:level` suffix) must not outlive it either. Snapshot the level in effect
	// before the first hop; it wins unless a later change (user pick, restore,
	// non-fallback model switch) superseded the hop's own entry. Hop entries are
	// not saved choices: with none other recorded, the configured default applies.
	let preFallbackThinking: { thinkingLevel: string | undefined; configured: string | undefined } | undefined;
	let thinkingFromFallbackHop = false;
	let hasSavedThinkingEntry = false;
	let previous: SessionEntry | undefined;

	for (const entry of path) {
		if (entry.type === "thinking_level_change") {
			thinkingLevel = entry.thinkingLevel ?? "off";
			configuredThinkingLevel = entry.configured ?? entry.thinkingLevel ?? undefined;
			thinkingFromFallbackHop = previous?.type === "model_change" && previous.resolvedModelIsFallback === true;
			if (!thinkingFromFallbackHop) hasSavedThinkingEntry = true;
		} else if (entry.type === "model_change") {
			if (entry.resolvedModelIsFallback !== true) {
				preFallbackThinking = undefined;
			} else if (!preFallbackThinking && hasSavedThinkingEntry) {
				preFallbackThinking = { thinkingLevel, configured: configuredThinkingLevel };
			}
			// New format: { model: "provider/id", role?: string }
			if (entry.model) {
				const role = entry.role ?? "default";
				models[role] = entry.model;
				if (role === "default") {
					hasExplicitDefaultModel = true;
				}
			}
		} else if (entry.type === "service_tier_change") {
			serviceTier = coerceServiceTierByFamily(entry.serviceTier);
		} else if (entry.type === "message" && entry.message.role === "assistant") {
			// Legacy fallback: infer default model from assistant messages only
			// when no explicit `model_change` (role=default) entry has been
			// recorded yet. Newer sessions always record an explicit default
			// model_change at the start of the conversation, so this branch is
			// only used to keep pre-model_change sessions working.
			// Claude Code's synthetic API errors retain their placeholder model in history, not as a selection.
			if (!hasExplicitDefaultModel && entry.message.model !== "<synthetic>") {
				models.default = `${entry.message.provider}/${entry.message.model}`;
			}
		} else if (entry.type === "compaction") {
			compaction = entry;
		} else if (entry.type === "ttsr_injection") {
			// Collect injected TTSR rule names
			for (const ruleName of entry.injectedRules) {
				injectedTtsrRulesSet.add(ruleName);
			}
		} else if (entry.type === "mode_change") {
			// A recorded plan pause already restored the normal tools and model.
			mode = entry.mode === "plan_paused" ? "none" : entry.mode;
			modeData = entry.data;
		}
		previous = entry;
	}
	if (preFallbackThinking && thinkingFromFallbackHop) {
		thinkingLevel = preFallbackThinking.thinkingLevel;
		configuredThinkingLevel = preFallbackThinking.configured;
	} else if (!hasSavedThinkingEntry) {
		thinkingLevel = "off";
		configuredThinkingLevel = undefined;
	}

	if (options?.model && !options.transcript) {
		compaction = getReadableCompactionEntry(path, options.model);
	}
	const injectedTtsrRules = Array.from(injectedTtsrRulesSet);

	// Index on the path of the latest `/clear` boundary, or -1 when none. The
	// collapsed live transcript and the model-context rebuild start emission
	// after it (see the emission branch below); the full-history export path
	// ignores it.
	const resetBoundaryIdx = path.reduce((latest, entry, i) => (entry.type === "reset_boundary" ? i : latest), -1);

	// Build messages and collect corresponding entries
	// When there's a compaction, we need to:
	// 1. Emit summary first (entry = compaction)
	// 2. Emit kept messages (from firstKeptEntryId up to compaction)
	// 3. Emit messages after compaction
	const messages: AgentMessage[] = [];
	const cacheMissExplainedAt: boolean[] = [];
	let hiddenTranscriptMessages = 0;
	let terminalPinCount: number | undefined;
	let replaySources: { original: Map<number, AgentMessage>; hidden: AgentMessage[] } | undefined;
	let usageBefore: Map<number, ReplayUsage> | undefined;
	let pendingReset = false;
	let currentMode = "none";
	let lastAssistantModel: string | undefined;

	const handleEntryResetTracking = (entry: SessionEntry) => {
		if (entry.type === "compaction") {
			pendingReset = true;
		} else if (entry.type === "model_change") {
			pendingReset = true;
		} else if (entry.type === "mode_change") {
			const isPlanTransition = (entry.mode === "plan") !== (currentMode === "plan");
			if (isPlanTransition) {
				pendingReset = true;
			}
			currentMode = entry.mode;
		}
	};

	const trackMessageCacheState = (msg: AgentMessage): boolean => {
		if (msg.role !== "assistant") return false;
		const currentModel = `${msg.provider}/${msg.model}`;
		const modelChanged = lastAssistantModel !== undefined && lastAssistantModel !== currentModel;
		lastAssistantModel = currentModel;
		const cacheMissExplained = pendingReset || modelChanged;
		pendingReset = false;
		return cacheMissExplained;
	};

	const pushMessage = (msg: AgentMessage) => {
		messages.push(msg);
		if (!options?.transcript) return;
		cacheMissExplainedAt.push(trackMessageCacheState(msg));
	};

	// A rewind persists its report twice: as the branch_summary closing the
	// exploration branch (shown in the transcript) and as the rewind-report
	// message that follows it (the model-facing framing). Model context keeps
	// only the latter so each report reaches the provider once.
	const rewindSummaryIds = new Set<string>();
	if (!options?.transcript) {
		for (let i = 1; i < path.length; i++) {
			const entry = path[i];
			const previous = path[i - 1];
			if (
				entry.type === "custom_message" &&
				entry.customType === REWIND_REPORT_MESSAGE_TYPE &&
				previous.type === "branch_summary"
			) {
				rewindSummaryIds.add(previous.id);
			}
		}
	}

	// The notebook is injected where its own journal entry sits among the emitted messages,
	// not at index 0: a later notebook write then leaves every earlier message byte-identical,
	// so the provider's cached prefix survives a resume.
	const notes = options?.transcript ? undefined : getContextNotes(path);
	let notesAt: number | undefined;

	const appendMessage = (entry: SessionEntry) => {
		if (notes && entry.id === notes.entryId) notesAt = messages.length;
		handleEntryResetTracking(entry);
		if (entry.type === "message") {
			if (
				!options?.transcript &&
				entry.message.role === "assistant" &&
				(entry.message.retryRecovery || isEmptyErrorTurn(entry.message))
			) {
				return;
			}
			pushMessage(entry.message);
		} else if (entry.type === "custom_message") {
			if (
				!options?.transcript &&
				(entry.customType === PREWALK_PLAN_MESSAGE_TYPE ||
					entry.customType === VIBE_MODE_CONTEXT_MESSAGE_TYPE ||
					entry.customType === PLAN_MODE_CONTEXT_MESSAGE_TYPE)
			) {
				return;
			}
			if (entry.customType === IDLE_COMPACTION_MARKER_MESSAGE_TYPE && isIdleCompactionMarkerInfo(entry.details)) {
				// The compaction commit can append a hidden eval snapshot before the old marker.
				const index = messages.length - (isEvalStateContext(messages.at(-1)) ? 2 : 1);
				const summary = messages[index];
				if (summary?.role === "compactionSummary") {
					const idle = pairedIdleCompaction(summary, entry.details);
					if (idle) {
						messages[index] = { ...summary, idle };
						return;
					}
				}
			}
			const message = customMessageEntryMessage(entry);
			if (message) pushMessage(message);
		} else if (options?.transcript && entry.type === "custom") {
			if (
				entry.customType === SHAKE_DELTA_TYPE &&
				isRecord(entry.data) &&
				isIdleCompactionMarkerInfo(entry.data.marker)
			) {
				pushMessage(createCompactionMarker(entry.data.marker, entry.timestamp));
			} else if (options.includeLiveTranscript && entry.customType === LIVE_TRANSCRIPT_ENTRY_TYPE) {
				const message = liveTranscriptEntryMessage(entry.data, entry.timestamp);
				if (message) pushMessage(message);
			}
		} else if (entry.type === "branch_summary" && entry.summary && !rewindSummaryIds.has(entry.id)) {
			pushMessage(createBranchSummaryMessage(entry.summary, entry.fromId, entry.timestamp));
		}
	};

	if (options?.transcript && !options.collapseCompactedHistory) {
		// Emit pinned rows and then the visible suffix in journal order. Full exports
		// omit the live limit and retain all history, including entries before /clear.
		const bounded = readColdTransiently(() => transcriptWindow(path, options, resetBoundaryIdx));
		const start = bounded?.start ?? 0;
		if (bounded && options.collectReplaySources && !options.diagnosticTranscript) {
			replaySources = { original: new Map(), hidden: [] };
		}
		// Replay the same clock, reset and billing rules as the renderer, even across
		// hidden steps. A snapshot replaces the tally, so a pinned call counts once.
		const tally = start > resetBoundaryIdx + 1 ? new TurnUsageTally() : undefined;
		let previous: Usage | undefined;
		let gap = false;
		const checkpoint = () => {
			if (!gap || !tally) return;
			(usageBefore ??= new Map()).set(messages.length, { turn: tally.snapshot(), previous });
			gap = false;
		};
		// Hidden entries still determine whether the next assistant row reports a cache reset.
		for (let i = 0; i < start; i++) {
			const entry = path[i];
			const pin = bounded?.pinned.get(i);
			if (pin) checkpoint();
			// A queued prompt before /clear is hidden too, but cannot contribute to this turn.
			const active = i > resetBoundaryIdx ? tally : undefined;
			if ((active || replaySources) && isTranscriptEntry(entry)) {
				const message = transcriptEntryMessage(entry);
				if (message && !pin) {
					replaySources?.hidden.push(message);
					if (active && (message.role === "user" || message.role === "assistant")) hiddenTranscriptMessages++;
				}
				if (active && message?.role === "assistant") {
					if (pin && pin !== entry) replaySources?.original.set(messages.length, message);
					active.add(message);
					const { usage } = message;
					if (usage && usage.cacheRead + usage.cacheWrite + usage.input > 0) previous = usage;
					if (!pin) gap = true;
				} else if (message && active?.observe(message) && !pin) gap = true;
			}
			if (pin) {
				appendMessage(pin);
				continue;
			}
			handleEntryResetTracking(entry);
			if (entry.type === "message") trackMessageCacheState(entry.message);
		}
		checkpoint();
		if (bounded?.terminal && messages.length) terminalPinCount = messages.length;
		for (let index = start; index < path.length; index++) {
			const entry = path[index];
			handleEntryResetTracking(entry);
			if (entry.type === "compaction") {
				if (replacedSnapcompact(path, index, !!bounded)) continue;
				const active = entry.id === compaction?.id;
				const snapcompactArchive = active ? snapcompact.getPreservedArchive(entry.preserveData) : undefined;
				pushMessage(
					createCompactionSummaryMessage(
						active ? entry.summary : SUPERSEDED_COMPACTION_SUMMARY,
						entry.tokensBefore,
						entry.timestamp,
						{
							shortSummary: active ? entry.shortSummary : SUPERSEDED_COMPACTION_SHORT_SUMMARY,
							blocks: snapcompactHistoryBlocksForContext(snapcompactArchive, options),
							warning: entry.warning,
							method: entry.method,
							tokensAfter: entry.tokensAfter,
							idle: entry.idle,
						},
					),
				);
			} else {
				appendMessage(entry);
			}
		}
	} else if (
		resetBoundaryIdx >= 0 &&
		resetBoundaryIdx > (compaction ? path.findIndex(e => e.type === "compaction" && e.id === compaction.id) : -1)
	) {
		// A `/clear` boundary durably starts emission after it — for BOTH the
		// collapsed live transcript AND the model context (non-transcript) rebuild
		// that feeds agent.replaceMessages (resume, /shake, reload, image drop).
		// Without honoring it here, those model-context rebuilds walk the full
		// persisted branch and put the pre-reset turns back into the LLM context
		// even though `/clear` reported it empty. The full-history export path
		// (`transcript && !collapseCompactedHistory`) is handled by the first
		// branch above and left untouched, so on-disk history stays recoverable.
		// When a compaction and a reset boundary interact, the later one on the
		// path wins: a boundary after the latest compaction elides that compaction
		// (and its kept tail) too, so only genuinely post-reset entries emit; a
		// boundary before the latest compaction is superseded by it (the
		// `else if (compaction)` branch below handles that case via this guard).
		for (let i = resetBoundaryIdx + 1; i < path.length; i++) {
			appendMessage(path[i]);
		}
	} else if (compaction) {
		const remotePayload = getOpenAiRemoteCompactionPayload(compaction);
		const remoteReplacementHistory = remotePayload?.items;
		// Anthropic server compaction persists a plain-text summary plus its
		// native replay; the kept tail still comes from entries below.
		const anthropicPayload = getAnthropicCompactionPayload(compaction.preserveData);
		const providerPayload = remotePayload ?? anthropicPayload;

		// Find compaction index in path
		const compactionIdx = path.findIndex(e => e.type === "compaction" && e.id === compaction.id);

		// A natively replayed summary must not invalidate the retained tail's
		// bound thinking: the commit timestamp as historyRewriteAt would be newer
		// than the tail and strip its signatures on the next request. Predate the
		// marker before the first retained entry instead (other lanes use the
		// commit timestamp). The summary itself keeps the commit timestamp, which
		// still retires the tail's pre-compaction usage reports.
		const firstKeptIdx = path.findIndex(
			(entry, index) => index < compactionIdx && entry.id === compaction.firstKeptEntryId,
		);
		const snapshotIdx = compaction.providerReplayThroughEntryId
			? path.findIndex(entry => entry.id === compaction.providerReplayThroughEntryId)
			: -1;
		// Remote replacement items take the place of raw kept turns for the
		// provider, but never for the display transcript.
		const replaced = remoteReplacementHistory !== undefined && !options?.transcript;
		const retainedStart =
			!replaced && firstKeptIdx >= 0
				? firstKeptIdx
				: (replaced || (anthropicPayload && compaction.firstKeptEntryId === "")) &&
					  snapshotIdx >= 0 &&
					  snapshotIdx < compactionIdx
					? snapshotIdx + 1
					: compactionIdx;
		let historyRewriteAt: number | undefined;
		if (anthropicPayload !== undefined) {
			const firstRetained = path[retainedStart < compactionIdx ? retainedStart : compactionIdx + 1];
			// The message's own time, not the entry's: an assistant message is
			// stamped when its stream starts and saved after it ends, so a marker
			// derived from the entry would postdate that turn and strip its thinking.
			// Summaries without `exactTail` keep the entry time: thinking created
			// after them was signed against requests that stripped that turn's.
			if (firstRetained?.type === "message" && anthropicPayload.exactTail) {
				historyRewriteAt = firstRetained.message.timestamp - 1;
			} else if (firstRetained) {
				const retainedAt = new Date(firstRetained.timestamp).getTime();
				if (Number.isFinite(retainedAt)) historyRewriteAt = retainedAt - 1;
			}
		}

		// Re-attach any archived snapcompact frames so the model can keep
		// reading the archived history after every context rebuild.
		const snapcompactArchive = snapcompact.getPreservedArchive(compaction.preserveData);
		const snapcompactBlocks = snapcompactHistoryBlocksForContext(snapcompactArchive, options);
		const savedBudget = savedRetainedPromptBudget(compaction.preserveData);
		const configuredBudget = options?.retainedMessageTokenBudget ?? V2_RETAINED_MESSAGE_TOKEN_BUDGET;
		const retainedPrompts =
			snapcompactArchive && snapcompactBlocks
				? retainedUserTextBlock(
						path,
						resetBoundaryIdx + 1,
						firstKeptIdx >= 0 ? firstKeptIdx : compactionIdx,
						savedBudget === undefined ? configuredBudget : Math.min(savedBudget, configuredBudget),
					)
				: undefined;
		const compactionSummaryMsg = createCompactionSummaryMessage(
			compaction.summary,
			compaction.tokensBefore,
			compaction.timestamp,
			{
				shortSummary: compaction.shortSummary,
				providerPayload,
				blocks: snapcompactBlocks,
				retainedPrompts: retainedPrompts && [retainedPrompts],
				warning: compaction.warning,
				method: compaction.method,
				tokensAfter: compaction.tokensAfter,
				idle: compaction.idle,
				historyRewriteAt,
			},
		);
		// A live-ended notice paired with a kept prompt belongs to the tail,
		// not to the summarized prefix. Rebuild the converter state at the cut
		// so that the kept answer (including signed thinking) replays unchanged.
		if (!options?.transcript) {
			for (let i = retainedStart - 1; i > resetBoundaryIdx; --i) {
				const entry = path[i];
				const message =
					entry.type === "message"
						? entry.message
						: entry.type === "custom_message"
							? customMessageEntryMessage(entry)
							: undefined;
				const change = message && liveVoiceScopeChange(message);
				if (change !== undefined) {
					if (change) compactionSummaryMsg.liveVoiceOpen = true;
					break;
				}
			}
		}
		// Agent context (non-transcript): summary first so the LLM sees the
		// compacted context before recent messages.
		if (!options?.transcript) {
			pushMessage(compactionSummaryMsg);
		}

		// A notebook does not summarize the discarded prefix of the current
		// request. Retain the initiating request and the newest interjections
		// that fit the retained-message budget by themselves, in journal order. A replacement
		// payload already carries that prefix; replaying it would send it twice.
		// An interjection that does not fit drops every older one with it, so a
		// cancellation is never omitted while an earlier permission remains.
		if (
			!options?.transcript &&
			!replaced &&
			isRecord(compaction.details) &&
			compaction.details.kind === "experimental-context-rollover"
		) {
			const interjections: SessionEntry[] = [];
			let request: SessionEntry | undefined;
			for (let i = compactionIdx - 1; i > resetBoundaryIdx; i--) {
				const entry = path[i];
				if (!isRolloverRequestEntry(entry)) continue;
				if (!isRolloverInterjection(entry)) {
					if (i < retainedStart) request = entry;
					break;
				}
				if (i < retainedStart) interjections.push(entry);
			}
			interjections.reverse();
			const budget = options?.retainedMessageTokenBudget ?? V2_RETAINED_MESSAGE_TOKEN_BUDGET;
			for (const entry of fitRolloverReplay(request, interjections, budget)) appendMessage(entry);
		}

		// The remote replacement payload (OpenAI remote compaction) carries the
		// kept turns for the LLM context only; it is not rendered as visible
		// messages. The collapsed display transcript must still emit the kept
		// SessionEntry rows so a remotely-compacted session keeps its recent
		// turns visible instead of showing only the summary and post-compaction.
		if (!remoteReplacementHistory || options?.transcript) {
			// Emit kept messages (before compaction, starting from firstKeptEntryId).
			if (retainedStart < compactionIdx) {
				let displayStartIdx = retainedStart;
				if (options?.transcript) {
					// `findCutPoint` may leave the collapsed display's kept region
					// mid-turn. Trim only to a new turn initiated by the user:
					// agent-authored custom messages (such as advisor notes) can
					// follow the final answer of that same turn. Keep the original
					// suffix when there is no later boundary, because the summary
					// does not include that kept content.
					for (let i = retainedStart; i < compactionIdx; i++) {
						const entry = path[i];
						if (isTurnStartEntry(entry) && (entry.type !== "custom_message" || isUserRequestEntry(entry))) {
							displayStartIdx = i;
							break;
						}
					}
				}
				for (let i = retainedStart; i < compactionIdx; i++) {
					const entry = path[i];
					if (i < displayStartIdx) {
						// Hidden assistants still consume pending resets and update the
						// previous-model state exactly as they do in the visible walk.
						handleEntryResetTracking(entry);
						if (entry.type === "message") trackMessageCacheState(entry.message);
						continue;
					}
					appendMessage(entry);
				}
			}
		} else {
			for (let i = retainedStart; i < compactionIdx; i++) appendMessage(path[i]);
		}

		// Display transcript: emit the summary at the chronological compaction
		// point (after kept messages, before post-compaction) so it stays in
		// the live region where Ctrl+O can expand it. Reset tracking fires
		// here so the first post-compaction assistant turn — not a kept
		// pre-compaction one — is marked as a cache miss.
		if (options?.transcript) handleEntryResetTracking(compaction);
		if (options?.transcript) {
			pushMessage(compactionSummaryMsg);
		}

		// Emit messages after compaction
		for (let i = compactionIdx + 1; i < path.length; i++) {
			const entry = path[i];
			appendMessage(entry);
		}
	} else {
		// No compaction - emit all messages, handle branch summaries and custom messages
		for (const entry of path) {
			appendMessage(entry);
		}
	}

	if (notes) {
		const renderedNotes = renderContextNotes(path);
		if (renderedNotes.length > 0) {
			const sourceEntry = path.find(entry => entry.id === notes.entryId);
			if (sourceEntry) {
				// A native Anthropic compaction block must open the request, and the
				// provider folds it into a directly following retained assistant turn
				// (whose signed thinking is bound to that prefix). Nothing may precede
				// the block or split that fold, so the notes follow the summary and any
				// retained assistant turn with its tool results.
				const head = messages[0];
				let insertAt = 0;
				// The summary opens every rebuild of its window, so a notebook with no entry in the
				// kept messages starts right after it.
				if (head?.role === "compactionSummary") {
					insertAt = 1;
					if (head.providerPayload?.type === "anthropicCompaction" && messages[insertAt]?.role === "assistant") {
						insertAt++;
					}
				}
				if (notesAt !== undefined && notesAt > insertAt) insertAt = notesAt;
				// Never split an assistant turn from its tool results.
				while (messages[insertAt]?.role === "toolResult") insertAt++;
				messages.splice(
					insertAt,
					0,
					createCustomMessage(CONTEXT_NOTES_ENTRY_TYPE, renderedNotes, false, undefined, sourceEntry.timestamp),
				);
			}
		}
	}

	// Strip dangling tool_use blocks — a tool_use with no matching tool_result on the
	// resolved leaf→root path — from ANY assistant turn, not just the trailing one.
	// This happens whenever the leaf (or a branch point) lands such that an assistant
	// turn's tool results are off the selected path: its result children live on a
	// sibling branch, or it is the leaf itself (results are children below it). Left
	// in place, `transformMessages` fabricates one synthetic "aborted"/"No result
	// provided" result per dangling call, which render as phantom failed calls and
	// re-inject the failed batch into the model's
	// context — the rewind/restore loop.
	//
	// Stripping is necessary but not sufficient: a *modified* assistant turn that still
	// carries signed `thinking`/`redacted_thinking` is rejected by Anthropic — "thinking
	// blocks in the latest assistant message cannot be modified", and signed thinking
	// replayed out of its original turn shape can also fail signature validation (this
	// bites the handoff/branch-summary request). So when we rewrite a turn we also
	// neutralize its protected reasoning: drop `redactedThinking` (encrypted, no
	// plaintext to keep) and clear `thinking` signatures so the provider encoder
	// downgrades them to plain text (verified accepted by the live API), preserving the
	// visible reasoning while removing the immutability/invalid-signature hazard. Drop a
	// turn left with no content. (Live turns only qualify mid-turn: a transcript rebuild
	// while the tool still executes sees the persisted assistant turn without its result.
	// Those callers pass `inFlightToolCallIds` so the in-flight call stays visible as
	// a pending block instead of vanishing from the chat, while older abandoned calls
	// are still stripped.)
	const pairedToolResultIds = new Set<string>(options?.inFlightToolCallIds);
	for (const message of messages) {
		if (message.role === "toolResult") pairedToolResultIds.add(message.toolCallId);
	}
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role !== "assistant") continue;
		let strippedToolCalls = 0;
		for (const block of message.content) {
			if (block.type === "toolCall" && !pairedToolResultIds.has(block.id)) strippedToolCalls++;
		}
		if (strippedToolCalls === 0) continue;
		const normalized = message.content
			.filter(
				block =>
					!(block.type === "toolCall" && !pairedToolResultIds.has(block.id)) && block.type !== "redactedThinking",
			)
			.map(block =>
				block.type === "thinking" && block.thinkingSignature ? { ...block, thinkingSignature: undefined } : block,
			);
		if (normalized.length === 0 && !options?.transcript) {
			messages.splice(i, 1);
		} else {
			const rewritten = { ...message, content: normalized };
			if (options?.transcript) {
				if (replaySources && !replaySources.original.has(i)) replaySources.original.set(i, message);
				// Display transcript: keep the turn (even content-less) and mark
				// how many calls were dropped so the TUI renders a placeholder
				// row instead of silently erasing the turn's activity.
				(rewritten as AgentMessage & StrippedToolCallsMarker).strippedToolCalls = strippedToolCalls;
			}
			messages[i] = rewritten;
		}
	}

	// Error/abort assistant turns are transcript events, not safe assistant
	// turns to replay into the next provider request. Drop them even when a
	// later user message follows through non-context entries (`session_exit`,
	// labels, etc.); otherwise a resumed session replays a dead partial turn
	// and can spend minutes reprocessing old context before the new prompt.
	// Keep the interrupted-thinking continuity pair: convertToLlm strips the
	// unsafe trailing thinking from that assistant and sends the hidden
	// continuity note instead.
	if (!options?.transcript) {
		for (let i = messages.length - 1; i >= 0; i--) {
			const message = messages[i];
			if (message?.role !== "assistant") continue;
			if (message.stopReason !== "aborted" && message.stopReason !== "error") continue;
			const next = messages[i + 1];
			if (next?.role === "custom" && next.customType === INTERRUPTED_THINKING_MESSAGE_TYPE) continue;
			// A failed turn that emitted tool calls persists paired synthetic
			// tool_result placeholders after it. Dropping only the assistant would
			// strand those results with no preceding tool_use — a shape providers
			// reject — so remove the paired results alongside the turn.
			const droppedToolCallIds = new Set<string>();
			for (const block of message.content) {
				if (block.type === "toolCall") droppedToolCallIds.add(block.id);
			}
			messages.splice(i, 1);
			if (droppedToolCallIds.size > 0) {
				for (let j = messages.length - 1; j >= i; j--) {
					const candidate = messages[j];
					if (candidate?.role === "toolResult" && droppedToolCallIds.has(candidate.toolCallId)) {
						messages.splice(j, 1);
					}
				}
			}
		}
	}

	return {
		messages:
			options?.transcript && options.diagnosticTranscript ? messages.map(diagnosticTranscriptMessage) : messages,
		cacheMissExplainedAt: options?.transcript ? cacheMissExplainedAt : undefined,
		...(hiddenTranscriptMessages && { hiddenTranscriptMessages }),
		...(terminalPinCount && { terminalPinCount }),
		...(replaySources && { replaySources }),
		...(usageBefore && { usageBefore }),
		nextCacheMissExplained: options?.transcript ? pendingReset : undefined,
		thinkingLevel,
		configuredThinkingLevel,
		hasSavedThinkingEntry,
		serviceTier,
		models,
		injectedTtsrRules,
		mode,
		modeData,
	};
}
