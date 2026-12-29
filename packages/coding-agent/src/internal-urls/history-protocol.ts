/**
 * Protocol handler for history:// URLs.
 *
 * Exposes agent transcripts as concise markdown, every turn on the branch
 * included however often the context was compacted. Live refs render from the
 * session's in-memory entries; parked refs (session disposed, sessionFile
 * retained) load read-only from the JSONL session file — no writer, no lock.
 *
 * Agents that are no longer in the `AgentRegistry` — one-shot helpers
 * unregistered after `finalizeSubagentLifecycle` (`keepAlive: false`, e.g. the
 * `eval` `agent()` bridge), agents released via the Agent Hub / vibe kill, or
 * any agent after a session resume — remain reachable: `resolve`, `complete`,
 * and the index all fall back to scanning artifacts dirs for `<id>.jsonl`,
 * mirroring how `agent://` reads `.md` outputs straight off disk.
 *
 * URL forms:
 * - history:// - Index of all registry + on-disk agents (id, status, kind, last activity)
 * - history://<agentId> - Transcript of that agent (`session/transcript-view.ts`):
 *   complete by default; `?detail=`, `?budget=`, `?turns=` compact or narrow it
 * - history://current/full - Full, caller-bound current branch history (experimental);
 *   bare history://current reads the same unless an agent is named `current`. With
 *   `?detail=`, `?budget=` or `?turns=` either reads as a `history://<id>` transcript.
 * - history://current/archive - Text of the tool calls and results the caller's
 *   SnapCompact archive covers: after the latest reset, before the archiving
 *   compaction's first kept entry. Not gated on experimental context management.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import { isRecord } from "@oh-my-pi/pi-utils";
import { PROVIDER_REFUSAL_CUSTOM_TYPE } from "../session/provider-refusal";
import { readerIncludesThinking, textWithoutThinking } from "@oh-my-pi/snapcompact";
import type { AgentRef } from "../registry/agent-registry";
import { type AgentSessionHandle, isAgentViewSession } from "../session/agent-session-handle";
import { AgentRegistry } from "../registry/agent-registry";
import { ensurePersistedRoster } from "../registry/persisted-agents";
import {
	renderTranscriptMessages,
	TRANSCRIPT_KINDS,
	TRANSCRIPT_LEVELS,
	type TranscriptDetail,
	type TranscriptDetails,
	type TranscriptKind,
	type TranscriptViewOptions,
} from "../session/transcript-view";
import {
	bashExecutionToText,
	createBranchSummaryMessage,
	createCompactionSummaryMessage,
	INTERRUPTED_THINKING_MESSAGE_TYPE,
	pythonExecutionToText,
	type BashExecutionMessage,
	type BranchSummaryMessage,
	type CompactionSummaryMessage,
	type CustomMessage,
	type FileMentionMessage,
	type HookMessage,
	type PythonExecutionMessage,
} from "../session/messages";
import { customMessageEntryMessage } from "../session/transcript/transcript-entry";
import { loadSessionTranscriptReadOnly } from "../session/session-loader";
import type { SessionEntry } from "../session/session-entries";
import { readColdTransiently } from "../session/cold-store";
import { escapeHarnessTags } from "../session/harness-tags";
import type { SessionStorage } from "../session/session-storage";
import historyPromptDoc from "../prompts/internal-urls/history.md" with { type: "text" };
import {
	artifactsDirsFromRegistry,
	callerTranscriptStorage,
	isTranscriptRefInScope,
	sessionFilesFromDisk,
	transcriptFiles,
} from "./registry-helpers";
import { type SnapcompactArchiveSpan, snapcompactArchiveItems, snapcompactArchiveSpan } from "./snapcompact-archive";
import type {
	InternalResource,
	InternalUrl,
	ProtocolHandler,
	ResolveContext,
	SchemeSpec,
	UrlCompletion,
} from "./types";

/**
 * On-disk transcript ids for `complete()`, keyed by the scanned dir set.
 * Completion runs per keystroke and the scan is recursive, so a short reuse
 * window replaces a full rescan on every key.
 */
const completionDiskIds = new LRUCache<string, Promise<string[]>>({ max: 8, ttl: 2000 });

function diskIdsForCompletion(): Promise<string[]> {
	const key = artifactsDirsFromRegistry({ diskTranscriptsOnly: true }).join("\0");
	const cached = completionDiskIds.get(key);
	if (cached) return cached;
	const ids = sessionFilesFromDisk().then(files => [...files.keys()]);
	completionDiskIds.set(key, ids);
	ids.catch(() => completionDiskIds.delete(key));
	return ids;
}

/**
 * Detail of a bare `history://<id>`: user and assistant text whole, calls one
 * line each, thinking and results left out.
 */
