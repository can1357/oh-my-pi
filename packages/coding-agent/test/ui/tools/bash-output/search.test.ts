import { expect, test } from "bun:test";
import { highlightSpans } from "@oh-my-pi/pi-tui/text/highlight";
import { bashOutputFormat } from "../../../../src/ui/tools/bash-output/source";
import { styledBashOutput } from "../../../../src/ui/tools/bash-output/style";

function output(command: string, text: string, previewLines?: number) {
	const format = bashOutputFormat(command);
	if (!format) throw new Error(`No format for ${command}`);
	return styledBashOutput(text, format, previewLines);
}

test("only the body after the first match prefix enters the reported path's grammar", () => {
	const ts = 'const text = "a:17:b";';
	const py = 'def match(s: str = "case:72:"):';
	const paths = ["src/a.ts:17:", "C:\\my dir\\b.py:200:"];
	const { rows } = output("rg -n .", `${paths[0]}${ts}\n${paths[1]}${py}\nc:7:return 3;`);
	expect(rows).toEqual([
		[{ t: paths[0] }, ...highlightSpans(ts, "typescript")[0]!],
		[{ t: paths[1] }, ...highlightSpans(py, "python")[0]!],
		[{ t: "c:7:" }, ...highlightSpans("return 3;", "c")[0]!],
	]);
});

test("unknown paths, missing numbers, context separators and diagnostics stay plain", () => {
	const lines = [
		"item.not-a-language:5:const x = 1;",
		"item.ts:const x = 'v:3:x';",
		"12:const x = 1;",
		"item.ts:000:const zero = 0;",
		"item.ts:5:",
		"src/a.ts-12-other.py:7:def context():",
		"12-other.py:7:def context():",
		"--",
		"rg: item.ts:5: bad input",
	];
	expect(output("rg -nHC2 x src", lines.join("\n")).rows).toEqual(lines);
});

test("a number-only prefix leaves tabs intact and the folded view keeps the blank last row", () => {
	const body = '\tconst s = "x.ts:4:next";';
	const text = `other.py:1:def a():\r\n002:${body}\r\n`;
	const { spans, rows } = output("grep -n x main.ts", text, 2);
	expect(rows).toEqual(["other.py:1:def a():", [{ t: "002:" }, ...highlightSpans(body, "typescript")[0]!], ""]);
	expect(spans.map(span => span.t).join("")).toBe(`… 1 earlier line\n002:${body}\n`);
});

test("selected matches don't share an open comment, even if a filter numbers them consecutively", () => {
	const command = "grep '/\\*' main.ts";
	const matches = ["foo(); /* start", "const y = 2; /* note */"];
	const { rows } = output(command, matches.join("\n"));
	expect(rows).toEqual(matches.map(line => highlightSpans(line, "typescript")[0]));
	expect(output(`${command} | grep -n .`, `1:${matches[0]}\n2:${matches[1]}`).rows[1]).toEqual([
		{ t: "2:" },
		...highlightSpans(matches[1]!, "typescript")[0]!,
	]);
});

test("a match and its context are adjacent lines of the file: one block, unless a clip may have cut them", () => {
	const source = ["// note", "export const x = `a", "b`;"];
	const prefixes = ["src/a.ts-3-", "src/a.ts:4:", "src/a.ts-5-"];
	const lines = source.map((line, i) => prefixes[i] + line);
	lines.push("src/b.ts-6-export const y = 2;", "--", "src/a.ts-9-orphan context");
	const command = "rg -nC1 'export' src";
	const text = lines.join("\n");
	const colored = highlightSpans(source.join("\n"), "typescript");
	expect(output(command, text).rows).toEqual([
		...colored.map((row, i) => [{ t: prefixes[i]! }, ...row]),
		...lines.slice(3),
	]);
	// A clip can hide a closing backtick, so the next line must not inherit the string's color.
	expect(output(`${command} | cut -c1-80`, text).rows[2]).toEqual([
		{ t: prefixes[2]! },
		...highlightSpans(source[2]!, "typescript")[0]!,
	]);
});

test("rg rows under the operand's path show it searched a directory and stay plain", () => {
	const command = "rg load 'sub\\vendor.ts'";
	const matches = ["def load(path):  # it's cached", "load()"];
	// rg prints walked paths with `/` even under an operand spelled with `\`.
	const listed = [`sub/vendor.ts/a.py:${matches[0]}`, `sub/vendor.ts/lib/b.py:${matches[1]}`];
	expect(output(command, listed.join("\n")).rows).toEqual(listed);
	expect(output(command, matches.join("\n")).rows).toEqual(matches.map(line => highlightSpans(line, "typescript")[0]));
});
