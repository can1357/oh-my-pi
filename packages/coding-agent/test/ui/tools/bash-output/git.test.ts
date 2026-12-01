import { expect, test } from "bun:test";
import { highlightSpans } from "@oh-my-pi/pi-tui/text/highlight";
import type { TspText } from "@oh-my-pi/pi-wire";
import { shellOutputFormat } from "../../../../src/ui/tools/bash-output/format";
import { styledBashOutput } from "../../../../src/ui/tools/bash-output/style";

/** Rows as the renderer draws the shell's format class `fmt`. */
function styled(fmt: string, lines: string[], visible?: number) {
	const source = shellOutputFormat(fmt);
	if (!source) throw new Error(`No renderer for ${fmt}`);
	return styledBashOutput(lines.join("\n"), source, visible).rows;
}

test("a normal-format diff colors the rows its hunk headers count and marks a one-for-one change", () => {
	const lines = [
		"2c2",
		"< const a = 1;",
		"---",
		"> const a = 2;",
		"5,6d4",
		"< gone",
		"< also gone",
		"9a8",
		"> new",
		"< not counted",
	];
	const rows = styled("diff", lines);
	expect(rows[1]).toContainEqual({ t: "1", s: "toolDiffRemoved inverse" });
	expect(rows[3]).toContainEqual({ t: "2", s: "toolDiffAdded inverse" });
	expect(rows.slice(5, 7)).toEqual([
		[{ t: "< gone", s: "toolDiffRemoved" }],
		[{ t: "< also gone", s: "toolDiffRemoved" }],
	]);
	expect(rows[8]).toEqual([{ t: "> new", s: "toolDiffAdded" }]);
	// Past the counted rows, headers and stray rows stay plain.
	expect([rows[0], rows[2], rows[4], rows[9]]).toEqual([lines[0], lines[2], lines[4], lines[9]]);
});

test("a normal-format diff counts a deleted blank row, printed as a bare <", () => {
	expect(styled("diff", ["41d40", "<"])[1]).toEqual([{ t: "<", s: "toolDiffRemoved" }]);
});

test("a formatter check's blocks take the grammar of the file each names", () => {
	const lines = [
		"Diff in \\\\?\\F:\\repo\\src\\a.rs:66:",
		" fn keep() {}",
		"-let x=1;",
		"+let x = 1;",
		"Diff in /repo/b.rs at line 3:",
		"-a",
		"+b",
		"",
		"error: done",
	];
	const rows = styled("diff", lines);
	expect(rows[1]).toEqual([{ t: " " }, ...highlightSpans("fn keep() {}", "rust")[0]!]);
	const text = (row: TspText) => (typeof row === "string" ? row : row.map(span => span.t).join(""));
	expect(rows[2]![0]).toMatchObject({ s: "toolDiffRemoved" });
	expect(rows[6]![0]).toMatchObject({ s: "toolDiffAdded" });
	expect([text(rows[2]!), text(rows[6]!)]).toEqual([lines[2], lines[6]]);
	expect([rows[0], rows[4], rows[8]]).toEqual([lines[0], lines[4], lines[8]]);
});

test("a date and subject after a commit hash stay plain, even when they resemble a stat", () => {
	const tail = " 2026-04-23 subject | 1 +";
	const lines = [`abcd123${tail}`, `    abcd123${tail}`, `abcd123z${tail}`];
	expect(styled("summary", lines)).toEqual([[{ t: "abcd123", s: "accent" }, { t: tail }], ...lines.slice(1)]);
});

test("a diffstat bar in commit prose stays plain", () => {
	const bar = " src/a | 2 +-";
	const lines = [bar, `   ${bar}`, `${bar} prose`];
	const rows = styled("summary", lines);
	expect(rows[0]).toContainEqual({ t: "+", s: "toolDiffAdded" });
	expect(rows[0]).toContainEqual({ t: "-", s: "toolDiffRemoved" });
	expect(rows.slice(1)).toEqual(lines.slice(1));
});