const COMPLETE_DETAIL: TranscriptDetails = {
	user: "full",
	assistant: "full",
	thinking: "omit",
	call: "normal",
	result: "omit",
};
type HistoryDetail = Partial<Record<TranscriptKind, TranscriptDetail | "auto">>;

/** Compact visible text and calls without introducing hidden record kinds. */
const COMPACT_DETAIL: HistoryDetail = { thinking: "omit", result: "omit" };

/** Smallest `?budget=`, as for `archive.transcript`. */
const MIN_BUDGET = 500;

/** The query options of `history://<id>`, which `history://current` takes too. */
const HISTORY_QUERY_OPTIONS = ["detail", "budget", "turns"];

/**
 * Transcript view options of a `history://<id>` URL. Bare, the view is
 * {@link COMPLETE_DETAIL} without a budget, so `grep` and line selectors see
 * every turn. `?detail=` (`brief`, `user:full,call:brief`, or `brief,user:full`), `?budget=`
 * (characters; kinds left to `auto` compact until it fits), and `?turns=`
 * (`-1`, `3,5`) work as in `archive.transcript`.
 * @throws {Error} when a parameter is malformed.
 */
function historyViewOptions(
	url: InternalUrl,
	title: string,
	reader?: Model | null,
): TranscriptViewOptions & { detail: HistoryDetail } {
	const detail = url.searchParams.get("detail");
	const budget = url.searchParams.get("budget");
	const turns = url.searchParams.get("turns");
	const defaults = budget === null ? COMPLETE_DETAIL : COMPACT_DETAIL;
	const requested = detail === null ? defaults : parseDetail(detail, defaults);
	return {
		budget: budget === null ? Number.POSITIVE_INFINITY : parseBudget(budget),
		detail:
			requested.thinking !== "omit" && reader !== undefined && (!reader || !readerIncludesThinking(reader))
				? { ...requested, thinking: "omit" }
				: requested,
		turns: turns === null ? undefined : parseTurns(turns),
		window: undefined,
		title,
	};
}

/**
 * A global level controls visible records; thinking requires a per-kind request.
 * `kind:level` pairs override the global level, else `defaults`.
 */
function parseDetail(text: string, defaults: HistoryDetail): HistoryDetail {
	let global: HistoryDetail | undefined;
	const pairs: string[] = [];
	for (const part of text.split(",")) {
		if (part.includes(":")) {
			pairs.push(part);
			continue;
		}
		const all = TRANSCRIPT_LEVELS.find(level => level === part);
		if (!all || global) throw detailError(text);
		global =
			all === "auto" ? COMPACT_DETAIL : { user: all, assistant: all, thinking: "omit", call: all, result: all };
	}
	const request = { ...(global ?? defaults) };
	for (const pair of pairs) {
		const [name, value] = pair.split(":");
		const kind = TRANSCRIPT_KINDS.find(candidate => candidate === name);
		const level = TRANSCRIPT_LEVELS.find(candidate => candidate === value);
		if (!kind || !level) throw detailError(text);
		request[kind] = level;
	}
	return request;
}

function detailError(text: string): Error {
	return new Error(
		`history:// detail takes one level (${TRANSCRIPT_LEVELS.join(", ")}), kind:level pairs with kinds ${TRANSCRIPT_KINDS.join(", ")}, or both, like brief,user:full; got "${text}"`,
	);
}

function parseBudget(text: string): number {
	const budget = /^\d+$/.test(text) ? Number(text) : Number.NaN;
	if (!(budget >= MIN_BUDGET)) {
		throw new Error(`history:// budget must be a whole number of characters, at least ${MIN_BUDGET}; got "${text}"`);
	}
	return budget;
}

/** `3` (one turn), `3,5` (inclusive); negatives count back from the last turn. */
function parseTurns(text: string): number | [number, number] {
	const match = /^(-?\d+)(?:,(-?\d+))?$/.exec(text);
	if (!match) throw new Error(`history:// turns takes a turn or a range like 3,5 or -3,-1; got "${text}"`);
	return match[2] === undefined ? Number(match[1]) : [Number(match[1]), Number(match[2])];
}

/** Registry lookup for a `history://<id>` URL, bound to the caller's root. */
interface RefLookup {
	ref?: AgentRef;
	/** Registered, non-advisor refs. */
	visible: AgentRef[];
	root?: string;
	storage?: SessionStorage;
}

/** The ref `agentId` names: exact, then case-insensitive, since agent ids are human-typed (e.g. AuthLoader). */
function findAgentRef(refs: readonly AgentRef[], agentId: string): AgentRef | undefined {
	const lower = agentId.toLowerCase();
	return refs.find(ref => ref.id === agentId) ?? refs.find(ref => ref.id.toLowerCase() === lower);
}

