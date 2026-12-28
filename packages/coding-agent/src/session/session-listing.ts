import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Message } from "@oh-my-pi/pi-ai";
import { singleLine, stripControl } from "@oh-my-pi/pi-tui/text/sanitize";
import { titleTextFromSkillPrompt } from "./transcript/skill-title-input";
import type { SessionListing } from "../modes/view-model/overlays/session-selector";
import {
	buildConversationTree,
	type ConversationNode,
	type ConversationPath,
	type ConversationStep,
	conversationStep,
	recordText,
} from "./conversation-tree";
import { getSessionsDir } from "@oh-my-pi/pi-utils/dirs";
import { hasFsCode, isEacces, isEnoent, isEnotdir } from "@oh-my-pi/pi-utils/fs-error";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import { parseJsonlLenient } from "@oh-my-pi/pi-utils/stream";
import { toError } from "@oh-my-pi/pi-utils/type-guards";
import { setSessionScanCacheInvalidator } from "./_internal/scan-cache-invalidation";
import { EVAL_STATE_CONTEXT_TYPE } from "../eval/state";
import {
	parseSessionForkTrigger,
	parseSessionOrigin,
	type SessionEntry,
	type SessionForkTrigger,
	type SessionOrigin,
	resolveSessionLeafId,
} from "./session-entries";
import { visitEntriesFromFile } from "./session-loader";
import { computeDefaultSessionDirAsync } from "./session-paths";
import {
	FileSessionStorage,
	isSessionLeaseHeld,
	type SessionStorage,
	type SessionStorageStat,
} from "./session-storage";
import { listSessionTitles, lookupSessionTitle, recordSessionTitle, recordSessionTitles } from "./session-index";
import { overlapsWindow, type TimeWindow } from "./time-window";
import { fillIndexedSessionCwds } from "./transcript-index";

/** Stored keys are identities, not filesystem aliases. Missing keys retain path-based creation behavior. */
export function resolveSessionFileKey(sessionFile: string, storage: SessionStorage): string {
	return !(storage instanceof FileSessionStorage) && storage.existsSync(sessionFile)
		? sessionFile
		: path.resolve(sessionFile);
}

/**
 * Coarse lifecycle status of a session, derived from its last persisted message.
 *
 * - `complete` — the last assistant turn ended with no unanswered tool calls, i.e.
 *   the agent yielded control back to the user.
 * - `interrupted` — work was cut off mid-flight: a trailing assistant turn with
 *   pending tool calls, a trailing tool result the agent never continued from, or
 *   a length-truncated turn.
 * - `aborted` — the last assistant turn was cancelled by the user.
 * - `error` — the last assistant turn ended in an error.
 * - `pending` — a trailing user message with no assistant reply persisted after it.
 * - `unknown` — status could not be determined (empty/header-only session, or the
 *   final message was larger than the tail window that was read).
 */
export type SessionStatus = "complete" | "interrupted" | "aborted" | "error" | "pending" | "unknown";

export interface SessionInfo {
	path: string;
	id: string;
	/** Working directory where the session was started. Empty string for old sessions. */
	cwd: string;
	title?: string;
	/** Client other than the terminal that started the session (header `origin`); see {@link isForeignSession}. */
	origin?: SessionOrigin;
	/** Path to the parent session (if this session was forked). */
	parentSessionPath?: string;
	/** What created this session from its parent (header `forkTrigger`). */
	forkTrigger?: SessionForkTrigger;
	/** Id of the session a rewind, edit or retry branches off in the conversation (header `branchOf`). */
	branchOf?: string;
	/** One-line excerpt of the last prompt in the tail window, when a status scan read it. */
	lastPrompt?: string;
	/** One-line excerpt of the text the last prompt got back, when a status scan read it. */
	lastReply?: string;
	/** Id of the session whose conversation this one continues in a new file (header `continuationOf`). */
	continuationOf?: string;
	created: Date;
	modified: Date;
	messageCount: number;
	/** Persisted assistant turns; zero means the agent never replied (0-turn session). */
	assistantTurns?: number;
	/** File size in bytes on disk; used for compact list rendering. */
	size: number;
	firstMessage: string;
	allMessagesText: string;
	/**
	 * Coarse lifecycle status from the session's last persisted message. Optional:
	 * synthesized {@link SessionInfo}s (cross-project stubs, tests) leave it unset.
	 */
	status?: SessionStatus;
	/**
	 * `provider/model` of the session's last persisted assistant reply. Unset
	 * when the session never replied, when the listing read no tail window, or
	 * when the reply lies outside it.
	 */
	model?: string;
}

export interface ResolvedSessionMatch {
	session: SessionInfo;
	scope: "local" | "global";
}

/** Lightweight metadata for a recent session, used in welcome/picker UI. */
export interface RecentSessionInfo {
	path: string;
	name: string;
	timeAgo: string;
}

const SESSION_LIST_PREFIX_BYTES = 4096;
/**
 * Tail window read to derive {@link SessionStatus}. Large enough to capture a
 * typical final assistant turn (thinking + text); when the final message exceeds
 * it the status falls back to `unknown` rather than misreporting.
 */
const SESSION_LIST_SUFFIX_BYTES = 32_768;
const SESSION_LIST_PARALLEL_THRESHOLD = 64;
const SESSION_LIST_MAX_WORKERS = 16;

/**
 * Memoizes {@link scanSessionFile} results keyed by stat identity so listing
 * refreshes (resume picker opens, startup recent-sessions, cross-project
 * scans) skip the open+read+parse for unchanged files. The stat still
 * runs on every scan — it IS the invalidation check: a hit requires both
 * `mtimeMs` and `size` to match. Appends grow `size`; local title-slot writes
 * bump `mtimeMs`. Indexed stores also invalidate the changed path when a
 * metadata reload discovers a title change with the same size and mtime.
 * Negative results (unparseable files) are cached too, as `undefined` info.
 * Budget the retained metadata and text rather than a fixed number of paths:
 * most rows are small, but first prompts and search excerpts vary in size.
 */
const SESSION_SCAN_CACHE_BYTES = 96 * 1024 * 1024;

interface SessionScanCacheEntry {
	mtimeMs: number;
	size: number;
	info: SessionInfo | undefined;
}

type SessionScanCache = LRUCache<string, SessionScanCacheEntry>;

function createSessionScanCache(): SessionScanCache {
	return new LRUCache({
		maxSize: SESSION_SCAN_CACHE_BYTES,
		sizeCalculation: ({ info }, key) => {
			let chars = key.length;
			if (info) {
				chars += info.path.length + info.id.length + info.cwd.length + (info.title?.length ?? 0);
				chars += (info.parentSessionPath?.length ?? 0) + (info.continuationOf?.length ?? 0);
				chars += info.firstMessage.length + (info.lastPrompt?.length ?? 0) + (info.lastReply?.length ?? 0);
				if (info.allMessagesText !== info.firstMessage) chars += info.allMessagesText.length;
			}
			// Approximate object, map, date and string overhead plus UTF-16 payloads.
			return 512 + 2 * chars;
		},
	});
}

/** All {@link FileSessionStorage} instances view the same real filesystem, so they share one cache. */
const fileSessionScanCache = createSessionScanCache();
/** Other storages (in-memory test doubles) each carry their own cache to avoid cross-instance path collisions. */
const kScanCache = Symbol("session-listing.scanCache");

interface StorageWithScanCache extends SessionStorage {
	[kScanCache]?: SessionScanCache;
}

function getSessionScanCache(storage: SessionStorage): SessionScanCache {
	if (storage instanceof FileSessionStorage) return fileSessionScanCache;
	const holder = storage as StorageWithScanCache;
	if (!holder[kScanCache]) {
		const cache = createSessionScanCache();
		holder[kScanCache] = cache;
		setSessionScanCacheInvalidator(storage, path => {
			cache.delete(`s\0${path}`);
			cache.delete(`h\0${path}`);
			cache.delete(`c\0${path}`);
		});
	}
	return holder[kScanCache];
}

function validScanEntry(
	cache: SessionScanCache,
	key: string,
	stat: SessionStorageStat,
): SessionScanCacheEntry | undefined {
	const cached = cache.get(key);
	return cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size ? cached : undefined;
}

function sanitizeSessionName(value: string | undefined): string | undefined {
	if (!value) return undefined;
	const newline = value.indexOf("\n");
	const firstLine = newline < 0 ? value : value.slice(0, newline);
	const stripped = firstLine.replace(/[\x00-\x1F\x7F]/g, "");
	const trimmed = stripped.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

/** Format a time difference as a human-readable string */
function formatTimeAgo(date: Date): string {
	const now = Date.now();
	const diffMs = now - date.getTime();
	const diffMins = Math.floor(diffMs / 60000);
	const diffHours = Math.floor(diffMs / 3600000);
	const diffDays = Math.floor(diffMs / 86400000);

	if (diffMins < 1) return "just now";
	if (diffMins < 60) return `${diffMins}m ago`;
	if (diffHours < 24) return `${diffHours}h ago`;
	if (diffDays < 7) return `${diffDays}d ago`;
	return date.toLocaleDateString();
}

/**
 * Friendly display name for a session: explicit title, then first user prompt,
 * then a timestamp-based label. The raw UUID `id` is intentionally never used —
 * it is unfriendly and indistinguishable from neighboring sessions in the UI.
 */
export function sessionDisplayName(info: SessionInfo): string {
	const title = sanitizeSessionName(info.title);
	if (title) return title;
	const first =
		info.firstMessage && info.firstMessage !== "(no messages)" ? sanitizeSessionName(info.firstMessage) : undefined;
	if (first) return first;
	const created = info.created.getTime();
	const ts = Number.isFinite(created) ? created : info.modified.getTime();
	const date = new Date(ts);
	const time = date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
	return `Untitled · ${time}`;
}

interface SessionTail {
	status: SessionStatus;
	model?: string;
	lastPrompt?: string;
	lastReply?: string;
}

/** Characters of the last prompt and reply a listing keeps: enough to tell sibling branches apart. */
const LAST_EXCHANGE_CHARS = 240;

/**
 * The conversation tree of a fork family (`paths`: its sessions, root first, then oldest first), its leaves keyed
 * by session path: each session's current path (branches abandoned inside a session stay out) merged by
 * {@link buildConversationTree}. A session that cannot be read is left out.
 */
export async function readFamilyTree(
	paths: readonly string[],
	storage: SessionStorage = new FileSessionStorage(),
): Promise<ConversationNode | undefined> {
	return buildConversationTree(await readSessionPaths(paths, storage));
}

/**
 * The current path of each session in `paths` (the leaf a resume continues from, by the session manager's rule),
 * keyed by session path, in order; a session that cannot be read is left out.
 */
export async function readSessionPaths(
	paths: readonly string[],
	storage: SessionStorage = new FileSessionStorage(),
): Promise<ConversationPath[]> {
	const read = await Promise.all(
		paths.map(async (path): Promise<ConversationPath | undefined> => {
			const ordered: SessionEntry[] = [];
			try {
				await visitEntriesFromFile(
					path,
					entry => {
						if (entry.type !== "session") ordered.push(entry);
					},
					storage,
				);
			} catch (err) {
				logger.debug("Family session unreadable", { path, error: String(err) });
				return undefined;
			}
			// The leaf a resume continues from, by the same rule as the session manager's load.
			const entries = new Map(ordered.map(entry => [entry.id, entry]));
			const steps: ConversationStep[] = [];
			for (let id = resolveSessionLeafId(ordered); id !== null && steps.length <= entries.size;) {
				const entry = entries.get(id);
				if (!entry) break;
				steps.push(conversationStep(entry));
				id = entry.parentId;
			}
			return { key: path, steps: steps.reverse() };
		}),
	);
	return read.filter(path => path !== undefined);
}

/**
 * Derive {@link SessionStatus}, the newest assistant reply's `provider/model`, and the last
 * prompt with the text of its reply (each a {@link LAST_EXCHANGE_CHARS} excerpt) from
 * a tail window of a session file. Entries are newline-terminated on write, so within
 * the window only the first line can be a partial fragment — it fails to parse and is
 * skipped. An assistant reply without an identity leaves the model unknown; nothing
 * older stands in for it.
 */
function deriveSessionTail(suffix: string): SessionTail {
	const tail: SessionTail = { status: "unknown" };
	let statusFound = false;
	let modelFound = false;
	if (!suffix) return tail;
	// Transcript text reaches the terminal row and the search haystack: strip controls
	// whole (C1 and escape payloads included), not just C0 as sanitizeSessionName does.
	const excerpt = (content: unknown): string | undefined => {
		const text = singleLine(stripControl(recordText(content))).trim();
		return text ? text.slice(0, LAST_EXCHANGE_CHARS) : undefined;
	};
	const lines = suffix.split("\n");
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i];
		// Every persisted entry is `JSON.stringify(obj)` → starts with `{`. This
		// cheaply rejects blank lines and the leading partial fragment without
		// attempting to parse a multi-KB tail of a truncated line.
		if (line.charCodeAt(0) !== 123) continue;
		// Past the newest reply only the last prompt (and a text reply, when the newest had none) is wanted:
		// skip tool results and the like unparsed.
		if (
			modelFound &&
			!line.includes('"role":"user"') &&
			(tail.lastReply !== undefined || !line.includes('"role":"assistant"'))
		)
			continue;
		let entry: { type?: string; message?: TailMessage };
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		const message = entry.type === "message" ? entry.message : undefined;
		if (!message) continue;
		if (!statusFound) {
			tail.status = statusFromTailMessage(message);
			statusFound = true;
		}
		if (message.role === "user") {
			tail.lastPrompt ??= excerpt(message.content);
			if (tail.lastPrompt && modelFound) break;
			continue;
		}
		if (message.role !== "assistant") continue;
		// Only a reply to the last prompt: a pending prompt has none.
		if (!tail.lastPrompt) tail.lastReply ??= excerpt(message.content);
		if (modelFound) continue;
		modelFound = true;
		const { provider, model } = message;
		if (typeof provider === "string" && provider && typeof model === "string" && model) {
			const label = singleLine(stripControl(`${provider}/${model}`)).trim();
			if (label) tail.model = label;
		}
		if (tail.lastPrompt) break;
	}
	return tail;
}

