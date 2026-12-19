import type { ImageContent } from "@oh-my-pi/pi-ai";
import type { AgentProgress } from "@oh-my-pi/pi-wire";
import type { OutputMeta } from "../output-meta-format";
import type { ToolCommandRenderDispatch } from "./tool-commands";
import { parseConfiguredThinkingLevel } from "../../thinking/levels";
import { type ConfiguredThinkingLevel } from "../../utils/render-utils";

/** Runtime backend that an eval cell dispatches to. */
export type EvalLanguage = "python" | "js";

export interface EvalStatusRecord {
	op: string;
	[key: string]: unknown;
}

export type EvalStatusOutcome = {
	hasError?: boolean;
	error?: string;
	mode?: string;
	code?: number;
};

export type EvalAgentStatus = AgentProgress["status"];

type EvalPreludeStatusFields = {
	detail?: string;
	chars?: number;
};

interface EvalStatusFields {
	read: { path?: string; chars?: number; bytes?: number; preview?: string };
	write: { path?: string; chars?: number; bytes?: number };
	writefile: { path?: string; bytes?: number };
	env: { count?: number; keys?: string[]; key?: string; value?: unknown; action?: "set" | "get" };
	grep: { pattern?: string; path?: string; count?: number };
	glob: { pattern?: string; count?: number; matches?: string[] };
	run: { cmd?: string; output?: string; shellJobNotice?: string };
	todo: { chars?: number; committed?: boolean };
	tool_define: { name?: string; params?: string[] };
	log: { message?: string };
	phase: { title?: string };
	output: {
		id?: string;
		path?: string;
		chars?: number;
		count?: number;
		total_chars?: number;
		not_found?: string[];
		available_count?: number;
	};
	pip: { args?: string; installed?: string[]; exit_code?: number };
	cd: { path?: string };
	pwd: { path?: string };
	ls: { path?: string; count?: number };
	time: { elapsed_ms?: number };
	timeit: { loops?: number; total_ms?: number };
	reset: {};
	workpool: { action?: "create" | "push" | "close"; pool?: string; count?: number };
	mcp_progress: { id?: string; tool?: string; progress?: number; total?: number; message?: string };
	web_search: { query?: string; chars?: number };
	agent: {
		id?: string;
		agent?: string;
		status?: EvalAgentStatus;
		description?: string;
		taskPreview?: string;
		stage?: string;
		currentTool?: string;
		currentToolIntent?: string;
		currentToolArgs?: string;
		currentToolArgsKey?: string;
		toolCount?: number;
		requests?: number;
		tokens?: number;
		contextTokens?: number;
		contextWindow?: number;
		completionPercent?: number;
		cost?: number;
		durationMs?: number;
		resolvedModel?: string;
		resolvedModelIdentity?: string;
		resolvedThinkingLevel?: ConfiguredThinkingLevel;
		[field: string]: unknown;
	};
	"timeout-pause": { deferExternalAbort?: boolean };
	"timeout-resume": { deferExternalAbort?: boolean };
	archive: EvalPreludeStatusFields;
	browser: EvalPreludeStatusFields;
	commit: EvalPreludeStatusFields;
	computer: EvalPreludeStatusFields;
	dsm: EvalPreludeStatusFields;
	ratchet: EvalPreludeStatusFields;
}

export type EvalStatusOp = keyof EvalStatusFields;

export type EvalStatusEvent = {
	[Op in EvalStatusOp]: { op: Op } & EvalStatusOutcome & EvalStatusFields[Op];
}[EvalStatusOp];

export type EvalStatusEventOf<Op extends EvalStatusOp> = Extract<EvalStatusEvent, { op: Op }>;

function text(record: EvalStatusRecord, key: string): string | undefined {
	const value = record[key];
	return typeof value === "string" ? value : undefined;
}