/**
 * `full` for `history://current/full`, `archive` for `history://current/archive`,
 * `bare` for `history://current` (which means the same as `full` unless an agent
 * is named `current`), undefined for any other id; throws for any other
 * `current/<path>`.
 */
function currentRoute(url: InternalUrl): "full" | "archive" | "bare" | undefined {
	const agentId = url.rawHost || url.hostname;
	if (agentId.toLowerCase() !== "current") return undefined;
	if (!url.pathname || url.pathname === "/") return "bare";
	if (url.pathname === "/archive" && !url.search && !url.hash) return "archive";
	if (url.pathname !== "/full" || url.hash) {
		throw new Error(
			"Invalid history://current route; use history://current/full, optionally with ?detail=, ?budget= or ?turns=, or history://current/archive (selectors may follow either)",
		);
	}
	return "full";
}

/** Humanize a last-activity timestamp as `Ns/Nm/Nh/Nd ago`. */
function formatAgo(timestamp: number): string {
	const diffMs = Math.max(0, Date.now() - timestamp);
	const secs = Math.floor(diffMs / 1000);
	if (secs < 60) return `${secs}s ago`;
	const mins = Math.floor(secs / 60);
	if (mins < 60) return `${mins}m ago`;
	const hours = Math.floor(mins / 60);
	if (hours < 24) return `${hours}h ago`;
	return `${Math.floor(hours / 24)}d ago`;
}

/** One row of the history index — either a registered ref or a disk-only transcript. */
interface IndexEntry {
	id: string;
	status: string;
	kind: string;
	parent: string;
	lastActivity: string;
}

