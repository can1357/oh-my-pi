/**
 * `ShellTrace`: the live model of one embedded-shell run, produced by omp-shell's
 * `RunTrace` (`crates/shell/src/bash/trace.rs`), polled over napi, carried in
 * the bash tool's `details.trace`, and forwarded verbatim to Tern as the `shell`
 * node's props. Every offset is a BYTE offset; UIs convert bytes to characters
 * when the script is not ASCII. Fields at their default are omitted.
 */

/**
 * Bytes a run produced (expansions, assignments, eval bodies, diagnostics):
 * a string when they are UTF-8, else the raw byte values. Nothing is replaced,
 * so values and byte offsets stay exactly what the engine recorded.
 */
export type ShellTraceBytes = string | number[];

/** NodeKind of the engine's AST, snake_case. `assign` and `word` are not statements. */
export type ShellTraceNodeKind =
	| "and_or"
	| "pipeline"
	| "simple"
	| "brace"
	| "subshell"
	| "if"
	| "while"
	| "until"
	| "for"
	| "arith_for"
	| "select"
	| "case"
	| "arith"
	| "cond"
	| "func_def"
	| "coproc"
	| "assign"
	| "word";

/** How the engine resolved a simple command's name. */
export type ShellTraceResolved =
	| "function"
	| "intrinsic"
	| "tool"
	| "native"
	| "device"
	| "self_shell"
	| "external"
	| "not_found"
	| "none";

/** Derived at snapshot time (contract §3); always present. */
export type ShellTraceState = "pending" | "running" | "ok" | "fail" | "skipped";

export interface ShellTraceRedir {
	fd: number;
	op: string;
	target: ShellTraceBytes;
}

export interface ShellTraceDiag {
	code: string;
	message: ShellTraceBytes;
}

/** One AST node of a unit; the unit's `nodes` index is the AstNodeId. */
export interface ShellTraceNode {
	k: ShellTraceNodeKind;
	/** Byte span relative to the unit source. */
	lo: number;
	hi: number;
	/** Parent node id; absent for the root. */
	p?: number;
	state: ShellTraceState;
	/** CmdStart count. */
	runs?: number;
	/** CmdStart − CmdEnd. */
	live?: number;
	/** Status of the last CmdEnd. */
	st?: number;
	/** CmdEnds with a non-zero status. */
	fails?: number;
	/** Sum of `dur_ns` over the ended runs. */
	ns?: number;
	/** `t_ns` of the last CmdStart, relative to RunStart. */
	at?: number;
	/** Last CmdExpanded argv (each arg ≤ 256 bytes, ≤ 64 args). */
	argv?: ShellTraceBytes[];
	/** The full argv length when `argv` was cut. */
	argc?: number;
	/** Last CmdExpanded assigns. */
	env?: [ShellTraceBytes, ShellTraceBytes][];
	res?: ShellTraceResolved;
	redirs?: ShellTraceRedir[];
	/** Pipestatus of the last CmdEnd. */
	pipe?: number[];
	/** Last IterStart n. */
	iter?: number;
	/** LoopEnd iterations. */
	iters?: number;
	/** Last Branch decision. */
	taken?: boolean;
	/** A Background event named this node. */
	bg?: boolean;
	/** Last Spawn pid. */
	pid?: number;
	/** Actual last command completion timestamp and trace revision. */
	end_ns?: number;
	end_seq?: number;
}

/** One compiled unit (a top-level command, or an eval/function body). */
export interface ShellTraceUnit {
	/** Byte offset of the unit inside `script`; absent when the unit is not part of the script. */
	at?: number;
	/** 1-based script line. */
	line: number;
	/** Exact UTF-8 source byte length, including heredocs; absent in older traces. */
	bytes?: number;
	/** The unit's source; present only for unlocated units (an eval or function body). */
	source?: ShellTraceBytes;
	/** Opaque canonical native syntax archive. Only omp-shell may interpret it. */
	syntax?: unknown;
	/** Compiler-known wrapper bytes removed from this unit's displayed source. */
	projection?: number;
	/** Script a callout (`timeout`, `git`, `xargs`, …) ran for its operands, or a script file run in place of the program a command named (`ENOEXEC`); its calling command stands for it. */
	callout?: boolean;
	/** Command (unit index, node id) that ran this unit's script when the script is not literal in it: `eval "$x"`, `.`, a nested shell's file. */
	runner?: { unit: number; node: number };
	nodes: ShellTraceNode[];
}

