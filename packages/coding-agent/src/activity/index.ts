import { activityOneLine, compareActivityRows, toolCallSummary } from "../modes/view-model/overlays/agent-activity";
import type { Stats } from "node:fs";
import * as fs from "node:fs/promises";
import type { TranscriptFileIdentity } from "@oh-my-pi/pi-wire";
import type { AgentActivityRow, AgentActivityQuery } from "../modes/view-model/overlays/agent-activity";
export type {
	AgentActivityRow,
	AgentActivityQuery,
	AgentActivityKind,
	AgentActivityStatus,
} from "../modes/view-model/overlays/agent-activity";
export { activityRowsFromProgress } from "../modes/view-model/overlays/agent-activity";

export interface AgentActivityTranscript {
	text: string;
	newSize: number;
	error?: string;
	/** The host file read; sent back with each read that continues from this one. */
	file?: TranscriptFileIdentity;
}

export interface AgentActivityRemote {
	readTranscript(
		agentId: string,
		fromByte: number,
		options?: { atRecordStart?: boolean; file?: TranscriptFileIdentity },
	): Promise<AgentActivityTranscript | null>;
}

interface TranscriptState {
	path?: string;
	offset: number;
	/** `offset` may fall inside a line: the next read drops the text before its first newline. */
	midLine?: boolean;
	/** `offset` is a tail picked from an end and not read yet, in this sync or an earlier one. */
	unreadTail?: boolean;
	/** The host file `offset` came from: the last remote read consumed, or the probe or reply that picked the tail. */
	file?: TranscriptFileIdentity;
	mtimeMs: number;
	pending: string;
	rows: AgentActivityRow[];
	toolRows: Map<string, AgentActivityRow>;
}

interface ActivityMessage {
	role?: string;
	timestamp?: number;
	content?: unknown;
	toolCallId?: string;
	toolName?: string;
	isError?: boolean;
	customType?: string;
	details?: unknown;
}

const INITIAL_TAIL_BYTES = 256 * 1024;
/** A sync starts a rewritten remote transcript over at most this often; the next sync goes on from there. */
const MAX_START_OVERS = 3;
const MAX_ROWS_PER_AGENT = 256;
const DEFAULT_QUERY_LIMIT = 200;
const MAX_QUERY_LIMIT = 2_000;

function recordOf(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function timestampOf(value: unknown, fallback: number): number {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value !== "string") return fallback;
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : fallback;
}

function textContent(content: unknown): string {
	if (typeof content === "string") return activityOneLine(content);
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const blockValue of content) {
		const block = recordOf(blockValue);
		if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
	}
	return activityOneLine(parts.join(" "));
}

function sameRow(a: AgentActivityRow, b: AgentActivityRow): boolean {
	return (
		a.id === b.id &&
		a.agentId === b.agentId &&
		a.timestamp === b.timestamp &&
		a.kind === b.kind &&
		a.title === b.title &&
		a.summary === b.summary &&
		a.summaryIsToolIntent === b.summaryIsToolIntent &&
		a.status === b.status &&
		a.entryId === b.entryId &&
		a.toolCallId === b.toolCallId &&
		a.toolName === b.toolName &&
		a.from === b.from &&
		a.to === b.to &&
		a.replyTo === b.replyTo &&
		a.source === b.source
	);
}

function sameRows(current: readonly AgentActivityRow[] | undefined, next: readonly AgentActivityRow[]): boolean {
	if (!current) return next.length === 0;
	if (current.length !== next.length) return false;
	for (let index = 0; index < next.length; index++) {
		if (!sameRow(current[index]!, next[index]!)) return false;
	}
	return true;
}

function sameSet<T>(a: ReadonlySet<T> | undefined, b: ReadonlySet<T> | undefined): boolean {
	if (a === b) return true;
	if (!a || !b || a.size !== b.size) return false;
	for (const value of a) if (!b.has(value)) return false;
	return true;
}

/** Lower-cased search haystack per row; rows' text fields never change after creation. */
const searchTextCache = new WeakMap<AgentActivityRow, string>();

