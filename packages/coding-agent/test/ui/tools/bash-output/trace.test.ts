import { expect, test } from "bun:test";
import { highlightSpans } from "@oh-my-pi/pi-tui/text/highlight";
import type { ShellTrace, ShellTraceHistoryEvent } from "@oh-my-pi/pi-wire";
import { styledBashOutput } from "../../../../src/ui/tools/bash-output/style";
import { tracedBashOutput } from "../../../../src/ui/tools/bash-output/trace";

function journal(chunks: (string | { stderr: string })[], settled = false): ShellTrace {
	const script = "cat file.ts";
	const visit = { u: 0, n: 1, vpid: 2, command: { run: 0, vpid: 2, seq: 1 } };
	const history: ShellTraceHistoryEvent[] = [];
	function event(fields: Pick<ShellTraceHistoryEvent, "kind"> & Partial<ShellTraceHistoryEvent>) {
		const seq = history.length + 1;
		history.push({ ...visit, seq, t_ns: seq, ...fields });
	}
	event({ kind: "CmdExpanded", argv: ["cat", "file.ts"], resolved: "native", assigns: [], redirs: [] });
	for (const chunk of chunks) {
		if (typeof chunk === "string") event({ kind: "Output", fd: 1, text: chunk });
		else event({ kind: "Output", fd: 2, text: chunk.stderr });
	}
	if (settled) event({ kind: "CmdEnd", status: 0 });
	return {
		v: 1,
		seq: history.length,
		t_ns: history.length,
		script,
		units: [
			{
				at: 0,
				bytes: script.length,
				line: 1,
				nodes: [
					{ k: "pipeline", lo: 0, hi: script.length, state: "ok" },
					{ k: "simple", lo: 0, hi: script.length, p: 0, state: "ok" },
				],
			},
		],
		history,
		formats: [{ command: visit.command, fmt: "file:ts" }],
		...(settled ? { status: 0 } : {}),
	};
}

test("a split CRLF from one writer aligns Unicode code on both sides of stderr", () => {
	const first = 'const π = "🦊";';
	const last = "export { π };";
	const trace = journal([`${first}\r`, { stderr: "" }, "\n", { stderr: "notice\n" }, `${last}\n`]);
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
	expect(tracedBashOutput(journal(["mixed\r", { stderr: "\n" }]), "mixed")).toBeUndefined();
	expect(tracedBashOutput(journal(["a\r\n", { stderr: " \n" }]), "a")).toBe("typescript");
});

test("a carriage return that redraws a row is not a source newline", () => {
	expect(tracedBashOutput(journal(["10%\r", "20%"]), "10%\n20%")).toBeUndefined();
});

test("a presenter footer must start a new line after a settled run", () => {
	const text = "a\r\nb\r\nfooter";
	expect(tracedBashOutput(journal(["a\nb"]), text)).toBeUndefined();
	const trace = journal(["a\nb"], true);
	expect(tracedBashOutput(trace, text)).toEqual({
		kind: "traced",
		ranges: [{ first: 0, end: 2, format: "typescript" }],
	});
	expect(tracedBashOutput(trace, "a\nbfooter")).toBeUndefined();
});

test("two visits writing the same language on stdout do not share ownership of a split CRLF", () => {
	const trace = journal(["a\nmixed\r"], true);
	const next = journal(["\nz"], true);
	for (const event of next.history!) {
		const seq = ++trace.seq;
		trace.t_ns = seq;
		trace.history!.push({ ...event, seq, t_ns: seq, command: { ...event.command!, seq: 2 } });
	}
	trace.formats!.push({ command: { run: 0, vpid: 2, seq: 2 }, fmt: "file:ts" });
	expect(tracedBashOutput(trace, "a\nmixed\nz")).toEqual({
		kind: "traced",
		ranges: [
			{ first: 0, end: 1, format: "typescript" },
			{ first: 2, end: 3, format: "typescript" },
		],
	});
});

test("folding attributed source keeps multiline tokens in context without styling adjacent terminal rows", () => {
	const source = "/* comment\nconst nested = 42;\n*/";
	const lines = `notice\n${source}`;
	const format = { kind: "traced", ranges: [{ first: 1, end: 4, format: "typescript" }] } as const;
	const expected = highlightSpans(source, "typescript");
	const { rows } = styledBashOutput(lines, format, 2);
	expect(rows[0]).toBe("notice");
	expect(rows.slice(-2)).toEqual(expected.slice(-2));
});