/** Exact output/execution identity; repeated visits to one node have distinct seq values. */
export interface ShellTraceCommandTag {
	/** Actual engine field: descendant vprocs without a root run queue use 0.
	 * Do not reject those tags; capture generation and explicit fork events
	 * establish run ownership, while vpid/seq distinguish the producer. */
	run: number;
	vpid: number;
	seq: number;
}

/** Proven byte fragment of a decoded scalar spanning different producers.
 * The containing Output has no single primary producer; these at-most-four
 * bytes retain the exact contributing executions without guessing ownership. */
export interface ShellTraceOutputContributor {
	t_ns: number;
	bytes: number[];
	command?: ShellTraceCommandTag;
	vpid?: number;
	u?: number;
	n?: number;
}

/** Bounded replay journal entry. Missing u/n explicitly means unknown attribution. */
export interface ShellTraceHistoryEvent {
	/** Trace revision, including coalesced output growth. */
	seq: number;
	/** Measured monotonic engine/host nanoseconds since RunStart, like node.at. */
	t_ns: number;
	/** Original engine event sequence; absent for Output callbacks. */
	event_seq?: number;
	/** Zero-based actual minimizer segment submission; lifecycle entries remain real engine events. */
	segment?: number;
	/** The last real root RunEnd finalized the entire logical segmented call. */
	logicalEnd?: boolean;
	/** Actual host outcome after output/close draining, without replacing engine status. */
	logicalStatus?: number;
	/** Actual emitting vproc, present on semantic entries even without a command tag. */
	vpid?: number;
	kind:
		| "CmdStart"
		| "CmdExpanded"
		| "CmdEnd"
		| "Pipeline"
		| "Branch"
		| "IterStart"
		| "LoopEnd"
		| "Background"
		| "FuncEnter"
		| "FuncExit"
		| "Assign"
		| "RunStart"
		| "RunEnd"
		| "Output"
		| "Diag"
		| "Exit"
		| "ErrExit"
		| "Spawn";
	u?: number;
	n?: number;
	command?: ShellTraceCommandTag;
	status?: number;
	dur_ns?: number;
	pipestatus?: number[];
	argv?: ShellTraceBytes[];
	assigns?: [ShellTraceBytes, ShellTraceBytes][];
	resolved?: ShellTraceResolved;
	redirs?: ShellTraceRedir[];
	name?: ShellTraceBytes;
	value?: ShellTraceBytes;
	full_len?: number;
	scope?: string;
	iteration?: number;
	iterations?: number;
	taken?: boolean;
	construct?: string;
	/** `Output` text is always a string (undecodable bytes arrive as U+FFFD); `Diag` text is run bytes. */
	text?: ShellTraceBytes;
	contributors?: ShellTraceOutputContributor[];
	/** Final visible capture descriptor; merged stderr uses stdout's descriptor. */
	fd?: number;
	pid?: number;
}

export interface ShellTrace {
	v: 1;
	/** Semantic/output revision, including assignments/coalesced bytes; monotonic poll key. */
	seq: number;
	/** Root RunEnd status; absent while running. */
	status?: number;
	/** Actual root vproc, even if history trimming removed its RunStart. */
	rootVpid?: number;
	/** Run clock (ns since RunStart) at the last folded event. */
	t_ns: number;
	/** The command text given at construction. */
	script: string;
	/** Compiled units, in announce order. Scripts read at runtime (`.`, `eval`, a nested
	 * shell's file) are kept for their first 1,024 syntax nodes and 64 KiB of source; every
	 * later such unit, and every function defined in one, shares one unit without source,
	 * syntax or nodes, whose events are not journaled. */
	units: ShellTraceUnit[];
	/** Newest ≤20,000 semantic/output records, ≤2 MiB visible output and ≤8 MiB retained payload.
	 * Adjacent output from the same execution may coalesce; its seq changes
	 * when text grows. Consumers must replace the full journal on revision. */
	history?: ShellTraceHistoryEvent[];
	/** True when any replay record or output byte was evicted. */
	historyTruncated?: boolean;
	/** The last ≤ 8 diagnostics. */
	diags?: ShellTraceDiag[];
}

