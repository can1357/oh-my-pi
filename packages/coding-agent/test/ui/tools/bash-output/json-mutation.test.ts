import { expect, test } from "bun:test";
import { highlightSpans } from "@oh-my-pi/pi-tui/text/highlight";
import { bashArgvOutputFormat } from "../../../../src/ui/tools/bash-output/classify";
import { JSON_OUTPUT } from "../../../../src/ui/tools/bash-output/json";
import { styledBashOutput } from "../../../../src/ui/tools/bash-output/style";

const escaped = 'key " \\ \t\n ][ 雪';
const values = [{ [escaped]: [null, { text: escaped }] }, [true, 0, { nested: [escaped] }, {}]];

function classify(argv: string[], kind: "json-output" | "json-lines") {
	const format = bashArgvOutputFormat(argv);
	if (typeof format !== "object" || format.kind !== kind)
		throw new Error(`Expected ${kind} for ${JSON.stringify(argv)}`);
	return format;
}

test("jq option classification distinguishes mode switches from identically spelled data", () => {
	for (const mode of ["-cr", "-j", "-C", "--raw-output", "--raw-output0", "--seq", "--help", "--version"]) {
		const args = ["--arg", "v", mode, "--argjson", "n", "-3", "."];
		classify(["jq", "-Sc", ...args], "json-output");
		classify(["jq", ".", "--", mode], "json-output");
		for (const argv of [
			["jq", mode, ...args],
			["jq", ...args, mode],
		]) {
			expect(bashArgvOutputFormat(argv), JSON.stringify(argv)).toBeUndefined();
		}
	}
	for (const flag of ["--arg", "--argjson"]) {
		for (const args of [[], ["name"]]) expect(bashArgvOutputFormat(["jq", ".", flag, ...args])).toBeUndefined();
	}
});

test("JSONL readers and compact jq style exactly the intact container records", () => {
	const readers = [
		...["jsonl", "NDJSON"].flatMap(ext =>
			[["cat"], ["tail", "-5"], ["grep", "."]].map(argv => [...argv, `my log.${ext}`]),
		),
		["jq", "--compact-output", "."],
	];
	for (const argv of readers) {
		const jq = argv[0] === "jq";
		const format = classify(argv, jq ? "json-output" : "json-lines");
		const lines = values.flatMap(value => {
			const json = JSON.stringify(value);
			return [
				jq ? json : `\t${json} `,
				json.slice(0, -1),
				`${json.slice(0, -1)},${json.at(-1)}`,
				JSON.stringify(json),
			];
		});
		lines.push("42", "null", "not JSON", "");
		const text = lines.join("\n");
		const { rows, spans } = styledBashOutput(text, format, undefined);
		expect(spans.map(s => s.t).join("")).toBe(text);
		expect(rows, JSON.stringify(argv)).toEqual(
			lines.map((line, i) => (i < values.length * 4 && i % 4 === 0 ? highlightSpans(line, "json")[0]! : line)),
		);
	}
});

test("only generic detection accepts a suffix; only JSONL and generic detection accept indentation", () => {
	const json = '{"":["",true,-4.2e+3]}';
	const lines = [`\t${json} `, `${json} suffix`, `${json} ${json}`];
	const text = lines.join("\n");
	expect(styledBashOutput(text, JSON_OUTPUT, undefined).rows).toEqual(lines);
	const jsonl = classify(["cat", "rows.jsonl"], "json-lines");
	expect(styledBashOutput(text, jsonl, undefined).rows).toEqual([
		highlightSpans(lines[0]!, "json")[0]!,
		...lines.slice(1),
	]);
	const generic = styledBashOutput(text, { kind: "traced", ranges: [] }, undefined, undefined, false, true);
	for (const [i, suffix] of [" ", " suffix", ` ${json}`].entries()) {
		const row = generic.rows[i]!;
		if (typeof row === "string") throw new Error(`Missing JSON prefix: ${row}`);
		expect(row.map(s => s.t).join("")).toBe(lines[i]!);
		expect(row.filter(s => s.s === "syntaxString").map(s => s.t)).toEqual(['""', '""']);
		expect(row).toContainEqual({ t: "true", s: "syntaxKeyword" });
		expect(row.at(-1)).toEqual({ t: suffix });
	}
});

test("jq folds only whole, validated documents inside the producing range", () => {
	const format = classify(["jq", "--tab", "."], "json-output");
	for (const value of values) {
		const pretty = JSON.stringify(value, null, "\t");
		const document = pretty.split("\n");
		const compact = JSON.stringify(value);
		// Compact + pretty stream, a hidden syntax error, and an unattributed compact record.
		const bad = [...document];
		bad[1] += ",,";
		const lines = [compact, ...document, ...bad, compact];
		const expected = [...highlightSpans(compact, "json"), ...highlightSpans(pretty, "json"), ...bad, compact];
		const traced = { kind: "traced", ranges: [{ first: 0, end: lines.length - 1, format }] } as const;
		for (let hidden = 0; hidden < lines.length; hidden++) {
			const { rows, spans } = styledBashOutput(lines.join("\n"), traced, lines.length - hidden);
			expect(rows, `hidden=${hidden}: ${pretty}`).toEqual([...lines.slice(0, hidden), ...expected.slice(hidden)]);
			const prefix = hidden ? `… ${hidden} earlier ${hidden === 1 ? "line" : "lines"}\n` : "";
			expect(spans.map(s => s.t).join("")).toBe(prefix + lines.slice(hidden).join("\n"));
		}
		// A missing opener/closer cannot be borrowed from the neighboring writer.
		for (const [first, end] of [
			[1, document.length],
			[0, document.length - 1],
		] as const) {
			const partial = { kind: "traced", ranges: [{ first, end, format }] } as const;
			expect(styledBashOutput(pretty, partial, undefined).rows).toEqual(document);
		}
	}
});

test("only visible, unclassified and uncut rows in a traced batch get fallback JSON colors", () => {
	const record = "\t[42]";
	const lines = [record, record, `${record} cut…`, `${record} ok`];
	const traced = { kind: "traced", ranges: [{ first: 1, end: 2, format: JSON_OUTPUT }] } as const;
	const { rows } = styledBashOutput(lines.join("\n"), traced, 3, 3, true, true);
	// jq cannot vouch for an indented record; fallback must not second-guess it.
	expect(rows.slice(0, 3)).toEqual(lines.slice(0, 3));
	expect(rows[3]).toEqual(expect.arrayContaining([{ t: "42", s: "syntaxNumber" }, { t: " ok" }]));
});
