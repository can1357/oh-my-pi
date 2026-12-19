import { RunTrace, ShellVisualization, type ShellVizOptions } from "@oh-my-pi/pi-natives";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import type {
	ShellTrace,
	ShellTraceHistoryEvent,
	ShellTraceNode,
	ShellTraceUnit,
	ShellVizPreferences,
	ShellVizPresentation,
} from "@oh-my-pi/pi-wire";

/** Native live-run or restored-trace owner; the UI never holds shell syntax. */
export type ShellVisualizationSource = RunTrace | ShellVisualization;

const kVisualization = Symbol("shellTrace.visualization");
const kRestoredVisualization = Symbol("shellTrace.restoredVisualization");

interface VisualizedShellTrace extends ShellTrace {
	[kVisualization]?: WeakRef<RunTrace>;
	[kRestoredVisualization]?: Promise<ShellVisualization | undefined>;
}

/**
 * Bind a live run's snapshot to the run before publishing it, so paints present the run itself. The binding
 * is weak: a snapshot lives in the transcript for the whole session, and the native run must not. The run's
 * executor and the cards drawing it keep it alive.
 */
export function attachShellTrace(snapshot: ShellTrace, trace: RunTrace): void {
	(snapshot as VisualizedShellTrace)[kVisualization] = new WeakRef(trace);
}

/** The live run this snapshot was bound to before publishing, while something still holds it. */
export function attachedShellVisualization(snapshot: ShellTrace): RunTrace | undefined {
	return (snapshot as VisualizedShellTrace)[kVisualization]?.deref();
}

/** Decode the archive once, on a native worker. Call from outside the paint path. */
export function restoreShellVisualization(snapshot: ShellTrace): Promise<ShellVisualization | undefined> {
	const held = snapshot as VisualizedShellTrace;
	let visualization = held[kRestoredVisualization];
	if (!visualization) {
		visualization = ShellVisualization.restore(JSON.stringify(snapshot)).catch(error => {
			logger.warn("Stored shell trace cannot be restored; rendering without visualization", {
				error: error instanceof Error ? error.message : String(error),
			});
			return undefined;
		});
		Object.defineProperty(held, kRestoredVisualization, { value: visualization });
	}
	return visualization;
}

/** Serialized bytes of replay history a persisted trace keeps, newest first; older records are evicted as the engine evicts them. */
const PERSISTED_HISTORY_BYTES = 256 * 1024;
/** A trace whose script and units alone serialize past this is not persisted; a restored card then shows the plain command. */
const PERSISTED_TRACE_BYTES = 1024 * 1024;

function serializedBytes(value: unknown): number {
	return Buffer.byteLength(JSON.stringify(value));
}

/** The run's units without the values they expanded (argv, assignments, redirect targets). */
function strippedUnits(trace: ShellTrace): ShellTraceUnit[] {
	return trace.units.map(unit =>
		unit.nodes.some(nodeHasValues) ? { ...unit, nodes: unit.nodes.map(nodeWithoutValues) } : unit,
	);
}

/**
 * Newest-first replay-history budget shared by the persisted and live-wire paths: keeps the newest
 * records that fit `budget` bytes, drops the value-bearing fields, and reports `evicted` when older
 * records did not fit. `undefined` history budget keeps no records.
 */
function boundedHistory(
	trace: ShellTrace,
	budget: number,
): { history?: ShellTraceHistoryEvent[]; evicted: boolean } {
	if (!trace.history) return { evicted: false };
	const kept: ShellTraceHistoryEvent[] = [];
	let evicted = false;
	for (let index = trace.history.length - 1; index >= 0; index--) {
		const entry = historyEventWithoutValues(trace.history[index]!);
		if (!entry) continue;
		budget -= serializedBytes(entry);
		if (budget < 0) {
			evicted = true;
			break;
		}
		kept.push(entry);
	}
	kept.reverse();
	return { history: kept, evicted };
}

