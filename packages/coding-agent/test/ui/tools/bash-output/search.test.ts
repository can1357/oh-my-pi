import { expect, test } from "bun:test";
import { highlightSpans } from "@oh-my-pi/pi-tui/text/highlight";
import { bashOutputFormat } from "../../../../src/ui/tools/bash-output/source";
import { styledBashOutput } from "../../../../src/ui/tools/bash-output/style";

test("only the body after the first match prefix enters the reported path's grammar", () => {
	const ts = 'const text = "a:17:b";';
	const py = 'def match(s: str = "case:72:"):';
	const paths = ["src/a.ts:17:", "C:\\my dir\\b.py:200:"];
	const text = `${paths[0]}${ts}\n${paths[1]}${py}`;
	const { rows, spans } = styledBashOutput(text, { kind: "numbered", paths: "auto", language: "lua" }, undefined);
	expect(rows).toEqual([
		[{ t: paths[0] }, ...highlightSpans(ts, "typescript")[0]!],
		[{ t: paths[1] }, ...highlightSpans(py, "python")[0]!],
	]);
	expect(spans.map(span => span.t).join("")).toBe(text);
});

test("unknown paths, missing numbers, context separators and diagnostics stay plain", () => {
	const lines = [
		"item.not-a-language:5:const x = 1;",
		"item.ts:const x = 'v:3:x';",
		"12:const x = 1;",
		"item.ts-5-context",
		"src/a.ts-12-other.py:7:def context():",
		"12-other.py:7:def context():",
		"--",
		"rg: item.ts:5: bad input",
		"",
	];
	const { rows } = styledBashOutput(
		lines.join("\n"),
		{ kind: "numbered", paths: "always", language: "typescript", context: true },
		undefined,
	);
	expect(rows).toEqual(lines);
});

test("a number-only prefix leaves tabs intact and the folded view keeps the blank last row", () => {
	const format = { kind: "numbered", paths: "never", language: "typescript" } as const;
	const body = '\tconst s = "x.ts:4:next";';
	const text = `other.py:1:def a():\r\n002:${body}\r\n`;
	const { spans, rows } = styledBashOutput(text, format, 2);
	expect(rows).toEqual(["other.py:1:def a():", [{ t: "002:" }, ...highlightSpans(body, "typescript")[0]!], ""]);
	expect(spans.map(span => span.t).join("")).toBe(`… 1 earlier line\n002:${body}\n`);
	const expanded = styledBashOutput(text, format, undefined);
	expect(expanded.rows[0]).toBe("other.py:1:def a():");
	expect(expanded.spans.map(span => span.t).join("")).toBe(text.replaceAll("\r\n", "\n"));
});

test("selected source lines keep an unclosed comment on one match from coloring the next", () => {
	const format = bashOutputFormat("grep '/\\*' main.ts");
	if (typeof format !== "object") throw new Error("expected selected lines");
	const matches = ["foo(); /* start", "const y = 2; /* note */"];
	const { rows } = styledBashOutput(matches.join("\n"), format, undefined);
	expect(rows).toEqual(matches.map(line => highlightSpans(line, "typescript")[0]));
	// One block would have continued the first match's comment into the second.
	expect(rows[1]).not.toEqual(highlightSpans(matches.join("\n"), "typescript")[1]);
});

test("a match and its context are adjacent lines of the file: one block, unless a clip may have cut them", () => {
	const block = ["// note", "export function f() {", "\treturn `a", "b`;"];
	const lines = ["3-", "4:", "5-", "6-"].map((prefix, i) => prefix + block[i]);
	lines.push("--", "20:export const g = `x", "22-y`;");
	const command = "rg -n -B1 -A2 'export' src/a.ts";
	const whole = bashOutputFormat(command);
	const clipped = bashOutputFormat(`${command} | cut -c1-80`);
	if (typeof whole !== "object" || typeof clipped !== "object") throw new Error("expected numbered output");
	const colored = highlightSpans(block.join("\n"), "typescript");
	const alone = (row: number) => [
		{ t: lines[row]!.slice(0, 2) },
		...highlightSpans(lines[row]!.slice(2), "typescript")[0]!,
	];
	// The template literal opened on line 5 colors line 6; line 22 is no neighbor of match 20.
	expect(styledBashOutput(lines.join("\n"), whole, undefined).rows).toEqual([
		...colored.map((row, i) => [{ t: lines[i]!.slice(0, 2) }, ...row]),
		"--",
		[{ t: "20:" }, ...highlightSpans("export const g = `x", "typescript")[0]!],
		"22-y`;",
	]);
	expect(styledBashOutput(lines.join("\n"), clipped, undefined).rows.slice(0, 4)).toEqual([0, 1, 2, 3].map(alone));
});