function finite(record: EvalStatusRecord, key: string): number | undefined {
	const value = record[key];
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function flag(record: EvalStatusRecord, key: string): boolean | undefined {
	const value = record[key];
	return typeof value === "boolean" ? value : undefined;
}

function texts(record: EvalStatusRecord, key: string): string[] | undefined {
	const value = record[key];
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : undefined;
}

const AGENT_STATUS: { readonly [Status in EvalAgentStatus]: Status } = {
	pending: "pending",
	running: "running",
	completed: "completed",
	failed: "failed",
	aborted: "aborted",
};
const AGENT_STATUSES = Object.values(AGENT_STATUS);

function outcome(record: EvalStatusRecord): EvalStatusOutcome {
	return {
		hasError: flag(record, "hasError"),
		error: text(record, "error"),
		mode: text(record, "mode"),
		code: finite(record, "code"),
	};
}

function prelude(record: EvalStatusRecord): EvalStatusOutcome & EvalPreludeStatusFields {
	return { ...outcome(record), detail: text(record, "detail"), chars: finite(record, "chars") };
}

const STATUS_PARSERS: { readonly [Op in EvalStatusOp]: (record: EvalStatusRecord) => EvalStatusEventOf<Op> } = {
	read: r => ({
		op: "read",
		...outcome(r),
		path: text(r, "path"),
		chars: finite(r, "chars"),
		bytes: finite(r, "bytes"),
		preview: text(r, "preview"),
	}),
	write: r => ({
		op: "write",
		...outcome(r),
		path: text(r, "path"),
		chars: finite(r, "chars"),
		bytes: finite(r, "bytes"),
	}),
	writefile: r => ({ op: "writefile", ...outcome(r), path: text(r, "path"), bytes: finite(r, "bytes") }),
	env: r => ({
		op: "env",
		...outcome(r),
		count: finite(r, "count"),
		keys: texts(r, "keys"),
		key: text(r, "key"),
		value: r.value,
		action: r.action === "set" || r.action === "get" ? r.action : undefined,
	}),
	grep: r => ({
		op: "grep",
		...outcome(r),
		pattern: text(r, "pattern"),
		path: text(r, "path"),
		count: finite(r, "count"),
	}),
	glob: r => ({
		op: "glob",
		...outcome(r),
		pattern: text(r, "pattern"),
		count: finite(r, "count"),
		matches: texts(r, "matches"),
	}),
	run: r => ({
		op: "run",
		...outcome(r),
		cmd: text(r, "cmd"),
		output: text(r, "output"),
		shellJobNotice: text(r, "shellJobNotice"),
	}),
	todo: r => ({ op: "todo", ...outcome(r), chars: finite(r, "chars"), committed: flag(r, "committed") }),
	tool_define: r => ({ op: "tool_define", ...outcome(r), name: text(r, "name"), params: texts(r, "params") }),
	log: r => ({ op: "log", ...outcome(r), message: text(r, "message") }),
	phase: r => ({ op: "phase", ...outcome(r), title: text(r, "title") }),
	output: r => ({
		op: "output",
		...outcome(r),
		id: text(r, "id"),
		path: text(r, "path"),
		chars: finite(r, "chars"),
		count: finite(r, "count"),
		total_chars: finite(r, "total_chars"),
		not_found: texts(r, "not_found"),
		available_count: finite(r, "available_count"),
	}),
	pip: r => ({
		op: "pip",
		...outcome(r),
		args: text(r, "args"),
		installed: texts(r, "installed"),
		exit_code: finite(r, "exit_code"),
	}),
	cd: r => ({ op: "cd", ...outcome(r), path: text(r, "path") }),
	pwd: r => ({ op: "pwd", ...outcome(r), path: text(r, "path") }),
	ls: r => ({ op: "ls", ...outcome(r), path: text(r, "path"), count: finite(r, "count") }),
	time: r => ({ op: "time", ...outcome(r), elapsed_ms: finite(r, "elapsed_ms") }),
	timeit: r => ({ op: "timeit", ...outcome(r), loops: finite(r, "loops"), total_ms: finite(r, "total_ms") }),
	reset: r => ({ op: "reset", ...outcome(r) }),
	workpool: r => ({
		op: "workpool",
		...outcome(r),
		action: r.action === "create" || r.action === "push" || r.action === "close" ? r.action : undefined,
		pool: text(r, "pool"),
		count: finite(r, "count"),
	}),
	mcp_progress: r => ({
		op: "mcp_progress",
		...outcome(r),
		id: text(r, "id"),
		tool: text(r, "tool"),
		progress: finite(r, "progress"),
		total: finite(r, "total"),
		message: text(r, "message"),
	}),
	web_search: r => ({ op: "web_search", ...outcome(r), query: text(r, "query"), chars: finite(r, "chars") }),
	agent: r => ({
		...r,
		op: "agent",
		...outcome(r),
		id: text(r, "id"),
		agent: text(r, "agent"),
		status: AGENT_STATUSES.find(status => status === r.status),
		description: text(r, "description"),
		taskPreview: text(r, "taskPreview"),
		stage: text(r, "stage"),
		currentTool: text(r, "currentTool"),
		currentToolIntent: text(r, "currentToolIntent"),
		currentToolArgs: text(r, "currentToolArgs"),
		currentToolArgsKey: text(r, "currentToolArgsKey"),
		toolCount: finite(r, "toolCount"),
		requests: finite(r, "requests"),
		tokens: finite(r, "tokens"),
		contextTokens: finite(r, "contextTokens"),
		contextWindow: finite(r, "contextWindow"),
		completionPercent: finite(r, "completionPercent"),
		cost: finite(r, "cost"),
		durationMs: finite(r, "durationMs"),
		resolvedModel: text(r, "resolvedModel"),
		resolvedModelIdentity: text(r, "resolvedModelIdentity"),
		resolvedThinkingLevel: parseConfiguredThinkingLevel(text(r, "resolvedThinkingLevel")),
	}),
	"timeout-pause": r => ({ op: "timeout-pause", ...outcome(r), deferExternalAbort: flag(r, "deferExternalAbort") }),
	"timeout-resume": r => ({ op: "timeout-resume", ...outcome(r), deferExternalAbort: flag(r, "deferExternalAbort") }),
	archive: r => ({ op: "archive", ...prelude(r) }),
	browser: r => ({ op: "browser", ...prelude(r) }),
	commit: r => ({ op: "commit", ...prelude(r) }),
	computer: r => ({ op: "computer", ...prelude(r) }),
	dsm: r => ({ op: "dsm", ...prelude(r) }),
	ratchet: r => ({ op: "ratchet", ...prelude(r) }),
};

function isEvalStatusOp(op: string): op is EvalStatusOp {
	return Object.hasOwn(STATUS_PARSERS, op);
}

export function parseEvalStatusEvent(record: EvalStatusRecord): EvalStatusEvent | undefined {
	return isEvalStatusOp(record.op) ? STATUS_PARSERS[record.op](record) : undefined;
}

/** One column of a table view. */
export interface EvalTableColumn {
	head: string;
	/** Numeric values: renderers right-align the column. */
	numeric?: boolean;
}

/**
 * A pretty rendering of something a cell printed, shown to the user in place
 * of its text; the model only ever sees the text.
 * - `table`: a data frame or `console.table`; leading index columns are plain
 *   columns, and a truncated frame's elided rows/columns are `…` cells.
 * - `json`: a structured value (dict/list, object/array) as a collapsible tree.
 * - `markdown`: an object's Markdown representation.
 */
export type EvalView =
	| { kind: "table"; columns: EvalTableColumn[]; rows: string[][] }
	| { kind: "json"; value: unknown }
	| { kind: "markdown"; text: string };

/**
 * A view and the exact printed text it stands for. Renderers locate `text` in
 * the cell's `output` (entries in print order) and show the view there; an
 * entry whose text is no longer in the output (truncated) is skipped.
 */
export interface EvalViewEntry {
	text: string;
	view: EvalView;
}

/** Per-cell execution result for transcript rendering. */
export interface EvalCellResult {
	index: number;
	title?: string;
	code: string;
	language?: EvalLanguage;
	/** The cell's printed text plus image notes; the model's result adds the `log()` lines of `statusEvents`. */
	output: string;
	/** Pretty views of spans of `output`, in print order. */
	views?: EvalViewEntry[];
	status: "pending" | "running" | "complete" | "error";
	durationMs?: number;
	exitCode?: number;
	statusEvents?: EvalStatusRecord[];
	/** Evictable events dropped from the front of `statusEvents` (see {@link recordStatusEvent}). */
	statusEventsElided?: number;
}

/** Tool result detail object surfaced to the UI/transcript. */
export interface EvalToolDetails {
	cells?: EvalCellResult[];
	images?: ImageContent[];
	/**
	 * Call-level status events, written by older builds beside or instead of `cells`; current results
	 * keep them on each cell only.
	 */
	statusEvents?: EvalStatusRecord[];
	/** Evictable events dropped from the front of `statusEvents` (see {@link recordStatusEvent}). */
	statusEventsElided?: number;
	/**
	 * The files the cell changed outside the edit tools (its own file I/O, `sh()`, `write()`), each as the
	 * edit or write call that would have made the change; transcripts draw each as that card after the call.
	 * At most 32 cards and 256 KiB of card text, in the order first changed.
	 */
	changes?: ToolCommandRenderDispatch[];
	/** Changed files past the {@link changes} caps, which got no card; absent when every change has one. */
	changesOmitted?: number;
	isError?: boolean;
	meta?: OutputMeta;
	/** First backend that produced cells. Kept for transcript compatibility. */
	language?: EvalLanguage;
	/** Backends that produced cells in this call, in first-use order. */
	languages?: EvalLanguage[];
	/** Optional human-readable notice (e.g. fallback explanation). */
	notice?: string;
	/** Present when the cell was auto-backgrounded as an async job; `cancelled`: killed before it finished. */
	async?: {
		state: "running" | "completed" | "failed" | "cancelled";
		jobId: string;
		type: "eval";
	};
}

/**
 * Coalescing key of a progress-snapshot event: `agent`, `judge_batch`, and `mcp_progress`
 * events keyed by `id`, where only the newest snapshot matters. Discrete
 * actions (everything else) have no key. Shared by {@link upsertStatusEvent}
 * and the executors' display collectors so both coalesce identically.
 */
export function statusEventKey(event: EvalStatusRecord): string | undefined {
	if (
		(event.op === "agent" || event.op === "judge_batch" || event.op === "mcp_progress") &&
		typeof event.id === "string"
	) {
		return `${event.op}\0${event.id}`;
	}
	return undefined;
}

/**
 * Evictable status events a log keeps. A cell polling a helper in a loop emits
 * one event per call (hundreds of thousands), and every live update and the
 * persisted tool result would otherwise carry them all.
 */
export const MAX_STATUS_EVENTS = 200;

/** A status event list plus the count of evictable events dropped from its front. */
export type StatusEventLog = Pick<EvalCellResult, "statusEvents" | "statusEventsElided">;

/**
 * Append or replace a status event. Progress snapshots (see
 * {@link statusEventKey}) coalesce in place, preserving first-seen order; every
 * other op is a discrete action and simply appends.
 */
export function upsertStatusEvent(events: EvalStatusRecord[], event: EvalStatusRecord): void {
	const key = statusEventKey(event);
	if (key !== undefined) {
		const idx = events.findIndex(e => statusEventKey(e) === key);
		if (idx >= 0) {
			events[idx] = event;
			return;
		}
	}
	events.push(event);
}

/**
 * {@link upsertStatusEvent} into a bounded log. Past {@link MAX_STATUS_EVENTS},
 * the oldest discrete event or MCP progress snapshot is dropped and counted.
 * Agent/judgment-batch snapshots stay, since agent cards read them, and so does
 * the newest committed `todo` result, which the session todo panel refreshes
 * from. Renderers already show only the newest
 * events behind an "… N earlier" row.
 */
export function recordStatusEvent(log: StatusEventLog, event: EvalStatusRecord): void {
	const events = (log.statusEvents ??= []);
	upsertStatusEvent(events, event);
	if (events.length <= MAX_STATUS_EVENTS) return;
	const keep = events.findLastIndex(e => e.op === "todo" && e.committed === true);
	const oldest = events.findIndex(
		(e, i) => i !== keep && (e.op === "mcp_progress" || statusEventKey(e) === undefined),
	);
	if (oldest < 0) return;
	events.splice(oldest, 1);
	log.statusEventsElided = (log.statusEventsElided ?? 0) + 1;
}
