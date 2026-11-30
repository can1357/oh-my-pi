import { expect, test } from "bun:test";
import type { ShellTrace, ShellTraceHistoryEvent, ShellTraceNode } from "@oh-my-pi/pi-wire";
import { bashTraceProducers } from "../../../../src/ui/tools/bash-output/producers";

/** A real journal's fields, with explicit visit identities and UTF-8 source spans. */
function fixture(stages = ['cat "$f"'], separator = " | ", wrap: [string, string] = ["", ""]) {
	const pipeline = stages.join(separator);
	const source = wrap[0] + pipeline + wrap[1];
	const prefix = "echo π; ";
	const history: ShellTraceHistoryEvent[] = [];
	const nodes: ShellTraceNode[] = [];
	function node(k: ShellTraceNode["k"], lo: number, text: string, p?: number) {
		return nodes.push({ k, lo, hi: lo + Buffer.byteLength(text), p, state: "ok" }) - 1;
	}
	const root = node("and_or", 0, source);
	let parent = root;
	if (wrap[0]) {
		const outer = node("pipeline", 0, source, root);
		const loop = node("for", 0, source, outer);
		parent = node("and_or", Buffer.byteLength(wrap[0]), pipeline, loop);
	}
	let lo = Buffer.byteLength(wrap[0]);
	const pipe = node("pipeline", lo, pipeline, parent);
	const cmds = stages.map(stage => {
		const id = node("simple", lo, stage, pipe);
		lo += Buffer.byteLength(stage + separator);
		return id;
	});
	const trace: ShellTrace = {
		v: 1,
		seq: 0,
		t_ns: 0,
		script: prefix + source,
		units: [{ at: Buffer.byteLength(prefix), bytes: Buffer.byteLength(source), line: 1, nodes }],
		history,
	};
	function append(kind: ShellTraceHistoryEvent["kind"], fields: Partial<ShellTraceHistoryEvent>) {
		const seq = ++trace.seq;
		const event: ShellTraceHistoryEvent = { seq, t_ns: seq, u: 0, kind, ...fields };
		history.push(event);
		return event;
	}
	function expand(
		stage: number,
		seq: number,
		argv: ShellTraceHistoryEvent["argv"],
		extra?: Partial<ShellTraceHistoryEvent>,
	) {
		const vpid = stage + 2;
		return append("CmdExpanded", {
			n: cmds[stage],
			vpid,
			command: { run: 0, vpid, seq },
			resolved: "native",
			assigns: [],
			redirs: [],
			argv,
			...extra,
		});
	}
	function output(e: ShellTraceHistoryEvent, extra?: Partial<ShellTraceHistoryEvent>) {
		return append("Output", { n: e.n, vpid: e.vpid, command: e.command, text: "hello\n", fd: 1, ...extra });
	}
	function end(e: ShellTraceHistoryEvent, status = 0) {
		append("CmdEnd", { n: e.n, vpid: e.vpid, command: e.command, status });
	}
	return { trace, pipe, cmds, nodes, append, expand, output, end };
}

test("repeated visits use their own full argv and exit status, not the latest node or output arrival time", () => {
	const f = fixture(undefined, undefined, ["for f in *.ts *.py; do ", "; done"]);
	const a = f.expand(0, 10, ["cat", "first.ts"]);
	f.end(a);
	const b = f.expand(0, 11, ["cat", "second.py"]);
	const oa = f.output(a);
	const ob = f.output(b);
	f.nodes[a.n!]!.argv = ["cat", "latest.rs"];
	const live = bashTraceProducers(f.trace);
	expect(live(oa)).toBe("typescript");
	expect(live(ob)).toBe("python");
	f.end(b, 1);
	f.trace.status = 0;
	const done = bashTraceProducers(f.trace);
	expect(done(oa)).toBe("typescript");
	expect(done(ob)).toBeUndefined();
});

test("requires a matching writer tag, simple node, segment, stdout fd and expansion preceding output", () => {
	const f = fixture();
	const a = f.expand(0, 20, ["cat", "a.ts"]);
	const o = f.output(a);
	const format = bashTraceProducers(f.trace);
	for (const extra of [
		{ command: undefined },
		{ command: { run: 1, vpid: 2, seq: 20 } },
		{ command: { run: 0, vpid: 3, seq: 20 } },
		{ command: { run: 0, vpid: 2, seq: 21 } },
		{ vpid: 9 },
		{ n: f.pipe },
		{ u: undefined },
		{ segment: 4 },
		{ fd: 2 },
		// Merged stderr shares stdout's descriptor but keeps the stream it was written to.
		{ origin_fd: 2 },
		{ fd: undefined },
		{ contributors: [{ bytes: [1], t_ns: 0 }] },
		{ seq: a.seq - 1 },
	])
		expect(format({ ...o, ...extra })).toBeUndefined();
	f.trace.status = 0; // completed run without this execution's CmdEnd
	expect(bashTraceProducers(f.trace)(o)).toBeUndefined();
});