interface TailMessage {
	role?: string;
	stopReason?: string;
	provider?: string;
	model?: string;
	content?: unknown;
}

function isToolCallBlock(block: unknown): boolean {
	return typeof block === "object" && block !== null && (block as { type?: unknown }).type === "toolCall";
}

function statusFromTailMessage(message: TailMessage): SessionStatus {
	switch (message.role) {
		case "assistant": {
			switch (message.stopReason) {
				case "error":
					return "error";
				case "aborted":
					return "aborted";
				case "length":
					return "interrupted";
			}
			// A turn that ends without unanswered tool calls means the agent yielded
			// control back to the user — complete. Trailing tool calls (no tool
			// results after) mean the loop was cut off before running them.
			const content = message.content;
			if (Array.isArray(content) && content.some(isToolCallBlock)) return "interrupted";
			return "complete";
		}
		case "toolResult":
			// Tools ran but the agent never produced the following assistant turn.
			return "interrupted";
		case "user":
			// User message with no assistant reply persisted after it.
			return "pending";
		default:
			return "unknown";
	}
}

function decodeJsonStringFragment(value: string): string {
	const safeValue = value.endsWith("\\") ? value.slice(0, -1) : value;
	try {
		return JSON.parse(`"${safeValue}"`) as string;
	} catch {
		return safeValue
			.replace(/\\n/g, "\n")
			.replace(/\\r/g, "\r")
			.replace(/\\t/g, "\t")
			.replace(/\\"/g, '"')
			.replace(/\\\\/g, "\\");
	}
}

function extractStringProperty(source: string, name: string, startIndex = 0): string | undefined {
	const propertyIndex = source.indexOf(`"${name}"`, startIndex);
	if (propertyIndex === -1) return undefined;

	const colonIndex = source.indexOf(":", propertyIndex + name.length + 2);
	if (colonIndex === -1) return undefined;

	let valueIndex = colonIndex + 1;
	while (valueIndex < source.length) {
		const char = source.charCodeAt(valueIndex);
		if (char !== 32 && char !== 9 && char !== 10 && char !== 13) break;
		valueIndex++;
	}
	if (source.charCodeAt(valueIndex) !== 34) return undefined;

	const valueStart = valueIndex + 1;
	let escaped = false;
	for (let i = valueStart; i < source.length; i++) {
		const char = source.charCodeAt(i);
		if (escaped) {
			escaped = false;
			continue;
		}
		if (char === 92) {
			escaped = true;
			continue;
		}
		if (char === 34) {
			return decodeJsonStringFragment(source.slice(valueStart, i));
		}
	}

	return decodeJsonStringFragment(source.slice(valueStart));
}

function countRoleMarkers(content: string, role: "assistant" | "user" | "message"): number {
	const key = role === "message" ? '"type"' : '"role"';
	const want = role === "message" ? "message" : role;
	let count = 0;
	let index = 0;
	while (index < content.length) {
		const keyIndex = content.indexOf(key, index);
		if (keyIndex === -1) break;
		const colonIndex = content.indexOf(":", keyIndex + key.length);
		if (colonIndex === -1) break;
		const value = extractStringProperty(content, role === "message" ? "type" : "role", keyIndex);
		if (value === want) count++;
		index = colonIndex + 1;
	}
	return count;
}

function countMessageMarkers(content: string): number {
	return countRoleMarkers(content, "message");
}

function countAssistantMarkers(content: string): number {
	return countRoleMarkers(content, "assistant");
}

/**
 * The message of a complete `message` record line when it is a user or
 * assistant turn. JSON escapes quotes inside strings, so a bare `"user"` or
 * `"assistant"` can only be a key or value: lines without either skip the
 * parse, and large non-turn records (memory recall, tool results) cost one
 * substring scan. Malformed or partial lines return undefined.
 */
function parseTurnLine(line: string): Message | undefined {
	if (!line.includes('"user"') && !line.includes('"assistant"')) return undefined;
	let record: { type?: unknown; message?: Message };
	try {
		record = JSON.parse(line);
	} catch {
		return undefined;
	}
	if (record.type !== "message") return undefined;
	const role = record.message?.role;
	return role === "user" || role === "assistant" ? record.message : undefined;
}

/**
 * The `/skill:<name> [args]` a user started with, from a persisted skill-prompt record; never the expanded
 * SKILL.md body (#16502).
 */
function skillInvocation(entry: {
	type?: unknown;
	customType?: string;
	attribution?: string;
	details?: unknown;
}): string | undefined {
	return entry.type === "custom_message" ? titleTextFromSkillPrompt({ ...entry, role: "custom" }) : undefined;
}

/** {@link skillInvocation} of one transcript line. */
function skillInvocationLine(line: string): string | undefined {
	if (!line.includes('"skill-prompt"')) return undefined;
	try {
		return skillInvocation(JSON.parse(line));
	} catch {
		return undefined;
	}
}

function extractFirstDisplayMessageFromPrefix(content: string): string | undefined {
	let fallback: string | undefined;
	let index = content.indexOf('"role"');

	while (index !== -1) {
		const role = extractStringProperty(content, "role", index);
		const text = extractStringProperty(content, "content", index) ?? extractStringProperty(content, "text", index);
		if (text) {
			if (role === "user") return text;
			if (!fallback && (role === "developer" || role === "assistant")) fallback = text;
		}
		index = content.indexOf('"role"', index + 6);
	}

	return fallback;
}

interface SessionListHeader {
	type: "session";
	id: string;
	cwd?: string;
	title?: string;
	origin?: SessionOrigin;
	parentSession?: string;
	forkTrigger?: SessionForkTrigger;
	branchOf?: string;
	continuationOf?: string;
	timestamp?: string;
}

function normalizeTitleOverride(title: string | undefined): string | null | undefined {
	if (title === undefined) return undefined;
	return title.trim() ? title : null;
}

function sessionListHeaderFromRecord(
	record: Record<string, unknown> | undefined,
	titleOverride?: string | null,
): SessionListHeader | undefined {
	if (record?.type !== "session" || typeof record.id !== "string") return undefined;
	return {
		type: "session",
		id: record.id,
		cwd: typeof record.cwd === "string" ? record.cwd : undefined,
		origin: parseSessionOrigin(record.origin),
		title:
			titleOverride === null
				? undefined
				: (titleOverride ?? (typeof record.title === "string" ? record.title : undefined)),
		parentSession: typeof record.parentSession === "string" ? record.parentSession : undefined,
		forkTrigger: parseSessionForkTrigger(record.forkTrigger),
		branchOf: typeof record.branchOf === "string" ? record.branchOf : undefined,
		continuationOf: typeof record.continuationOf === "string" ? record.continuationOf : undefined,
		timestamp: typeof record.timestamp === "string" ? record.timestamp : undefined,
	};
}

function parseSessionListHeaderLine(line: string, titleOverride?: string | null): SessionListHeader | undefined {
	if (extractStringProperty(line, "type") !== "session") return undefined;
	const id = extractStringProperty(line, "id");
	if (!id) return undefined;
	return {
		type: "session",
		id,
		cwd: extractStringProperty(line, "cwd"),
		origin: parseSessionOrigin(extractStringProperty(line, "origin")),
		title: titleOverride === null ? undefined : (titleOverride ?? extractStringProperty(line, "title")),
		parentSession: extractStringProperty(line, "parentSession"),
		forkTrigger: parseSessionForkTrigger(extractStringProperty(line, "forkTrigger")),
		branchOf: extractStringProperty(line, "branchOf"),
		continuationOf: extractStringProperty(line, "continuationOf"),
		timestamp: extractStringProperty(line, "timestamp"),
	};
}

function parseSessionListHeader(
	content: string,
	entries: Array<Record<string, unknown>>,
): SessionListHeader | undefined {
	const firstEntry = entries[0];
	const parsedSlotTitle = normalizeTitleOverride(
		firstEntry?.type === "title" && typeof firstEntry.title === "string" ? firstEntry.title : undefined,
	);
	const parsedHeader = sessionListHeaderFromRecord(entries[firstEntry?.type === "title" ? 1 : 0], parsedSlotTitle);
	if (parsedHeader) return parsedHeader;

	let slotTitle: string | null | undefined;
	let firstNonEmpty = true;
	for (const rawLine of content.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		if (firstNonEmpty && extractStringProperty(line, "type") === "title") {
			slotTitle = normalizeTitleOverride(extractStringProperty(line, "title"));
			firstNonEmpty = false;
			continue;
		}
		return parseSessionListHeaderLine(line, slotTitle);
	}
	return undefined;
}

function getSessionListWorkerCount(fileCount: number): number {
	if (fileCount <= SESSION_LIST_PARALLEL_THRESHOLD) return 1;
	return Math.min(
		SESSION_LIST_MAX_WORKERS,
		os.availableParallelism(),
		Math.ceil(fileCount / SESSION_LIST_PARALLEL_THRESHOLD),
	);
}

/** Header `origin` of a session file from its 4 KB prefix alone; undefined when it has none or cannot be read. */
async function readSessionOrigin(file: string, storage: SessionStorage): Promise<SessionOrigin | undefined> {
	try {
		const [content] = await storage.readTextSlices(file, SESSION_LIST_PREFIX_BYTES, 0);
		return parseSessionListHeader(content, parseJsonlLenient<Record<string, unknown>>(content))?.origin;
	} catch {
		return undefined;
	}
}

/**
 * Scan a single session file into a {@link SessionInfo}. Reads the 4 KB
 * prefix, plus the 32 KB tail when `withStatus` is set; a record the windows
 * miss is recovered by one {@link SessionStorage.scanLines} pass.
 */
async function scanSessionFile(
	file: string,
	storage: SessionStorage,
	withStatus: boolean,
	knownStat?: SessionStorageStat,
): Promise<SessionInfo | undefined> {
	let stat: SessionStorageStat;
	try {
		stat = knownStat ?? storage.statSync(file);
	} catch {
		// Missing/unstatable file: no stat identity to cache under.
		return undefined;
	}
	const cache = getSessionScanCache(storage);
	// `withStatus` changes what a scan reads (tail window) and returns, so the
	// two variants are cached under distinct keys.
	const cacheKey = withStatus ? `s\0${file}` : `h\0${file}`;
	const cached = validScanEntry(cache, cacheKey, stat);
	if (cached) {
		return cached.info ? { ...cached.info } : undefined;
	}
	try {
		const [content, suffix] = await storage.readTextSlices(
			file,
			SESSION_LIST_PREFIX_BYTES,
			withStatus ? SESSION_LIST_SUFFIX_BYTES : 0,
		);
		const { size, mtime } = stat;
		const entries = parseJsonlLenient<Record<string, unknown>>(content);
		const header = parseSessionListHeader(content, entries);
		if (!header) {
			// Cache the negative result too: an unparseable file stays unparseable
			// until its stat identity changes.
			cache.set(cacheKey, { mtimeMs: stat.mtimeMs, size: stat.size, info: undefined });
			return undefined;
		}

		let parsedMessageCount = 0;
		let assistantTurns = 0;
		let firstMessage = "";
		const allMessages: string[] = [];
		let shortSummary: string | undefined;

		for (let i = 1; i < entries.length; i++) {
			const entry = entries[i] as {
				type?: string;
				message?: Message;
				shortSummary?: string;
				customType?: string;
				attribution?: string;
				details?: unknown;
			};

			if (entry.type === "compaction" && typeof entry.shortSummary === "string") {
				shortSummary = entry.shortSummary;
			}
			const invocation = firstMessage ? undefined : skillInvocation(entry);
			if (invocation) {
				firstMessage = invocation;
				allMessages.push(invocation);
			}

			if (entry.type === "message" && entry.message) {
				parsedMessageCount++;
				if (entry.message.role === "assistant") assistantTurns++;

				if (entry.message.role === "user" || entry.message.role === "assistant") {
					const messageText = recordText(entry.message.content);

					if (messageText) {
						allMessages.push(messageText);

						if (!firstMessage && entry.message.role === "user") {
							firstMessage = messageText;
						}
					}
				}
			}
		}

		assistantTurns = Math.max(assistantTurns, countAssistantMarkers(content), countAssistantMarkers(suffix));
		// Records between the bounded windows go unseen: a first prompt behind a
		// large leading entry (memory recall, attachment) or a reply (after a
		// `/skill:` invocation), and an assistant record that fits in neither
		// window. Recover both in one line-boundary pass rather than trusting the gap.
		let needPrompt = !firstMessage;
		let needTurn = assistantTurns === 0;
		if ((needPrompt || needTurn) && size > SESSION_LIST_PREFIX_BYTES) {
			const recover = (line: string): boolean => {
				// A skill-started session's first record holds the whole SKILL.md, past the prefix window.
				const invocation = needPrompt ? skillInvocationLine(line) : undefined;
				if (invocation) {
					firstMessage = invocation;
					allMessages.unshift(invocation);
					needPrompt = false;
					return !needTurn;
				}
				const message = parseTurnLine(line);
				if (message?.role === "assistant" && needTurn) {
					assistantTurns = 1;
					needTurn = false;
				} else if (message?.role === "user" && needPrompt) {
					// Cap at what a prompt read from the prefix could hold.
					const prompt = recordText(message.content);
					// A substring can retain the whole backing string in the scan cache.
					const text =
						prompt.length <= SESSION_LIST_PREFIX_BYTES
							? prompt
							: Buffer.from(prompt.slice(0, SESSION_LIST_PREFIX_BYTES), "utf16le").toString("utf16le");
					if (text) {
						firstMessage = text;
						allMessages.unshift(text);
						needPrompt = false;
					}
				}
				return !needPrompt && !needTurn;
			};
			if (withStatus && size <= SESSION_LIST_SUFFIX_BYTES) {
				// The tail already holds the entire transcript, including the first
				// prompt. A second open/line scan cannot uncover any more records.
				if ((needPrompt && suffix.includes('"user"')) || (needTurn && suffix.includes('"assistant"'))) {
					for (let start = 0; start < suffix.length;) {
						const newline = suffix.indexOf("\n", start);
						if (recover(newline < 0 ? suffix.slice(start) : suffix.slice(start, newline)) || newline < 0) break;
						start = newline + 1;
					}
				}
			} else if (storage.scanLines) {
				try {
					await storage.scanLines(file, recover);
				} catch {
					// Backend unreadable: keep the bounded-window evidence.
				}
			}
		}
		firstMessage ||= extractFirstDisplayMessageFromPrefix(content) ?? "";
		const messageCount = Math.max(parsedMessageCount, countMessageMarkers(content));
		const info: SessionInfo = {
			path: file,
			id: header.id,
			cwd: header.cwd ?? "",
			origin: header.origin,
			title: header.title ?? shortSummary,
			parentSessionPath: header.parentSession,
			forkTrigger: header.forkTrigger,
			branchOf: header.branchOf,
			continuationOf: header.continuationOf,
			created: new Date(header.timestamp ?? ""),
			modified: mtime,
			messageCount,
			assistantTurns,
			size,
			firstMessage: firstMessage || "(no messages)",
			allMessagesText: allMessages.length > 0 ? allMessages.join(" ") : firstMessage,
			...(withStatus ? deriveSessionTail(suffix) : { status: undefined }),
		};
		// The cache keeps its own shallow copy; hits also hand out copies, so
		// callers can never mutate the shared cached object.
		cache.set(cacheKey, { mtimeMs: stat.mtimeMs, size: stat.size, info: { ...info } });
		return info;
	} catch {
		return undefined;
	}
}

/**
 * `visit` applied to each of `files`, results in `files` order. Large lists
 * are split across {@link getSessionListWorkerCount} interleaved workers.
 */
async function mapSessionFiles<F, T>(
	files: readonly F[],
	visit: (file: F) => Promise<T>,
	start = 0,
	end = files.length,
): Promise<T[]> {
	const workerCount = Math.min(end - start, getSessionListWorkerCount(files.length));
	const results: T[] = [];
	await Promise.all(
		Array.from({ length: workerCount }, async (_, worker) => {
			for (let i = start + worker; i < end; i += workerCount) results[i - start] = await visit(files[i]);
		}),
	);
	return results;
}

async function collectSessionsFromFiles(
	files: string[],
	storage: SessionStorage,
	withStatus: boolean,
): Promise<SessionInfo[]> {
	const sessions = await mapSessionFiles(files, file => scanSessionFile(file, storage, withStatus));
	return sessions.filter(session => session !== undefined).sort(compareNewestFirst);
}

/** Newest `modified` first; ties break on `created`, then path, so every listing orders alike. */
function compareNewestFirst(a: SessionInfo, b: SessionInfo): number {
	return (
		b.modified.getTime() - a.modified.getTime() ||
		b.created.getTime() - a.created.getTime() ||
		b.path.localeCompare(a.path)
	);
}

/**
 * Promote orphaned `<basename>.jsonl.<snowflake>.bak` backups created by the
 * EPERM-rewrite path back to their primary path when the primary is missing.
 * This runs once per session-dir scan, before the main `*.jsonl` glob, so a
 * crash between the two renames in the EPERM-rewrite path does not leave the
 * user's last good state stranded outside the loader's view.
 *
 * Exported for testing.
 */
export async function recoverOrphanedBackups(sessionDir: string, storage: SessionStorage): Promise<void> {
	let backups: string[];
	try {
		backups = storage.listFilesSync(sessionDir, "*.bak");
	} catch {
		return;
	}
	if (backups.length === 0) return;
	// For each primary path, pick the newest backup (highest mtime) as the recovery source.
	const candidates = new Map<string, { backup: string; mtimeMs: number }>();
	for (const backup of backups) {
		const name = path.basename(backup);
		// Expect "<primary>.<snowflake>.bak" where <primary> ends in ".jsonl".
		if (!name.endsWith(".bak")) continue;
		const trimmed = name.slice(0, -".bak".length);
		const dotIdx = trimmed.lastIndexOf(".");
		if (dotIdx <= 0) continue;
		const primaryName = trimmed.slice(0, dotIdx);
		if (!primaryName.endsWith(".jsonl")) continue;
		// The primary is the backup's sibling: strip the suffix from the listed path instead of
		// re-joining `sessionDir`, so the key keeps the storage's own spelling of the directory.
		const primaryPath = backup.slice(0, backup.length - (name.length - primaryName.length));
		let mtimeMs = 0;
		try {
			mtimeMs = storage.statSync(backup).mtimeMs;
		} catch {
			continue;
		}
		const existing = candidates.get(primaryPath);
		if (!existing || mtimeMs > existing.mtimeMs) {
			candidates.set(primaryPath, { backup, mtimeMs });
		}
	}
	for (const [primaryPath, { backup }] of candidates) {
		if (storage.existsSync(primaryPath)) continue;
		try {
			await storage.rename(backup, primaryPath);
			logger.warn("Recovered orphaned session backup", {
				sessionFile: primaryPath,
				backupPath: backup,
			});
		} catch (err) {
			logger.warn("Failed to recover orphaned session backup", {
				sessionFile: primaryPath,
				backupPath: backup,
				error: toError(err).message,
			});
		}
	}
}

/**
 * Session files of `sessionDir` plus `siblingDirs`, after promoting
 * `sessionDir`'s orphaned backups. The siblings belong to other working
 * directories (see `worktreeSessionDirs`), so their backups stay theirs.
 */
async function listSessionDirFiles(
	sessionDir: string,
	storage: SessionStorage,
	siblingDirs: readonly string[] = [],
): Promise<string[]> {
	await recoverOrphanedBackups(sessionDir, storage);
	return [sessionDir, ...siblingDirs].flatMap(dir => storage.listFilesSync(dir, "*.jsonl"));
}

async function scanSessionDir(
	sessionDir: string,
	storage: SessionStorage,
	withStatus: boolean,
): Promise<SessionInfo[]> {
	try {
		const files = await listSessionDirFiles(sessionDir, storage);
		return await collectSessionsFromFiles(files, storage, withStatus);
	} catch {
		return [];
	}
}

async function scanSessionDirReadOnly(
	sessionDir: string,
	storage: SessionStorage,
	withStatus: boolean,
): Promise<SessionInfo[]> {
	try {
		const files = storage.listFilesSync(sessionDir, "*.jsonl");
		return await collectSessionsFromFiles(files, storage, withStatus);
	} catch {
		return [];
	}
}

/**
 * List the terminal's sessions in a resolved session directory (newest first),
 * reading each file's lifecycle {@link SessionStatus}; {@link isForeignSession}s are skipped.
 */
export async function listSessions(sessionDir: string, storage: SessionStorage): Promise<SessionInfo[]> {
	return (await scanSessionDir(sessionDir, storage, true)).filter(session => !isForeignSession(session));
}

/**
 * List sessions without repairing orphaned backups or mutating the directory.
 */
export function listSessionsReadOnly(sessionDir: string, storage: SessionStorage): Promise<SessionInfo[]> {
	return scanSessionDirReadOnly(sessionDir, storage, true);
}

/**
 * List the terminal's sessions across all project directories of `storage` (newest first); see
 * {@link isForeignSession}.
 */
export async function listAllSessions(
	storage: SessionStorage = new FileSessionStorage(),
	sessionsRoot: string = getSessionsDir(),
	options: Pick<ResolveResumableSessionOptions, "reconciled"> = {},
): Promise<SessionInfo[]> {
	return (await scanAllSessions(storage, sessionsRoot, options)).filter(session => !isForeignSession(session));
}

/** Every session across all project directories (newest first), {@link isForeignSession}s included. */
async function scanAllSessions(
	storage: SessionStorage,
	sessionsRoot: string,
	options: Pick<ResolveResumableSessionOptions, "reconciled">,
): Promise<SessionInfo[]> {
	try {
		const files = await listBucketSessionFiles(storage, sessionsRoot, "*.jsonl", options);
		return await collectSessionsFromFiles(files, storage, true);
	} catch {
		return [];
	}
}

/**
 * True when another client started `session` (header `origin`, e.g. Chrome's side panel). Its sessions are that
 * client's to resume: the terminal's picker, `--continue`, recent sessions and ACP listings skip them, while an
 * explicit `--resume <id|path>` still opens one.
 */
export function isForeignSession(session: SessionInfo): boolean {
	return session.origin !== undefined;
}

/**
 * True when a scanned session is a 0-turn stub with no display name: the tail
 * lifecycle shows no assistant activity (pending user-only or unscannable)
 * and neither a title nor a first prompt worth showing. Covers header-only
 * records (`newSession()` boundaries, `ensureOnDisk()` stubs, drafts) and
 * user-only sessions with no prompt text. A title or first prompt is user
 * intent worth resuming, so named 0-turn sessions stay discoverable. The
 * bounded windows plus the gap scan — not the 4 KB prefix alone — decide
 * answered-ness, so a transcript whose first assistant record starts past the
 * prefix is never elided. The picker and `--continue` skip these; every other
 * consumer (GC, ACP load/resume, `resolveResumableSession`) keeps the
 * unfiltered scan; ACP `session/list` skips them too.
 */
export function isEmptySession(session: SessionInfo): boolean {
	if (session.status !== undefined && session.status !== "pending" && session.status !== "unknown") return false;
	if ((session.assistantTurns ?? 1) > 0) return false;
	if (sanitizeSessionName(session.title)) return false;
	if (sanitizeSessionName(session.firstMessage === "(no messages)" ? undefined : session.firstMessage)) return false;
	return true;
}

function visibleInPicker(session: SessionInfo, pinnedIds: ReadonlySet<string>): boolean {
	return !isForeignSession(session) && (pinnedIds.has(session.id) || !isEmptySession(session));
}

/**
 * A resume-picker listing in two passes (see {@link listSessionsForPicker}):
 * `sessions` to show at once, `complete` with the full content scan.
 */
export interface PickerListing extends SessionListing<SessionInfo> {
	/** The full scan's rows; resolves to `sessions` itself when those already are the full scan. */
	complete: Promise<SessionInfo[]>;
}

/**
 * Resume-picker listing of `sessionDir` plus `siblingDirs` (the folder's
 * session directories in other worktrees). `sessions` holds validated cached
 * rows plus rows from history.db's title index. When neither yields a row,
 * scan newest files only until there is something to show. `complete` settles
 * with every eligible session, newest first, unpinned empties dropped.
 */
export async function listSessionsForPicker(
	sessionDir: string,
	storage: SessionStorage,
	pinnedIds: ReadonlySet<string>,
	siblingDirs: readonly string[] = [],
): Promise<PickerListing> {
	let files: string[];
	try {
		files = await listSessionDirFiles(sessionDir, storage, siblingDirs);
	} catch {
		return settledListing([]);
	}
	return pickerListing(files, storage, pinnedIds);
}

/** Warm session mentions from indexed titles without recovering backups or opening transcripts. */
export async function listIndexedSessions(sessionDir: string): Promise<SessionInfo[]> {
	const titles = listSessionTitles();
	if (titles.size === 0) return [];
	const files = await Array.fromAsync(
		new Bun.Glob("*.jsonl").scan({ cwd: sessionDir, absolute: true, followSymlinks: true }),
	);
	const titled = files.filter(file => titles.has(sessionIdFromSessionPath(file) ?? ""));
	return indexedSessions(await statNewestFirst(titled), titles).sort(compareNewestFirst);
}

/** {@link listSessionsForPicker} across every project directory of `storage` under `sessionsRoot`. */
export async function listAllSessionsForPicker(
	storage: SessionStorage,
	pinnedIds: ReadonlySet<string>,
	sessionsRoot?: string,
): Promise<PickerListing> {
	// A custom `--session-dir` acts as its own sessions root: its project buckets
	// sit beside loose top-level transcripts, and both belong to the listing. The
	// default store has no loose transcripts, so only the buckets are scanned.
	let files: string[];
	try {
		const root = sessionsRoot ?? getSessionsDir();
		files = storage.listBucketFiles
			? await storage.listBucketFiles(root, "*.jsonl")
			: await scanBucketFiles(root, "*.jsonl");
		if (sessionsRoot !== undefined && storage.listBucketFiles) {
			files.push(...storage.listFilesSync(root, "*.jsonl"));
		} else if (sessionsRoot !== undefined) {
			const loose = new Bun.Glob("*.jsonl").scan({ cwd: sessionsRoot, absolute: true, followSymlinks: true });
			for await (const file of loose) files.push(file);
		}
	} catch {
		return settledListing([]);
	}
	// A storage's keys name each session once; only a filesystem scan reaches one transcript by two names.
	return pickerListing(files, storage, pinnedIds, !storage.listBucketFiles);
}

/**
 * The sessions root an all-projects listing for a launch with `sessionDir` scans: `undefined`, the
 * whole default store, without one (in memory, too) or for one inside that store; anything else is a
 * custom `--session-dir` acting as its own root.
 */
export function allProjectsRootFor(sessionDir: string | undefined): string | undefined {
	if (!sessionDir) return undefined;
	const dir = path.resolve(sessionDir);
	const store = path.resolve(getSessionsDir());
	return dir === store || path.dirname(dir) === store ? undefined : dir;
}

function settledListing(sessions: SessionInfo[]): PickerListing {
	return { sessions, complete: Promise.resolve(sessions) };
}

/**
 * Stat each file once. Collect all cache hits before reading any misses so
 * a directory larger than the cache cannot evict its own hits mid-sweep.
 * This also makes the real cached prompt and status searchable at open.
 */
async function pickerListing(
	files: readonly string[],
	storage: SessionStorage,
	pinnedIds: ReadonlySet<string>,
	dedupeAliases = false,
): Promise<PickerListing> {
	const useIndex = storage instanceof FileSessionStorage;
	const titles = useIndex ? listSessionTitles() : new Map<string, string>();
	const cache = getSessionScanCache(storage);
	const visible: SessionInfo[] = [];
	const missing: StatedSessionFile[] = [];
	for (const entry of await statNewestFirst(files, storage, dedupeAliases)) {
		const cached = validScanEntry(cache, `s\0${entry.file}`, entry.stat);
		if (!cached) missing.push(entry);
		else if (cached.info && visibleInPicker(cached.info, pinnedIds)) visible.push({ ...cached.info });
	}

	const finish = (): SessionInfo[] => {
		visible.sort(compareNewestFirst);
		if (useIndex) indexScannedTitles(visible, titles);
		return visible;
	};
	const scan = async (start: number, end: number): Promise<void> => {
		const rows = await mapSessionFiles(
			missing,
			({ file, stat }) => scanSessionFile(file, storage, true, stat),
			start,
			end,
		);
		for (const row of rows) {
			if (row && visibleInPicker(row, pinnedIds)) visible.push(row);
		}
	};
	let indexed = indexedSessions(missing, titles);
	if (dedupeAliases) {
		fillIndexedSessionCwds(indexed);
		// All projects needs a real grouping key. For files the index hasn't reached,
		// publish their rows as soon as their headers have been read instead of guessing
		// where the hyphens in e.g. `--work-design-system--` used to be slashes.
		indexed = indexed.filter(row => row.cwd);
	}
	let start = 0;
	while (!visible.length && !indexed.length && start < missing.length) {
		// The standalone picker treats empty initial rows as an empty scope.
		// Read enough recent files to populate the viewport, not the whole directory.
		const end = Math.min(start + SESSION_LIST_MAX_WORKERS, missing.length);
		await scan(start, end);
		start = end;
	}
	if (start === missing.length) return settledListing(finish());
	for (const row of visible) indexed.push(row);
	return { sessions: indexed.sort(compareNewestFirst), complete: scan(start, missing.length).then(finish) };
}

/**
 * Preliminary picker rows for the `files` whose session id has an indexed
 * title, from the file name, `stat`, and the title alone. What only a content
 * read yields stays neutral: no `cwd`, first message, or status. A titled
 * session is never {@link isEmptySession} and each id gets one row, so the
 * rows are a subset of the full scan's.
 */
function indexedSessions(files: readonly StatedSessionFile[], titles: ReadonlyMap<string, string>): SessionInfo[] {
	const sessions: SessionInfo[] = [];
	if (!titles.size) return sessions;
	const seen = new Set<string>();
	for (const { file, stat } of files) {
		const id = sessionIdFromSessionPath(file);
		if (!id || seen.has(id)) continue;
		const title = sanitizeSessionName(titles.get(id));
		if (!title) continue;
		seen.add(id);
		sessions.push({
			path: file,
			id,
			cwd: "",
			title,
			created: sessionCreatedFromSessionPath(file) ?? stat.mtime,
			modified: stat.mtime,
			messageCount: 0,
			size: stat.size,
			firstMessage: "",
			allMessagesText: "",
		});
	}
	return sessions;
}

/**
 * Upsert the scanned titles history.db lacks or holds differently, e.g. of
 * sessions titled before the index existed, so the next listing pre-populates them.
 */
function indexScannedTitles(sessions: readonly SessionInfo[], indexed: ReadonlyMap<string, string>): void {
	const changed = new Map<string, string>();
	for (const session of sessions) {
		// Indexed titles become picker rows without a header read.
		if (isForeignSession(session)) continue;
		const title = sanitizeSessionName(session.title);
		if (title && indexed.get(session.id) !== title) changed.set(session.id, title);
	}
	recordSessionTitles(changed);
}

/** Most recent terminal session with resumable content, skipping 0-turn empties and foreign sessions. Exported for testing. */
export async function findMostRecentNonEmptySession(
	sessionDir: string,
	storage: SessionStorage = new FileSessionStorage(),
): Promise<string | null> {
	// Status on: answered-ness comes from the tail lifecycle, not the 4 KB
	// prefix, so a transcript whose first assistant record starts past the
	// prefix is never skipped.
	const sessions = await scanSessionDir(sessionDir, storage, true);
	return sessions.find(session => !isForeignSession(session) && !isEmptySession(session))?.path ?? null;
}

/** Exported for testing */
export async function findMostRecentSession(
	sessionDir: string,
	storage: SessionStorage = new FileSessionStorage(),
): Promise<string | null> {
	const sessions = await scanSessionDir(sessionDir, storage, false);
	return sessions.find(session => !isForeignSession(session))?.path ?? null;
}

/** Where the conversation of a resumed session file went on (see {@link findSessionContinuation}). */
export interface SessionContinuation {
	/** The copy of the conversation to resume: the one with the newest turn. */
	session: SessionInfo;
	/** The session file that was asked for, or that `--continue` picked. */
	from: string;
	/**
	 * Set when `session` is not a file `from` went on in: an older copy that
	 * `from` continues (`earlier`), or a copy on another branch of the same
	 * conversation (`other`). Only {@link findRecentSessionContinuation} sets it.
	 */
	relation?: "earlier" | "other";
	/**
	 * Copies `from`'s conversation went on in, `from` and `session` included;
	 * a copy left behind by one that went on after it does not count.
	 */
	copies: number;
}

/** First tail window {@link lastActivity} reads; it grows when one large entry fills it. */
const ACTIVITY_TAIL_BYTES = 65_536;

/**
 * Entry types that move the conversation: its turns, and the reset boundary
 * `/clear` leaves, after which a resume rebuilds no earlier turn. Everything
 * else a process appends can land long after the last turn without moving it:
 * the `session_exit` record every exiting process writes, the usage of cache
 * refreshes sent while idle, an idle compaction (it only summarizes entries
 * every copy already holds), settings changes, labels and extension state.
 */
const CONVERSATION_ENTRY_TYPES: Record<string, true> = {
	message: true,
	custom_message: true,
	branch_summary: true,
	reset_boundary: true,
};

/**
 * True for an entry whose type is in {@link CONVERSATION_ENTRY_TYPES}, other than
 * an eval-state snapshot (a `custom_message` at startup, a `message` after a
 * compaction): an entry that marks when the conversation last moved.
 */
export function movesConversation(entry: { type?: unknown; customType?: unknown; message?: object }): boolean {
	if (typeof entry.type !== "string" || !Object.hasOwn(CONVERSATION_ENTRY_TYPES, entry.type)) return false;
	const customType =
		entry.type === "custom_message"
			? entry.customType
			: entry.message && "customType" in entry.message
				? entry.message.customType
				: undefined;
	return customType !== EVAL_STATE_CONTEXT_TYPE;
}

/** The newest conversation entry of a session file. */
interface SessionActivity {
	/** Epoch milliseconds of the entry. */
	time: number;
	/** The entry's id; `undefined` when the file holds no such entry. */
	id: string | undefined;
}

/**
 * The newest entry in `session` that {@link movesConversation}: when the
 * conversation last moved, not when a process last wrote. Falls back to the
 * header's creation time, and to `-Infinity` for an unreadable file.
 */
async function lastActivity(session: SessionInfo, storage: SessionStorage): Promise<SessionActivity> {
	for (let window = ACTIVITY_TAIL_BYTES; ; window *= 4) {
		let suffix: string;
		try {
			[, suffix] = await storage.readTextSlices(session.path, 0, window);
		} catch {
			return { time: Number.NEGATIVE_INFINITY, id: undefined };
		}
		const lines = suffix.split("\n");
		let reachedHeader = false;
		for (let i = lines.length - 1; i >= 0 && !reachedHeader; i--) {
			const line = lines[i];
			// Same cheap rejection as deriveSessionTail: blank lines and the leading partial fragment.
			if (line.charCodeAt(0) !== 123) continue;
			let entry: {
				type?: unknown;
				timestamp?: unknown;
				id?: unknown;
				customType?: unknown;
				message?: { role?: unknown; customType?: unknown };
			};
			try {
				entry = JSON.parse(line);
			} catch {
				continue;
			}
			// The header carries the session id, not an entry id; the creation time below covers it.
			reachedHeader = entry.type === "session";
			if (!movesConversation(entry)) continue;
			const time = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
			if (Number.isFinite(time)) return { time, id: typeof entry.id === "string" ? entry.id : undefined };
		}
		if (reachedHeader || window >= session.size) {
			const created = session.created.getTime();
			return { time: Number.isFinite(created) ? created : Number.NEGATIVE_INFINITY, id: undefined };
		}
	}
}

/** True when the session file at `file` holds an entry with id `id`. */
async function holdsEntry(file: string, id: string, storage: SessionStorage): Promise<boolean> {
	let found = false;
	try {
		await visitEntriesFromFile(
			file,
			entry => {
				// The header's id is the session's, never an entry's.
				if (entry.type === "session" || entry.id !== id) return;
				found = true;
				return false;
			},
			storage,
		);
	} catch {
		return false;
	}
	return found;
}

/**
 * The creation time (epoch milliseconds) and session id a generated
 * `<file-safe timestamp>_<id>.jsonl` name records
 * (`2026-10-26T18-29-27-740Z_…`, the ISO time with `:` and `.` replaced);
 * `undefined` for any other name.
 */
export function parseSessionFileName(file: string): { createdAt: number; id: string } | undefined {
	const match = /^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d{3})Z_(.+)\.jsonl$/.exec(path.basename(file));
	if (!match) return undefined;
	const createdAt = Date.parse(`${match[1]}:${match[2]}:${match[3]}.${match[4]}Z`);
	return Number.isFinite(createdAt) ? { createdAt, id: match[5] } : undefined;
}