test("rg rows under the operand's path show it searched a directory and stay plain", () => {
	const format = bashOutputFormat("rg load 'sub\\vendor.ts'");
	if (typeof format !== "object") throw new Error("expected selected lines");
	const matches = ["def load(path):  # it's cached", "load()"];
	// rg prints walked paths with `/` even under an operand spelled with `\`.
	const listed = [`sub/vendor.ts/a.py:${matches[0]}`, `sub/vendor.ts/lib/b.py:${matches[1]}`];
	expect(styledBashOutput(listed.join("\n"), format, undefined).rows).toEqual(listed);
	expect(styledBashOutput(matches.join("\n"), format, undefined).rows).toEqual(
		matches.map(line => highlightSpans(line, "typescript")[0]),
	);
});

test.each([
	"ls",
	"find src -type f -name '*.ts' -print | head",
	"rg --files -g '*.ts' src | tail -5",
	"grep -rln token src | head",
	"rg --files-without-match pattern src",
])("%s styles known paths without interpreting filenames as source code", command => {
	const format = bashOutputFormat(command);
	if (typeof format !== "object") throw new Error("expected path output");
	const paths = ["src/my file.ts", "extensionless", "src/", "a.ts  b.ts"];
	const { rows } = styledBashOutput(paths.join("\n"), format, undefined);
	expect(rows).toEqual([
		[
			{ t: "src/", s: "dim" },
			{ t: "my file.ts", s: "customMessageLabel" },
		],
		paths[1],
		[{ t: "src/", s: "customMessageLabel" }],
		paths[3],
	]);
});

test("long listings distinguish directory and symlink names without styling the timestamp or target", () => {
	const format = bashOutputFormat("ls -lah");
	if (typeof format !== "object") throw new Error("expected long listing");
	const dir = "drwxr-xr-x 2 user staff 4.0K Jan  2 14:30 ";
	const link = "lrwxr-xr-x 1 user staff 9 2026-11-19 14:30 ";
	const { rows } = styledBashOutput(`${dir}bin\n${link}current -> my app.ts\ntotal 9`, format, undefined);
	expect(rows).toEqual([
		[{ t: dir }, { t: "bin", s: "customMessageLabel" }],
		[{ t: link }, { t: "current", s: "link" }, { t: " -> my app.ts" }],
		"total 9",
	]);
});

test.each([
	[
		"wc -llw -- '2026 report.txt'",
		"  10  24 2026 report.txt",
		[{ t: "  10  24", s: "num" }, { t: " " }, { t: "2026 report.txt", s: "customMessageLabel" }],
	],
	["du -sh src", "1.5M\tsrc", [{ t: "1.5M", s: "num" }, { t: "\t" }, { t: "src", s: "customMessageLabel" }]],
	[
		"grep -Hc token a.ts",
		"C:\\work\\a.ts:3",
		[{ t: "C:\\work\\a.ts", s: "customMessageLabel" }, { t: ":" }, { t: "3", s: "num" }],
	],
] as const)("styles labeled measurements but not bare numbers: %s", (command, measured, expected) => {
	const format = bashOutputFormat(command);
	if (typeof format !== "object") throw new Error("expected labeled output");
	const text = `${measured}\n7`;
	const { rows, spans } = styledBashOutput(text, format, undefined);
	expect(rows).toEqual([expected, "7"]);
	expect(spans.map(span => span.t).join("")).toBe(text);
});

test.each(["tail -2 events.jsonl", "cat records.ndjson | jq -c '.'"])(
	"%s colors a JSON record but not malformed output",
	command => {
		const format = bashOutputFormat(command);
		if (typeof format !== "object") throw new Error("expected validated JSON");
		const record = '{"score":42}';
		expect(styledBashOutput(`${record}\n{"score":`, format, undefined).rows).toEqual([
			highlightSpans(record, "json")[0]!,
			'{"score":',
		]);
	},
);