// Validators read every field by name: a journal holds up to 20,000 records, and keyed reads over a key list
// (`value[key]`) go megamorphic on a hot poll.

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finite(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function every(value: unknown, check: (item: unknown) => boolean): boolean {
	if (!Array.isArray(value)) return false;
	for (let index = 0; index < value.length; index++) if (!check(value[index])) return false;
	return true;
}

function byte(value: unknown): boolean {
	return finite(value) && Number.isInteger(value) && value >= 0 && value <= 255;
}

function byteValues(value: unknown): value is number[] {
	return every(value, byte);
}

function bytes(value: unknown): value is ShellTraceBytes {
	return typeof value === "string" || byteValues(value);
}

function byteList(value: unknown): value is ShellTraceBytes[] {
	return every(value, bytes);
}

function numbers(value: unknown): value is number[] {
	return every(value, finite);
}

function bytePair(item: unknown): boolean {
	return Array.isArray(item) && item.length === 2 && bytes(item[0]) && bytes(item[1]);
}

function bytePairs(value: unknown): value is [ShellTraceBytes, ShellTraceBytes][] {
	return every(value, bytePair);
}

/** An optional field: absent, or passing `check`. */
function optional(value: unknown, check: (item: unknown) => boolean): boolean {
	return value === undefined || check(value);
}

function optionalFinite(value: unknown): boolean {
	return value === undefined || finite(value);
}

function optionalBoolean(value: unknown): boolean {
	return value === undefined || typeof value === "boolean";
}

function string(value: unknown): value is string {
	return typeof value === "string";
}

const RESOLVED: ReadonlySet<unknown> = new Set<ShellTraceResolved>([
	"function",
	"intrinsic",
	"tool",
	"native",
	"device",
	"self_shell",
	"external",
	"not_found",
	"none",
]);

const NODE_KINDS: ReadonlySet<unknown> = new Set<ShellTraceNodeKind>([
	"and_or",
	"pipeline",
	"simple",
	"brace",
	"subshell",
	"if",
	"while",
	"until",
	"for",
	"arith_for",
	"select",
	"case",
	"arith",
	"cond",
	"func_def",
	"coproc",
	"assign",
	"word",
]);

const STATES: ReadonlySet<unknown> = new Set<ShellTraceState>(["pending", "running", "ok", "fail", "skipped"]);

const HISTORY_KINDS: ReadonlySet<unknown> = new Set<ShellTraceHistoryEvent["kind"]>([
	"CmdStart",
	"CmdExpanded",
	"CmdEnd",
	"Pipeline",
	"Branch",
	"IterStart",
	"LoopEnd",
	"Background",
	"FuncEnter",
	"FuncExit",
	"Assign",
	"RunStart",
	"RunEnd",
	"Output",
	"Diag",
	"Exit",
	"ErrExit",
	"Spawn",
]);

function resolved(value: unknown): value is ShellTraceResolved {
	return RESOLVED.has(value);
}

function redirection(value: unknown): value is ShellTraceRedir {
	return record(value) && finite(value.fd) && string(value.op) && bytes(value.target);
}

function redirections(value: unknown): value is ShellTraceRedir[] {
	return every(value, redirection);
}

function traceNode(value: unknown): value is ShellTraceNode {
	return (
		record(value) &&
		finite(value.lo) &&
		finite(value.hi) &&
		NODE_KINDS.has(value.k) &&
		STATES.has(value.state) &&
		optionalFinite(value.p) &&
		optionalFinite(value.runs) &&
		optionalFinite(value.live) &&
		optionalFinite(value.st) &&
		optionalFinite(value.fails) &&
		optionalFinite(value.ns) &&
		optionalFinite(value.at) &&
		optionalFinite(value.argc) &&
		optionalFinite(value.iter) &&
		optionalFinite(value.iters) &&
		optionalFinite(value.pid) &&
		optional(value.argv, byteList) &&
		optional(value.env, bytePairs) &&
		optional(value.res, resolved) &&
		optional(value.redirs, redirections) &&
		optional(value.pipe, numbers) &&
		optionalBoolean(value.taken) &&
		optionalBoolean(value.bg)
	);
}

function traceUnit(value: unknown): value is ShellTraceUnit {
	return (
		record(value) &&
		finite(value.line) &&
		optionalFinite(value.at) &&
		optionalFinite(value.bytes) &&
		optional(value.source, bytes) &&
		optionalBoolean(value.callout) &&
		every(value.nodes, traceNode)
	);
}

function commandTag(value: unknown): value is ShellTraceCommandTag {
	return record(value) && finite(value.run) && finite(value.vpid) && finite(value.seq);
}

function outputContributor(value: unknown): value is ShellTraceOutputContributor {
	return (
		record(value) &&
		finite(value.t_ns) &&
		byteValues(value.bytes) &&
		optionalFinite(value.u) &&
		optionalFinite(value.n) &&
		optionalFinite(value.vpid) &&
		optional(value.command, commandTag)
	);
}

function outputContributors(value: unknown): value is ShellTraceOutputContributor[] {
	return every(value, outputContributor);
}

function historyEntry(value: unknown): value is ShellTraceHistoryEvent {
	if (!record(value) || !finite(value.seq) || !finite(value.t_ns) || !HISTORY_KINDS.has(value.kind)) return false;
	return (
		optionalFinite(value.event_seq) &&
		optionalFinite(value.segment) &&
		optionalFinite(value.logicalStatus) &&
		optionalFinite(value.vpid) &&
		optionalFinite(value.u) &&
		optionalFinite(value.n) &&
		optionalFinite(value.status) &&
		optionalFinite(value.dur_ns) &&
		optionalFinite(value.full_len) &&
		optionalFinite(value.iteration) &&
		optionalFinite(value.iterations) &&
		optionalFinite(value.fd) &&
		optionalFinite(value.pid) &&
		optional(value.name, bytes) &&
		optional(value.value, bytes) &&
		optional(value.text, bytes) &&
		optional(value.scope, string) &&
		optional(value.construct, string) &&
		optional(value.argv, byteList) &&
		optional(value.assigns, bytePairs) &&
		optional(value.redirs, redirections) &&
		optional(value.resolved, resolved) &&
		optional(value.pipestatus, numbers) &&
		optionalBoolean(value.taken) &&
		optionalBoolean(value.logicalEnd) &&
		optional(value.command, commandTag) &&
		optional(value.contributors, outputContributors) &&
		(value.kind !== "Output" || (string(value.text) && finite(value.fd))) &&
		(value.kind !== "Assign" ||
			(bytes(value.name) && bytes(value.value) && finite(value.full_len) && string(value.scope)))
	);
}

function diag(value: unknown): value is ShellTraceDiag {
	return record(value) && string(value.code) && bytes(value.message);
}

/** Validate an untrusted persisted/native trace, including nested nodes and replay entries.
 * Callers should memoize by input reference; validating a journal is linear in its retained size.
 * This guard never caches mutable input objects as trusted. */
export function isShellTrace(value: unknown): value is ShellTrace {
	return (
		record(value) &&
		value.v === 1 &&
		finite(value.seq) &&
		finite(value.t_ns) &&
		string(value.script) &&
		optionalFinite(value.status) &&
		optionalFinite(value.rootVpid) &&
		every(value.units, traceUnit) &&
		(value.diags === undefined || every(value.diags, diag)) &&
		(value.history === undefined || every(value.history, historyEntry)) &&
		optionalBoolean(value.historyTruncated)
	);
}