/** Options for {@link findSessionContinuation}. */
export interface FindSessionContinuationOptions {
	/**
	 * The file was asked for by its name's session id (`--resume <id>` that
	 * matched the file name, not the session the file holds): when the file
	 * now holds another session, follow the session its name records.
	 */
	matchedByFileName?: boolean;
}

/**
 * The copy of `sessionPath`'s conversation to resume, when that conversation
 * went on in other files of the same directory; `undefined` when
 * `sessionPath` itself is the copy to resume.
 *
 * A session that cannot keep writing its file (another live omp process
 * holds it, or the file changed under it) continues in a sibling whose
 * header names the old session in `continuationOf`, and that sibling can
 * move on the same way. Resuming the
 * old file again would revive the conversation as it was before the move,
 * so resume follows those links and takes the copy with the newest turn,
 * keeping `sessionPath` on a tie. A link is followed only when the copy holds
 * the newest turn of the copy it continues: when that copy went on after the
 * move (its own process kept writing it), both hold turns the other lacks,
 * so the one it continues stays the one resumed, as `sessionPath` would.
 * Forks never set `continuationOf`, so a deliberate fork is never followed.
 *
 * A file that no longer holds the session its generated name records was
 * replaced under that session, which went on in a sibling and left the file
 * as it found it (`SessionPersistenceNotice` reason `replaced`). The file
 * then holds none of that conversation, so the copies that continue the
 * session its name records are followed instead, and the file itself is
 * never returned. This applies when the file no longer reads as a session at
 * all, and, with `matchedByFileName`, when it holds another session; a file
 * named by path that holds another session resumes as that session. A file
 * without a generated name records no session id, so it is never taken as replaced.
 *
 * A continuation is named `<move time>_<id>.jsonl` and moves only after the
 * session it continues was created, so only files named after that creation
 * time are read: resuming a recent session reads almost nothing.
 */