/** `text` in a fence longer than any backtick run inside it. */
function codeFence(text: string, language: "json" | "text"): string {
	let longestBacktickRun = 0;
	for (const match of text.matchAll(/`+/g)) {
		longestBacktickRun = Math.max(longestBacktickRun, match[0].length);
	}
	const fence = "`".repeat(Math.max(3, longestBacktickRun + 1));
	return `${fence}${language}\n${text}\n${fence}`;
}

function jsonFence(text: string): string {
	return codeFence(text, "json");
}

function appendTextContent(lines: string[], content: string | readonly { type: string; text?: string }[]): void {
	if (typeof content === "string") {
		lines.push(content);
		return;
	}
	for (const block of content) {
		if (block.type === "text" && typeof block.text === "string") lines.push(block.text);
		else if (block.type === "image") lines.push("[image]");
	}
}

/** A summary as the reader may see it: snapcompact `¶think:` sections go when it excludes reasoning. */
function summaryText(text: string, includeThinking: boolean): string {
	return includeThinking ? text : textWithoutThinking(text);
}

function appendRawMessage(lines: string[], message: AgentMessage, includeThinking: boolean): void {
	switch (message.role) {
		case "user":
		case "developer":
			lines.push(`### ${message.role}`);
			appendTextContent(lines, message.content);
			return;
		case "assistant": {
			const assistantMessage = message as AssistantMessage;
			lines.push("### assistant");
			for (const block of assistantMessage.content) {
				if (block.type === "text") lines.push(block.text);
				else if (block.type === "thinking") {
					if (includeThinking) lines.push("<thinking>", block.thinking, "</thinking>");
				} else if (block.type === "toolCall") {
					lines.push(`#### tool call: ${block.name} (${block.id})`);
					lines.push(jsonFence(JSON.stringify(block.arguments, null, 2) ?? "null"));
				} else if (block.type === "redactedThinking") {
					// Opaque provider-encrypted reasoning: keep a marker for the
					// block's presence, not the undecipherable blob.
					lines.push(`[redacted thinking: ${block.data.length} chars omitted]`);
				} else if (block.type === "anthropicServerTool") {
					// Serialize the complete retained server block. Reconstructing a
					// projected subset silently drops metadata (e.g. `caller`) that
					// recovery may need, and server-side search results can hold the
					// only copy of research from before the rollover.
					lines.push(`#### server tool: ${block.block.type}`);
					lines.push(jsonFence(JSON.stringify(block.block, null, 2) ?? "null"));
				} else if (block.type === "image") {
					// Metadata only: base64 bytes are not recoverable text and would
					// dominate the rendered history.
					lines.push(`[image: ${block.mimeType}, ${block.data.length} base64 chars omitted]`);
				} else if (block.type === "fallback") {
					lines.push(`[provider fallback: ${block.from.model} to ${block.to.model}]`);
				}
			}
			return;
		}
		case "toolResult":
			lines.push(`### tool result: ${message.toolName} (${message.toolCallId})${message.isError ? " [error]" : ""}`);
			appendTextContent(lines, message.content);
			return;
		case "bashExecution": {
			const bashMessage = message as BashExecutionMessage;
			lines.push(
				"### bash execution",
				bashExecutionToText(bashMessage),
				jsonFence(
					JSON.stringify(
						{
							exitCode: bashMessage.exitCode,
							cancelled: bashMessage.cancelled,
							truncated: bashMessage.truncated,
							meta: bashMessage.meta,
							imageCount: bashMessage.images?.length ?? 0,
						},
						null,
						2,
					) ?? "null",
				),
			);
			return;
		}
		case "pythonExecution": {
			const pythonMessage = message as PythonExecutionMessage;
			lines.push(
				"### python execution",
				pythonExecutionToText(pythonMessage),
				jsonFence(
					JSON.stringify(
						{
							exitCode: pythonMessage.exitCode,
							cancelled: pythonMessage.cancelled,
							truncated: pythonMessage.truncated,
							meta: pythonMessage.meta,
						},
						null,
						2,
					) ?? "null",
				),
			);
			return;
		}
		case "custom":
		case "hookMessage": {
			const customMessage = message as CustomMessage | HookMessage;
			lines.push(`### ${customMessage.role} (${customMessage.customType})`);
			if (includeThinking || customMessage.customType !== INTERRUPTED_THINKING_MESSAGE_TYPE)
				appendTextContent(lines, customMessage.content);
			return;
		}
		case "branchSummary": {
			const branchSummary = message as BranchSummaryMessage;
			lines.push(
				`### branch summary (from ${branchSummary.fromId})`,
				summaryText(branchSummary.summary, includeThinking),
			);
			return;
		}
		case "compactionSummary": {
			const compactionSummary = message as CompactionSummaryMessage;
			lines.push(
				`### compaction summary (${compactionSummary.tokensBefore} tokens before)`,
				summaryText(compactionSummary.summary, includeThinking),
			);
			return;
		}
		case "fileMention": {
			const fileMention = message as FileMentionMessage;
			lines.push("### file mention");
			for (const file of fileMention.files) {
				lines.push(`<file path="${file.path}">`);
				if (file.content) lines.push(file.content);
				if (file.image) lines.push("[image]");
				lines.push("</file>");
			}
			return;
		}
		default:
			lines.push(jsonFence(JSON.stringify(message, null, 2) ?? "null"));
			return;
	}
}

function renderRawEntry(lines: string[], entry: SessionEntry, includeThinking: boolean): void {
	lines.push(
		`## Entry ${entry.id} · ${entry.type}`,
		"",
		`Parent: ${entry.parentId ?? "root"}`,
		`Timestamp: ${entry.timestamp}`,
		"",
	);
	if (entry.type === "message") {
		appendRawMessage(lines, entry.message, includeThinking);
		return;
	}
	if (entry.type === "compaction") {
		lines.push(
			"> Context window boundary: compaction",
			"",
			`First kept entry: ${entry.firstKeptEntryId}`,
			`Tokens before: ${entry.tokensBefore}`,
			"",
			summaryText(entry.summary, includeThinking),
		);
		return;
	}
	if (entry.type === "reset_boundary") {
		lines.push("> Context window boundary: reset");
		return;
	}
	if (entry.type === "branch_summary") {
		lines.push(`From entry: ${entry.fromId}`, "", summaryText(entry.summary, includeThinking));
		return;
	}
	if (!includeThinking && entry.type === "custom_message" && entry.customType === INTERRUPTED_THINKING_MESSAGE_TYPE) {
		lines.push("[archived reasoning omitted]");
		return;
	}
	if (!includeThinking && entry.type === "custom" && entry.customType === PROVIDER_REFUSAL_CUSTOM_TYPE) {
		// This diagnostic record stores even the private partial response that never became a message.
		const data = isRecord(entry.data) ? entry.data : {};
		lines.push(
			jsonFence(
				JSON.stringify(
					{
						customType: entry.customType,
						provider: data.provider,
						model: data.model,
						stopType: data.stopType,
						category: data.category,
						requestId: data.requestId,
						usage: data.usage,
					},
					null,
					2,
				),
			),
		);
		return;
	}
	lines.push(jsonFence(JSON.stringify(entry, null, 2) ?? "null"));
}

/**
 * The branch's entries as transcript messages, every one kept: the branch is
 * already the selected path, so no leaf is resolved again, and a call whose
 * result has not landed stays. Summaries keep archived reasoning only when
 * `includeThinking`.
 */
function branchTranscriptMessages(entries: readonly SessionEntry[], includeThinking: boolean): AgentMessage[] {
	const messages: AgentMessage[] = [];
	for (const entry of entries) {
		if (entry.type === "message") {
			messages.push(entry.message);
		} else if (entry.type === "custom_message") {
			const message = customMessageEntryMessage(entry);
			if (message) messages.push(message);
		} else if (entry.type === "compaction") {
			messages.push(
				createCompactionSummaryMessage(
					summaryText(entry.summary, includeThinking),
					entry.tokensBefore,
					entry.timestamp,
				),
			);
		} else if (entry.type === "branch_summary" && entry.summary) {
			messages.push(
				createBranchSummaryMessage(summaryText(entry.summary, includeThinking), entry.fromId, entry.timestamp),
			);
		}
	}
	return messages;
}

interface LiveTranscript {
	content: string;
	note: string;
}

/**
 * Render a live session's whole transcript, compacted turns and running tool
 * calls included, on its home thread. When the handle cannot build a live
 * transcript (a closed unwatched mirror, or a minimal handle without a home
 * RPC), fall back to the persisted session file with file provenance, and
 * back to `session.messages` when the file is not on disk yet.
 */
async function renderLiveTranscript(
	session: AgentSessionHandle,
	sessionFile: string | null | undefined,
	status: AgentRef["status"],
	storage: SessionStorage | undefined,
	options: TranscriptViewOptions,
): Promise<LiveTranscript> {
	if (typeof Reflect.get(session, "renderTranscript") === "function") {
		const content = await session.renderTranscript(options);
		if (content !== null) return { content, note: "Source: live session" };
	} else if (isAgentViewSession(session)) {
		const transcript = session.buildTranscriptSessionContext({ keepInFlightToolCalls: true }).messages;
		if (transcript.length > 0) {
			return { content: renderTranscriptMessages(transcript, options).text, note: "Source: live session" };
		}
	}
	if (sessionFile) {
		const persisted = await loadSessionTranscriptReadOnly(sessionFile, storage);
		if (persisted.length > 0) {
			return {
				content: renderTranscriptMessages(persisted, options).text,
				note: `Source: session file (read-only, ${status})`,
			};
		}
	}
	return { content: renderTranscriptMessages(session.messages, options).text, note: "Source: live session" };
}

/**
 * Render every persisted entry on the caller's live branch without the
 * compaction filters that shape model context. Each block begins with the
 * durable session-entry id, making references unambiguous across compactions
 * and branch rewinds. `includeThinking: false` leaves assistant reasoning out,
 * for a reader whose classifier refuses its own reasoning quoted back as text
 * (`classifier-cot-extraction`, Claude's `reasoning_extraction`).
 */
export function formatCurrentBranchFullHistory(
	entries: readonly SessionEntry[],
	options: { includeThinking: boolean } = { includeThinking: true },
): string {
	const lines = [
		"# Current branch — full history",
		"",
		"Source: caller-bound live session branch. Context-window boundaries are retained below; this view never uses a registry or on-disk fallback.",
		"",
	];
	for (const entry of entries) {
		renderRawEntry(lines, entry, options.includeThinking);
		lines.push("");
	}
	return `${lines.join("\n").trim()}\n`;
}

/**
 * A call's arguments one per line: a one-line value reads `key: value`, a
 * multi-line one keeps its own lines in a fence, so line search finds them.
 */
function appendArchivedArguments(lines: string[], args: ToolCall["arguments"]): void {
	const start = lines.length;
	for (const key in args) {
		const label = escapeHarnessTags(key);
		const value = args[key];
		const text = escapeHarnessTags(
			typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? String(value)),
		);
		if (text.includes("\n")) lines.push(`${label}:`, codeFence(text, typeof value === "string" ? "text" : "json"));
		else lines.push(`${label}: ${text}`);
	}
	if (lines.length === start) lines.push("(no arguments)");
}

function appendArchivedResult(lines: string[], result: ToolResultMessage, entryId: string): void {
	lines.push(
		`## result ${escapeHarnessTags(result.toolCallId)} · ${escapeHarnessTags(result.toolName)} · entry ${entryId}${result.isError ? " · error" : ""}`,
		"",
	);
	// A pruned or collapsed result holds only the harness's replacement note.
	if (result.prunedAt !== undefined || result.collapsedStub) {
		lines.push("[result pruned]");
		return;
	}
	const texts: string[] = [];
	let nonText = 0;
	for (const block of result.content) {
		if (block.type === "text") texts.push(block.text);
		else nonText++;
	}
	if (texts.length > 0) lines.push(codeFence(escapeHarnessTags(texts.join("\n")), "text"));
	if (nonText > 0) lines.push(`[${nonText} non-text block${nonText === 1 ? "" : "s"} omitted]`);
	if (texts.length === 0 && nonText === 0) lines.push("(empty)");
}

/**
 * Text tool calls and results on `[start, end)` of the branch, oldest first:
 * assistant `toolCall` blocks (name, id, arguments) and tool result text. User
 * and assistant prose, reasoning, notices, summaries and non-text blocks stay
 * out, as do turns model context drops (retried attempts) and exchanges whose
 * result was collapsed out of it. Harness tags in recovered text are escaped so
 * it cannot pose as one.
 */
function formatSnapcompactArchive(span: SnapcompactArchiveSpan): string {
	const lines = [
		"# Current branch — SnapCompact archive",
		"",
		`Tool calls and results before the retained tail of compaction ${span.compaction.id}. Historical evidence only.`,
		"",
	];
	let count = 0;
	for (const item of snapcompactArchiveItems(span)) {
		if ("call" in item) {
			const { call, entryId } = item;
			lines.push(`## call ${escapeHarnessTags(call.id)} · ${escapeHarnessTags(call.name)} · entry ${entryId}`, "");
			appendArchivedArguments(lines, call.arguments);
		} else {
			appendArchivedResult(lines, item.result, item.entryId);
		}
		lines.push("");
		count++;
	}
	if (count === 0) lines.push("(no tool calls archived)");
	return `${lines.join("\n").trim()}\n`;
}

/**
 * Handler for history:// URLs.
 *
 * Resolves agent ids against the registry, then falls back to retained `.jsonl`
 * transcripts, serving read-only history for live, parked, and unregistered agents.
 */
export class HistoryProtocolHandler implements ProtocolHandler {
	readonly scheme = "history";
	readonly spec: SchemeSpec = { backing: "virtual", selectors: "lines", immutable: false, linkable: true };

	promptDoc(): string {
		return historyPromptDoc.trim();
	}

	/**
	 * The agent by its registered id, whatever case the URL writes it in; `current` and `current/full` name one branch,
	 * and `current/archive` a part of it, which has a name of its own too.
	 */
	openedNames(url: InternalUrl, context?: ResolveContext): string[] {
		const agentId = url.rawHost || url.hostname;
		const refs = (context?.agentRegistry ?? AgentRegistry.global()).list();
		const ref = findAgentRef(
			refs.filter(candidate => candidate.kind !== "advisor"),
			agentId,
		);
		const current = currentRoute(url);
		const own = context?.agentId;
		if (current === "full" || current === "archive" || (current && !ref)) {
			const names = ["history://current", "history://current/full"];
			if (current === "archive") names.unshift("history://current/archive");
			if (own) names.push(`history://${own}`);
			return names;
		}
		const id = ref?.id ?? agentId;
		return id && id === own ? [`history://${id}`, "history://current"] : [`history://${id}`];
	}

	/** The id of a retained transcript that no registered agent has, whatever case the URL writes it in. */
	async otherNames(url: InternalUrl, context?: ResolveContext): Promise<string[]> {
		const agentId = url.rawHost || url.hostname;
		if (!agentId || currentRoute(url)) return [];
		const { ref, root, storage } = await this.#lookup(agentId, context);
		const id = ref?.id ?? (await this.#findTranscript(agentId, root, storage))?.id;
		return id ? [`history://${id}`] : [];
	}

	/**
	 * The JSONL session file the transcript is rendered from. The index,
	 * `history://current/full` and `history://current/archive` render from
	 * memory, so they locate to null, as do live agents without a session file
	 * and unknown ids.
	 */
	async locate(url: InternalUrl, context?: ResolveContext): Promise<string | null> {
		const current = currentRoute(url);
		if (current === "full" || current === "archive") return null;
		const agentId = url.rawHost || url.hostname;
		if (!agentId) return null;
		const { ref, root, storage } = await this.#lookup(agentId, context);
		if (!ref && current === "bare") return null;
		// A custom storage key is not a physical path a caller can open.
		if (storage) return null;
		if (ref?.sessionFile) return ref.sessionFile;
		if (ref?.session) return null;
		return (await this.#findTranscript(ref?.id ?? agentId, root, undefined))?.file ?? null;
	}

	/**
	 * The registry roster as the caller sees it: the caller root's persisted
	 * roster is refreshed first, and its own backend bounds transcript reads.
	 * Both the bare index and `history://<id>` lookups read this one source.
	 */
	async #roster(context: ResolveContext | undefined): Promise<Omit<RefLookup, "ref">> {
		const storage = callerTranscriptStorage(context);
		const registry = (storage && context?.agentRegistry) || AgentRegistry.global();
		// A caller resolving a possibly-parked id refreshes its own root's
		// persisted roster first: a same-named parked ref restored by another
		// root's scan must not be served (or listed as known) in its place.
		// The refresh is latched per root, so a settled roster never re-scans.
		const root = context?.sessionFile
			? await ensurePersistedRoster(registry, context.sessionFile, storage)
			: undefined;
		// Advisor transcripts are observability-only and never show up in agent-facing history.
		const visible = registry
			.list()
			.filter(ref => ref.kind !== "advisor" && isTranscriptRefInScope(ref, root, storage));
		return { visible, root, storage };
	}

	/**
	 * Find the registry ref for `agentId` (exact, then case-insensitive),
	 * skipping advisor transcripts.
	 */
	async #lookup(agentId: string, context: ResolveContext | undefined): Promise<RefLookup> {
		const { visible, root, storage } = await this.#roster(context);
		return { ref: findAgentRef(visible, agentId), visible, root, storage };
	}

	#resolveCurrentFull(url: InternalUrl, context: ResolveContext | undefined): InternalResource {
		if (!context?.experimentalContextManagement) {
			throw new Error(
				"history://current/full is available only when compaction.experimentalContextManagement is enabled; " +
					"list agent transcripts with history://",
			);
		}
		const branch = context.getSessionBranch?.();
		if (!branch) {
			throw new Error("history://current/full requires a bound live session branch");
		}
		// The caller reads its own branch: reasoning goes back to the model that wrote it.
		const reader = context.session?.getActiveModel?.();
		let content: string;
		let note: string;
		if (HISTORY_QUERY_OPTIONS.some(option => url.searchParams.has(option))) {
			// A view option reads the branch as `history://<id>` does, compacted turns included.
			const options = historyViewOptions(url, "# Current branch", reader);
			const summaryThinking = (options.detail.thinking ?? "omit") !== "omit";
			let view = renderTranscriptMessages(branchTranscriptMessages(branch, summaryThinking), options);
			// A budget can settle `thinking:auto` on omit; archived reasoning in summaries goes with it.
			if (summaryThinking && view.detail.thinking === "omit") {
				view = renderTranscriptMessages(branchTranscriptMessages(branch, false), options);
			}
			content = view.text;
			note = "Source: caller-bound live session branch (transcript view)";
		} else {
			content = formatCurrentBranchFullHistory(branch, {
				includeThinking: reader !== undefined && readerIncludesThinking(reader),
			});
			note = "Source: caller-bound live session branch (full, uncompacted)";
		}
		return {
			url: url.href,
			content,
			contentType: "text/markdown",
			size: Buffer.byteLength(content, "utf-8"),
			notes: [note],
		};
	}

	#resolveCurrentArchive(url: InternalUrl, context: ResolveContext | undefined): InternalResource {
		const span = context?.session && snapcompactArchiveSpan(context.session);
		if (!span) throw new Error("history://current/archive: no SnapCompact archive on the caller's own live session");
		// A search must not bring the entire archived journal back into resident memory.
		const content = readColdTransiently(() => formatSnapcompactArchive(span));
		return {
			url: url.href,
			content,
			contentType: "text/markdown",
			size: Buffer.byteLength(content, "utf-8"),
			notes: ["Source: caller-bound live session branch (SnapCompact archive, tool calls and results)"],
		};
	}

	async resolve(url: InternalUrl, context?: ResolveContext): Promise<InternalResource> {
		const current = currentRoute(url);
		if (current === "full") return this.#resolveCurrentFull(url, context);
		if (current === "archive") return this.#resolveCurrentArchive(url, context);
		const agentId = url.rawHost || url.hostname;
		if (!agentId) {
			const { visible, root, storage } = await this.#roster(context);
			const content = await this.#renderIndex(visible, root, storage);
			return {
				url: url.href,
				content,
				contentType: "text/markdown",
				size: Buffer.byteLength(content, "utf-8"),
			};
		}

		const { ref, visible, root, storage } = await this.#lookup(agentId, context);
		const reader = context?.session ? (context.session.getActiveModel?.() ?? null) : undefined;
		// No agent is named `current`: the caller means its own session's history.
		if (!ref && current === "bare") return this.#resolveCurrentFull(url, context);
		if (!ref) {
			// A registry miss can still have a retained transcript in the caller's tree.
			const retained = await this.#resolveRetained(url, agentId, root, storage, reader);
			if (retained) return { ...retained, url: url.href };

			const known = visible.map(candidate => candidate.id);
			const knownStr = known.length > 0 ? known.join(", ") : "none";
			throw new Error(`Unknown agent: ${agentId}\nKnown agents: ${knownStr}\nList all with history://`);
		}

		if (!ref.session && !ref.sessionFile) {
			// No live session and no retained sessionFile: the transcript may still
			// be present in the caller's artifacts tree.
			const retained = await this.#resolveRetained(url, ref.id, root, storage, reader);
			if (retained) return { ...retained, url: url.href };
			if (ref.status === "running") {
				// Registered before its session or JSONL exists: the worker is alive,
				// its transcript just has not been written yet.
				const content = [
					`# ${ref.id} (${ref.status})`,
					"",
					"No transcript has been written yet.",
					`Started ${formatAgo(ref.createdAt)}.`,
					"",
				].join("\n");
				return {
					url: url.href,
					content,
					contentType: "text/markdown",
					size: Buffer.byteLength(content, "utf-8"),
					notes: ["Source: agent registry (no transcript yet)"],
				};
			}
			throw new Error(`Agent ${ref.id} has no transcript: session is gone and no session file was retained`);
		}

		const options = historyViewOptions(url, `# ${ref.id} (${ref.status})`, reader);
		const notes: string[] = [];
		let content: string;
		if (ref.session) {
			const live = await renderLiveTranscript(ref.session, ref.sessionFile, ref.status, storage, options);
			content = live.content;
			notes.push(live.note);
		} else {
			const messages = await loadSessionTranscriptReadOnly(ref.sessionFile!, storage);
			content = renderTranscriptMessages(messages, options).text;
			notes.push(`Source: session file (read-only, ${ref.status})`);
		}

		return {
			url: url.href,
			content,
			contentType: "text/markdown",
			size: Buffer.byteLength(content, "utf-8"),
			sourcePath: storage ? undefined : (ref.sessionFile ?? undefined),
			notes,
		};
	}

	/**
	 * Load a retained transcript. A caller root has priority for disk-backed lookups
	 * and is the only tree searched for custom backends.
	 */
	async #resolveRetained(
		url: InternalUrl,
		agentId: string,
		root: string | undefined,
		storage: SessionStorage | undefined,
		reader: Model | null | undefined,
	): Promise<InternalResource | undefined> {
		const match = await this.#findTranscript(agentId, root, storage);
		if (!match) return undefined;
		const messages = await loadSessionTranscriptReadOnly(match.file, storage);
		const content = renderTranscriptMessages(
			messages,
			historyViewOptions(url, `# ${match.id} (${storage ? "stored" : "on disk"})`, reader),
		).text;
		return {
			url: "",
			content,
			contentType: "text/markdown",
			size: Buffer.byteLength(content, "utf-8"),
			sourcePath: storage ? undefined : match.file,
			notes: ["Source: session file (read-only, unregistered)"],
		};
	}

	/** Retained `<id>.jsonl` for `agentId`: exact id wins, else the last case-insensitive match. */
	async #findTranscript(
		agentId: string,
		root: string | undefined,
		storage: SessionStorage | undefined,
	): Promise<{ id: string; file: string } | undefined> {
		const files = await transcriptFiles(root, storage);
		const lower = agentId.toLowerCase();
		let match: { id: string; file: string } | undefined;
		for (const [id, file] of files) {
			if (id === agentId || id.toLowerCase() === lower) {
				match = { id, file };
				if (id === agentId) break;
			}
		}
		return match;
	}

	async #renderIndex(
		refs: AgentRef[],
		root: string | undefined,
		storage: SessionStorage | undefined,
	): Promise<string> {
		const entries: IndexEntry[] = refs.map(ref => ({
			id: ref.id,
			status: ref.status,
			kind: ref.kind,
			parent: ref.parentId ?? "—",
			lastActivity: formatAgo(ref.lastActivity),
		}));
		// Merge retained transcripts for agents absent from the registry.
		const registered = new Set(refs.map(ref => ref.id));
		for (const id of (await transcriptFiles(root, storage)).keys()) {
			if (registered.has(id)) continue;
			entries.push({ id, status: storage ? "stored" : "on disk", kind: "—", parent: "—", lastActivity: "—" });
		}

		const lines: string[] = ["# Agents", ""];
		if (entries.length === 0) {
			lines.push("No agents registered.");
			return `${lines.join("\n")}\n`;
		}
		lines.push("| id | status | kind | parent | last activity |", "|---|---|---|---|---|");
		for (const entry of entries) {
			lines.push(`| ${entry.id} | ${entry.status} | ${entry.kind} | ${entry.parent} | ${entry.lastActivity} |`);
		}
		lines.push("", "Read a transcript with `read history://<id>`.");
		return `${lines.join("\n")}\n`;
	}

	async complete(_query?: string, context?: ResolveContext): Promise<UrlCompletion[]> {
		const completions: UrlCompletion[] = [];
		const seen = new Set<string>();
		const { visible, root, storage } = await this.#roster(context);
		for (const ref of visible) {
			seen.add(ref.id);
			completions.push({
				value: ref.id,
				description: `${ref.status} · ${ref.kind}${ref.parentId ? ` · parent ${ref.parentId}` : ""}`,
			});
		}
		const ids = storage ? (await transcriptFiles(root, storage)).keys() : await diskIdsForCompletion();
		for (const id of ids) {
			if (seen.has(id)) continue;
			seen.add(id);
			completions.push({ value: id, description: storage ? "stored" : "on disk" });
		}
		return completions;
	}
}
