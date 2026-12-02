import { expect, test } from "bun:test";
import { highlightSpans } from "@oh-my-pi/pi-tui/text/highlight";
import type { TspText } from "@oh-my-pi/pi-wire";
import { PATH_LIST, shellOutputFormat } from "../../../../src/ui/tools/bash-output/format";
import { styledBashOutput } from "../../../../src/ui/tools/bash-output/style";

function styledAs(fmt: string, text: string, previewLines?: number) {
	const format = shellOutputFormat(fmt);
	if (!format) throw new Error(`No renderer for ${fmt}`);
	return styledBashOutput(text, format, previewLines);
}

/** `bodies` highlighted as one block, each row led by its plain head. */
function block(lang: string, heads: readonly string[], bodies: readonly string[]): TspText[] {
	return highlightSpans(bodies.join("\n"), lang).map((row, k) => [{ t: heads[k]! }, ...row]);
}

const hashTail = " 2026-04-23 subject | 1 +";
const bar = " src/a | 2 +-";

test.each([
	["numbered", "item.not-a-language:5:const x = 1;"],
	["numbered", "item.ts:const x = 'v:3:x';"],
	["numbered", "12:const x = 1;"],
	["numbered", "item.ts:000:const zero = 0;"],
	["numbered", "item.ts:5:"],
	["numbered", "src/a.ts-12-other.py:7:def context():"],
	["numbered", "12-other.py:7:def context():"],
	["matches", "notes:const y = 2;"],
	["matches", "no prefix here"],
	["paths", "src/a.ts  b.ts"],
	["paths", "src:"],
	["paths", "extensionless"],
	["summary", `    abcd123${hashTail}`],
	["summary", `abcd123z${hashTail}`],
	["summary", `   ${bar}`],
	["summary", `${bar} prose`],
])("a %s row %j that only resembles a record stays plain", (fmt, line) => {
	expect(styledAs(fmt, line).rows).toEqual([line]);
});

test("numbered rows color only the body after the first path:N: prefix, Windows drives included", () => {
	const ts = 'const text = "a:17:b";';
	const py = 'def match(s: str = "case:72:"):';
	expect(styledAs("numbered", `src/a.ts:17:${ts}\nC:\\my dir\\b.py:200:${py}\nc:7:return 3;`).rows).toEqual([
		...block("typescript", ["src/a.ts:17:"], [ts]),
		...block("python", ["C:\\my dir\\b.py:200:"], [py]),
		...block("c", ["c:7:"], ["return 3;"]),
	]);
});

test("cat -n rows keep the padded number and tab plain and highlight the file as one block", () => {
	const source = ["/* a", "   b */", "const x = 1;"];
	const heads = source.map((_, k) => `${String(k + 1).padStart(6)}\t`);
	const { rows } = styledAs("numbered:ts", source.map((row, k) => heads[k] + row).join("\n"));
	expect(rows).toEqual(block("typescript", heads, source));
});

test("a match and its context are adjacent lines of the file: one block", () => {
	const source = ["// note", "export const x = `a", "b`;"];
	const heads = ["src/a.ts-3-", "src/a.ts:4:", "src/a.ts-5-"];
	const orphans = ["src/b.ts-6-export const y = 2;", "--", "src/a.ts-9-orphan context"];
	const lines = [...source.map((row, k) => heads[k] + row), ...orphans];
	expect(styledAs("numbered", lines.join("\n")).rows).toEqual([...block("typescript", heads, source), ...orphans]);
});

test("a number-only prefix takes the read file's grammar, leaves tabs intact and folds to the tail", () => {
	const body = '\tconst s = "x.ts:4:next";';
	const { spans, rows } = styledAs("numbered:ts", `1:import a;\r\n009:${body}\r\n`, 2);
	expect(rows[1]).toEqual(block("typescript", ["009:"], [body])[0]);
	expect(spans.map(span => span.t).join("")).toBe(`… 1 earlier line\n009:${body}\n`);
});