export async function findSessionContinuation(
	sessionPath: string,
	storage: SessionStorage = new FileSessionStorage(),
	options: FindSessionContinuationOptions = {},
): Promise<SessionContinuation | undefined> {
	const target = resolveSessionFileKey(sessionPath, storage);
	const start = await scanSessionFile(target, storage, false);
	const named = parseSessionFileName(target);
	const replaced =
		named !== undefined &&
		(start ? options.matchedByFileName === true && start.id !== named.id : storage.existsSync(target));
	let rootId: string;
	let since: number;
	if (replaced) {
		rootId = named.id;
		since = named.createdAt;
	} else if (start) {
		rootId = start.id;
		since = start.created.getTime();
	} else {
		return undefined;
	}
	const continuations = await continuationsAfter(target, since, storage);
	const children = continuations.get(rootId);
	if (!children) return undefined;
	const activityOf = activityReader(storage);
	// A replaced file holds no turn of the session its name records, so every
	// copy that continues that session counts; otherwise the file is the first copy.
	const copies = replaced || !start ? [...children] : [start];
	const seen = new Set([target, ...copies.map(copy => copy.path)]);
	for (let i = 0; i < copies.length; i++) {
		const next = continuations.get(copies[i].id);
		if (!next) continue;
		const { id: newestTurn } = await activityOf(copies[i]);
		for (const copy of next) {
			if (seen.has(copy.path)) continue;
			seen.add(copy.path);
			if (newestTurn !== undefined && !(await holdsEntry(copy.path, newestTurn, storage))) continue;
			copies.push(copy);
		}
	}
	let newest = replaced ? undefined : start;
	let newestTime = newest ? (await activityOf(newest)).time : Number.NEGATIVE_INFINITY;
	for (const copy of copies) {
		const { time } = await activityOf(copy);
		// Each copy after the first holds its parent's newest turn, so a copy whose last
		// turn landed in the same millisecond still went on from it and wins the tie.
		if (time < newestTime) continue;
		newest = copy;
		newestTime = time;
	}
	if (!newest || newest.path === target) return undefined;
	// The replaced file counts as the copy the others went on from, so the notice counts the same way.
	const count = replaced ? copies.length + 1 : copies.length;
	logger.info("Resuming the newest copy of a session that continued in another file", {
		from: target,
		to: newest.path,
		copies: count,
		replaced,
	});
	return { session: newest, from: target, copies: count };
}