// Rows recorded from git 2.53: renames, a binary, a symlink, a mode change, a cut, quoted and padded names.
const DIFFSTAT = [
	" added.rs (new)          |   1 +",
	" dir with space/f | g.ts |   1 +",
	" img.bin                 | Bin 5 -> 9 bytes",
	" link.ts (new +l)        |   1 +",
	" run.sh (mode +x)        |   0",
	' "tab\\tname.ts"          |   2 +-',
	" lib/{a.ts => b.ts}                          | 0",
	" .../{name => renamed}/component.tsx         | 0",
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
	expect(styled("summary", DIFFSTAT).map(pathsOf)).toEqual([
		["added.rs"],
		["dir with space/f | g.ts"],
		["img.bin"],
		["link.ts"],
		["run.sh"],
		['"tab\\tname.ts"'],
		// A braced rename is one path; an unbraced one names the old and the new path.
		["lib/{a.ts => b.ts}"],
		[".../{name => renamed}/component.tsx"],
		["one/x.ts", "two/y.ts"],
		DIFFSTAT[9],
	]);
});

test("a body line that reads like a hash stays prose: a hash has a digit", () => {
	expect(styled("summary", ["added more tests", "deadbe7 fix"])).toEqual([
		"added more tests",
		[{ t: "deadbe7", s: "accent" }, { t: " fix" }],
	]);
});

test("short status splits each path of a rename into its directory and name", () => {
	const lines = ["R  one/x.ts -> two/y.ts", "UU both.ts", "!! ignored.ts", "## master"];
	const rows = styled("git-status", lines);
	expect(pathsOf(rows[0]!)).toEqual(["one/x.ts", "two/y.ts"]);
	expect(rows[1]).toContainEqual({ t: "UU", s: "error" });
	expect(rows.slice(2)).toEqual(lines.slice(2));
});

test("branch and worktree listings distinguish a current checkout from plain prose", () => {
	const branches = styled("git-branch", ["* topic/v2", "  main", "* not a branch"]);
	expect(branches[0]).toContainEqual({ t: "topic/v2", s: "accent" });
	expect(branches.slice(1)).toEqual(["  main", "* not a branch"]);
	const trees = styled("git-worktree", ["my work tree   ace1234 [main] locked", "mirror (bare)"]);
	expect(trees[0]).toContainEqual({ t: "ace1234", s: "accent" });
	expect(trees[1]).toBe("mirror (bare)");
});

test("match rows color the text after the path in that path's grammar", () => {
	const code = "const x = 1;";
	const lines = [`src/two words.ts:${code}`, "notes:const y = 2;", "no prefix here"];
	expect(styled("matches", lines)).toEqual([
		[{ t: "src/two words.ts:" }, ...highlightSpans(code, "typescript")[0]!],
		...lines.slice(1),
	]);
});

test("a match row under a Windows drive path takes that file's grammar", () => {
	const code = "const x = 1;";
	expect(styled("matches", [`C:/repo/src\\a.ts:${code}`])[0]).toEqual([
		{ t: "C:/repo/src\\a.ts:" },
		...highlightSpans(code, "typescript")[0]!,
	]);
});

test("only bounded changes in a file hunk are styled, even when the header is above the fold", () => {
	const lines = [
		"@@ -1 +1 @@",
		"+outside",
		"    --- a/a",
		"    +++ b/a",
		"    @@ -1 +1 @@",
		"    +prose",
		"--- a/a",
		"+++ b/a",
		"@@ -1 +1 @@",
		"--- literal",
		"\\ No newline at end of file",
		"+++ literal",
		"@@ -5,0 +5 @@ fn",
		"+next",
		"+outside",
		"@@ -1 +1 @@",
		"+trailing prose",
	];
	const rows = styled("diff", lines, lines.length - 11);
	expect(rows[11]).toContainEqual({ t: "++", s: "toolDiffAdded inverse" });
	expect(rows[13]).toEqual([{ t: "+next", s: "toolDiffAdded" }]);
	expect(rows.slice(14)).toEqual(lines.slice(14));
	// A hunk without its file headers is not proof that the output is a patch.
	expect(styled("diff", lines.slice(8))).toEqual(lines.slice(8));
	expect(styled("diff", lines).slice(0, 6)).toEqual(lines.slice(0, 6));
});

