import type {
	ShellTrace,
	ShellTraceCommandTag,
	ShellTraceHistoryEvent,
	ShellTraceNode,
	ShellTraceUnit,
} from "@oh-my-pi/pi-wire";
import {
	bashArgvOutputFormat,
	bashLineFilter,
	type BashLineFilter,
	type BashOutputFormat,
	pipelineFormat,
} from "./classify";
import { isBashReaderCommandSource, PIPE_SEPARATOR } from "./source";

type Event = ShellTraceHistoryEvent;

/** Whether script bytes `[lo, hi)` hold a redirection operator (`<` or `>`). */
function hasRedirect(src: Buffer, lo: number, hi: number): boolean {
	for (let i = lo; i < hi; i++) {
		const byte = src[i];
		if (byte === 0x3c || byte === 0x3e) return true;
	}
	return false;
}

function tagKey(tag: ShellTraceCommandTag): string {
	return `${tag.run}:${tag.vpid}:${tag.seq}`;
}

function expandedArgv(event: Event): string[] | undefined {
	if (
		event.resolved !== "tool" &&
		event.resolved !== "external" &&
		event.resolved !== "native" &&
		event.resolved !== "intrinsic"
	)
		return undefined;
	if (
		event.assigns?.length !== 0 ||
		!event.redirs?.every(r => r.fd === 2 && r.op === "out" && r.target === "/dev/null")
	)
		return undefined;
	// The journal has no per-execution truncation bit. Its 64th argument could hide more;
	// the 256-byte cut may back up three bytes to the start of an incomplete UTF-8 scalar.
	const argv = event.argv;
	if (!argv || argv.length >= 64) return undefined;
	return argv.every((arg): arg is string => typeof arg === "string" && Buffer.byteLength(arg) < 253)
		? argv
		: undefined;
}

interface Execution {
	event: Event;
	pipeline: Pipeline;
	format?: BashOutputFormat;
	filter?: BashLineFilter;
	status?: number;
	invocation?: Invocation;
}

interface Invocation {
	segment?: number;
	stages: Execution[];
	proof?: { after: number; format: BashOutputFormat } | false;
	invalid?: boolean;
}

interface Pipeline {
	source: Buffer;
	sourceOK?: boolean;
	stages: ShellTraceNode[];
	owner?: number;
	ambiguous?: boolean;
	current?: Invocation;
}

interface Shape {
	pipeline: Pipeline;
	/** Absent on the launch node; otherwise the stage's position in the pipe. */
	index?: number;
}

const CONTAINERS: Partial<Record<ShellTraceNode["k"], true>> = {
	and_or: true,
	brace: true,
	subshell: true,
	for: true,
	arith_for: true,
	while: true,
	until: true,
	if: true,
	case: true,
	select: true,
};

/** Index only the supported AST shapes. A compound stage cannot lend a format to an inner reader. */
function indexUnit(unit: ShellTraceUnit, script: Buffer, shapes: Map<ShellTraceNode, Shape>): void {
	if (unit.callout || unit.runner || unit.at === undefined || unit.at < 0 || unit.at > script.length) return;
	const src = script.subarray(unit.at, unit.bytes === undefined ? undefined : unit.at + unit.bytes);
	const { nodes } = unit;
	const children: (ShellTraceNode[] | undefined)[] = [];
	for (const node of nodes) {
		if (node.p !== undefined && node.k !== "assign" && node.k !== "word" && node.hi > node.lo) {
			(children[node.p] ??= []).push(node);
		}
	}
	const transparent: boolean[] = [];
	for (const [id, node] of nodes.entries()) {
		if (node.p !== undefined && !transparent[node.p]) continue;
		if (node.lo < 0 || node.hi <= node.lo || node.hi > src.length) continue;
		const kids = children[id];
		if (!kids?.length) continue;
		if (node.k === "pipeline") {
			if (node.lo !== kids[0]!.lo || node.hi !== kids.at(-1)!.hi) continue;
			if (kids.length === 1) transparent[id] = true;
			if (
				!kids.every(
					(stage, i) =>
						stage.k === "simple" &&
						(i === 0 || PIPE_SEPARATOR.test(src.toString("utf8", kids[i - 1]!.hi, stage.lo))),
				)
			)
				continue;
			const pipeline: Pipeline = { stages: kids, source: src };
			shapes.set(node, { pipeline });
			for (const [index, stage] of kids.entries()) shapes.set(stage, { pipeline, index });
		} else if (CONTAINERS[node.k]) {
			// Redirections on an enclosing compound also apply to its children. Examine its
			// syntax outside child statements, so an unrelated sibling redirect stays local.
			let lo = node.lo;
			for (const child of kids) {
				if (lo > child.lo || child.hi > node.hi || hasRedirect(src, lo, child.lo)) break;
				lo = child.hi;
			}
			transparent[id] = lo === kids.at(-1)!.hi && !hasRedirect(src, lo, node.hi);
		}
	}
}

