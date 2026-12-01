import { expect, test } from "bun:test";
import type { ShellTrace, ShellTraceHistoryEvent, ShellTraceNode } from "@oh-my-pi/pi-wire";
import { bashTraceProducers } from "../../../../src/ui/tools/bash-output/producers";

/** Stages are ASCII; the unit starts at a byte offset inside the full script. */
function fixture(stages = ['cat "$f"']) {
	const source = stages.join(" | ");
	const prefix = "echo π; ";
	const history: ShellTraceHistoryEvent[] = [];
	const nodes: ShellTraceNode[] = [{ k: "pipeline", lo: 0, hi: source.length, state: "ok" }];
	let lo = 0;
	for (const stage of stages) {
		nodes.push({ k: "simple", lo, hi: lo + stage.length, p: 0, state: "ok" });
		lo += stage.length + 3;
	}
	const trace: ShellTrace = {
		v: 1,
		seq: 0,
		t_ns: 0,
		script: prefix + source,
		units: [{ at: Buffer.byteLength(prefix), bytes: source.length, line: 1, nodes }],
		history,
	};
	function append(kind: ShellTraceHistoryEvent["kind"], fields: Partial<ShellTraceHistoryEvent>) {
		const seq = ++trace.seq;
		const event: ShellTraceHistoryEvent = { seq, t_ns: seq, u: 0, kind, ...fields };
		history.push(event);
		return event;
	}
	function expand(stage: number, argv: ShellTraceHistoryEvent["argv"], extra?: Partial<ShellTraceHistoryEvent>) {
		const vpid = stage + 2;
		return append("CmdExpanded", {
			n: stage + 1,
			vpid,
			command: { run: 0, vpid, seq: trace.seq + 1 },
			resolved: "native",
			assigns: [],
			redirs: [],
			argv,
			...extra,
		});
	}
	function output(e: ShellTraceHistoryEvent) {
		return append("Output", { n: e.n, vpid: e.vpid, command: e.command, text: "hello\n", fd: 1 });
	}
	function end(e: ShellTraceHistoryEvent, status = 0) {
		append("CmdEnd", { n: e.n, vpid: e.vpid, command: e.command, status });
	}
	const launch = (vpid = 1) => append("Pipeline", { n: 0, vpid });
	return { trace, append, launch, expand, output, end };
}

test("only unambiguous stdout from the same trace segment may be colored", () => {
	const f = fixture();
	const out = f.output(f.expand(0, ["cat", "a.ts"]));
	const format = bashTraceProducers(f.trace);
	expect(format(out)).toBe("typescript");
	expect(format({ ...out, command: undefined })).toBeUndefined();
	expect(format({ ...out, segment: 4 })).toBeUndefined();
	// Merged stderr arrives on fd 1, as can chunks coalesced from several writers.
	expect(format({ ...out, origin_fd: 2 })).toBeUndefined();
	expect(format({ ...out, contributors: [{ bytes: [1], t_ns: 0 }] })).toBeUndefined();
	f.trace.status = 0;
	expect(bashTraceProducers(f.trace)(out)).toBeUndefined(); // Lost CmdEnd, not a successful read.
});

test("requires complete text argv below native item and UTF-8 cut boundaries", () => {
	const path = `${"a".repeat(249)}.ts`;
	const sample = (argv: ShellTraceHistoryEvent["argv"]) => {
		const f = fixture();
		const out = f.output(f.expand(0, argv));
		return bashTraceProducers(f.trace)(out);
	};
	// The 64th argv item could hide an output switch; a 256-byte UTF-8 cut may keep only 253 bytes.
	expect(sample(["cat", path])).toBe("typescript");
	expect(sample(["cat", `a${path}`])).toBeUndefined();
	expect(sample(["cat", [255, 46, 116, 115]])).toBeUndefined();
	expect(sample(["rg", "-n", "x", ...Array<string>(61).fill("a.ts")])).toBeUndefined();
});

test("neither a clean expansion nor safe-looking source alone proves a file read", () => {
	for (const [source, extra] of [
		["cat *.ts >out", {}],
		["cat *.ts", { resolved: "function" }],
		["cat *.ts", { redirs: [{ fd: 1, op: "out", target: "/dev/null" }] }],
	] satisfies [string, Partial<ShellTraceHistoryEvent>][]) {
		const f = fixture([source]);
		const out = f.output(f.expand(0, ["cat", "a.ts"], extra));
		expect(bashTraceProducers(f.trace)(out)).toBeUndefined();
	}
});

test("pairs reader and head only within the same invocation, including reverse scheduling and late stdout", () => {
	const f = fixture(["cat $f", "head -n2"]);
	f.launch();
	const reader = f.expand(0, ["cat", "a.rs"]);
	const head = f.expand(1, ["head", "-n2"]);
	const readerOutput = f.output(reader);
	f.end(head);
	f.end(reader, 141); // head consumed its limit and closed the pipe.
	f.launch();
	const next = f.expand(1, ["head", "-n2"]);
	const late = f.output(head);
	const missing = f.output(next);
	f.expand(0, ["cat", "b.py"]);
	const after = f.output(next);
	const format = bashTraceProducers(f.trace);
	expect(format(readerOutput)).toBeUndefined();
	expect(format(late)).toBe("rust");
	expect(format(missing)).toBeUndefined();
	expect(format(after)).toBe("python");
	f.end(next, 141); // Only a downstream early close can explain SIGPIPE.
	expect(bashTraceProducers(f.trace)(after)).toBeUndefined();
});

test("missing or competing pipeline parents cannot lend the reader's colors to head", () => {
	for (const parents of [[], [1, 9]]) {
		const f = fixture(["cat $f", "head"]);
		for (const parent of parents) f.launch(parent);
		f.expand(0, ["cat", "a.ts"]);
		const out = f.output(f.expand(1, ["head"]));
		expect(bashTraceProducers(f.trace)(out)).toBeUndefined();
	}
});

test("pipefail does not turn a transforming filter's stdout into an exit-1 diff", () => {
	const f = fixture(["diff -u old new", "jq -R ."]);
	f.launch();
	f.end(f.expand(0, ["diff", "-u", "old", "new"]), 1);
	const filter = f.expand(1, ["jq", "-R", "."]);
	const out = f.output(filter);
	f.end(filter);
	f.trace.status = 1;
	expect(bashTraceProducers(f.trace, true)(out)).toBeUndefined();
});

test("a permanent exec redirect makes later descriptor provenance unknown", () => {
	const f = fixture();
	const early = f.expand(0, ["cat", "a.ts"]);
	f.end(early);
	f.append("CmdExpanded", { argv: ["exec"], resolved: "intrinsic" });
	const late = f.expand(0, ["cat", "a.ts"]);
	const before = f.output(early);
	const after = f.output(late);
	const format = bashTraceProducers(f.trace);
	expect(format(before)).toBe("typescript");
	expect(format(after)).toBeUndefined();
});
