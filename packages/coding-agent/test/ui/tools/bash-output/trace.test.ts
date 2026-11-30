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
		...(settled ? { status: 0 } : {}),
	};
}

test("CRLF and LF agree in either direction without shifting Unicode source or styling stderr", () => {
	const first = 'const π = "🦊";';
	const last = "export { π };";
	for (const [sourceLF, displayLF] of [
		["\r\n", "\n"],
		["\n", "\r\n"],
	] as const) {
		const trace = journal([first + sourceLF, { stderr: "notice" + sourceLF }, last + sourceLF]);
		const text = [first, "notice", last].join(displayLF);
		const format = tracedBashOutput(trace, text);
		if (typeof format !== "object" || format.kind !== "traced") throw new Error("expected traced rows");
		const { rows, spans } = styledBashOutput(text, format, undefined);
		expect(rows).toEqual([highlightSpans(first, "typescript")[0]!, "notice", highlightSpans(last, "typescript")[0]!]);
		expect(spans.map(span => span.t).join("")).toBe([first, "notice", last].join("\n"));
		expect(trace.history?.[1]?.text).toBe(first + sourceLF);
	}
});

test("CR and LF from the same writer may arrive separately, even around empty output", () => {
	for (const lf of ["\n", "\r\n"]) {
		const trace = journal(["a\r", { stderr: "" }, "\nb\r", "\n"]);
		expect(tracedBashOutput(trace, `a${lf}b`)).toBe("typescript");
	}
});

test.each(["\n", "\r\n"])("a column-cut row stays plain without losing source colors after its %j newline", lf => {
	const first = "const a = 1;";
	const long = "const c = 3; /* a note whose closing the cap cut */";
	const last = "const b = 2;";
	// The cut falls inside the second chunk; the first one ends mid-row.
	const trace = journal([`${first}\n${long.slice(0, 18)}`, `${long.slice(18)}\n${last}\n`], true);
	const cut = `${long.slice(0, 20)}…`;
	const text = [first, cut, last].join(lf);
	expect(tracedBashOutput(trace, text)).toBeUndefined();
	const format = tracedBashOutput(trace, text, false, true);
	expect(format).toBe("typescript");
	expect(styledBashOutput(text, format!, undefined, undefined, true).rows).toEqual([
		highlightSpans(first, "typescript")[0]!,
		cut,
		highlightSpans(last, "typescript")[0]!,
	]);
});

test("a writer change in or just before the terminator disqualifies only that row", () => {
	for (const [end, terminator] of [
		["\r", "\n"],
		["", "\r\n"],
		["", "\n"],
	] as const) {
		const trace = journal([`a\nmixed${end}`, { stderr: terminator }, "z"]);
		expect(tracedBashOutput(trace, "a\nmixed\r\nz")).toEqual({
			kind: "traced",
			ranges: [
				{ first: 0, end: 1, format: "typescript" },
				{ first: 2, end: 3, format: "typescript" },
			],
		});
		// The presenter trimmed this terminator; its ownership still matters.
		expect(tracedBashOutput(journal([`mixed${end}`, { stderr: terminator }]), "mixed")).toBeUndefined();
	}
	expect(tracedBashOutput(journal(["a\r\n", { stderr: " \n" }]), "a")).toBe("typescript");
});

test("bare carriage returns, hidden controls and all non-newline mismatches stay plain", () => {
	for (const trace of [journal(["done\r"]), journal(["done", "\r", " \n"]), journal(["done\v"])]) {
		expect(tracedBashOutput(trace, "done")).toBeUndefined();
	}
	expect(tracedBashOutput(journal(["10%\r", "20%"]), "10%\n20%")).toBeUndefined();
	expect(tracedBashOutput(journal(["a\nb"]), "a\rb")).toBeUndefined();
	expect(tracedBashOutput(journal(["a\r\né"]), "a\ne\u0301")).toBeUndefined();
	expect(tracedBashOutput(journal(["a\r\nb"]), "a")).toBeUndefined();
});

test("only settled traces can stop at a presenter-added LF or CRLF footer", () => {
	for (const lf of ["\n", "\r\n"]) {
		const text = `a${lf}b${lf}footer`;
		expect(tracedBashOutput(journal(["a\r", "\nb"]), text)).toBeUndefined();
		expect(tracedBashOutput(journal(["a\r", "\nb"], true), text)).toEqual({
			kind: "traced",
			ranges: [{ first: 0, end: 2, format: "typescript" }],
		});
		expect(tracedBashOutput(journal(["a\r", "\nb"], true), `a${lf}bfooter`)).toBeUndefined();
	}
});

test("two visits writing the same language on stdout do not share ownership of a split CRLF", () => {
	const trace = journal(["a\nmixed\r"], true);
	const next = journal(["\nz"], true);
	for (const event of next.history!) {
		const seq = ++trace.seq;
		trace.t_ns = seq;
		trace.history!.push({ ...event, seq, t_ns: seq, command: { ...event.command!, seq: 2 } });
	}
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
	for (let count = 1; count <= 3; count++) {
		const { rows } = styledBashOutput(lines, format, count);
		expect(rows[0]).toBe("notice");
		expect(rows.slice(-count)).toEqual(expected.slice(-count));
	}
});