test("patch context draws in the new file's grammar, continuing what its added rows open", () => {
	for (const [header, language] of [
		["+++ b/src/x.ts", "typescript"],
		['+++ "b/sp\\303\\251cial.go"', "go"],
		["+++ new.py\t2026-01-01 00:00:00.000000000 +0000", "python"],
	] as const) {
		const rows = styled("diff", ["--- a/old", header, "@@ -1,2 +1,3 @@", " return 1", "+/* note", " end */"]);
		const [context, , closing] = highlightSpans("return 1\n/* note\nend */", language);
		expect(rows.slice(3), header).toEqual([
			[{ t: " " }, ...context!],
			[{ t: "+/* note", s: "toolDiffAdded" }],
			[{ t: " " }, ...closing!],
		]);
	}
});

test("a one-for-one replacement marks inserted words without inserting spaces into the old line", () => {
	const change = ["-return total;", "+return total + 1;"];
	const rows = styled("diff", ["--- a/x.ts", "+++ b/x.ts", "@@ -1 +1 @@", ...change]).slice(3);
	expect(rows.map(row => (typeof row === "string" ? row : row.map(span => span.t).join("")))).toEqual(change);
	const added = rows[1]!;
	if (typeof added === "string") throw new Error("expected a highlighted addition");
	const marked = added.filter(span => span.s === "toolDiffAdded inverse").map(span => span.t);
	expect(marked.join("").trim()).toBe("+ 1");
});

test("hidden added rows establish lexical state across a removed column cut, but not an added cut", () => {
	const lines = [
		"--- a/x.ts",
		"+++ b/x.ts",
		"@@ -1,3 +1,4 @@",
		"+/* hidden",
		"-gone…",
		" first",
		"+cut…",
		" const x = 1;",
	];
	const { rows } = styledBashOutput(lines.join("\n"), { kind: "git", view: "patch" }, 3, 3, true);
	expect(rows[5]).toEqual([{ t: " " }, ...highlightSpans("/* hidden\nfirst", "typescript")[1]!]);
	expect(rows[7]).toEqual([{ t: " " }, ...highlightSpans("const x = 1;", "typescript")[0]!]);
});

test("rows a filter kept from a patch keep their change colors, but not a row that may be a file header", () => {
	const lines = [
		"diff --git a/a.ts b/a.ts",
		"--- a/a.ts",
		"+++ b/a.ts",
		"@@ -1 +1 @@",
		"-\told();",
		"--",
		"+\tnew();",
	];
	// `--` is grep's separator between context groups, not a removed row.
	expect(styled("patch-rows", lines)).toEqual([
		...lines.slice(0, 4),
		[{ t: lines[4]!, s: "toolDiffRemoved" }],
		"--",
		[{ t: lines[6]!, s: "toolDiffAdded" }],
	]);
});

test("a column-cut patch row still counts toward its hunk, keeps only its diff color and ends the context block", () => {
	const patch = shellOutputFormat("diff");
	if (typeof patch !== "object") throw new Error("expected a patch");
	const lines = [
		"--- a/x.ts",
		"+++ b/x.ts",
		"@@ -1,4 +1,5 @@",
		" const a = `x",
		"+const long = 1; // a comment the cap cu…",
		" y`;",
		"-gone…",
		"+kept",
		" done",
	];
	const { rows } = styledBashOutput(lines.join("\n"), patch, undefined, undefined, true);
	const [y, , done] = highlightSpans("y`;\nkept\ndone", "typescript");
	expect(rows.slice(3)).toEqual([
		[{ t: " " }, ...highlightSpans("const a = `x", "typescript")[0]!],
		[{ t: lines[4]!, s: "toolDiffAdded" }],
		[{ t: " " }, ...y!],
		[{ t: "-gone…", s: "toolDiffRemoved" }],
		[{ t: "+kept", s: "toolDiffAdded" }],
		[{ t: " " }, ...done!],
	]);
});