function stripAndBound(trace: ShellTrace, historyBudget: number): ShellTrace {
	const units = strippedUnits(trace);
	const { history, evicted } = boundedHistory(trace, historyBudget);
	// The spread keeps the live-run binding (`kVisualization`); serialization never sees it.
	return {
		...trace,
		units,
		...(history ? { history } : {}),
		...(evicted ? { historyTruncated: true } : {}),
	};
}

/**
 * The snapshot a final bash result carries (session file, result event): the run's structure, states and timing,
 * without the values it expanded (argv, assignments, redirect targets, loop variables), which a command that
 * never printed them
 * must not leave behind, and with its replay history bounded to the newest records. A snapshot bound to a live
 * run stays bound, so a card that drew the run keeps presenting the run itself. Live progress frames are not
 * routed through here: they are bounded by {@link liveWireShellTrace} instead. Undefined when
 * the structure alone is too large to persist, or when the run executed script text read at run time.
 */
export function persistedShellTrace(trace: ShellTrace): ShellTrace | undefined {
	// A unit with a `runner` holds script text read at run time (`eval "$x"`, `. file`): its source and syntax
	// archive carry expanded values that cannot be told apart from structure, so such a trace is not persisted.
	if (trace.units.some(unit => unit.runner !== undefined)) return undefined;
	const units = strippedUnits(trace);
	let bytes = Buffer.byteLength(trace.script);
	for (const kept of units) {
		bytes += serializedBytes(kept);
		if (bytes > PERSISTED_TRACE_BYTES) return undefined;
	}
	const { history, evicted } = boundedHistory(trace, PERSISTED_HISTORY_BYTES);
	return {
		...trace,
		units,
		...(history ? { history } : {}),
		...(evicted ? { historyTruncated: true } : {}),
	};
}

function nodeHasValues(node: ShellTraceNode): boolean {
	return node.argv !== undefined || node.argc !== undefined || node.env !== undefined || node.redirs !== undefined;
}

/** Redirect targets are expanded (paths, here-strings), so they go with argv and assignments. */
function nodeWithoutValues(node: ShellTraceNode): ShellTraceNode {
	if (!nodeHasValues(node)) return node;
	const kept = { ...node };
	delete kept.argv;
	delete kept.argc;
	delete kept.env;
	delete kept.redirs;
	return kept;
}

/** A replay record without the values the run bound; undefined for a record that is only a value (an assignment). */
function historyEventWithoutValues(event: ShellTraceHistoryEvent): ShellTraceHistoryEvent | undefined {
	switch (event.kind) {
		case "Assign":
			return undefined;
		case "CmdExpanded":
			return { ...event, argv: [], assigns: [], ...(event.redirs ? { redirs: [] } : {}) };
		case "FuncEnter":
		case "Spawn":
			return { ...event, argv: [] };
		// An unnamed iteration still counts its loop, without binding a value.
		case "IterStart":
			return { ...event, name: "", value: "" };
		default:
			return event;
	}
}

/** Serialized bytes above which a live progress frame stops carrying the trace's expanded values. */
const LIVE_TRACE_WIRE_BYTES = 256 * 1024;
/** Live frames refresh their trace at most this often once over budget; idle polls between updates carry no trace. */
const LIVE_TRACE_WIRE_INTERVAL_MS = 500;

/** Per-run state carried across polls so the wire check is not paid on every frame. */
export interface LiveWireTraceState {
	/** Once the snapshot has serialized over the cap it stays over (history only grows until the engine trims it); skip re-measuring. */
	overBudget?: boolean;
}

