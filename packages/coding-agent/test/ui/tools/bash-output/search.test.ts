import { expect, test } from "bun:test";
import { highlightSpans } from "@oh-my-pi/pi-tui/text/highlight";
import { shellOutputFormat } from "../../../../src/ui/tools/bash-output/format";
import { styledBashOutput } from "../../../../src/ui/tools/bash-output/style";

/** Rows as the renderer draws the shell's format class `fmt`. */
function output(fmt: string, text: string, previewLines?: number) {
	const format = shellOutputFormat(fmt);
	if (!format) throw new Error(`No renderer for ${fmt}`);
	return styledBashOutput(text, format, previewLines);
}

test("only the body after the first match prefix enters the reported path's grammar", () => {
	const ts = 'const text = "a:17:b";';
	const py = 'def match(s: str = "case:72:"):';
	const paths = ["src/a.ts:17:", "C:\\my dir\\b.py:200:"];
	const { rows } = output("numbered", `${paths[0]}${ts}\n${paths[1]}${py}\nc:7:return 3;`);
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
	expect(output("numbered", lines.join("\n")).rows).toEqual(lines);
});

test("a number-only prefix takes the read file's grammar, leaves tabs intact and folds to the tail", () => {
	const body = '\tconst s = "x.ts:4:next";';
	const text = `1:import a;\r\n009:${body}\r\n`;
	const { spans, rows } = output("numbered:ts", text, 2);
	expect(rows[1]).toEqual([{ t: "009:" }, ...highlightSpans(body, "typescript")[0]!]);
	expect(spans.map(span => span.t).join("")).toBe(`… 1 earlier line\n009:${body}\n`);
});

test("cat -n rows keep their padded number and tab plain and highlight the file as one block", () => {
	const source = ["/* a", "   b */", "const x = 1;"];
	const lines = source.map((row, k) => `${String(k + 1).padStart(6)}\t${row}`);
	const { rows } = output("numbered:ts", lines.join("\n"));
	const block = highlightSpans(source.join("\n"), "typescript");
	expect(rows).toEqual(lines.map((line, k) => [{ t: line.slice(0, 7) }, ...block[k]!]));
});

test("match rows color the text after the path in that path's grammar", () => {
	const code = "const x = 1;";
	const lines = [`src/two words.ts:${code}`, "notes:const y = 2;", "no prefix here"];
	expect(output("matches", lines.join("\n")).rows).toEqual([
		[{ t: "src/two words.ts:" }, ...highlightSpans(code, "typescript")[0]!],
		...lines.slice(1),
	]);
});

test("a match row under a Windows drive path takes that file's grammar", () => {
	const code = "const x = 1;";
	expect(output("matches", `C:/repo/src\\a.ts:${code}`).rows[0]).toEqual([
		{ t: "C:/repo/src\\a.ts:" },
		...highlightSpans(code, "typescript")[0]!,
	]);
});

test("selected rows don't share an open comment", () => {
	const matches = ["foo(); /* start", "const y = 2; /* note */"];
	expect(output("rows:ts", matches.join("\n")).rows).toEqual(
		matches.map(line => highlightSpans(line, "typescript")[0]),
	);
});

test("a match and its context are adjacent lines of the file: one block", () => {
	const source = ["// note", "export const x = `a", "b`;"];
	const prefixes = ["src/a.ts-3-", "src/a.ts:4:", "src/a.ts-5-"];
	const lines = source.map((line, i) => prefixes[i] + line);
	lines.push("src/b.ts-6-export const y = 2;", "--", "src/a.ts-9-orphan context");
	const colored = highlightSpans(source.join("\n"), "typescript");
	expect(output("numbered", lines.join("\n")).rows).toEqual([
		...colored.map((row, i) => [{ t: prefixes[i]! }, ...row]),
		...lines.slice(3),
	]);
});