/** The session a resume key names, and the copy of its conversation to open (see {@link resolveResumeTarget}). */
export interface ResumeTarget {
	/** The copy to open: `match`, or the copy its conversation went on in. */
	session: SessionInfo;
	/** Set when `session` is not the session the key named; the caller reports it to the user. */
	continuation?: SessionContinuation;
}

/**
 * The session file a resume key (an id or filename prefix) opens:
 * {@link resolveResumableSession}, then the copy of that conversation to
 * resume ({@link findSessionContinuation}). `undefined` when nothing matches.
 *
 * A key that matched only a file's name asks for the session that name
 * records, so a file that now holds another session is followed to the copies
 * that continue the named one. A file that no longer reads as a session is
 * not listed at all; it is found here by its generated name, in the same
 * scopes the listing searched. Every scope is read through `storage`, and the
 * search by name reads the metadata view the listing read, reconciled once as
 * {@link resolveResumableSession} reconciles it.
 * @throws The reconciliation's error, before any scope is read, when that one
 *   reconciliation fails; no scope is read from a view it did not refresh.
 */
export async function resolveResumeTarget(
	sessionArg: string,
	cwd: string,
	sessionDir?: string,
	options: ResolveResumableSessionOptions = {},
	storage: SessionStorage = new FileSessionStorage(),
): Promise<ResumeTarget | undefined> {
	// One reconciliation serves the listing and the search by name of a key it does not list.
	const view = await reconcileResumeLookup(storage, sessionDir, options);
	const match = await resolveResumableSession(sessionArg, cwd, sessionDir, storage, view);
	const continuation = match
		? await findSessionContinuation(match.session.path, storage, {
				matchedByFileName: !match.session.id.toLowerCase().startsWith(sessionArg.toLowerCase()),
			})
		: await findUnlistedSessionContinuation(sessionArg, cwd, sessionDir, view, storage);
	const session = continuation?.session ?? match?.session;
	return session ? { session, continuation } : undefined;
}