test("requires complete text argv below native item and UTF-8 cut boundaries", () => {
	const f = fixture();
	const path = `${"a".repeat(249)}.ts`;
	const sample = (argv: ShellTraceHistoryEvent["argv"]) => {
		const e = f.expand(0, f.trace.seq + 1, argv);
		const o = f.output(e);
		f.end(e);
		return o;
	};
	const good = sample(["cat", path]);
	// The 64th argv item could be followed by an unrecorded -o; a cut through a four-byte
	// character can leave only 253 bytes and a misleading file suffix at that boundary.
	const clipped = ["rg", "-n", "x", ...Array<string>(61).fill("a.ts")];
	const bad = [undefined, ["cat", [255, 46, 116, 115]], ["cat", `a${path}`], clipped].map(sample);
	const format = bashTraceProducers(f.trace);
	expect(format(good)).toBe("typescript");
	for (const o of bad) expect(format(o)).toBeUndefined();
});

test("looks at both exact source and expanded metadata for redirect and resolution eligibility", () => {
	for (const source of ["cat a.ts >out", "cat a.ts <in", "cat a.ts 2>&1", "cat a.ts 2>$null", "X=y cat a.ts"]) {
		const f = fixture([source]);
		const o = f.output(f.expand(0, 1, ["cat", "a.ts"]));
		expect(bashTraceProducers(f.trace)(o)).toBeUndefined();
	}
	const f = fixture(["cat *.ts 2>/dev/null"]);
	const expands = (extra: Partial<ShellTraceHistoryEvent>) => {
		const e = f.expand(0, f.trace.seq + 1, ["cat", "a.ts"], extra);
		const o = f.output(e);
		f.end(e);
		return o;
	};
	const good = expands({ redirs: [{ fd: 2, op: "out", target: "/dev/null" }] });
	const bad = [
		expands({ resolved: "function" }),
		expands({ resolved: undefined }),
		expands({ assigns: [["X", "1"]] }),
		expands({ redirs: [{ fd: 1, op: "out", target: "/dev/null" }] }),
	];
	const format = bashTraceProducers(f.trace);
	expect(format(good)).toBe("typescript");
	for (const o of bad) expect(format(o)).toBeUndefined();
});

test("a redirected enclosing compound cannot pass stdout provenance to the reader", () => {
	const f = fixture(undefined, undefined, ["for f in *.ts; do ", "; done 2>&1"]);
	const o = f.output(f.expand(0, 1, ["cat", "a.ts"]));
	expect(bashTraceProducers(f.trace)(o)).toBeUndefined();
});

test("pairs reader and head only within the same invocation, including reverse scheduling and late stdout", () => {
	const f = fixture(["cat $f", "head -n2"]);
	const start = () => f.append("Pipeline", { n: f.pipe, vpid: 1 });
	start();
	const reader = f.expand(0, 1, ["cat", "a.rs"]);
	const head = f.expand(1, 2, ["head", "-n2"]);
	const readerOutput = f.output(reader);
	f.end(head);
	f.end(reader, 141); // head consumed its limit and closed the pipe.
	start();
	const next = f.expand(1, 3, ["head", "-n2"]);
	const late = f.output(head);
	const missing = f.output(next);
	const secondReader = f.expand(0, 4, ["cat", "b.py"]);
	const after = f.output(next);
	const format = bashTraceProducers(f.trace);
	expect(format(readerOutput)).toBeUndefined();
	expect(format(late)).toBe("rust");
	expect(format(missing)).toBeUndefined();
	expect(format(after)).toBe("python");
	f.end(secondReader, 1);
	expect(bashTraceProducers(f.trace)(after)).toBeUndefined();
});

test("ambiguous parent vprocs, missing launch records, transforming filters and stderr pipes stay plain", () => {
	for (const [stages, separator, launches] of [
		[["cat $f", "head"], " | ", [1, 9]],
		[["cat $f", "head"], " | ", []],
		[["cat $f", "head"], " |& ", [1]],
		[["cat $f", "sort", "head"], " | ", [1]],
		[["cat $f", "head other.ts"], " | ", [1]],
		[["cat $f", "rg -o y"], " | ", [1]],
		[["cat $f", "cut -c2-5", "cat"], " | ", [1]],
		[["cat $f", "cat 2>&1", "head"], " | ", [1]],
	] as const) {
		const f = fixture([...stages], separator);
		for (const vpid of launches) f.append("Pipeline", { n: f.pipe, vpid });
		f.expand(0, 1, ["cat", "a.ts"]);
		const rest = stages.slice(1).map((s, i) => f.expand(i + 1, i + 2, s.replace(" 2>&1", "").split(" ")));
		const out = f.output(rest.at(-1)!);
		expect(bashTraceProducers(f.trace)(out)).toBeUndefined();
	}
});

