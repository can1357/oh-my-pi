import { expect, test } from "bun:test";
import { highlightSpans } from "@oh-my-pi/pi-tui/text/highlight";
import type { ShellTrace, ShellTraceHistoryEvent } from "@oh-my-pi/pi-wire";
import { styledBashOutput } from "../../../../src/ui/tools/bash-output/style";
import { bashTraceProducers, tracedBashOutput } from "../../../../src/ui/tools/bash-output/trace";

/** A journal of commands; `fmt` is the shell's verdict for the command's pipeline invocation. */
function journal() {
	const history: ShellTraceHistoryEvent[] = [];
	const trace: ShellTrace = { v: 1, seq: 0, t_ns: 0, script: "", units: [], history, formats: [] };
	let vpid = 1;
	function append(kind: ShellTraceHistoryEvent["kind"], fields: Partial<ShellTraceHistoryEvent>) {
		const seq = ++trace.seq;
		const event: ShellTraceHistoryEvent = { seq, t_ns: seq, kind, ...fields };
		history.push(event);
		return event;
	}
	function expand(argv: string[], fmt = "file:ts") {
		const v = ++vpid;
		const command = { run: 0, vpid: v, seq: trace.seq + 1 };
		trace.formats!.push({ command, fmt });
		return append("CmdExpanded", { vpid: v, command, resolved: "native", argv });
	}
	const write = (e: ShellTraceHistoryEvent, text = "hello\n", fd = 1) =>
		append("Output", { vpid: e.vpid, command: e.command, text, fd });
	const end = (e: ShellTraceHistoryEvent) => append("CmdEnd", { vpid: e.vpid, command: e.command, status: 0 });
	return { trace, append, expand, write, end };
}

/** One `cat file.ts` writing `chunks` (stderr when marked); `settled` ends it and the run with status 0. */
function cat(chunks: (string | { stderr: string })[], settled = false): ShellTrace {
	const j = journal();
	const reader = j.expand(["cat", "file.ts"]);
	for (const chunk of chunks) {
		if (typeof chunk === "string") j.write(reader, chunk);
		else j.write(reader, chunk.stderr, 2);
	}
	if (settled) {
		j.end(reader);
		j.trace.status = 0;
	}
	return j.trace;
}

test("only unambiguous stdout of the writer the shell classified may be colored", () => {
	const j = journal();
	const out = j.write(j.expand(["cat", "a.ts"]));
	const format = bashTraceProducers(j.trace);
	expect(format(out)).toBe("typescript");
	expect(format({ ...out, command: undefined })).toBeUndefined();
	// Merged stderr arrives on fd 1, as can chunks coalesced from several writers.
	expect(format({ ...out, origin_fd: 2 })).toBeUndefined();
	expect(format({ ...out, contributors: [{ bytes: [1], t_ns: 0 }] })).toBeUndefined();
	j.trace.status = 0;
	expect(bashTraceProducers(j.trace)(out)).toBeUndefined(); // Lost CmdEnd, not a successful read.
});

test("an exit-1 run keeps only patches, even from a successful writer", () => {
	const j = journal();
	const json = j.expand(["jq", "."], "json");
	const out = j.write(json);
	j.end(json);
	j.trace.status = 1;
	expect(bashTraceProducers(j.trace)(out)).toBeDefined();
	expect(bashTraceProducers(j.trace, true)(out)).toBeUndefined();
});

test("a permanent exec redirect makes later descriptor provenance unknown", () => {
	const j = journal();
	const early = j.expand(["cat", "a.ts"]);
	j.end(early);
	j.append("CmdExpanded", { argv: ["exec"], resolved: "intrinsic" });
	const late = j.expand(["cat", "a.ts"]);
	const format = bashTraceProducers(j.trace);
	expect(format(j.write(early))).toBe("typescript");
	expect(format(j.write(late))).toBeUndefined();
});

test("a split CRLF from one writer aligns Unicode code on both sides of stderr", () => {
	const first = 'const π = "🦊";';
	const last = "export { π };";
	const trace = cat([`${first}\r`, { stderr: "" }, "\n", { stderr: "notice\n" }, `${last}\n`]);
	const text = [first, "notice", last].join("\r\n");
	const format = tracedBashOutput(trace, text);
	if (!format) throw new Error("expected attributed output");
	expect(styledBashOutput(text, format, undefined).rows).toEqual([
		highlightSpans(first, "typescript")[0]!,
		"notice",
		highlightSpans(last, "typescript")[0]!,
	]);
});

test("a different writer's terminator still disqualifies the row after the presenter trims it", () => {
	expect(tracedBashOutput(cat(["mixed\r", { stderr: "\n" }]), "mixed")).toBeUndefined();
	expect(tracedBashOutput(cat(["a\r\n", { stderr: " \n" }]), "a")).toBe("typescript");
});

test("a presenter footer must start a new line after a settled run", () => {
	const text = "a\r\nb\r\nfooter";
	expect(tracedBashOutput(cat(["a\nb"]), text)).toBeUndefined();
	const trace = cat(["a\nb"], true);
	expect(tracedBashOutput(trace, text)).toEqual({
		kind: "traced",
		ranges: [{ first: 0, end: 2, format: "typescript" }],
	});
	expect(tracedBashOutput(trace, "a\nbfooter")).toBeUndefined();
});

test("two writers of the same language do not share ownership of a split CRLF", () => {
	const j = journal();
	const a = j.expand(["cat", "a.ts"]);
	j.write(a, "a\nmixed\r");
	j.end(a);
	const b = j.expand(["cat", "b.ts"]);
	j.write(b, "\nz");
	j.end(b);
	j.trace.status = 0;
	expect(tracedBashOutput(j.trace, "a\nmixed\nz")).toEqual({
		kind: "traced",
		ranges: [
			{ first: 0, end: 1, format: "typescript" },
			{ first: 2, end: 3, format: "typescript" },
		],
	});
});