/**
 * For a resume key that matched no listed session: the copy to resume of a
 * session whose file, found by `idPrefix` in its generated name, no longer
 * reads as a session (it was replaced; see {@link findSessionContinuation}).
 * The session listing skips such a file, but the copies that continue it
 * still name its id. Looks in `sessionDir` (else `cwd`'s default session
 * directory) and then, when the global fallback applies, in every project
 * directory, as {@link resolveResumableSession} does. A directory is listed by
 * `*.jsonl`, the pattern every storage matches, and its names are picked here.
 */
async function findUnlistedSessionContinuation(
	idPrefix: string,
	cwd: string,
	sessionDir: string | undefined,
	options: ResolveResumableSessionOptions,
	storage: SessionStorage,
): Promise<SessionContinuation | undefined> {
	const prefix = idPrefix.toLowerCase();
	if (!/^[\w-]+$/.test(prefix)) return undefined;
	const localDir = sessionDir ?? (await computeDefaultSessionDirAsync(cwd, storage));
	for (const scope of reachesOtherProjects(sessionDir, options) ? ["local", "global"] : ["local"]) {
		const files =
			scope === "local"
				? storage.listFilesSync(localDir, "*.jsonl")
				: await findSessionFiles(prefix, undefined, storage, options);
		for (const file of files) {
			if (!parseSessionFileName(file)?.id.startsWith(prefix)) continue;
			const continuation = await findSessionContinuation(file, storage, { matchedByFileName: true });
			if (continuation) return continuation;
		}
	}
	return undefined;
}

/**
 * The copy of the conversation in `sessionPath` to continue when `--continue`
 * or auto-resume picked `sessionPath` as the most recently written session
 * (or RPC `open_session` did): `undefined` when `sessionPath` itself is that copy.
 *
 * Unlike {@link findSessionContinuation}, nobody chose `sessionPath`, not
 * even through the terminal's record of its last session; it won on file
 * time, and a process writes its exit record or an idle cache refresh long
 * after its last turn, so the pick can be any copy, an older one included.
 * This looks at every copy linked to it by `continuationOf`, in both
 * directions, drops each copy a continuation of it holds entirely (the
 * continuation holds its newest turn), and takes the remaining copy with the
 * newest turn, keeping `sessionPath` on a tie. Two copies that both went on
 * after the move both remain, and the one with the later turn wins.
 */
export async function findRecentSessionContinuation(
	sessionPath: string,
	storage: SessionStorage = new FileSessionStorage(),
): Promise<SessionContinuation | undefined> {
	const target = resolveSessionFileKey(sessionPath, storage);
	const picked = await scanSessionFile(target, storage, false);
	if (!picked) return undefined;
	// Walk the links up to the first copy.
	let root = picked;
	const ancestors = new Set([root.path]);
	while (root.continuationOf) {
		const parent = await findSessionInDirectory(path.dirname(target), root.continuationOf, storage);
		if (!parent || ancestors.has(parent.path)) break;
		ancestors.add(parent.path);
		root = parent;
	}
	const continuations = await continuationsAfter(root.path, root.created.getTime(), storage);
	if (root === picked && !continuations.has(root.id)) return undefined;
	const activityOf = activityReader(storage);
	const copies = [root];
	const seen = new Set([root.path]);
	const parentOf = new Map<string, SessionInfo>();
	const remaining: SessionInfo[] = [];
	for (let i = 0; i < copies.length; i++) {
		const copy = copies[i];
		const children = (continuations.get(copy.id) ?? []).filter(child => !seen.has(child.path));
		for (const child of children) {
			seen.add(child.path);
			parentOf.set(child.path, copy);
			copies.push(child);
		}
		const { id: newestTurn } = await activityOf(copy);
		let superseded = false;
		for (const child of children) {
			if (newestTurn === undefined || (await holdsEntry(child.path, newestTurn, storage))) {
				superseded = true;
				break;
			}
		}
		if (!superseded) remaining.push(copy);
	}
	let newest = remaining.find(copy => copy.path === picked.path);
	let newestTime = newest ? (await activityOf(newest)).time : Number.NEGATIVE_INFINITY;
	for (const copy of remaining) {
		const { time } = await activityOf(copy);
		if (time <= newestTime) continue;
		newest = copy;
		newestTime = time;
	}
	if (!newest || newest.path === picked.path) return undefined;
	// How the copy taken relates to the pick: a file the pick went on in (the
	// walk up from it reaches the pick), an older copy the pick continues, or a
	// copy on another branch of the family.
	let wentOnIn = 0;
	let step: SessionInfo | undefined = newest;
	while (step && step.path !== picked.path) {
		wentOnIn++;
		step = parentOf.get(step.path);
	}
	const relation = step ? undefined : ancestors.has(newest.path) ? "earlier" : "other";
	logger.info("Continuing the copy of a session with the newest turn", {
		from: picked.path,
		to: newest.path,
		relation: relation ?? "continuation",
	});
	return { session: newest, from: picked.path, copies: relation ? 2 : wentOnIn + 1, relation };
}

/**
 * The session with id `id` in directory `dir`. A session file is named
 * `<time>_<id>.jsonl`, except one a session resumed by path keeps writing
 * (`current.jsonl`), so only files with other names are read when that name misses.
 * The directory is listed by `*.jsonl`, the pattern every storage matches, and the
 * `*_<id>.jsonl` name is picked here.
 */
async function findSessionInDirectory(
	dir: string,
	id: string,
	storage: SessionStorage,
): Promise<SessionInfo | undefined> {
	const files = storage.listFilesSync(dir, "*.jsonl");
	const namedFile = files.find(file => isNamedForSession(file, id));
	const named = namedFile
		? await scanSessionFile(resolveSessionFileKey(namedFile, storage), storage, false)
		: undefined;
	if (named?.id === id) return named;
	const otherNames = files.filter(file => !parseSessionFileName(file));
	return (await collectSessionsFromFiles(otherNames, storage, false)).find(session => session.id === id);
}

/**
 * The sessions in the directory of `sessionFile`, other than it, that continue
 * another session, keyed by the id they continue. A continuation is named
 * `<move time>_<id>.jsonl` and moves only after the session it continues was
 * created (`since`, epoch milliseconds), so only files named after that time are read.
 */
async function continuationsAfter(
	sessionFile: string,
	since: number,
	storage: SessionStorage,
): Promise<Map<string, SessionInfo[]>> {
	const after = Number.isFinite(since) ? since : Number.NEGATIVE_INFINITY;
	const self = resolveSessionFileKey(sessionFile, storage);
	const later = storage.listFilesSync(path.dirname(self), "*.jsonl").filter(file => {
		const name = parseSessionFileName(file);
		return name !== undefined && name.createdAt >= after && resolveSessionFileKey(file, storage) !== self;
	});
	const continuations = new Map<string, SessionInfo[]>();
	const linked = await filterContinuationFiles(later, storage);
	for (const session of await collectSessionsFromFiles(linked, storage, false)) {
		if (!session.continuationOf) continue;
		const siblings = continuations.get(session.continuationOf);
		if (siblings) siblings.push(session);
		else continuations.set(session.continuationOf, [session]);
	}
	return continuations;
}

/**
 * The files among `files` whose header names a session in `continuationOf`.
 * Reads only the prefix {@link scanSessionFile} takes the header from, never
 * the rest of the file. A file found not to continue anything is cached under
 * its stat identity.
 */
async function filterContinuationFiles(files: string[], storage: SessionStorage): Promise<string[]> {
	const cache = getSessionScanCache(storage);
	const continues = async (file: string): Promise<boolean> => {
		let stat: SessionStorageStat;
		try {
			stat = storage.statSync(file);
		} catch {
			return false;
		}
		for (const key of [`h\0${file}`, `s\0${file}`, `c\0${file}`]) {
			const cached = cache.get(key);
			if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
				return cached.info?.continuationOf !== undefined;
			}
		}
		let content: string;
		try {
			[content] = await storage.readTextSlices(file, SESSION_LIST_PREFIX_BYTES, 0);
		} catch {
			return false;
		}
		const header = parseSessionListHeader(content, parseJsonlLenient<Record<string, unknown>>(content));
		if (header?.continuationOf !== undefined) return true;
		cache.set(`c\0${file}`, { mtimeMs: stat.mtimeMs, size: stat.size, info: undefined });
		return false;
	};
	const keep = await mapSessionFiles(files, continues);
	return files.filter((_, i) => keep[i]);
}

/** {@link lastActivity}, read once per session file. */
function activityReader(storage: SessionStorage): (copy: SessionInfo) => Promise<SessionActivity> {
	const activities = new Map<string, SessionActivity>();
	return async copy => {
		let activity = activities.get(copy.path);
		if (!activity) {
			activity = await lastActivity(copy, storage);
			activities.set(copy.path, activity);
		}
		return activity;
	};
}

/** Creation time encoded in a `<file-safe-timestamp>_<id>.jsonl` filename (`2026-01-02T03-04-05-678Z_…`), if present. */
function sessionCreatedFromSessionPath(file: string): Date | undefined {
	const match = /^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d{3})Z_/.exec(path.basename(file));
	if (!match) return undefined;
	const created = new Date(`${match[1]}:${match[2]}:${match[3]}.${match[4]}Z`);
	return Number.isNaN(created.getTime()) ? undefined : created;
}

/** Session id embedded in a `<file-safe-timestamp>_<id>.jsonl` filename, if present. */
function sessionIdFromSessionPath(file: string): string | undefined {
	const base = path.basename(file);
	if (!base.endsWith(".jsonl")) return undefined;
	const sep = base.lastIndexOf("_");
	if (sep <= 0) return undefined;
	return base.slice(sep + 1, -".jsonl".length) || undefined;
}

/**
 * Whether `file`'s name ends in `_<id>.jsonl`, as session `id`'s generated `<file-safe-timestamp>_<id>.jsonl`
 * name does. Unlike {@link sessionIdFromSessionPath}, a bare `_<id>.jsonl` matches too.
 */
function isNamedForSession(file: string, id: string): boolean {
	return path.basename(file).endsWith(`_${id}.jsonl`);
}

