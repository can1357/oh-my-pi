import { RunTrace, ShellVisualization, type ShellVizOptions } from "@oh-my-pi/pi-natives";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import type { ShellTrace, ShellVizPreferences, ShellVizPresentation } from "@oh-my-pi/pi-wire";

/** Native live-run or restored-trace owner; the UI never holds shell syntax. */
export type ShellVisualizationSource = RunTrace | ShellVisualization;

/** A snapshot's native owner; `null` marks one the engine rejected, so it is not restored again per paint. */
const kVisualization = Symbol("shellTrace.visualization");

interface VisualizedShellTrace extends ShellTrace {
	[kVisualization]?: ShellVisualizationSource | null;
}

/** Bind a live run's snapshot to the run before publishing it, so paints present the run itself. */
export function attachShellTrace(snapshot: ShellTrace, trace: RunTrace): void {
	(snapshot as VisualizedShellTrace)[kVisualization] = trace;
}

/** The live run `snapshot` was bound to, else its archive restored once; undefined when the engine rejects it. */
export function shellVisualization(snapshot: ShellTrace): ShellVisualizationSource | undefined {
	const held = snapshot as VisualizedShellTrace;
	let visualization = held[kVisualization];
	if (visualization === undefined) {
		try {
			visualization = new ShellVisualization(JSON.stringify(snapshot));
		} catch (error) {
			logger.warn("Stored shell trace cannot be restored; rendering without visualization", {
				error: error instanceof Error ? error.message : String(error),
			});
			visualization = null;
		}
		held[kVisualization] = visualization;
	}
	return visualization ?? undefined;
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
	const options: ShellVizOptions = {
		...preferences,
		cursorSeq: preferences.cursor === undefined ? undefined : snapshot?.history?.[preferences.cursor - 1]?.seq,
		streaming,
	};
	// Decode semantic display data, never shell syntax or execution state.
	const presentation: ShellVizPresentation = JSON.parse(source.present(options));
	if (!isPresentation(presentation)) throw new Error("Native shell returned an invalid visualization presentation");
	if (preferences.cursor === undefined && output !== undefined) presentation.output = output;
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
