import type { ImageContent } from "@oh-my-pi/pi-ai";
import type { OutputMeta } from "../output-meta-format";
import type { ToolCommandRenderDispatch } from "./tool-commands";
import { type ConfiguredThinkingLevel } from "../../utils/render-utils";

/** Runtime backend that an eval cell dispatches to. */
export type EvalLanguage = "python" | "js";

/** Status event emitted by eval prelude helpers for TUI rendering. */
export interface EvalStatusEvent {
	op: string;
	/** Validated thinking level supplied by the execution layer. */
	resolvedThinkingLevel?: ConfiguredThinkingLevel;
	[key: string]: unknown;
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
	statusEvents?: EvalStatusEvent[];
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
	statusEvents?: EvalStatusEvent[];
	/** Evictable events dropped from the front of `statusEvents` (see {@link recordStatusEvent}). */
	statusEventsElided?: number;
	/** Text the cell's tool calls sent to `out://`, oldest first; transcripts draw each as a reply after the call. */
	replies?: string[];
	/**
	 * The files the cell changed outside the edit tools (its own file I/O, `sh()`, `write()`), each as the
	 * edit or write call that would have made the change; transcripts draw each as that card after the call.
	 */
	changes?: ToolCommandRenderDispatch[];
	isError?: boolean;
	meta?: OutputMeta;
	/** First backend that produced cells. Kept for transcript compatibility. */
	language?: EvalLanguage;
	/** Backends that produced cells in this call, in first-use order. */
	languages?: EvalLanguage[];
	/** Optional human-readable notice (e.g. fallback explanation). */
	notice?: string;
	/**
	 * Live output frames only, never a result: how many characters of the frame's text are output no earlier frame
	 * of the call reported, ending `heldOutputChars` before its end, counted by the cell even where its rolling
	 * window reads the same as before. `--mode json` prints them as the update's `outputDelta`.
	 */
	newOutputChars?: number;
	/**
	 * Live output frames only, absent when zero: characters at the end of the frame's text whose secret masking more
	 * output can still change. A later frame reports them once settled, so no frame reports a secret's start.
	 */
	heldOutputChars?: number;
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
export function statusEventKey(event: { op: string; [key: string]: unknown }): string | undefined {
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
export function upsertStatusEvent(events: EvalStatusEvent[], event: EvalStatusEvent): void {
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
export function recordStatusEvent(log: StatusEventLog, event: EvalStatusEvent): void {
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
