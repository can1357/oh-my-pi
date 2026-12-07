/**
 * The programs a shell run started, read from its trace: the Tape's breakdown of a `bash` call into the
 * binaries and utilities it ran, when each began and ended, and how each went.
 */
import { sanitizeText } from "@oh-my-pi/pi-utils";
import type { ShellTrace, ShellTraceNode, ShellTraceResolved, TspTapeCommand } from "@oh-my-pi/pi-wire";
import { previewLine, TRUNCATE_LENGTHS } from "../utils/render-utils";

/** Which resolutions the Tape lists: programs and utilities, not the shell's builtins, functions or bare assignments. */
const PROGRAMS: Record<ShellTraceResolved, boolean> = {
	external: true,
	native: true,
	tool: true,
	device: true,
	self_shell: true,
	not_found: true,
	intrinsic: false,
	function: false,
	none: false,
};

/** Commands one call keeps: the longest-running. Agent progress carries them, and a task's result keeps its last progress. */
const COMMAND_LIMIT = 16;

/** A command word that is its own literal text: nothing to unquote, expand or glob. */
const LITERAL_WORD = /^[\w./+@%:,-]+$/;

/**
 * The programs `trace`'s run started, on the epoch clock of a run that began at `runStartMs`: every simple
 * command the engine resolved to a program, the {@link COMMAND_LIMIT} longest-running (a running one first),
 * in the order they began. A callout's script (`timeout 60 "$@"`) is not listed: its calling command stands
 * for it.
 */
export function traceCommands(trace: ShellTrace, runStartMs: number): TspTapeCommand[] {
	const script = Buffer.from(trace.script);
	const found: { command: TspTapeCommand; busy: number }[] = [];
	for (const unit of trace.units) {
		if (unit.callout) continue;
		const source =
			unit.at !== undefined
				? script.subarray(unit.at)
				: typeof unit.source === "string"
					? Buffer.from(unit.source)
					: unit.source && Buffer.from(unit.source);
		if (!source) continue;
		for (let id = 0; id < unit.nodes.length; id++) {
			const node = unit.nodes[id]!;
			if (node.k !== "simple" || node.at === undefined || !node.res || !PROGRAMS[node.res]) continue;
			const runs = node.runs ?? 1;
			const ns = node.ns ?? 0;
			const open = (node.live ?? 0) > 0;
			const endNs = open ? undefined : (node.end_ns ?? node.at + ns);
			// One run spans its last start to its end; repeated runs end at the last one and span their summed time.
			const t0Ns = runs > 1 ? Math.max(0, (endNs ?? node.at) - ns) : node.at;
			const name = commandName(unit.nodes, id, source);
			found.push({
				command: {
					t0: Math.round(runStartMs + t0Ns / 1e6),
					...(endNs !== undefined ? { t1: Math.round(runStartMs + endNs / 1e6) } : {}),
					state: open ? "run" : node.state === "fail" ? "err" : "ok",
					...(name ? { name } : {}),
					label: previewLine(sanitizeText(source.toString("utf8", node.lo, node.hi)), TRUNCATE_LENGTHS.LINE),
					...(runs > 1 ? { runs } : {}),
				},
				busy: open ? Number.POSITIVE_INFINITY : ns,
			});
		}
	}
	const kept =
		found.length > COMMAND_LIMIT ? found.toSorted((a, b) => b.busy - a.busy).slice(0, COMMAND_LIMIT) : found;
	return kept.map(entry => entry.command).sort((a, b) => a.t0 - b.t0);
}

/**
 * The program simple command `id` of `nodes` runs, from its literal first word (`/usr/bin/env` → `env`);
 * undefined when that word expands or is quoted. The engine lists a command's assignments, then its words,
 * then its redirections' targets, so its first word child is the command word even after a leading `2>err`.
 */
function commandName(nodes: readonly ShellTraceNode[], id: number, source: Buffer): string | undefined {
	const command = nodes[id]!;
	for (let i = id + 1; i < nodes.length; i++) {
		const node = nodes[i]!;
		// Descendants lie within their command's source; the first node past it ends the search.
		if (node.lo < command.lo || node.hi > command.hi) return undefined;
		if (node.p !== id || node.k !== "word") continue;
		const word = source.toString("utf8", node.lo, node.hi);
		if (!LITERAL_WORD.test(word)) return undefined;
		return word.slice(word.lastIndexOf("/") + 1) || undefined;
	}
	return undefined;
}

/** Whether two command lists read the same, so an unchanged breakdown is not published again. */
export function sameCommands(
	a: readonly TspTapeCommand[] | undefined,
	b: readonly TspTapeCommand[] | undefined,
): boolean {
	if (a === b) return true;
	if (!a || !b || a.length !== b.length) return false;
	return a.every((x, i) => {
		const y = b[i]!;
		return (
			x.t0 === y.t0 &&
			x.t1 === y.t1 &&
			x.state === y.state &&
			x.name === y.name &&
			x.label === y.label &&
			x.runs === y.runs
		);
	});
}