test("a cut of numbered, filtered source rows keeps the format of that invocation's final writer", () => {
	const f = fixture(["cat $f", "rg -nm1 y", "cut -c1-20", "cat"]);
	const start = () => f.append("Pipeline", { n: f.pipe, vpid: 1 });
	start();
	const first = f.expand(0, 1, ["cat", "a.ts"]);
	const numbered = f.expand(1, 2, ["rg", "-nm1", "y"]);
	const cut = f.expand(2, 3, ["cut", "-c1-20"]);
	const writer = f.expand(3, 4, ["cat"]);
	f.end(first, 141);
	for (const stage of [numbered, cut, writer]) f.end(stage);
	start();
	const next = f.expand(3, 5, ["cat"]);
	const late = f.output(writer);
	const incomplete = f.output(next);
	f.expand(2, 6, ["cut", "-c1-20"]);
	f.expand(1, 7, ["rg", "-nm1", "y"]);
	f.expand(0, 8, ["cat", "b.py"]);
	const second = f.output(next);
	const intermediate = f.output(cut);
	const format = bashTraceProducers(f.trace);
	expect(format(late)).toEqual({ kind: "numbered", paths: "never", language: "typescript", standalone: true });
	expect(format(incomplete)).toBeUndefined();
	expect(format(second)).toEqual({ kind: "numbered", paths: "never", language: "python", standalone: true });
	expect(format(intermediate)).toBeUndefined();
});

test("pipefail retains exit-1 diff rows through a successful filter, not failures or other readers", () => {
	for (const [reader, filterArgv, readerStatus, filterStatus, patch] of [
		["diff -u old new", "cat", 1, 0, true],
		["diff -u old new", "cat", 2, 0, false],
		["diff -u old new", "cat", 1, 1, false],
		["diff -u old new", "jq -R .", 1, 0, false],
		["cat old.ts", "cat", 0, 0, false],
	] as const) {
		const f = fixture([reader, filterArgv]);
		f.trace.status = 1;
		f.append("Pipeline", { n: f.pipe, vpid: 1 });
		f.end(f.expand(0, 1, reader.split(" ")), readerStatus);
		const filter = f.expand(1, 2, filterArgv.split(" "));
		const out = f.output(filter);
		f.end(filter, filterStatus);
		expect(bashTraceProducers(f.trace, true)(out)).toEqual(patch ? { kind: "git", view: "patch" } : undefined);
	}
});

test("SIGPIPE is allowed only upstream of a verified early close, and never excuses other failures", () => {
	for (const [codes, expected] of [
		[[141, 141, 0, 0], "rust"],
		[[141, 2, 0, 0], undefined],
		[[0, 0, 141, 0], undefined],
		[[0, 0, 0, 141], undefined],
		[[0, 0, 0, 2], undefined],
	] as const) {
		const stages = ["cat a.rs", "cat", "head -n1", "tail -n1"];
		const f = fixture(stages);
		f.append("Pipeline", { n: f.pipe, vpid: 1 });
		const events = stages.map((s, i) => f.expand(i, i + 1, s.split(" ")));
		for (const [i, e] of events.entries()) f.end(e, codes[i]);
		const out = f.output(events.at(-1)!);
		expect(bashTraceProducers(f.trace)(out)).toBe(expected);
	}
});

test("missing, repeated, unresolved or clipped intermediate executions cannot prove a full pipe", () => {
	for (const fault of ["missing", "duplicate", "function", "argv", "segment", "vpid"]) {
		const f = fixture(["cat a.ts", "cat", "tail"]);
		f.append("Pipeline", { n: f.pipe, vpid: 1 });
		f.end(f.expand(0, 1, ["cat", "a.ts"]));
		if (fault !== "missing") {
			const cmd = f.expand(1, 2, ["cat"]);
			if (fault === "duplicate") f.expand(1, 3, ["cat"]);
			if (fault === "function") cmd.resolved = "function";
			if (fault === "argv") cmd.argv = Array<string>(64).fill("cat");
			if (fault === "segment") cmd.segment = 1;
			if (fault === "vpid") {
				cmd.vpid = 2;
				cmd.command!.vpid = 2;
			}
		}
		const out = f.output(f.expand(2, 4, ["tail"]));
		expect(bashTraceProducers(f.trace)(out)).toBeUndefined();
	}
});

test("a permanent exec redirect makes later descriptor provenance unknown", () => {
	const f = fixture();
	const early = f.expand(0, 1, ["cat", "a.ts"]);
	f.end(early);
	f.append("CmdExpanded", { argv: ["exec"], resolved: "intrinsic" });
	const late = f.expand(0, 2, ["cat", "a.ts"]);
	const before = f.output(early);
	const after = f.output(late);
	const format = bashTraceProducers(f.trace);
	expect(format(before)).toBe("typescript");
	expect(format(after)).toBeUndefined();
});