/**
 * The files with each physical file kept once, in first-seen order.
 *
 * A scan that follows symlinks reaches one transcript by more than one name
 * when a symlink and the file it points at both sit inside the sessions root,
 * under one bucket or two: each name is a match, so the session would be
 * counted twice and an id-prefix lookup would report an ambiguous match.
 * `realpath` collapses the aliases onto the transcript, while a second,
 * genuinely distinct copy keeps its own entry. A name that cannot be resolved
 * (removed between the scan and this call) is kept as it is: it was listed a
 * moment ago.
 */
async function resolveStableRealPath(file: string, realDirs: Map<string, Promise<string>>): Promise<string> {
	try {
		const linkStat = await fs.promises.lstat(file);
		if (linkStat.isSymbolicLink()) return await fs.promises.realpath(file);
		// Resolve the parent directory, not the file itself: on macOS F_GETPATH on a
		// hardlink can return a sibling hardlink's path when both are probed concurrently.
		const dir = path.dirname(file);
		let realDir = realDirs.get(dir);
		if (!realDir) {
			realDir = fs.promises.realpath(dir).catch(() => path.resolve(dir));
			realDirs.set(dir, realDir);
		}
		return path.join(await realDir, path.basename(file));
	} catch {
		return path.resolve(file);
	}
}

async function dedupeRealPaths(files: readonly string[]): Promise<string[]> {
	const realDirs = new Map<string, Promise<string>>();
	// Resolved concurrently: one realpath after another dominates a listing of every project.
	const keys = await Promise.all(files.map(file => resolveStableRealPath(file, realDirs)));
	const seen = new Set<string>();
	return files.filter((_, index) => {
		if (seen.has(keys[index])) return false;
		seen.add(keys[index]);
		return true;
	});
}

/**
 * Session files matching `pattern` (a leaf pattern such as `*.jsonl`) under
 * every project bucket of `root`.
 *
 * A bucket that is itself a symlink is skipped rather than followed. Following
 * it does two things the fix must not: it lets a scan leave the sessions root
 * through a directory alias (`sessionsRoot/alias -> ../outside` would list
 * `outside/escaped.jsonl`), and it lists every session inside the real bucket
 * twice when one bucket aliases another (#5385). The leaf scan inside a real
 * bucket does follow symlinks, which is what #15878 asks for: a transcript
 * staged in as a symlink is a transcript.
 *
 * Unavailable buckets are skipped individually. Unexpected enumeration errors
 * propagate so callers can distinguish a failed scan from an empty result.
 *
 * A directory with a sibling `<name>.jsonl` is an artifact dir, not a bucket:
 * under a custom sessions root each transcript pairs with `<ts>_<id>/` beside
 * `<ts>_<id>.jsonl`, and its subagent transcripts (`<AgentId>.jsonl`,
 * `__advisor.jsonl`) are not resumable sessions. The default store has no such
 * file/directory pairs, so its buckets never hit this skip.
 */
async function scanBucketFiles(root: string, pattern: string): Promise<string[]> {
	let entries: fs.Dirent[];
	try {
		entries = await fs.promises.readdir(root, { withFileTypes: true });
	} catch (err) {
		if (isEnoent(err) || isEnotdir(err)) return [];
		throw err;
	}
	const glob = new Bun.Glob(pattern);
	// readdir already enumerated the siblings: artifact dirs are found by name,
	// without one stat per directory.
	const siblings = new Set(entries.map(entry => entry.name));
	// Buckets scan concurrently: thousands of project directories listed one
	// after another dominate every cross-project listing.
	const buckets = await Promise.all(
		entries.map(async entry => {
			if (entry.isSymbolicLink() || !entry.isDirectory()) return [];
			if (siblings.has(`${entry.name}.jsonl`)) return [];
			const dir = path.join(root, entry.name);
			try {
				return await Array.fromAsync(glob.scan({ cwd: dir, followSymlinks: true }), name => path.join(dir, name));
			} catch (err) {
				if (isEnoent(err) || isEacces(err) || hasFsCode(err, "EPERM") || isEnotdir(err)) return [];
				throw err;
			}
		}),
	);
	return buckets.flat();
}

/**
 * Files matching `pattern` in every project bucket of `root`, one name per session: the storage's own keys
 * when it lists them ({@link SessionStorage.listBucketFiles}, or its view as it stands when `reconciled`), else
 * {@link scanBucketFiles} with the names that reach one transcript through a symlink collapsed
 * ({@link dedupeRealPaths}).
 */
async function listBucketSessionFiles(
	storage: SessionStorage,
	root: string,
	pattern: string,
	options: Pick<ResolveResumableSessionOptions, "reconciled">,
): Promise<string[]> {
	if (!storage.listBucketFiles) return dedupeRealPaths(await scanBucketFiles(root, pattern));
	if (options.reconciled && storage.listBucketFilesSync) return storage.listBucketFilesSync(root, pattern);
	return storage.listBucketFiles(root, pattern);
}

/** A session file with its stat identity, before any content scan. */
export interface StatedSessionFile {
	file: string;
	stat: SessionStorageStat;
}

/**
 * Files matching `pattern` under `root`, newest mtime first. Stat-only: costs
 * one glob plus one stat per file, never a content read. Files that vanish
 * between discovery and stat are dropped.
 */
async function newestSessionFiles(
	root: string,
	pattern: string,
	storage: SessionStorage,
): Promise<StatedSessionFile[]> {
	// A pattern that crosses buckets (`*/*.jsonl`) is scanned bucket by
	// bucket, so a symlinked bucket is skipped rather than followed; a
	// pattern within one directory has no bucket level to bound.
	const slash = pattern.lastIndexOf("/");
	let files: string[];
	try {
		if (!(storage instanceof FileSessionStorage)) files = storage.listFilesSync(root, pattern);
		else if (slash >= 0) files = await scanBucketFiles(root, pattern.slice(slash + 1));
		else {
			files = await Array.fromAsync(new Bun.Glob(pattern).scan({ cwd: root, followSymlinks: true }), name =>
				path.join(root, name),
			);
		}
	} catch {
		return [];
	}
	if (slash >= 0 && storage instanceof FileSessionStorage) files = await dedupeRealPaths(files);
	return statNewestFirst(files, storage);
}

/** `files` with their stats, newest mtime first; a file gone before its stat is dropped. */
async function statNewestFirst(
	files: readonly string[],
	storage?: SessionStorage,
	dedupeAliases = false,
): Promise<StatedSessionFile[]> {
	if (storage && !(storage instanceof FileSessionStorage)) {
		const stated: StatedSessionFile[] = [];
		for (const file of dedupeAliases ? await dedupeRealPaths(files) : files) {
			try {
				stated.push({ file, stat: storage.statSync(file) });
			} catch {}
		}
		return stated.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
	}
	const stated = await mapSessionFiles(files, file =>
		fs.promises.stat(file).then(
			stat => ({ file, stat }),
			() => undefined,
		),
	);
	let found = stated.filter(entry => entry !== undefined);
	if (dedupeAliases) {
		// Symlinks to the same transcript stat to the same inode. Resolve only
		// those candidates, not every path on every all-projects open. Inodes
		// alone cannot dedupe: distinct hardlinks keep their own realpaths.
		const firstByInode = new Map<number, string>();
		const candidates = new Set<string>();
		for (const { file, stat } of found) {
			const first = firstByInode.get(stat.ino);
			if (first === undefined) firstByInode.set(stat.ino, file);
			else {
				candidates.add(first);
				candidates.add(file);
			}
		}
		if (candidates.size) {
			for (const retained of await dedupeRealPaths([...candidates])) candidates.delete(retained);
			found = found.filter(({ file }) => !candidates.has(file));
		}
	}
	return found.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
}

/** Header-level {@link SessionInfo} with status for one session file; undefined when unreadable or not a session. */
export function readSessionInfo(file: string): Promise<SessionInfo | undefined> {
	return scanSessionFile(file, new FileSessionStorage(), true);
}

/** Selects which session files {@link listRecentSessions} considers. */
export interface RecentSessionsQuery {
	/** Maximum sessions returned. */
	limit: number;
	/** One project's session directory; omitted spans every project under `sessionsRoot`. */
	sessionDir?: string;
	/** Root holding one directory per project. Default: {@link getSessionsDir}. */
	sessionsRoot?: string;
	/**
	 * Exactly these session files, one name per transcript, sparing the
	 * directory scan; `sessionDir` and `sessionsRoot` are ignored.
	 */
	files?: readonly string[];
	/** Only sessions whose activity, from creation to last write, overlaps this window. */
	window?: TimeWindow;
	/** Only sessions this client started (header `origin`); see {@link isForeignSession}. */
	origin?: SessionOrigin;
}

/**
 * Newest non-empty sessions by mtime, with lifecycle status. Stats every
 * candidate file but content-scans only until `limit` sessions are found, so
 * it stays fast across tens of thousands of sessions where
 * {@link listAllSessions} scans everything.
 */
export async function listRecentSessions(query: RecentSessionsQuery): Promise<SessionInfo[]> {
	const storage = new FileSessionStorage();
	const files = query.files ? await statNewestFirst(query.files) : await listStatedSessionFiles(query);
	const sessions: SessionInfo[] = [];
	for (const { file, stat } of files) {
		// Newest mtime first: every later file went quiet before the window opened.
		const since = query.window?.since;
		if (sessions.length >= query.limit || (since !== undefined && stat.mtimeMs < since)) break;
		// Another client's sessions are usually a few among many: rule them out on the prefix alone.
		if (query.origin !== undefined && (await readSessionOrigin(file, storage)) !== query.origin) continue;
		const info = await scanSessionFile(file, storage, true, stat);
		if (info && !isEmptySession(info) && sessionInWindow(info, query.window)) sessions.push(info);
	}
	return sessions;
}

/**
 * Top-level session files of one project directory (`sessionDir`), or of every
 * project under `sessionsRoot` (default {@link getSessionsDir}), newest mtime
 * first. Stat-only: never reads content.
 */
export function listStatedSessionFiles(where: {
	sessionDir?: string;
	sessionsRoot?: string;
}): Promise<StatedSessionFile[]> {
	const storage = new FileSessionStorage();
	if (where.sessionDir) return newestSessionFiles(where.sessionDir, "*.jsonl", storage);
	return newestSessionFiles(where.sessionsRoot ?? getSessionsDir(), "*/*.jsonl", storage);
}

/** Whether `info`'s activity, from creation (else last write) to last write, overlaps `window`. */
function sessionInWindow(info: SessionInfo, window: TimeWindow | undefined): boolean {
	const modified = info.modified.getTime();
	const created = info.created.getTime();
	return overlapsWindow(Number.isNaN(created) ? modified : created, modified, window);
}

/**
 * Every top-level session file under `sessionsRoot` (subagent transcripts
 * nested below a session are not), newest mtime first. Stat-only; unlike the
 * session listings it skips the realpath dedupe, so a transcript linked into
 * the root under two names is listed under each.
 */
export async function listSessionFiles(sessionsRoot: string = getSessionsDir()): Promise<StatedSessionFile[]> {
	try {
		return await statNewestFirst(await scanBucketFiles(sessionsRoot, "*.jsonl"));
	} catch {
		return [];
	}
}

/** One project directory summarized from its session files. */
export interface ProjectSummary {
	/** Working directory recorded by the project's newest non-empty session. */
	cwd: string;
	/** Session files in the project's directory, 0-turn empties included. */
	sessionCount: number;
	/** Newest non-empty session; its `modified` is the project's last activity. */
	latest: SessionInfo;
}