test("match rows color the text after the path in that path's grammar", () => {
	const heads = ["src/two words.ts:", "C:/repo/src\\a.ts:"];
	const code = "const x = 1;";
	expect(styledAs("matches", heads.map(head => head + code).join("\n")).rows).toEqual(
		heads.flatMap(head => block("typescript", [head], [code])),
	);
});

test("selected rows don't share an open comment", () => {
	const matches = ["foo(); /* start", "const y = 2; /* note */"];
	expect(styledAs("rows:ts", matches.join("\n")).rows).toEqual(
		matches.map(line => highlightSpans(line, "typescript")[0]),
	);
});

test("path lists color the file name", () => {
	expect(styledAs("paths", "src/my file.ts\nsrc/").rows).toEqual([
		[
			{ t: "src/", s: "dim" },
			{ t: "my file.ts", s: "customMessageLabel" },
		],
		[{ t: "src/", s: "customMessageLabel" }],
	]);
});

test("git summaries color a leading commit hash and a diffstat bar", () => {
	const [hash, stat] = styledAs("summary", `abcd123${hashTail}\n${bar}`).rows;
	expect(hash).toEqual([{ t: "abcd123", s: "accent" }, { t: hashTail }]);
	expect(stat).toContainEqual({ t: "+", s: "toolDiffAdded" });
	expect(stat).toContainEqual({ t: "-", s: "toolDiffRemoved" });
});

// Rows recorded from git 2.53: renames, a binary, a mode change and padded names.
const DIFFSTAT = [
	" added.rs (new)          |   1 +",
	" dir with space/f | g.ts |   1 +",
	" img.bin                 | Bin 5 -> 9 bytes",
	" run.sh (mode +x)        |   0",
	" lib/{a.ts => b.ts}                          | 0",
	" one/x.ts => two/y.ts                        | 0",
	" 9 files changed, 6 insertions(+), 3 deletions(-)",
];

/** Each path a styled row shows: a dim directory joined to the file-colored name after it. */
function pathsOf(row: TspText): string | string[] {
	if (typeof row === "string") return row;
	const paths: string[] = [];
	let dir = "";
	for (const span of row) {
		if (span.s === "customMessageLabel") paths.push(dir + span.t);
		dir = span.s === "dim" ? span.t : "";
	}
	return paths;
}

test("diffstat rows style each path and keep a --compact-summary note out of it", () => {
	expect(styledAs("summary", DIFFSTAT.join("\n")).rows.map(pathsOf)).toEqual([
		["added.rs"],
		["dir with space/f | g.ts"],
		["img.bin"],
		["run.sh"],
		// A braced rename is one path; an unbraced one names the old and the new path.
		["lib/{a.ts => b.ts}"],
		["one/x.ts", "two/y.ts"],
		DIFFSTAT.at(-1)!,
	]);
});

test("folding traced source keeps multiline tokens in context without styling adjacent terminal rows", () => {
	const source = "/* comment\nconst nested = 42;\n*/";
	const format = { kind: "traced", ranges: [{ first: 1, end: 4, format: "typescript" }] } as const;
	const { rows } = styledBashOutput(`notice\n${source}`, format, 2);
	expect(rows[0]).toBe("notice");
	expect(rows.slice(-2)).toEqual(highlightSpans(source, "typescript").slice(-2));
});

test("JSON fallback only colors intact, visible rows outside traced ranges", () => {
	const lines = ["[1]", "\t[2]", "[3] cut…", '[4] {"uncolored":true}'];
	const ranges = [{ first: 1, end: 2, format: PATH_LIST }];
	const { rows } = styledBashOutput(lines.join("\n"), { kind: "traced", ranges }, 3, 3, true, true);
	expect(rows.slice(0, 3)).toEqual(lines.slice(0, 3));
	expect(rows[3]).toEqual(expect.arrayContaining([{ t: "4", s: "syntaxNumber" }, { t: ' {"uncolored":true}' }]));
});
