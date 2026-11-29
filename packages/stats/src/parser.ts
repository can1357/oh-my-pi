import type * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	type AssistantMessage,
	coerceServiceTierByFamily,
	getPremiumServiceTierRequests,
	type MessageAttribution,
	parseServiceTier,
	resolveModelServiceTier,
	type ServiceTierByFamily,
	type ToolCall,
	type ToolResultMessage,
	type Usage,
} from "@oh-my-pi/pi-ai";
import { classifyModel } from "@oh-my-pi/pi-catalog/compat/taxonomy";
import { getSessionsDir, isEnoent, isRecord, readLines } from "@oh-my-pi/pi-utils";
import type {
	AgentType,
	MessageErrorUpdate,
	MessageStatsInput,
	SessionEntry,
	SessionMessageEntry,
	SessionModelUsageEntry,
	SessionServiceTierChangeEntry,
	SessionTypedEntry,
	SnapcompactCompactionStats,
	ToolApprovalStats,
	ToolCallStats,
	ToolResultLink,
	UserMessageLink,
	UserMessageStats,
} from "./types";
import {
	emptySpotlightRows,
	emptySpotlightState,
	SpotlightCollector,
	type SpotlightParseRows,
	type SpotlightParserState,
} from "./spotlight-ingest";
import { computeUserMessageMetrics, judgeProse } from "./user-metrics";

/** Basename of an advisor agent's transcript inside a session artifacts dir. */
const ADVISOR_TRANSCRIPT_BASENAME = "__advisor.jsonl";

/** Characters a persisted tool name may consist of without sanitization. */
const TOOL_NAME_PATTERN = /^[\w.:-]+$/;

/**
 * Classify which agent produced a transcript from its path within the sessions
 * directory. Layout: `<sessionsDir>/<project>/<file>.jsonl` is the `main`
 * agent; subagent and advisor transcripts live nested one level deeper inside
 * the session's artifacts dir (`<project>/<session>/<id>.jsonl`,
 * `<project>/<session>/__advisor.jsonl`). Any advisor transcript
 * (`__advisor.jsonl` or `__advisor.<slug>.jsonl`) — at any depth, including a
 * subagent's own advisor — counts as `advisor`; every other nested transcript
 * is a task `subagent`.
 */
export function classifyAgentType(sessionPath: string): AgentType {
	const base = path.basename(sessionPath);
	if (base === ADVISOR_TRANSCRIPT_BASENAME || (base.startsWith("__advisor.") && base.endsWith(".jsonl"))) {
		return "advisor";
	}
	const rel = path.relative(getSessionsDir(), sessionPath);
	// `<project>/<file>.jsonl` -> 2 segments. Deeper nesting is a subagent.
	return rel.split(path.sep).length <= 2 ? "main" : "subagent";
}

/**
 * Extract folder name from session filename.
 * Session files are named like: --work--pi--/timestamp_uuid.jsonl
 * The folder part uses -- as path separator.
 */
export function extractFolderFromPath(sessionPath: string): string {
	const sessionsDir = getSessionsDir();
	const rel = path.relative(sessionsDir, sessionPath);
	const projectDir = rel.split(path.sep)[0];
	// Convert --work--pi-- to /work/pi
	return projectDir.replace(/^--/, "/").replace(/--/g, "/");
}

/**
 * Check if an entry is an assistant message.
 */
function isAssistantMessage(entry: SessionEntry): entry is SessionMessageEntry {
	if (entry.type !== "message") return false;
	const msgEntry = entry as SessionMessageEntry;
	// Legacy sessions (pre-id tracking) recorded message entries without an `id`.
	// They're not linkable and would violate the messages.entry_id NOT NULL
	// constraint, so skip them at the parser boundary.
	if (typeof msgEntry.id !== "string" || msgEntry.id.length === 0) return false;
	return msgEntry.message?.role === "assistant";
}

function isModelUsage(entry: SessionEntry): entry is SessionModelUsageEntry {
	if (entry.type !== "model_usage") return false;
	const usageEntry = entry as SessionModelUsageEntry;
	return typeof usageEntry.id === "string" && usageEntry.id.length > 0;
}

/**
 * Check if an entry is a user message (non-toolResult).
 */
function isUserMessage(entry: SessionEntry): entry is SessionMessageEntry {
	if (entry.type !== "message") return false;
	const msgEntry = entry as SessionMessageEntry;
	if (typeof msgEntry.id !== "string" || msgEntry.id.length === 0) return false;
	return msgEntry.message?.role === "user";
}

/**
 * Check if an entry is a service-tier change.
 */
function isServiceTierChange(entry: SessionEntry): entry is SessionServiceTierChangeEntry {
	return entry.type === "service_tier_change";
}

/**
 * Check if an entry is a tool-result message.
 */
function isToolResultMessage(entry: SessionEntry): entry is SessionMessageEntry {
	if (entry.type !== "message") return false;
	return (entry as SessionMessageEntry).message?.role === "toolResult";
}

/**
 * Build the row for a snapcompact compaction entry. Entries of other methods,
 * legacy entries without `tokensAfter`, and malformed ones yield null.
 */
function extractSnapcompactCompaction(
	sessionFile: string,
	folder: string,
	entry: SessionEntry,
): SnapcompactCompactionStats | null {
	if (entry.type !== "compaction") return null;
	const { id, timestamp, method, tokensBefore, tokensAfter } = entry as SessionTypedEntry;
	if (method !== "snapcompact" || typeof id !== "string" || id.length === 0) return null;
	if (!isFiniteCount(tokensBefore) || !isFiniteCount(tokensAfter)) return null;
	const ts = typeof timestamp === "string" ? Date.parse(timestamp) : Number.NaN;
	if (!Number.isFinite(ts)) return null;
	return { sessionFile, entryId: id, folder, timestamp: ts, tokensBefore, tokensAfter };
}

