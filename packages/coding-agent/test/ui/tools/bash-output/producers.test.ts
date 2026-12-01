import { expect, test } from "bun:test";
import type { ShellTrace, ShellTraceHistoryEvent } from "@oh-my-pi/pi-wire";
import { bashTraceProducers } from "../../../../src/ui/tools/bash-output/producers";

/** A journal of commands; `fmt` is the shell's verdict for the command's pipeline invocation. */
function fixture() {
	const history: ShellTraceHistoryEvent[] = [];
	const trace: ShellTrace = { v: 1, seq: 0, t_ns: 0, script: "", units: [], history, formats: [] };
	let vpid = 1;
	function append(kind: ShellTraceHistoryEvent["kind"], fields: Partial<ShellTraceHistoryEvent>) {
		const seq = ++trace.seq;
		const event: ShellTraceHistoryEvent = { seq, t_ns: seq, kind, ...fields };
		history.push(event);
		return event;
	}
	/** `exitOneOk`: the shell marked this writer's exit 1 as success (it does so for `diff`). */
	function expand(argv: string[], fmt?: string, extra?: Partial<ShellTraceHistoryEvent>, exitOneOk?: true) {
		const v = ++vpid;
		const command = { run: 0, vpid: v, seq: trace.seq + 1 };
		if (fmt) trace.formats!.push({ command, fmt, ...(exitOneOk && { exitOneOk }) });
		return append("CmdExpanded", { vpid: v, command, resolved: "native", assigns: [], redirs: [], argv, ...extra });
	}
	const output = (e: ShellTraceHistoryEvent) =>
		append("Output", { vpid: e.vpid, command: e.command, text: "hello\n", fd: 1 });
	const end = (e: ShellTraceHistoryEvent, status = 0) =>
		append("CmdEnd", { vpid: e.vpid, command: e.command, status });
	return { trace, append, expand, output, end };
}

test("only unambiguous stdout of the writer the shell classified may be colored", () => {
	const f = fixture();
	const out = f.output(f.expand(["cat", "a.ts"], "file:ts"));
	const format = bashTraceProducers(f.trace);
	expect(format(out)).toBe("typescript");
	expect(format({ ...out, command: undefined })).toBeUndefined();
	// Merged stderr arrives on fd 1, as can chunks coalesced from several writers.
	expect(format({ ...out, origin_fd: 2 })).toBeUndefined();
	expect(format({ ...out, contributors: [{ bytes: [1], t_ns: 0 }] })).toBeUndefined();
	f.trace.status = 0;
	expect(bashTraceProducers(f.trace)(out)).toBeUndefined(); // Lost CmdEnd, not a successful read.
});

test("each invocation's output takes its own writer's format", () => {
	const f = fixture();
	const rust = f.output(f.expand(["head", "-n1"], "file:rs"));
	const markdown = f.output(f.expand(["head", "-n1"], "markdown"));
	const plain = f.output(f.expand(["head", "-n1"]));
	const format = bashTraceProducers(f.trace);
	expect([format(rust), format(markdown), format(plain)]).toEqual(["rust", "markdown", undefined]);
});

test("a failed writer stays plain unless it is diff reporting differences", () => {
	const f = fixture();
	const cat = f.expand(["cat", "a.ts", "missing.ts"], "file:ts");
	const catOut = f.output(cat);
	f.end(cat, 1);
	const diff = f.expand(["/usr/bin/diff", "-u", "old", "new"], "diff", undefined, true);
	const diffOut = f.output(diff);
	f.end(diff, 1);
	const filter = f.expand(["cat"], "diff");
	const filterOut = f.output(filter);
	f.end(filter);
	const killed = f.expand(["head"], "diff");
	const killedOut = f.output(killed);
	f.end(killed, 141);
	f.trace.status = 1;
	for (const differencesOnly of [false, true]) {
		const format = bashTraceProducers(f.trace, differencesOnly);
		expect(format(catOut)).toBeUndefined();
		expect(format(diffOut)).toEqual({ kind: "git", view: "patch" });
		expect(format(filterOut)).toEqual({ kind: "git", view: "patch" });
		expect(format(killedOut)).toBeUndefined();
	}
});

test("an exit-1 run keeps only patches, even from a successful writer", () => {
	const f = fixture();
	const json = f.expand(["jq", "."], "json");
	const out = f.output(json);
	f.end(json);
	f.trace.status = 1;
	expect(bashTraceProducers(f.trace)(out)).toBeDefined();
	expect(bashTraceProducers(f.trace, true)(out)).toBeUndefined();
});

test("a permanent exec redirect makes later descriptor provenance unknown", () => {
	const f = fixture();
	const early = f.expand(["cat", "a.ts"], "file:ts");
	f.end(early);
	f.append("CmdExpanded", { argv: ["exec"], resolved: "intrinsic" });
	const late = f.expand(["cat", "a.ts"], "file:ts");
	const before = f.output(early);
	const after = f.output(late);
	const format = bashTraceProducers(f.trace);
	expect(format(before)).toBe("typescript");
	expect(format(after)).toBeUndefined();
});