function searchTextOf(row: AgentActivityRow): string {
	let text = searchTextCache.get(row);
	if (text === undefined) {
		text = `${row.agentId} ${row.title} ${row.summary} ${row.from ?? ""} ${row.to ?? ""}`.toLowerCase();
		searchTextCache.set(row, text);
	}
	return text;
}

function toolBlocks(content: unknown): Array<{ id: string; name: string; args: unknown }> {
	if (!Array.isArray(content)) return [];
	const calls: Array<{ id: string; name: string; args: unknown }> = [];
	for (const blockValue of content) {
		const block = recordOf(blockValue);
		if (block?.type !== "toolCall" || typeof block.id !== "string" || typeof block.name !== "string") continue;
		calls.push({ id: block.id, name: block.name, args: block.arguments });
	}
	return calls;
}

/**
 * Insert-or-replace by id without sorting; `#consume` sorts and trims via
 * {@link trimRows} once per batch and whenever a backlog doubles the bound.
 */
function upsertRow(rows: AgentActivityRow[], index: Map<string, number>, row: AgentActivityRow): void {
	const existing = index.get(row.id);
	if (existing !== undefined) rows[existing] = row;
	else {
		index.set(row.id, rows.length);
		rows.push(row);
	}
}

function trimRows(state: TranscriptState): void {
	state.rows.sort(compareActivityRows);
	if (state.rows.length <= MAX_ROWS_PER_AGENT) return;
	state.rows.splice(0, state.rows.length - MAX_ROWS_PER_AGENT);
	const retained = new Set(state.rows.map(row => row.id));
	for (const [toolCallId, row] of state.toolRows) {
		if (!retained.has(row.id)) state.toolRows.delete(toolCallId);
	}
}

/** Row position by id, rebuilt after {@link trimRows} reorders the rows. */
function rowIndex(rows: readonly AgentActivityRow[]): Map<string, number> {
	const index = new Map<string, number>();
	for (let position = 0; position < rows.length; position++) index.set(rows[position]!.id, position);
	return index;
}

/** Point `state` at the unread bounded tail of the transcript that `end` (a probe or a reply) found the end of. */
function seekTail(state: TranscriptState, end: AgentActivityTranscript): void {
	state.offset = Math.max(0, end.newSize - INITIAL_TAIL_BYTES);
	state.midLine = state.offset > 0;
	state.unreadTail = true;
	state.pending = "";
	state.file = end.file;
}

interface QueryCacheEntry {
	revision: number;
	query: AgentActivityQuery;
	rows: AgentActivityRow[];
}

/** One agent's sync in flight, and the one queued behind it that every later request joins. */
interface AgentSync {
	done: Promise<void>;
	next?: { sessionFile: string | null | undefined; done: Promise<void> };
}

export class AgentActivityIndex {
	#states = new Map<string, TranscriptState>();
	#liveRows = new Map<string, AgentActivityRow[]>();
	#listeners = new Set<() => void>();
	#remote: AgentActivityRemote | undefined;
	#extensionTool: ((agentId: string, toolName: string) => boolean) | undefined;
	/** Bumped on every change; keys the merged-row and query caches. */
	#revision = 0;
	#mergedRevision = -1;
	#merged = new Map<string, AgentActivityRow[]>();
	#queryCache: QueryCacheEntry | undefined;
	#syncs = new Map<string, AgentSync>();

	/**
	 * `extensionTool`: whether an agent runs a tool name as a same-named extension tool, not the built-in. Without
	 * an answer (no live session), a `context_notes` call is taken for the built-in notebook and keeps its args out.
	 */
	constructor(options?: {
		remote?: AgentActivityRemote;
		extensionTool?: (agentId: string, toolName: string) => boolean;
	}) {
		this.#remote = options?.remote;
		this.#extensionTool = options?.extensionTool;
	}