/**
 * The snapshot a live progress frame carries on the wire. A trace that still fits goes verbatim so
 * live views can draw values while the run is going. One that has grown past
 * {@link LIVE_TRACE_WIRE_BYTES} is bounded: units are stripped of expanded values and the replay
 * history keeps only the newest records that fit the remaining budget (`historyTruncated: true`),
 * so every frame — not just its values — stays under the cap. Undefined when even the stripped
 * structure alone is too large: the frame then omits `trace` entirely; local consumers keep the
 * full snapshot, and the final result still goes through {@link persistedShellTrace}.
 *
 * `state` is per-run: once a snapshot measured over the cap, later polls skip the whole-trace
 * measure (history only grows until the engine trims it) and go straight to bounding.
 */
export function liveWireShellTrace(trace: ShellTrace, state?: LiveWireTraceState): ShellTrace | undefined {
	let overBudget = state?.overBudget === true;
	if (!overBudget) {
		overBudget = serializedBytes(trace) > LIVE_TRACE_WIRE_BYTES;
		if (state) state.overBudget = overBudget;
		if (!overBudget) return trace;
	}
	const units = strippedUnits(trace);
	const structureBytes = serializedBytes(trace.script) + serializedBytes(units);
	if (structureBytes > LIVE_TRACE_WIRE_BYTES) return undefined;
	// Per-entry accounting misses the array's separators; keep a small slack, then trim any remainder.
	let { history, evicted } = boundedHistory(trace, LIVE_TRACE_WIRE_BYTES - structureBytes - 1024);
	let result: ShellTrace = {
		...trace,
		units,
		...(history ? { history } : {}),
		...(evicted ? { historyTruncated: true } : {}),
	};
	while (history && history.length > 0 && serializedBytes(result) > LIVE_TRACE_WIRE_BYTES) {
		history = history.slice(1);
		evicted = true;
		result = { ...result, history };
	}
	return result;
}

/**
 * Per-run bookkeeping for the wire trace of one executing bash call: keeps the latest bounded wire
 * trace, refreshes it only when the snapshot changed (the trace's `seq` is the monotonic poll key)
 * and at most once per {@link LIVE_TRACE_WIRE_INTERVAL_MS} once over budget, and hands each frame
 * the trace only when that frame should carry one — so a backgrounded job no card is drawing does
 * not resend its trace on every 80 ms poll.
 */
export class ShellTraceWireEmitter {
	#state: LiveWireTraceState = {};
	#seq = -1;
	#wire: ShellTrace | undefined;
	#unsent = false;
	#sentAt = Number.NEGATIVE_INFINITY;

