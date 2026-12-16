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

/** A single invocation must occupy at least this much of the Tape to earn a highlight. */
const MIN_COMMAND_MS = 5_000;

/** A command word that is its own literal text: nothing to unquote, expand or glob. */
const LITERAL_WORD = /^[\w./+@%:,-]+$/;

/**
 * The newest live command from the authored script, or its last completed command in a settled trace. A stage
 * of a pipeline of simple commands stands for the whole pipeline: its stages start and end together, and the
 * last to start or end is usually a filter (`head -30`), not the command doing the work.
 */
export function shellStep(trace: ShellTrace | undefined): string | undefined {
	if (!trace) return undefined;
	let at = 0;
	let nodes: readonly ShellTraceNode[] = [];
	let id = -1;
	let latest = -1;
	for (const unit of trace.units) {
		// Runtime-generated units can contain expanded secrets. Show their caller, never their source.
		if (unit.callout || unit.runner || unit.at === undefined) continue;
		for (const [n, node] of unit.nodes.entries()) {
			if (node.k !== "simple" || node.res === "function") continue;
			const order = trace.status === undefined ? (node.live ? node.at : undefined) : node.end_seq;
			if (order === undefined || order <= latest) continue;
			at = unit.at;
			nodes = unit.nodes;
			id = n;
			latest = order;
		}
	}
	if (id < 0) return undefined;
	const step = pipelineOf(nodes, id);
	return Buffer.from(trace.script).toString("utf8", at + step.lo, at + step.hi);
}

/**
 * Simple command `id` of `nodes`, or the pipeline it is a stage of when every stage is a simple command. A
 * compound stage (`for … done | tail -5`) would turn the step into the whole loop, so its pipeline keeps the command.
 */
function pipelineOf(nodes: readonly ShellTraceNode[], id: number): ShellTraceNode {
	const command = nodes[id]!;
	const pipe = command.p;
	if (pipe === undefined || nodes[pipe]!.k !== "pipeline") return command;
	return nodes.some(node => node.p === pipe && node.k !== "simple") ? command : nodes[pipe]!;
}

/** Keep the longest finished invocation and the oldest live candidate, regardless of iteration count. */
export function traceCommands(trace: ShellTrace, runStartMs: number): TspTapeCommand[] {
	const minimumNs = MIN_COMMAND_MS * 1e6;
	if (trace.status !== undefined && trace.t_ns < minimumNs) return [];
	type Visit = { u: number; n: number; start: number; end?: number; failed?: boolean };
	let finished: Visit | undefined;
	let running: Visit | undefined;
	let longest = minimumNs;
	let checkRepeats = false;

	for (const [u, unit] of trace.units.entries()) {
		if (unit.callout) continue;
		for (const [n, node] of unit.nodes.entries()) {
			if (node.k !== "simple" || node.at === undefined || !node.res || !PROGRAMS[node.res]) continue;
			if (trace.status === undefined && node.live && (!running || node.at < running.start)) {
				running = { u, n, start: node.at };
			}
			const duration = node.ns ?? 0;
			if (duration < longest) continue;
			if ((node.runs ?? 1) > 1) {
				// The node's duration sums every visit. Only individual CmdEnds can qualify it.
				checkRepeats = true;
			} else if (!node.live) {
				longest = duration;
				finished = { u, n, start: node.at, end: node.end_ns ?? node.at + duration, failed: node.state === "fail" };
			}
		}
	}
	if (checkRepeats && trace.history) {
		for (const event of trace.history) {
			if (event.kind !== "CmdEnd" || event.dur_ns === undefined || event.dur_ns < longest) continue;
			if (event.u === undefined || event.n === undefined) continue;
			const unit = trace.units[event.u];
			const node = unit?.nodes[event.n];
			if (unit?.callout || node?.k !== "simple" || !node.res || !PROGRAMS[node.res] || (node.runs ?? 1) <= 1)
				continue;
			longest = event.dur_ns;
			finished = {
				u: event.u,
				n: event.n,
				start: Math.max(0, event.t_ns - longest),
				end: event.t_ns,
				failed: event.status !== 0,
			};
		}
	}
	const commands: TspTapeCommand[] = [];
	let script: Buffer | undefined;
	for (const visit of [finished, running]) {
		if (!visit) continue;
		const unit = trace.units[visit.u]!;
		const node = unit.nodes[visit.n]!;
		const source =
			unit.at !== undefined
				? (script ??= Buffer.from(trace.script)).subarray(unit.at)
				: typeof unit.source === "string"
					? Buffer.from(unit.source)
					: unit.source && Buffer.from(unit.source);
		if (!source) continue;
		const name = commandName(unit.nodes, visit.n, source);
		commands.push({
			t0: Math.round(runStartMs + visit.start / 1e6),
			...(visit.end !== undefined ? { t1: Math.round(runStartMs + visit.end / 1e6) } : {}),
			state: visit.end === undefined ? "run" : visit.failed ? "err" : "ok",
			...(name ? { name } : {}),
			label: previewLine(sanitizeText(source.toString("utf8", node.lo, node.hi)), TRUNCATE_LENGTHS.LINE),
		});
	}
	return commands;
}

/** One slow invocation under the bash span; the Tape clock advances even for a silent process. */
export function tapeHighlight(
	commands: readonly TspTapeCommand[] | undefined,
	now: number,
): TspTapeCommand | undefined {
	let best: TspTapeCommand | undefined;
	let duration = 0;
	if (!commands) return undefined;
	for (const command of commands) {
		// Old progress frames stored the summed duration of a loop in a single entry.
		if ((command.runs ?? 1) > 1) continue;
		const elapsed = (command.t1 ?? now) - command.t0;
		if (elapsed < MIN_COMMAND_MS) continue;
		const live = command.state === "run";
		if (!best || (live && best.state !== "run") || (live === (best.state === "run") && elapsed > duration)) {
			best = command;
			duration = elapsed;
		}
	}
	return best;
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