function sameLocation(a: Event, b: Event): boolean {
	return a.u === b.u && a.n === b.n && a.segment === b.segment;
}

/** Classify an Output only by the execution that actually emitted it, not the last visit to its AST node. */
export function bashTraceProducers(
	trace: ShellTrace,
	differencesOnly = false,
): (event: Event) => BashOutputFormat | undefined {
	if (!trace.history?.length || trace.historyTruncated) return () => undefined;
	const executions = new Map<string, Execution>();
	const active = new Map<number, Execution>();
	const shapes = new Map<ShellTraceNode, Shape>();
	const script = Buffer.from(trace.script);
	for (const unit of trace.units) indexUnit(unit, script, shapes);

	let descriptorsKnown = true;
	for (const event of trace.history) {
		if (event.kind === "RunEnd" && (event.logicalEnd || event.vpid === trace.rootVpid)) active.clear();
		if (
			event.kind !== "Pipeline" &&
			event.kind !== "CmdStart" &&
			event.kind !== "CmdExpanded" &&
			event.kind !== "CmdEnd"
		)
			continue;
		const node = event.u !== undefined && event.n !== undefined ? trace.units[event.u]?.nodes[event.n] : undefined;
		const shape = node && shapes.get(node);
		const pipeline = shape?.pipeline;
		if (event.kind === "Pipeline") {
			if (!pipeline || pipeline.stages.length < 2 || node?.k !== "pipeline") continue;
			// The VM emits Pipeline before the stages run, and blocks this vproc until
			// all finish. The journal doesn't retain child vpids: different parents could
			// run this same pipeline concurrently, so never pair their stages by proximity.
			if (event.vpid === undefined || (pipeline.owner !== undefined && pipeline.owner !== event.vpid)) {
				pipeline.ambiguous = true;
			}
			pipeline.owner = event.vpid;
			pipeline.current = { segment: event.segment, stages: [] };
			continue;
		}
		if (event.kind === "CmdStart") {
			if (node?.k === "simple" && event.vpid !== undefined) active.delete(event.vpid);
			continue;
		}
		// `exec` without a program can permanently join stderr to stdout. Subsequent
		// fd 1 callbacks cannot prove which stream they came from, even in descendants.
		if (event.kind === "CmdExpanded" && event.resolved === "intrinsic" && event.argv?.[0] === "exec") {
			descriptorsKnown = false;
		}
		if (!event.command) continue;
		const key = tagKey(event.command);
		const prior = executions.get(key);
		if (event.kind === "CmdEnd") {
			if (prior && sameLocation(event, prior.event)) {
				if (event.vpid === undefined || event.command.vpid === event.vpid) prior.status = event.status;
				if (active.get(event.command.vpid) === prior) active.delete(event.command.vpid);
			}
			continue;
		}
		active.delete(event.command.vpid);
		if (prior) {
			prior.format = undefined;
			prior.filter = undefined;
			continue;
		}
		if (!descriptorsKnown) continue;
		const index = shape?.index;
		if (!pipeline || index === undefined || (event.vpid !== undefined && event.command.vpid !== event.vpid)) continue;
		const argv = expandedArgv(event);
		const execution: Execution = { event, pipeline };
		active.set(event.command.vpid, execution);
		executions.set(key, execution);
		if (index === 0) execution.format = argv && bashArgvOutputFormat(argv);
		else execution.filter = argv && bashLineFilter(argv);
		if (pipeline.stages.length > 1) {
			const group = pipeline.current;
			if (!group) continue;
			const last = index === pipeline.stages.length - 1;
			if (
				group.stages[index] ||
				group.segment !== event.segment ||
				(!last && event.command.vpid === pipeline.owner)
			) {
				group.invalid = true;
			}
			group.stages[index] = execution;
			if (last) execution.invocation = group;
		}
	}

	const differences = (exec: Execution): boolean =>
		exec.status === 1 && exec.event.argv?.[0] === "diff" && exec.format !== undefined;
	const eligible = (exec: Execution): boolean =>
		exec.status === 0 ||
		differences(exec) ||
		(exec.status === undefined && trace.status === undefined && active.get(exec.event.command!.vpid) === exec);
	// Compute once per invocation, independently of scheduling or the number of stdout chunks.
	const prove = (pipe: Pipeline, group: Invocation): Invocation["proof"] => {
		const reader = group.stages[0];
		if (!reader || (differencesOnly && !differences(reader))) return false;
		const vpids = new Set<number>();
		const filters: (BashLineFilter | undefined)[] = [];
		let after = 0;
		let lastSigpipe = -1;
		let lastLimit = -1;
		for (let i = 0; i < pipe.stages.length; i++) {
			const stage = group.stages[i];
			if (!stage) return false;
			const vpid = stage.event.command!.vpid;
			if (vpids.has(vpid)) return false;
			vpids.add(vpid);
			if (i > 0) {
				filters.push(stage.filter);
				if (stage.filter?.limit) lastLimit = i;
			}
			if (stage.status === 141) lastSigpipe = i;
			else if (!eligible(stage)) return false;
			after = Math.max(after, stage.event.seq);
		}
		// Only a proven early close further downstream explains a SIGPIPE.
		if (lastSigpipe >= 0 && lastLimit <= lastSigpipe) return false;
		const format = pipelineFormat(reader.format, filters);
		// With pipefail, a successful final filter can still deliver diff's exit-1
		// patch. Only retain it if every filter preserved the reader's format.
		return !format || (differencesOnly && format !== reader.format) ? false : { after, format };
	};
	return event => {
		const tag = event.command;
		// Merged stderr is journaled on fd 1 with its own origin: it is never the file being read.
		if (event.kind !== "Output" || event.fd !== 1 || event.origin_fd !== undefined) return undefined;
		if (!tag || event.contributors?.length) return undefined;
		if (event.vpid !== undefined && event.vpid !== tag.vpid) return undefined;
		const writer = executions.get(tagKey(tag));
		if (!writer || !sameLocation(writer.event, event) || writer.event.seq >= event.seq || !eligible(writer))
			return undefined;
		const pipe = writer.pipeline;
		let format = writer.format;
		if (pipe.stages.length > 1) {
			const group = writer.invocation;
			if (!group || group.invalid || pipe.ambiguous) return undefined;
			const proof = (group.proof ??= prove(pipe, group));
			if (!proof || proof.after >= event.seq) return undefined;
			format = proof.format;
		} else if (differencesOnly && !differences(writer)) return undefined;
		if (!format) return undefined;
		// CmdExpanded can omit applied redirects. Prove each stage's source, but only parse
		// a pipeline when a qualifying execution really emitted output, once per snapshot.
		pipe.sourceOK ??= pipe.stages.every(stage =>
			isBashReaderCommandSource(pipe.source.toString("utf8", stage.lo, stage.hi)),
		);
		return pipe.sourceOK ? format : undefined;
	};
}