function parseApprovalTimestamp(value: unknown, fallbackEntryTimestamp?: string): number | undefined {
	if (typeof value === "string") {
		const parsed = Date.parse(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	if (typeof fallbackEntryTimestamp === "string") {
		const parsed = Date.parse(fallbackEntryTimestamp);
		if (Number.isFinite(parsed)) return parsed;
	}
	return undefined;
}

/**
 * Extract a partial or complete tool approval record from `tool_approval_requested`
 * or `tool_approval_resolved` custom journal entries.
 */
function extractToolApproval(sessionFile: string, folder: string, entry: SessionEntry): ToolApprovalStats | null {
	if (entry.type !== "custom") return null;
	if (!("customType" in entry) || typeof entry.customType !== "string") return null;
	if (entry.customType !== "tool_approval_requested" && entry.customType !== "tool_approval_resolved") {
		return null;
	}
	if (!("data" in entry) || !entry.data || typeof entry.data !== "object" || Array.isArray(entry.data)) {
		return null;
	}
	const data = entry.data as Record<string, unknown>;
	const entryTimestamp = "timestamp" in entry && typeof entry.timestamp === "string" ? entry.timestamp : undefined;
	const toolCallId = typeof data.toolCallId === "string" ? data.toolCallId.trim() : "";
	const rawToolName = typeof data.toolName === "string" ? data.toolName : "";
	const toolName = sanitizeToolName(rawToolName);
	if (!toolCallId || !toolName) return null;

	if (entry.customType === "tool_approval_requested") {
		const parentToolCallId =
			typeof data.parentToolCallId === "string" && data.parentToolCallId.length > 0
				? data.parentToolCallId
				: undefined;
		const approvalMode =
			typeof data.approvalMode === "string" && data.approvalMode.length > 0 ? data.approvalMode : undefined;
		const requestReason = typeof data.reason === "string" && data.reason.length > 0 ? data.reason : undefined;
		return {
			sessionFile,
			toolCallId,
			parentToolCallId,
			folder,
			toolName,
			approvalMode,
			requestedAt: parseApprovalTimestamp(data.requestedAt, entryTimestamp),
			requestReason,
		};
	}

	if (typeof data.approved !== "boolean") return null;
	const resolveReason = typeof data.reason === "string" && data.reason.length > 0 ? data.reason : undefined;
	return {
		sessionFile,
		toolCallId,
		folder,
		toolName,
		approved: data.approved,
		resolvedAt: parseApprovalTimestamp(data.resolvedAt, entryTimestamp),
		resolveReason,
	};
}

/**
 * Extract plain text from a user message content payload.
 */
function extractUserText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (block && typeof block === "object" && (block as { type?: unknown }).type === "text") {
			const text = (block as { text?: unknown }).text;
			if (typeof text === "string") parts.push(text);
		}
	}
	return parts.join("");
}

/**
 * Build user-message stats from an entry. Returns null for empty, synthetic, or agent-attributed content.
 */
function extractUserStats(sessionFile: string, folder: string, entry: SessionMessageEntry): UserMessageStats | null {
	const msg = entry.message as {
		role: "user";
		content?: unknown;
		synthetic?: boolean;
		attribution?: MessageAttribution;
	};
	if (msg.role !== "user" || msg.synthetic || msg.attribution === "agent") return null;
	const text = extractUserText(msg.content);
	if (!text.trim()) return null;
	const metrics = computeUserMessageMetrics(text);
	const prose = judgeProse(text);
	const ts = Date.parse(entry.timestamp);
	return {
		sessionFile,
		entryId: entry.id,
		folder,
		timestamp: Number.isFinite(ts) ? ts : 0,
		model: null,
		provider: null,
		chars: metrics.chars,
		words: metrics.words,
		yelling: metrics.yelling,
		profanity: metrics.profanity,
		anguish: metrics.anguish,
		negation: metrics.negation,
		repetition: metrics.repetition,
		blame: metrics.blame,
		prose,
		proseHash: prose ? Bun.hash(prose).toString(16) : "",
	};
}

/**
 * Session JSONL is written by older versions and foreign producers, so a token
 * counter is whatever was persisted, not what `Usage` declares. A non-numeric
 * bucket (`input: "10"`) must never be parsed and must never be summed: `+`
 * would concatenate it into the derived total and SQLite would coerce the
 * resulting string to a different, far larger number. A non-finite one
 * (`input: 1e999` is legal JSON) must not reach a NOT NULL column either.
 * Malformed input counts as absent.
 */