/** Where {@link listRecentProjects} looks. */
export interface RecentProjectsOptions {
	/** Root holding one directory per project. Default: {@link getSessionsDir}. */
	sessionsRoot?: string;
	/** Only sessions active within this window count: a project's `sessionCount` counts files written since `since`. */
	window?: TimeWindow;
}

/**
 * Projects by last activity, newest first. Stats every session file under
 * `sessionsRoot` but content-scans only the files needed to find each listed
 * project's newest non-empty session. Directories holding only empty sessions
 * are skipped; directories resolving to an already-listed cwd are not repeated.
 */
export async function listRecentProjects(
	limit: number,
	{ sessionsRoot = getSessionsDir(), window }: RecentProjectsOptions = {},
): Promise<ProjectSummary[]> {
	const storage = new FileSessionStorage();
	// Insertion order follows the newest-first file order, so directories come
	// out ordered by their newest session file.
	const byDir = new Map<string, StatedSessionFile[]>();
	for (const entry of await newestSessionFiles(sessionsRoot, "*/*.jsonl", storage)) {
		// Newest mtime first: every later file went quiet before the window opened.
		if (window?.since !== undefined && entry.stat.mtimeMs < window.since) break;
		const dir = path.dirname(entry.file);
		const files = byDir.get(dir);
		if (files) files.push(entry);
		else byDir.set(dir, [entry]);
	}
	const projects: ProjectSummary[] = [];
	const listed = new Set<string>();
	for (const files of byDir.values()) {
		if (projects.length >= limit) break;
		for (const { file, stat } of files) {
			const info = await scanSessionFile(file, storage, true, stat);
			if (!info || isEmptySession(info) || !sessionInWindow(info, window)) continue;
			if (info.cwd && !listed.has(info.cwd)) {
				listed.add(info.cwd);
				projects.push({ cwd: info.cwd, sessionCount: files.length, latest: info });
			}
			break;
		}
	}
	// A directory's newest file may be an empty stub; order by the activity actually listed.
	return projects.sort((a, b) => b.latest.modified.getTime() - a.latest.modified.getTime());
}

/**
 * Session files under every project directory whose session id starts with
 * `idPrefix`, located through `storage` by filename without reading content.
 * Prefixes outside `[A-Za-z0-9_-]` match nothing, so the prefix is never
 * interpreted as a glob.
 */
export async function findSessionFiles(
	idPrefix: string,
	sessionsRoot: string = getSessionsDir(),
	storage: SessionStorage = new FileSessionStorage(),
	options: Pick<ResolveResumableSessionOptions, "reconciled"> = {},
): Promise<string[]> {
	if (!/^[\w-]+$/.test(idPrefix)) return [];
	// A storage matches a name only literally or by its suffix (see `listFilesSync`), so it lists every transcript.
	const pattern = storage.listBucketFiles ? "*.jsonl" : `*_${idPrefix}*.jsonl`;
	const files = await listBucketSessionFiles(storage, sessionsRoot, pattern, options);
	// `*_` can also match an underscore inside an id; keep true id-prefix matches only.
	return files.filter(file => sessionIdFromSessionPath(file)?.startsWith(idPrefix));
}

/** The one form a caller-chosen session id may take: a lowercase UUID. */
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A caller-chosen id for a new session that is not a lowercase UUID, or that a session already carries. */
export class SessionIdError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SessionIdError";
	}
}

/**
 * Fail unless `sessionId` is a lowercase UUID. Lookups that may also create the session check it first, so an id
 * prefix never opens another session.
 * @throws SessionIdError naming the malformed id.
 */
export function assertSessionIdFormat(sessionId: string): void {
	if (!SESSION_ID_RE.test(sessionId)) {
		throw new SessionIdError(`Session id ${JSON.stringify(sessionId)} is not a lowercase UUID.`);
	}
}

/**
 * Decide whether to resume an exact caller-chosen id or create it. Check the named directory before scanning
 * all project buckets of `storage`; `resume` controls which hits may be opened, never where collisions are rejected.
 * Both checks read `storage`'s metadata view after one reconciliation ({@link SessionStorage.reconcile}), which
 * `options.reconciled` skips, so an id another process saved since is found in `sessionDir` too, a custom directory
 * outside every project bucket included.
 * @throws SessionIdError for a malformed id, a saved session outside the allowed scope, or an unwritten live session.
 * @throws The reconciliation's error, before either check, so no id is taken on a view that could not be refreshed.
 */
export async function resolveExplicitSessionId(
	sessionId: string,
	options: Pick<ResolveResumableSessionOptions, "reconciled"> & {
		sessionDir?: string;
		resume: "never" | "local" | "global";
	},
	storage: SessionStorage = new FileSessionStorage(),
): Promise<"resume" | "create"> {
	assertSessionIdFormat(sessionId);
	const { sessionDir, resume } = options;
	if (!options.reconciled) await storage.reconcile?.();
	if (
		sessionDir !== undefined &&
		storage.listFilesSync(sessionDir, "*.jsonl").some(file => isNamedForSession(file, sessionId))
	) {
		if (resume !== "never") return "resume";
	} else if (
		(await findSessionFiles(sessionId, undefined, storage, { reconciled: true })).some(
			file => sessionIdFromSessionPath(file) === sessionId,
		)
	) {
		if (resume === "global") return "resume";
	} else if (isSessionLeaseHeld(sessionId) !== true) {
		return "create";
	}
	throw new SessionIdError(`Session id ${sessionId} is already in use.`);
}

/**
 * Get recent sessions for display in the welcome screen.
 *
 * Deliberately avoids {@link scanSessionDir}'s full-directory content scan
 * (multi-hundred-ms with thousands of sessions): lists files, sorts by mtime,
 * and resolves names for the newest `limit` files from the history.db title
 * index. Files without an indexed title (legacy sessions, branch/fork copies)
 * fall back to a per-file header scan whose title — when present — is
 * backfilled into the index so the next launch skips the read.
 */
export async function getRecentSessions(
	sessionDir: string,
	limit = 4,
	storage: SessionStorage = new FileSessionStorage(),
): Promise<RecentSessionInfo[]> {
	// The index is keyed by real session ids; in-memory test storages must not
	// touch the process-wide history.db.
	const useIndex = storage instanceof FileSessionStorage;
	const recent: RecentSessionInfo[] = [];
	for (const { file, stat } of await newestSessionFiles(sessionDir, "*.jsonl", storage)) {
		if (recent.length >= limit) break;
		const id = useIndex ? sessionIdFromSessionPath(file) : undefined;
		const indexed = id ? lookupSessionTitle(id) : undefined;
		if (indexed) {
			recent.push({ path: file, name: indexed, timeAgo: formatTimeAgo(stat.mtime) });
			continue;
		}
		const info = await scanSessionFile(file, storage, true, stat);
		if (!info || isForeignSession(info) || isEmptySession(info)) continue;
		const title = sanitizeSessionName(info.title);
		if (useIndex && title && info.id) recordSessionTitle(info.id, title);
		recent.push({ path: file, name: sessionDisplayName(info), timeAgo: formatTimeAgo(info.modified) });
	}
	return recent;
}

function sessionMatchesResumeArg(session: SessionInfo, sessionArg: string): boolean {
	const normalizedArg = sessionArg.toLowerCase();
	const normalizedId = session.id.toLowerCase();
	if (normalizedId.startsWith(normalizedArg)) {
		return true;
	}

	const fileName = path.basename(session.path, ".jsonl").toLowerCase();
	if (fileName.startsWith(normalizedArg)) {
		return true;
	}

	const separator = fileName.lastIndexOf("_");
	if (separator < 0) {
		return false;
	}

	const fileSessionId = fileName.slice(separator + 1);
	return fileSessionId.startsWith(normalizedArg);
}

/** Controls the cross-directory part of a resumable session lookup. */
export interface ResolveResumableSessionOptions {
	/** Search default global session buckets after the active/custom session directory misses. */
	allowGlobalFallback?: boolean;
	/**
	 * The caller already brought `storage`'s synchronous metadata view up to date in this request
	 * ({@link SessionStorage.reconcile}), so the lookup reads that view without reconciling it again.
	 * Default: a lookup that can reach other projects, or that checks an explicit id, reconciles it first.
	 */
	reconciled?: boolean;
}

function isSessionStorage(value: SessionStorage | ResolveResumableSessionOptions): value is SessionStorage {
	return "listFilesSync" in value;
}

/** Whether a lookup can reach other projects: without `sessionDir`, or with `allowGlobalFallback`. */
function reachesOtherProjects(sessionDir: string | undefined, options: ResolveResumableSessionOptions): boolean {
	return !sessionDir || options.allowGlobalFallback === true;
}

/**
 * The session a resume key (an id, id prefix, or file name prefix) names: first in `sessionDir` (else `cwd`'s
 * default session directory), then, without `sessionDir` or with `allowGlobalFallback`, in every project directory,
 * each read through `storage`. An explicit key also opens {@link isForeignSession}s, which the listings hide.
 *
 * A lookup that can reach other projects reads both scopes from one metadata view, reconciled first unless
 * `options.reconciled`: a session another process saved in the local directory since the last reconciliation wins
 * over a newer match in another project, as one saved before it does. When that reconciliation fails, the lookup
 * finds no session, as a failed listing across projects finds none: it reads no directory and does not retry.
 */
export async function resolveResumableSession(
	sessionArg: string,
	cwd: string,
	sessionDir?: string,
	storageOrOptions: SessionStorage | ResolveResumableSessionOptions = new FileSessionStorage(),
	options: ResolveResumableSessionOptions = {},
): Promise<ResolvedSessionMatch | undefined> {
	const storage = isSessionStorage(storageOrOptions) ? storageOrOptions : new FileSessionStorage();
	const resolvedOptions = isSessionStorage(storageOrOptions) ? options : storageOrOptions;
	let view: ResolveResumableSessionOptions;
	try {
		view = await reconcileResumeLookup(storage, sessionDir, resolvedOptions);
	} catch {
		return undefined;
	}
	const localSessionDir = sessionDir ?? (await computeDefaultSessionDirAsync(cwd, storage));
	const localSessions = await scanSessionDir(localSessionDir, storage, true);
	const localMatch = localSessions.find(session => sessionMatchesResumeArg(session, sessionArg));
	if (localMatch) {
		return { session: localMatch, scope: "local" };
	}

	if (!reachesOtherProjects(sessionDir, view)) {
		return undefined;
	}

	const globalSessions = await scanAllSessions(storage, getSessionsDir(), view);
	const globalMatch = globalSessions.find(session => sessionMatchesResumeArg(session, sessionArg));
	if (!globalMatch) {
		return undefined;
	}

	return { session: globalMatch, scope: "global" };
}

/**
 * `options` for a resume-key lookup through `storage`, with its metadata view reconciled once
 * ({@link SessionStorage.reconcile}) and `reconciled` set when the lookup can reach other projects and the caller
 * has not reconciled it.
 * @throws The reconciliation's error.
 */
async function reconcileResumeLookup(
	storage: SessionStorage,
	sessionDir: string | undefined,
	options: ResolveResumableSessionOptions,
): Promise<ResolveResumableSessionOptions> {
	const globalToo = reachesOtherProjects(sessionDir, options);
	if (options.reconciled || !globalToo || !storage.reconcile) return options;
	await storage.reconcile();
	return { ...options, reconciled: true };
}