	/** Record the run's latest snapshot; cheap when the snapshot has not changed. */
	update(trace: ShellTrace): void {
		if (trace.seq === this.#seq) return;
		this.#seq = trace.seq;
		this.#wire = liveWireShellTrace(trace, this.#state);
		this.#unsent = true;
	}

	/**
	 * The trace the next frame should carry, or undefined when it should omit `trace`: either the
	 * last frame already carried this trace, or the update interval has not elapsed since. Frames
	 * that omit `trace` leave the consumer's drawn trace unchanged; consumers replace the journal
	 * wholesale whenever a frame does carry one.
	 */
	attach(): ShellTrace | undefined {
		if (!this.#wire || !this.#unsent) return undefined;
		if (this.#state.overBudget && performance.now() - this.#sentAt < LIVE_TRACE_WIRE_INTERVAL_MS) return undefined;
		this.#unsent = false;
		this.#sentAt = performance.now();
		return this.#wire;
	}
}

/** Python-like Pseudo, all layers enabled, one pane, live, paused, normal speed. */
export function defaultShellVizPreferences(): ShellVizPreferences {
	return {
		view: "pseudo",
		layers: { color: true, inline: true, idioms: true, effects: true, unwrap: true },
		split: false,
		playing: false,
		speed: 1,
		expandedNodes: [],
	};
}

/**
 * Render through native ownership; an explicit replay cursor never uses the normal output sink.
 * `streaming` marks a command whose arguments are still arriving: its unfinished end draws as it will continue.
 */
export function readShellPresentation(
	source: ShellVisualizationSource,
	preferences: ShellVizPreferences,
	snapshot?: ShellTrace,
	output?: string,
	streaming = false,
): ShellVizPresentation {
	const options = shellPresentationOptions(preferences, snapshot, output !== undefined, streaming);
	const presentation = decodeShellPresentation(source.present(options));
	if (preferences.cursor === undefined && output !== undefined) presentation.output = output;
	return presentation;
}

export function shellPresentationOptions(
	preferences: ShellVizPreferences,
	snapshot?: ShellTrace,
	omitOutput = false,
	streaming = false,
): ShellVizOptions {
	return {
		...preferences,
		cursorSeq: preferences.cursor === undefined ? undefined : snapshot?.history?.[preferences.cursor - 1]?.seq,
		omitOutput,
		streaming,
	};
}

export function decodeShellPresentation(json: string): ShellVizPresentation {
	// Decode semantic display data, never shell syntax or execution state.
	const presentation: ShellVizPresentation = JSON.parse(json);
	if (!isPresentation(presentation)) throw new Error("Native shell returned an invalid visualization presentation");
	return presentation;
}

type Check = (value: unknown) => boolean;

/** Node keys are opaque; validation must never invent or reinterpret engine identity. */
export function isShellVizNode(value: unknown): value is string {
	return typeof value === "string" && /^(0|[1-9][0-9]*):(0|[1-9][0-9]*):(0|[1-9][0-9]*)$/.test(value);
}

function oneOf(...options: readonly unknown[]): Check {
	return value => options.includes(value);
}

function list(item: Check): Check {
	return value => Array.isArray(value) && value.every(item);
}

/** A record whose `required` keys pass their checks and whose `optional` keys are absent or pass. */
function shape(required: Record<string, Check>, optional: Record<string, Check> = {}): Check {
	const must = Object.entries(required);
	const may = Object.entries(optional);
	return value =>
		isRecord(value) &&
		must.every(([key, check]) => check(value[key])) &&
		may.every(([key, check]) => value[key] === undefined || check(value[key]));
}

const finite: Check = value => typeof value === "number" && Number.isFinite(value);
const string: Check = value => typeof value === "string";
const boolean: Check = value => typeof value === "boolean";
const node = isShellVizNode;
const range: Check = value =>
	Array.isArray(value) && value.length === 2 && value.every(finite) && value[0] >= 0 && value[1] >= value[0];
const state = oneOf("pending", "running", "ok", "fail", "skipped");

const watch = shape(
	{ name: string, value: string },
	{ fullLength: finite, scope: string, scopeId: string, node, range, setterSeq: finite },
);

/** Execution fields rows and segments share. */
const executed = { node, range, active: boolean, state, executedAtNs: finite, executionSeq: finite };

const segment = shape(
	{ text: string },
	{ ...executed, style: string, executionNode: node, tip: string, expanded: string, language: string },
);

const effect = shape({
	kind: oneOf("network", "write", "destructive", "secret", "privilege", "background"),
	glyph: string,
	label: string,
	why: string,
});

const row = shape(
	{ id: string, depth: finite, segments: list(segment), effects: list(effect) },
	{
		...executed,
		role: oneOf("stmt", "head", "mid", "tail", "raw", "document"),
		meta: string,
		detail: string,
		annotations: list(watch),
	},
);

const isPresentation = shape(
	{
		preferences: shape(
			{
				view: oneOf("raw", "pseudo"),
				layers: shape({ color: boolean, inline: boolean, idioms: boolean, effects: boolean, unwrap: boolean }),
				split: boolean,
				playing: boolean,
				speed: finite,
				expandedNodes: list(node),
			},
			{ cursor: finite, selectedNode: node },
		),
		rows: list(row),
		original: list(row),
		output: string,
		executing: boolean,
		watches: list(watch),
		timeline: shape({ length: finite, cursor: finite, elapsedNs: finite, durationNs: finite }, { trimmed: boolean }),
	},
	{ running: boolean, message: string },
);