function isFiniteCount(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function finiteTokenCount(value: unknown): number {
	return isFiniteCount(value) ? value : 0;
}

/**
 * Token-bucket view for total derivation. Persisted session payloads are
 * outside-controlled (old versions, foreign producers), so every counter is
 * `unknown` and validated at read time.
 */
export interface UsageBucketView {
	totalTokens?: unknown;
	input?: unknown;
	output?: unknown;
	cacheRead?: unknown;
	cacheWrite?: unknown;
	orchestration?: { input?: unknown; output?: unknown; cacheRead?: unknown } | null;
}

/**
 * Total tokens for one usage payload, per the documented contract: the
 * conversation buckets plus provider-reported orchestration tokens. A present
 * finite provider total stays authoritative; a missing or malformed one
 * (absent, string, NaN) is derived from the buckets, which would otherwise
 * persist a zero total next to real token counts. Shared by ingest and the
 * trace builder so stored and displayed totals cannot disagree.
 */
export function resolveUsageTotal(usage: UsageBucketView | null | undefined): number {
	if (typeof usage?.totalTokens === "number" && Number.isFinite(usage.totalTokens)) return usage.totalTokens;
	if (!usage || typeof usage !== "object") return 0;
	const orchestration =
		usage.orchestration && typeof usage.orchestration === "object" ? usage.orchestration : undefined;
	return (
		finiteTokenCount(usage.input) +
		finiteTokenCount(usage.output) +
		finiteTokenCount(usage.cacheRead) +
		finiteTokenCount(usage.cacheWrite) +
		finiteTokenCount(orchestration?.input) +
		finiteTokenCount(orchestration?.output) +
		finiteTokenCount(orchestration?.cacheRead)
	);
}

/**
 * Extract stats from an assistant message entry.
 *
 * Session JSONL on disk is not guaranteed to match the current
 * `AssistantMessage` shape: crash-truncated turns, sessions written by older
 * versions, and foreign producers all flow through this parser. Every field
 * returned here feeds a NOT NULL column in stats.db, so malformed entries are
 * coerced (missing `stopReason`, token counts, `timestamp`) or skipped
 * (missing `model`/`provider`/`api`/`usage`) instead of crashing the whole
 * sync with a constraint violation.
 */
function extractStats(
	sessionFile: string,
	folder: string,
	entry: SessionMessageEntry,
	currentServiceTier: ServiceTierByFamily | undefined,
	agentType: AgentType,
): MessageStatsInput | null {
	const msg = entry.message as AssistantMessage;
	if (msg?.role !== "assistant") return null;
	if (typeof msg.model !== "string" || typeof msg.provider !== "string" || typeof msg.api !== "string") return null;
	const rawUsage = msg.usage as Partial<Usage> | undefined;
	if (!rawUsage || typeof rawUsage !== "object") return null;

	// Backfill: when the session recorded a premium tier (`priority`/`ultrafast`)
	// as the active service tier at this point but the AI usage payload was
	// captured before premium requests were folded into `premiumRequests`, derive
	// the count here so the "Premium Reqs" stat aggregates premium traffic on
	// re-sync. The tier the provider reported serving the turn (`msg.serviceTier`)
	// is authoritative — it is proof the tier reached the wire, so the
	// discovery-metadata gate is skipped; the session's live setting is only a
	// fallback for turns recorded before that field existed. Trust any non-zero
	// value already in `usage.premiumRequests` (Copilot multipliers or the new AI
	// code path) and only synthesise when the field is missing/zero.
	const recorded = rawUsage.premiumRequests ?? 0;
	const model = {
		provider: msg.provider,
		api: msg.api,
		identity: classifyModel(msg.provider, msg.model, { lenient: true }),
	};
	const servedTier = parseServiceTier(msg.serviceTier);
	const tier = servedTier ?? resolveModelServiceTier(currentServiceTier, model);
	const derived =
		recorded > 0 ? recorded : getPremiumServiceTierRequests(tier, model, { served: servedTier !== undefined });
	const wellFormed =
		isFiniteCount(rawUsage.input) &&
		isFiniteCount(rawUsage.output) &&
		isFiniteCount(rawUsage.cacheRead) &&
		isFiniteCount(rawUsage.cacheWrite) &&
		isFiniteCount(rawUsage.totalTokens);
	const usage: MessageStatsInput["usage"] =
		wellFormed && derived === recorded
			? (rawUsage as Usage)
			: {
					...rawUsage,
					input: finiteTokenCount(rawUsage.input),
					output: finiteTokenCount(rawUsage.output),
					cacheRead: finiteTokenCount(rawUsage.cacheRead),
					cacheWrite: finiteTokenCount(rawUsage.cacheWrite),
					// A present finite provider total stays authoritative; a missing
					// or malformed one (absent, string, NaN) is derived from the buckets.
					totalTokens: resolveUsageTotal(rawUsage),
					// An omitted `cost` must stay omitted: `resolveStoredCost` reads
					// absence as "no recorded price" and estimates the request, while
					// a zero would read as an explicitly free request.
					cost: rawUsage.cost,
					premiumRequests: derived,
				};

	return {
		sessionFile,
		entryId: entry.id,
		folder,
		model: msg.model,
		provider: msg.provider,
		api: msg.api,
		timestamp: coerceEntryTimestamp(msg.timestamp, entry),
		duration: msg.duration ?? null,
		ttft: msg.ttft ?? null,
		// A message persisted without a terminal stop reason never completed
		// normally: classify by whether it carried an error.
		stopReason: msg.stopReason ?? (msg.errorMessage ? "error" : "aborted"),
		errorMessage: msg.errorMessage ?? null,
		usage,
		agentType,
		serviceTier: servedTier ?? null,
	};
}

/**
 * Stored for a `model_usage` entry whose `purpose` is missing or not a string:
 * a non-null purpose is what keeps the row off the conversation turns.
 */
const UNKNOWN_PURPOSE = "unknown";

/**
 * Row for a `model_usage` entry (usage of a model call that is not a
 * conversation turn). It keeps the entry's raw `purpose`, which assistant
 * messages lack, and the request timings newer entries carry.
 */
function extractModelUsageStats(
	sessionFile: string,
	folder: string,
	entry: SessionModelUsageEntry,
	agentType: AgentType,
): MessageStatsInput | null {
	const timestamp = Date.parse(entry.timestamp);
	const stats = extractStats(
		sessionFile,
		folder,
		{
			type: "message",
			id: entry.id,
			parentId: entry.parentId,
			timestamp: entry.timestamp,
			message: {
				role: "assistant",
				content: [],
				api: entry.api,
				provider: entry.provider,
				model: entry.model,
				usage: entry.usage,
				stopReason: entry.stopReason ?? "stop",
				errorMessage: entry.errorMessage,
				timestamp: Number.isFinite(timestamp) ? timestamp : 0,
				duration: isFiniteCount(entry.duration) ? entry.duration : undefined,
				ttft: isFiniteCount(entry.ttft) ? entry.ttft : undefined,
			},
		},
		undefined,
		agentType,
	);
	if (!stats) return null;
	stats.purpose = typeof entry.purpose === "string" && entry.purpose.length > 0 ? entry.purpose : UNKNOWN_PURPOSE;
	return stats;
}

/** Message timestamp, falling back to the entry's ISO timestamp, then 0. */
function coerceEntryTimestamp(timestamp: number | undefined, entry: SessionMessageEntry): number {
	// A stored zero is the "no timestamp" sentinel, not 1970: fall through to
	// the entry envelope so a recoverable ISO time still selects its tariff.
	if (typeof timestamp === "number" && Number.isFinite(timestamp) && timestamp > 0) return timestamp;
	const ts = Date.parse(entry.timestamp);
	return Number.isFinite(ts) ? ts : 0;
}

/**
 * Extract one {@link ToolCallStats} per `toolCall` content block of an
 * assistant message. Returns an empty array for turns without tool calls.
 */
function extractToolCalls(
	sessionFile: string,
	folder: string,
	entry: SessionMessageEntry,
	agentType: AgentType,
): ToolCallStats[] {
	const msg = entry.message as AssistantMessage;
	if (msg?.role !== "assistant" || !Array.isArray(msg.content)) return [];
	// `tool_calls` columns are NOT NULL: skip turns that can't be attributed
	// (malformed persisted entries — see extractStats) and blocks missing ids.
	if (typeof msg.model !== "string" || typeof msg.provider !== "string") return [];

	const blocks = msg.content.filter(
		(block): block is ToolCall =>
			block !== null &&
			typeof block === "object" &&
			block.type === "toolCall" &&
			typeof block.id === "string" &&
			typeof block.name === "string",
	);
	if (blocks.length === 0) return [];

	const calls: ToolCallStats[] = [];
	for (const block of blocks) {
		// Names reduced to nothing by sanitization carry no tool identity:
		// skip them rather than attributing usage to garbage (see
		// sanitizeToolName). callsInTurn still counts the raw block total.
		const toolName = sanitizeToolName(block.name);
		if (toolName === null) continue;
		let argsChars = 0;
		try {
			argsChars = JSON.stringify(block.arguments ?? {}).length;
		} catch {
			// Non-serializable arguments (shouldn't happen in persisted JSONL); size unknown.
		}
		calls.push({
			sessionFile,
			entryId: entry.id,
			toolCallId: block.id,
			folder,
			toolName,
			model: msg.model,
			provider: msg.provider,
			timestamp: coerceEntryTimestamp(msg.timestamp, entry),
			agentType,
			callsInTurn: blocks.length,
			argsChars,
		});
	}
	return calls;
}

/**
 * Tool names as persisted can be polluted by provider-side parse garbage — a
 * gateway may hand the model's whole invocation text back as the function
 * name (e.g. `bash command="ls -la …"` with a stray in-band closer), which
 * then shows up verbatim in every `GROUP BY tool_name` aggregate and the
 * dashboard tool filter. Reduce such names to their leading identifier token;
 * names that yield no identifier at all carry no tool identity and are
 * returned as `null` so the row is skipped.
 */
function sanitizeToolName(name: string): string | null {
	const trimmed = name.trim();
	if (trimmed.length === 0) return null;
	if (TOOL_NAME_PATTERN.test(trimmed)) return trimmed;
	const candidate = trimmed.split(/[^\w.:-]/)[0] ?? "";
	return candidate.length > 0 ? candidate : null;
}

/** A call the agent loop skipped carries a synthetic `executed: false` result: it never ran, so it is no tool error. */
function isToolExecutionError(message: { isError?: unknown; details?: unknown }): boolean {
	if (message.isError !== true) return false;
	const details = message.details as { __synthetic?: unknown; executed?: unknown } | null | undefined;
	return !(details?.__synthetic === true && details.executed === false);
}

/**
 * Build the result linkage for a `toolResult` entry: text characters fed back
 * into context plus the error flag, keyed to the originating call.
 */
function extractToolResultLink(sessionFile: string, entry: SessionMessageEntry): ToolResultLink | null {
	const msg = entry.message as ToolResultMessage;
	if (msg.role !== "toolResult" || typeof msg.toolCallId !== "string" || msg.toolCallId.length === 0) return null;
	let resultChars = 0;
	if (Array.isArray(msg.content)) {
		for (const block of msg.content) {
			if (block && typeof block === "object" && block.type === "text" && typeof block.text === "string") {
				resultChars += block.text.length;
			}
		}
	}
	return {
		sessionFile,
		toolCallId: msg.toolCallId,
		resultChars,
		isError: isToolExecutionError(msg),
	};
}

const LF = 0x0a;
const CR = 0x0d;
const jsonLineDecoder = new TextDecoder();

function parseJsonLine(bytes: Uint8Array, start: number, end: number): SessionEntry | null {
	while (end > start && bytes[end - 1] === CR) end--;
	if (end <= start) return null;
	try {
		return JSON.parse(jsonLineDecoder.decode(bytes.subarray(start, end))) as SessionEntry;
	} catch {
		return null;
	}
}

function visitSessionEntriesLenient(bytes: Uint8Array, visit: (entry: SessionEntry) => void): number {
	let cursor = 0;
	let read = 0;

	while (cursor < bytes.length) {
		const newline = bytes.indexOf(LF, cursor);
		const hasNewline = newline !== -1;
		const lineEnd = hasNewline ? newline : bytes.length;
		const entry = parseJsonLine(bytes, cursor, lineEnd);
		if (entry) {
			visit(entry);
			read = hasNewline ? newline + 1 : lineEnd;
		} else if (hasNewline) {
			read = newline + 1;
		} else {
			break;
		}
		cursor = hasNewline ? newline + 1 : lineEnd;
	}

	return read;
}

/** Parse every well-formed entry in a transcript buffer (malformed lines skipped). */
export function parseAllSessionEntries(bytes: Uint8Array): SessionEntry[] {
	const entries: SessionEntry[] = [];
	visitSessionEntriesLenient(bytes, entry => entries.push(entry));
	return entries;
}

/**
 * Entries that start a new request below a user message rather than lead to its reply: a `/clear` and the custom
 * messages that open a user turn (a directly invoked skill, a collab peer's prompt), as the coding agent's
 * `isUserTurnInitiator` defines them.
 */
function startsNewRequest(entry: SessionEntry): boolean {
	if (entry.type === "reset_boundary") return true;
	if (entry.type !== "custom_message" || !("customType" in entry) || !("attribution" in entry)) return false;
	return entry.attribution === "user" && (entry.customType === "skill-prompt" || entry.customType === "collab-prompt");
}

/** `DISCARDED_ENTRY_BRANCH_MARKER` of coding-agent's session manager: the `details.kind` of a discard marker. */
const DISCARDED_ENTRY_BRANCH = "discarded-entry-branch";

/** What a discard marker records ({@link discardMarker}). */
interface DiscardMarker {
	discardedEntryId: string;
	/** The discarded assistant message's final error. A retry cap sets it after the session wrote the message. */
	errorMessage?: string;
}

/**
 * What `entry` records, if it is the marker coding-agent's `discardEntryDurably()` appends: a `branch_summary` under
 * the discarded entry's parent, whose details name it. The discarded entry stays in the transcript off the active
 * branch.
 */
function discardMarker(entry: SessionEntry): DiscardMarker | undefined {
	if (entry.type !== "branch_summary" || !("details" in entry)) return undefined;
	const { details } = entry;
	if (!isRecord(details) || details.kind !== DISCARDED_ENTRY_BRANCH) return undefined;
	if (typeof details.discardedEntryId !== "string") return undefined;
	return {
		discardedEntryId: details.discardedEntryId,
		errorMessage: typeof details.errorMessage === "string" ? details.errorMessage : undefined,
	};
}

/** The `messages` update for the final error that `entry`, if it is a discard marker, records for its message. */
function messageErrorUpdate(sessionFile: string, entry: SessionEntry): MessageErrorUpdate | undefined {
	const marker = discardMarker(entry);
	if (marker?.errorMessage === undefined) return undefined;
	return { sessionFile, entryId: marker.discardedEntryId, errorMessage: marker.errorMessage };
}

/** The latest reply link: the reply's entry id and the user message it answers. */
export interface ReplyLink {
	reply: string;
	user: string;
}

/** A reply link that one entry made or retracted ({@link ReplyTracker.visit}). */
interface ReplyChange {
	user: string;
	/** True when the entry is the user message's reply; false when it is a discard marker retracting that reply. */
	linked: boolean;
}

/**
 * Links each user message to its reply across tail reads. The agent writes non-message entries (the system-prompt
 * digest, extension notices, side-model usage, title changes) between a user message and its reply, so the reply is
 * the first assistant message descending from the user message through such entries. Another message or a new
 * request on the way ends that branch only; a sibling branch can still carry the reply.
 *
 * A discard marker that names the latest reply retracts its link: the user message awaits a reply again, and the
 * retry below the marker supplies it. Only the latest link can be retracted, because both callers of
 * `discardEntryDurably()` discard the turn that just ended, before a later turn is written.
 */
class ReplyTracker {
	/** User messages still awaiting a reply and the non-message entries beneath them, each to its user message. */
	readonly #waiting: Map<string, string>;
	#latest: ReplyLink | undefined;

	constructor(state?: Pick<SessionParserState, "pendingReplies" | "replyLink">) {
		this.#waiting = new Map(state?.pendingReplies ? Object.entries(state.pendingReplies) : undefined);
		this.#latest = state?.replyLink;
	}

	get pendingReplies(): Record<string, string> {
		return Object.fromEntries(this.#waiting);
	}

	get replyLink(): ReplyLink | undefined {
		return this.#latest;
	}

	/**
	 * The link `entry` makes, if it is an assistant message descending from a waiting user message through non-message
	 * entries, or the link it retracts, if it is a discard marker naming the latest reply.
	 */
	visit(entry: SessionEntry): ReplyChange | undefined {
		if (isUserMessage(entry)) {
			this.#waiting.set(entry.id, entry.id);
			return undefined;
		}
		const latest = this.#latest;
		if (latest && discardMarker(entry)?.discardedEntryId === latest.reply) {
			this.#latest = undefined;
			this.#waiting.set(latest.user, latest.user);
			// The marker sits under the discarded reply's parent, and the retry descends from it.
			if ("id" in entry && typeof entry.id === "string") this.#waiting.set(entry.id, latest.user);
			return { user: latest.user, linked: false };
		}
		const parentId = "parentId" in entry ? entry.parentId : undefined;
		const user = typeof parentId === "string" ? this.#waiting.get(parentId) : undefined;
		if (!user) return undefined;
		if (isAssistantMessage(entry)) {
			for (const [waitingId, waitingUser] of this.#waiting) {
				if (waitingUser === user) this.#waiting.delete(waitingId);
			}
			this.#latest = { reply: entry.id, user };
			return { user, linked: true };
		}
		if (entry.type !== "message" && !startsNewRequest(entry) && "id" in entry && typeof entry.id === "string") {
			this.#waiting.set(entry.id, user);
		}
		return undefined;
	}
}

/** The `user_messages` update for `change`: the link `entry` makes, or a null model and provider retracting one. */
function userLinkUpdate(sessionFile: string, entry: SessionEntry, change: ReplyChange): UserMessageLink | undefined {
	if (!change.linked) return { sessionFile, entryId: change.user, model: null, provider: null };
	if (!isAssistantMessage(entry)) return undefined;
	const message = entry.message;
	if (message.role !== "assistant" || !message.model || !message.provider) return undefined;
	return { sessionFile, entryId: change.user, model: message.model, provider: message.provider };
}

/**
 * Rebuild the cursor state of `bytes` (a transcript prefix): the last service tier, the awaited replies and the
 * Spotlight state. `onEntry` receives each entry outside an inherited prefix, with the reply link it makes or retracts.
 */
function scanPrefixState(
	bytes: Uint8Array,
	spotlight: SpotlightCollector,
	replies: ReplyTracker,
	inherited: InheritedPrefix,
	onEntry: (entry: SessionEntry, change: ReplyChange | undefined) => void,
): ServiceTierByFamily | undefined {
	let currentServiceTier: ServiceTierByFamily | undefined;
	visitSessionEntriesLenient(bytes, entry => {
		const change = replies.visit(entry);
		const inheritedEntry = inherited.visit(entry);
		if (!inheritedEntry) onEntry(entry, change);
		if (isServiceTierChange(entry)) currentServiceTier = coerceServiceTierByFamily(entry.serviceTier);
		else spotlight.visit(entry, inheritedEntry);
	});
	return currentServiceTier;
}

/** `TAN_FORK_BOUNDARY_CUSTOM_TYPE` of coding-agent's session entries: a `/tan` clone's end-of-copy marker. */
const TAN_FORK_BOUNDARY = "tan-fork-boundary";
const TAN_FORK_BOUNDARY_BYTES = new TextEncoder().encode(TAN_FORK_BOUNDARY);
const INHERITED_THROUGH_BYTES = new TextEncoder().encode("inheritedThroughEntryId");

/**
 * The last entry of a reset fork's inherited prefix: the header's `SessionHeader.inheritedThroughEntryId`,
 * else, for a `/tan` clone written before that marker, the entry before its last `tan-fork-boundary` (the
 * clone appends the boundary right after the entries it copied). The last boundary counts whatever session
 * id it carries: a file derived from such a clone (an ordinary fork or copy) keeps the clone's boundary and
 * id under a new header, and everything before it is still an ancestor's copied prefix.
 *
 * Undefined for any other transcript, and for a header marker naming an entry the file does not hold: the
 * prefix then fails open, as coding-agent's `inheritedMarkerWithin` does, instead of suppressing every row
 * of the session. Session files are written atomically, so a full read holds the marked entry if it exists.
 */
function inheritedPrefixEnd(bytes: Uint8Array): string | undefined {
	const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (text.indexOf(INHERITED_THROUGH_BYTES) < 0 && text.indexOf(TAN_FORK_BOUNDARY_BYTES) < 0) return undefined;
	let marker: string | undefined;
	let markerFound = false;
	let previous: string | undefined;
	let legacy: string | undefined;
	visitSessionEntriesLenient(bytes, entry => {
		if (entry.type === "session") {
			const through = "inheritedThroughEntryId" in entry ? entry.inheritedThroughEntryId : undefined;
			if (typeof through === "string") marker = through;
			return;
		}
		if (entry.type === "custom" && "customType" in entry && entry.customType === TAN_FORK_BOUNDARY) {
			legacy = previous;
			return;
		}
		if ("id" in entry && typeof entry.id === "string") {
			previous = entry.id;
			if (entry.id === marker) markerFound = true;
		}
	});
	if (marker === undefined) return legacy;
	return markerFound ? marker : undefined;
}

/** A transcript's header identity, and whether it is a reset fork ({@link readResetFork}). */
export interface ResetForkHeader {
	id?: string;
	parentSession?: string;
	resetFork: boolean;
}

/**
 * Read `sessionPath`'s header identity and whether the file can hold a reset fork's inherited prefix
 * ({@link inheritedPrefixEnd}): a header marker, or a legacy `/tan` boundary in a file whose header names a
 * parent. Only a file whose header names a parent, and has no marker, reads past its header line. Null for a
 * file without a header or one that cannot be read: the upgrade scan skips what it cannot re-parse anyway.
 */
export async function readResetFork(sessionPath: string): Promise<ResetForkHeader | null> {
	try {
		let header: SessionEntry | null = null;
		for await (const line of readLines(Bun.file(sessionPath).stream())) {
			header = parseJsonLine(line, 0, line.length);
			// `SessionManager` writes a fixed-width title slot ahead of the header line.
			if (header?.type !== "title") break;
		}
		if (header?.type !== "session") return null;
		const id = "id" in header && typeof header.id === "string" ? header.id : undefined;
		const parentSession =
			"parentSession" in header && typeof header.parentSession === "string" ? header.parentSession : undefined;
		let resetFork = "inheritedThroughEntryId" in header && typeof header.inheritedThroughEntryId === "string";
		if (!resetFork && parentSession !== undefined) {
			const bytes = await Bun.file(sessionPath).bytes();
			resetFork =
				Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).indexOf(TAN_FORK_BOUNDARY_BYTES) >= 0;
		}
		return { id, parentSession, resetFork };
	} catch {
		return null;
	}
}

/**
 * Tracks a reset fork's inherited prefix ({@link inheritedPrefixEnd}): the model calls the fork copied
 * from its parent. They are the parent's calls, so they become no request rows here. Fork copies keep
 * their entry ids, so the parent's own rows win regardless of which file syncs first. A tail read never
 * has one: the fork writes its whole prefix when it creates the file, so the full read before it passed
 * the prefix's end.
 */
class InheritedPrefix {
	#through: string | undefined;

	/** `through`: the {@link inheritedPrefixEnd} of the transcript, read from its first byte. */
	constructor(through?: string) {
		this.#through = through;
	}

	/** Whether `entry` lies at or before the end of the inherited prefix. */
	visit(entry: SessionEntry): boolean {
		if (this.#through === undefined || entry.type === "session") return false;
		if ("id" in entry && entry.id === this.#through) this.#through = undefined;
		return true;
	}
}

/**
 * The reply-link rules of this parser, which each cursor it writes records ({@link SessionParserState.replyVersion}).
 * Version 2 retracts the link of the reply a discard marker names. A cursor without it comes from a reader that kept
 * that link and left the retry unlinked, possibly past the marker; its next parse replays the link changes before its
 * offset once, even when the file is unchanged. `version` stays 1: a running older stats process drops a cursor of
 * another `version` and re-imports its whole transcript.
 */
export const REPLY_VERSION = 2;

export interface SessionParserState {
	version: 1;
	offset: number;
	ino: number;
	birthtimeMs: number;
	size: number;
	mtimeMs: number;
	checkpoint: string;
	serviceTier: ServiceTierByFamily | null;
	/** This cursor was unreadable during reconciliation; retry from byte zero even if the file is unchanged. */
	replayPending?: true;
	/** Absent in cursors persisted before the Spotlight tables; such a tail parse starts from an empty state. */
	spotlight?: SpotlightParserState;
	/** Absent in cursors persisted before replies were tracked; such a cursor is rebuilt from the transcript prefix. */
	pendingReplies?: Record<string, string>;
	/** The latest reply link, which a later discard marker can retract; absent when there is none to retract. */
	replyLink?: ReplyLink;
	/** {@link REPLY_VERSION} of the parser that wrote this cursor; absent in cursors written before reply versions. */
	replyVersion?: number;
}

export interface ParseSessionResult {
	stats: MessageStatsInput[];
	userStats: UserMessageStats[];
	userLinks: UserMessageLink[];
	/** Final errors of discarded messages; each applies after the message rows of the same batch. */
	messageErrors: MessageErrorUpdate[];
	toolCalls: ToolCallStats[];
	toolResults: ToolResultLink[];
	toolApprovals: ToolApprovalStats[];
	snapcompactCompactions: SnapcompactCompactionStats[];
	spotlight: SpotlightParseRows;
	newOffset: number;
	parserState?: SessionParserState;
	reset?: boolean;
}

const CHECKPOINT_BYTES = 256;

async function readCheckpoint(handle: fs.FileHandle, end: number): Promise<Uint8Array> {
	// Positional reads keep the descriptor at zero for Bun.file(fd)'s subsequent tail read.
	const start = Math.max(0, end - CHECKPOINT_BYTES);
	const bytes = new Uint8Array(end - start);
	let read = 0;
	while (read < bytes.length) {
		const result = await handle.read(bytes, read, bytes.length - read, start + read);
		if (result.bytesRead === 0) break;
		read += result.bytesRead;
	}
	return bytes.subarray(0, read);
}

/**
 * Whether `info` is still the file a cursor was taken from. The device number is deliberately not part of
 * this: ZFS and others renumber it across mounts and reboots while the transcript stays intact; `ino` +
 * `birthtimeMs` (plus size/mtime at call sites) identify the file.
 */
export function matchesSessionFile(state: SessionParserState, info: nodeFs.Stats): boolean {
	return state.ino === info.ino && state.birthtimeMs === info.birthtimeMs;
}

/** Offset-only callers reconstruct service-tier state once; persisted cursors read only the appended tail. */
export async function parseSessionFile(
	sessionPath: string,
	fromOffset = 0,
	state?: SessionParserState,
	replay = false,
): Promise<ParseSessionResult> {
	let bytes: Uint8Array;
	let start = fromOffset;
	let reset = false;
	let currentServiceTier: ServiceTierByFamily | undefined;
	let info: nodeFs.Stats;
	let checkpoint: string;
	let read: number;
	const folder = extractFolderFromPath(sessionPath);
	const agentType = classifyAgentType(sessionPath);
	const stats: MessageStatsInput[] = [];
	const userStats: UserMessageStats[] = [];
	const userLinks: UserMessageLink[] = [];
	const messageErrors: MessageErrorUpdate[] = [];
	const toolCalls: ToolCallStats[] = [];
	const toolResults: ToolResultLink[] = [];
	const approvalsById = new Map<string, ToolApprovalStats>();
	const snapcompactCompactions: SnapcompactCompactionStats[] = [];
	// First call per id: the row `INSERT OR IGNORE` keeps, so it can be written with its result.
	const callsById = new Map<string, ToolCallStats>();
	let spotlight = new SpotlightCollector(sessionPath, folder, emptySpotlightState());
	let replies = new ReplyTracker();
	let inherited = new InheritedPrefix();

	// Reduce each entry immediately so full replays do not retain tool-output/message bodies.
	const visit = (entry: SessionEntry): void => {
		const reply = replies.visit(entry);
		// The parent's copied calls bill to the parent, whichever transcript syncs first.
		const inheritedCall = inherited.visit(entry);
		spotlight.visit(entry, inheritedCall);
		// Persist links even when the user entry was ingested in an earlier tail read. They apply in order: a discarded
		// reply keeps its request row, but its retraction clears the stored link, and the retry's link, which comes later
		// in this list, fills the row again.
		if (reply && !inheritedCall) {
			const link = userLinkUpdate(sessionPath, entry, reply);
			if (link) userLinks.push(link);
		}
		// The discarded message's row can come from an earlier tail read or from this one: the update applies after both.
		const error = inheritedCall ? undefined : messageErrorUpdate(sessionPath, entry);
		if (error) {
			messageErrors.push(error);
			return;
		}
		if (isServiceTierChange(entry)) {
			currentServiceTier = coerceServiceTierByFamily(entry.serviceTier);
			return;
		}
		const compaction = extractSnapcompactCompaction(sessionPath, folder, entry);
		if (compaction) {
			snapcompactCompactions.push(compaction);
			return;
		}
		const approval = extractToolApproval(sessionPath, folder, entry);
		if (approval) {
			// Approvals of copied calls are the parent's, like the calls they gate.
			if (inheritedCall) return;
			const existing = approvalsById.get(approval.toolCallId);
			if (existing) {
				if (approval.parentToolCallId !== undefined) existing.parentToolCallId = approval.parentToolCallId;
				if (approval.approvalMode !== undefined) existing.approvalMode = approval.approvalMode;
				if (approval.requestedAt !== undefined) existing.requestedAt = approval.requestedAt;
				if (approval.requestReason !== undefined) existing.requestReason = approval.requestReason;
				if (approval.approved !== undefined) existing.approved = approval.approved;
				if (approval.resolvedAt !== undefined) existing.resolvedAt = approval.resolvedAt;
				if (approval.resolveReason !== undefined) existing.resolveReason = approval.resolveReason;
			} else {
				approvalsById.set(approval.toolCallId, approval);
			}
			return;
		}
		if (isUserMessage(entry)) {
			// A copied prompt is the parent's: owning its row would leave the parent's reply link nothing to fill.
			if (inheritedCall) return;
			const userMsg = extractUserStats(sessionPath, folder, entry);
			if (userMsg) userStats.push(userMsg);
			return;
		}
		if (isToolResultMessage(entry)) {
			const link = extractToolResultLink(sessionPath, entry);
			if (!link) return;
			toolResults.push(link);
			const call = callsById.get(link.toolCallId);
			if (call && call.resultChars === undefined) {
				call.resultChars = link.resultChars;
				call.isError = link.isError;
			}
			return;
		}
		if (isModelUsage(entry)) {
			const modelUsageStats = inheritedCall ? null : extractModelUsageStats(sessionPath, folder, entry, agentType);
			if (modelUsageStats) stats.push(modelUsageStats);
			return;
		}
		if (isAssistantMessage(entry)) {
			const msgStats = inheritedCall
				? null
				: extractStats(sessionPath, folder, entry, currentServiceTier, agentType);
			if (msgStats) stats.push(msgStats);
			// The copied calls are the parent's too, joined to its request rows by entry id.
			if (inheritedCall) return;
			for (const call of extractToolCalls(sessionPath, folder, entry, agentType)) {
				toolCalls.push(call);
				if (!callsById.has(call.toolCallId)) callsById.set(call.toolCallId, call);
			}
		}
	};

	try {
		const handle = await fs.open(sessionPath, "r");
		try {
			info = await handle.stat();
			const file = Bun.file(handle.fd);
			let resume = state?.version === 1 && state.offset === fromOffset;
			if (resume && state) {
				reset =
					!matchesSessionFile(state, info) ||
					info.size < state.size ||
					(info.size === state.size && info.mtimeMs !== state.mtimeMs);
				if (!reset) {
					const previous = await readCheckpoint(handle, fromOffset);
					reset = Bun.hash(previous).toString(16) !== state.checkpoint;
				}
				// A cursor of an earlier reader rebuilds its reply state from the prefix instead.
				resume = !reset && state.replyVersion === REPLY_VERSION && state.pendingReplies !== undefined;
			}
			if (fromOffset > info.size) reset = true;
			if (replay) resume = false;
			start = reset || replay ? 0 : Math.max(0, fromOffset);
			const readStart = resume ? start : 0;
			bytes = await file.slice(readStart, info.size).bytes();
			if (resume) {
				currentServiceTier = state?.serviceTier ?? undefined;
				spotlight = new SpotlightCollector(sessionPath, folder, state?.spotlight ?? emptySpotlightState());
				replies = new ReplyTracker(state);
			} else {
				const prefix = new SpotlightCollector(sessionPath, folder, emptySpotlightState(), false);
				inherited = new InheritedPrefix(inheritedPrefixEnd(bytes));
				// The prefix's rows are stored. A reader before REPLY_VERSION 2 stored its links too, but kept a discarded
				// reply's: the prompt still credits that reply, and the guarded update refuses the retry's link. Its links
				// match these up to the first retraction, so replay the link changes from there on, and none of the rows.
				// That reader also ignored the final errors that discard markers record; writing one again changes nothing.
				let retracted = false;
				const replayPrefix = (entry: SessionEntry, change: ReplyChange | undefined): void => {
					const error = messageErrorUpdate(sessionPath, entry);
					if (error) messageErrors.push(error);
					if (!change) return;
					retracted ||= !change.linked;
					const link = retracted ? userLinkUpdate(sessionPath, entry, change) : undefined;
					if (link) userLinks.push(link);
				};
				currentServiceTier = scanPrefixState(bytes.subarray(0, start), prefix, replies, inherited, replayPrefix);
				spotlight = new SpotlightCollector(sessionPath, folder, prefix.state);
			}
			read = visitSessionEntriesLenient(bytes.subarray(start - readStart), visit);
			const newOffset = start + read;
			const checkpointStart = Math.max(0, newOffset - CHECKPOINT_BYTES);
			const previous =
				checkpointStart >= readStart
					? bytes.subarray(checkpointStart - readStart, newOffset - readStart)
					: await readCheckpoint(handle, newOffset);
			checkpoint = Bun.hash(previous).toString(16);
		} finally {
			await handle.close();
		}
	} catch (err) {
		if (isEnoent(err))
			return {
				stats: [],
				userStats: [],
				userLinks: [],
				messageErrors: [],
				toolCalls: [],
				toolResults: [],
				toolApprovals: [],
				snapcompactCompactions: [],
				spotlight: emptySpotlightRows(),
				newOffset: fromOffset,
			};
		throw err;
	}

	await spotlight.finish();
	const newOffset = start + read;
	return {
		stats,
		userStats,
		userLinks,
		messageErrors,
		toolCalls,
		toolResults,
		toolApprovals: [...approvalsById.values()],
		snapcompactCompactions,
		spotlight: spotlight.rows,
		newOffset,
		reset,
		parserState: {
			version: 1,
			offset: newOffset,
			ino: info.ino,
			birthtimeMs: info.birthtimeMs,
			size: info.size,
			mtimeMs: info.mtimeMs,
			checkpoint,
			serviceTier: currentServiceTier ?? null,
			spotlight: spotlight.state,
			pendingReplies: replies.pendingReplies,
			replyLink: replies.replyLink,
			replyVersion: REPLY_VERSION,
		},
	};
}

/**
 * List all session directories (folders).
 */
export async function listSessionFolders(): Promise<string[]> {
	try {
		const sessionsDir = getSessionsDir();
		const entries = await fs.readdir(sessionsDir, { withFileTypes: true });
		return entries.filter(e => e.isDirectory()).map(e => path.join(sessionsDir, e.name));
	} catch {
		return [];
	}
}

/**
 * Name prefix of the scratch directories `omp gc --compress` creates beside
 * the files it copies on APFS. Their `.jsonl` files are transient copies of
 * transcripts, never transcripts of their own; a killed run can leave one
 * behind until the next `omp gc --compress --apply` removes it.
 */
export const COMPRESS_SCRATCH_PREFIX = ".omp-gc-compress-";

/** Whether `relativePath` (from any ancestor directory) lies inside a compress scratch directory. */
export function isCompressScratchPath(relativePath: string): boolean {
	return relativePath.split(/[\\/]/).some(part => part.startsWith(COMPRESS_SCRATCH_PREFIX));
}

/**
 * List all session files in a folder, excluding copies inside
 * `omp gc --compress` scratch directories.
 */
export async function listSessionFiles(folderPath: string): Promise<string[]> {
	try {
		const entries = await fs.readdir(folderPath, { recursive: true, withFileTypes: true });
		return entries
			.filter(
				e =>
					e.isFile() &&
					e.name.endsWith(".jsonl") &&
					!isCompressScratchPath(path.relative(folderPath, e.parentPath)),
			)
			.map(e => path.join(e.parentPath, e.name));
	} catch {
		return [];
	}
}

/**
 * List all session files across all folders.
 */
export async function listAllSessionFiles(): Promise<string[]> {
	const folders = await listSessionFolders();
	return (await Promise.all(folders.map(listSessionFiles))).flat();
}

/**
 * Find a specific entry in a session file.
 */
export async function getSessionEntry(sessionPath: string, entryId: string): Promise<SessionEntry | null> {
	try {
		for await (const line of readLines(Bun.file(sessionPath).stream())) {
			const entry = parseJsonLine(line, 0, line.length);
			if (entry && "id" in entry && entry.id === entryId) {
				return entry;
			}
		}
	} catch (err) {
		if (isEnoent(err)) return null;
		throw err;
	}
	return null;
}