	onChange(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	setLive(agentId: string, rows: readonly AgentActivityRow[]): void {
		if (sameRows(this.#liveRows.get(agentId), rows)) return;
		const next = [...rows];
		if (next.length > 0) this.#liveRows.set(agentId, next);
		else this.#liveRows.delete(agentId);
		this.#notify();
	}

	/**
	 * Read `agentId`'s new transcript records. One sync per agent runs at a time: a request made while one is in
	 * flight runs after it, later requests join that queued run (with the latest session file), and each promise
	 * settles once the run it waits for has finished.
	 */
	sync(agentId: string, sessionFile?: string | null): Promise<void> {
		const running = this.#syncs.get(agentId);
		if (!running) return this.#startSync(agentId, sessionFile);
		if (running.next) {
			running.next.sessionFile = sessionFile;
			return running.next.done;
		}
		const next: NonNullable<AgentSync["next"]> = { sessionFile, done: Promise.resolve() };
		next.done = running.done.catch(() => {}).then(() => this.#startSync(agentId, next.sessionFile));
		running.next = next;
		return next.done;
	}

	#startSync(agentId: string, sessionFile: string | null | undefined): Promise<void> {
		const run: AgentSync = { done: Promise.resolve() };
		// The slot is published before the first read, so a sync the reader asks for queues behind this one.
		run.done = Promise.resolve()
			.then(() => this.#syncOnce(agentId, sessionFile))
			.finally(() => {
				// A queued run takes the slot when it starts.
				if (!run.next && this.#syncs.get(agentId) === run) this.#syncs.delete(agentId);
			});
		this.#syncs.set(agentId, run);
		return run.done;
	}

	async #syncOnce(agentId: string, sessionFile: string | null | undefined): Promise<void> {
		if (this.#remote) {
			await this.#syncRemote(agentId);
			return;
		}
		if (!sessionFile) return;
		await this.#syncLocal(agentId, sessionFile);
	}

	/** Test/diag helper: number of toolCallId mappings retained for an agent. */
	retainedToolMappings(agentId: string): number {
		return this.#states.get(agentId)?.toolRows.size ?? 0;
	}

	recent(agentId: string, limit = 12): AgentActivityRow[] {
		return this.#mergedRows(agentId).slice(-Math.max(0, limit));
	}

	/** Persisted rows merged with live rows, sorted; memoized per revision. Callers must not mutate. */
	#mergedRows(agentId: string): AgentActivityRow[] {
		if (this.#mergedRevision !== this.#revision) {
			this.#merged.clear();
			this.#mergedRevision = this.#revision;
		}
		let merged = this.#merged.get(agentId);
		if (merged) return merged;
		const persisted = this.#states.get(agentId)?.rows ?? [];
		const live = this.#liveRows.get(agentId) ?? [];
		if (live.length === 0) {
			merged = persisted.slice();
		} else {
			const liveKeys = new Set(live.map(row => `${row.kind}:${row.toolName ?? row.title}:${row.summary}`));
			merged = persisted.filter(row => !liveKeys.has(`${row.kind}:${row.toolName ?? row.title}:${row.summary}`));
			merged.push(...live);
			merged.sort(compareActivityRows);
		}
		this.#merged.set(agentId, merged);
		return merged;
	}

	query(query: AgentActivityQuery = {}): AgentActivityRow[] {
		const cached = this.#queryCache;
		if (
			cached &&
			cached.revision === this.#revision &&
			cached.query.search === query.search &&
			cached.query.limit === query.limit &&
			cached.query.before?.timestamp === query.before?.timestamp &&
			cached.query.before?.id === query.before?.id &&
			sameSet(cached.query.agentIds, query.agentIds) &&
			sameSet(cached.query.kinds, query.kinds)
		) {
			return cached.rows.slice();
		}
		const search = query.search?.trim().toLowerCase();
		const rows: AgentActivityRow[] = [];
		const ids = new Set([...this.#states.keys(), ...this.#liveRows.keys()]);
		for (const agentId of ids) {
			if (query.agentIds && !query.agentIds.has(agentId)) continue;
			for (const row of this.#mergedRows(agentId).slice(-MAX_ROWS_PER_AGENT)) {
				if (query.kinds && !query.kinds.has(row.kind)) continue;
				if (query.before) {
					const afterCursor =
						row.timestamp > query.before.timestamp ||
						(row.timestamp === query.before.timestamp && row.id >= query.before.id);
					if (afterCursor) continue;
				}
				if (search && !searchTextOf(row).includes(search)) continue;
				rows.push(row);
			}
		}
		rows.sort(compareActivityRows);
		const limit = Math.max(0, Math.min(MAX_QUERY_LIMIT, query.limit ?? DEFAULT_QUERY_LIMIT));
		const result = rows.slice(-limit);
		// Snapshot the filter sets: callers may reuse and mutate them.
		this.#queryCache = {
			revision: this.#revision,
			query: {
				...query,
				agentIds: query.agentIds && new Set(query.agentIds),
				kinds: query.kinds && new Set(query.kinds),
				before: query.before && { ...query.before },
			},
			rows: result,
		};
		return result.slice();
	}

	clear(): void {
		this.#states.clear();
		this.#liveRows.clear();
		this.#notify();
	}

	async #syncLocal(agentId: string, sessionFile: string): Promise<void> {
		let stat: Stats;
		try {
			stat = await fs.stat(sessionFile);
		} catch {
			return;
		}
		let state = this.#states.get(agentId);
		if (
			!state ||
			state.path !== sessionFile ||
			stat.size < state.offset ||
			(stat.size === state.offset && stat.mtimeMs !== state.mtimeMs)
		) {
			const hadRows = (state?.rows.length ?? 0) > 0;
			const offset = Math.max(0, stat.size - INITIAL_TAIL_BYTES);
			state = {
				path: sessionFile,
				offset,
				midLine: offset > 0,
				mtimeMs: 0,
				pending: "",
				rows: [],
				toolRows: new Map(),
			};
			this.#states.set(agentId, state);
			// The rotated transcript's rows are gone even if the new one yields none.
			if (hadRows) this.#notify();
		}
		if (stat.size === state.offset && stat.mtimeMs === state.mtimeMs) return;
		const start = state.offset;
		let text: string;
		try {
			text = await Bun.file(sessionFile).slice(start, stat.size).text();
		} catch {
			return;
		}
		state.offset = stat.size;
		state.mtimeMs = stat.mtimeMs;
		this.#consume(agentId, state, text);
	}

	async #syncRemote(agentId: string): Promise<void> {
		let state = this.#states.get(agentId);
		if (!state) {
			state = { offset: 0, mtimeMs: 0, pending: "", rows: [], toolRows: new Map() };
			this.#states.set(agentId, state);
			// Probe once so historical sessions start at the same bounded tail as local files.
			const end = await this.#remoteEnd(agentId);
			if (!end) return;
			seekTail(state, end);
		}
		for (let startOvers = 0; ; startOvers++) {
			// Each read names the file its offset came from, also at byte 0, so the host starts it over when the
			// transcript is now another file. Only an offset that ends a whole record read also asks the host to check
			// a record still ends there; a tail read starts inside a record on purpose. Each reply is compared with
			// `from`, the offset its own request sent.
			const from = state.offset;
			const file = state.file;
			const atRecordStart = from > 0 && !state.midLine && state.pending === "";
			let result: AgentActivityTranscript | null | undefined;
			try {
				result = await this.#remote?.readTranscript(agentId, from, { atRecordStart, file });
			} catch {
				return;
			}
			if (!result || result.error) return;
			// The host's start-over answer names no file; its answer for an empty transcript, at byte 0 too, names one.
			const startedOver = (file !== undefined || atRecordStart) && result.newSize === 0 && !result.file;
			// An unread tail is read once the transcript ends past it (from byte 0, any end will do): a transcript that
			// ends at or before it had none of it read. Any other offset is read up to an end that is not below it.
			const taken =
				!startedOver && (state.unreadTail ? from === 0 || result.newSize > from : result.newSize >= from);
			if (taken) {
				if (result.newSize === from && !result.text) return;
				this.#consume(agentId, state, result.text);
				state.offset = result.newSize;
				state.unreadTail = false;
				state.file = result.file;
				return;
			}
			if (startOvers === MAX_START_OVERS) return;
			// A start-over found the transcript rewritten, not emptied: probe its end, so the rewritten transcript is
			// read from the same bounded tail as a first read, not from its first byte. Any other reply found the end
			// itself, lower each time.
			const end = startedOver ? await this.#remoteEnd(agentId) : result;
			if (!end) return;
			const hadRows = state.rows.length > 0;
			state.rows = [];
			state.toolRows.clear();
			seekTail(state, end);
			// The replaced transcript's rows are gone even if the new tail yields none.
			if (hadRows) this.#notify();
		}
	}

	/** The end and file of `agentId`'s host transcript: the host answers a read past the end with the end. */
	async #remoteEnd(agentId: string): Promise<AgentActivityTranscript | undefined> {
		let probe: AgentActivityTranscript | null | undefined;
		try {
			probe = await this.#remote?.readTranscript(agentId, Number.MAX_SAFE_INTEGER);
		} catch {
			return undefined;
		}
		return probe && !probe.error ? probe : undefined;
	}

	#consume(agentId: string, state: TranscriptState, chunk: string): void {
		let text = state.pending + chunk;
		if (state.midLine) {
			// Until the line the read started inside of ends, nothing read is a whole line.
			const newline = text.indexOf("\n");
			state.midLine = newline < 0;
			text = newline < 0 ? "" : text.slice(newline + 1);
		}
		const complete = text.endsWith("\n");
		const lines = text.split("\n");
		state.pending = complete ? "" : (lines.pop() ?? "");
		let changed = false;
		let index = rowIndex(state.rows);
		for (const line of lines) {
			if (!line.trim()) continue;
			let entry: Record<string, unknown> | undefined;
			try {
				entry = recordOf(JSON.parse(line));
			} catch {
				continue;
			}
			if (entry?.type !== "message" || typeof entry.id !== "string") continue;
			const message = recordOf(entry.message) as ActivityMessage | undefined;
			if (!message) continue;
			const timestamp = timestampOf(message.timestamp, timestampOf(entry.timestamp, Date.now()));
			if (message.role === "assistant") {
				const response = textContent(message.content);
				if (response) {
					upsertRow(state.rows, index, {
						id: `${agentId}:response:${entry.id}`,
						agentId,
						timestamp,
						kind: "response",
						title: "Response",
						summary: response,
						status: message.isError ? "error" : "success",
						entryId: entry.id,
						source: "transcript",
					});
					changed = true;
				}
				for (const call of toolBlocks(message.content)) {
					const row: AgentActivityRow = {
						id: `${agentId}:tool:${call.id}`,
						agentId,
						timestamp,
						kind: "tool",
						title: call.name,
						// A `context_notes` call is the built-in notebook unless the agent runs an extension's tool.
						...toolCallSummary(
							call.name,
							call.args,
							call.name === "context_notes" && this.#extensionTool?.(agentId, call.name) !== true,
						),
						status: "pending",
						entryId: entry.id,
						toolCallId: call.id,
						toolName: call.name,
						source: "transcript",
					};
					state.toolRows.set(call.id, row);
					upsertRow(state.rows, index, row);
					changed = true;
				}
				// A backlog may hold far more rows than are kept: trim as it grows, not once at the end.
				if (state.rows.length >= MAX_ROWS_PER_AGENT * 2) {
					trimRows(state);
					index = rowIndex(state.rows);
				}
				continue;
			}
			if (message.role === "toolResult" && typeof message.toolCallId === "string") {
				const row = state.toolRows.get(message.toolCallId);
				if (!row) continue;
				row.status = message.isError ? "error" : "success";
				row.timestamp = Math.max(row.timestamp, timestamp);
				if (!index.has(row.id)) upsertRow(state.rows, index, row);
				state.toolRows.delete(message.toolCallId);
				changed = true;
			}
		}
		if (!changed) return;
		trimRows(state);
		this.#notify();
	}

	#notify(): void {
		this.#revision++;
		for (const listener of this.#listeners) listener();
	}
}
