import { expect, test } from "bun:test";
import { highlightSpans } from "@oh-my-pi/pi-tui/text/highlight";
import type { TspText } from "@oh-my-pi/pi-wire";
import { gitOutputFormat as format, styleGitRows } from "../../../../src/ui/tools/bash-output/git";
import { PATH_LIST } from "../../../../src/ui/tools/bash-output/list";
import { bashOutputFormat } from "../../../../src/ui/tools/bash-output/source";
import { styledBashOutput } from "../../../../src/ui/tools/bash-output/style";

function styled(argv: readonly string[], input: string[], start = 0, visible = 0) {
	const source = format(argv);
	if (!source || typeof source === "string" || source.kind !== "git") throw new Error(`Not Git rows: ${argv}`);
	const lines = input.slice();
	const rows: TspText[] = lines;
	styleGitRows(lines, rows, start, lines.length, visible, source);
	expect(rows.map(row => (typeof row === "string" ? row : row.map(s => s.t).join("")))).toEqual(input);
	return rows;
}

test("Git global options, blobs and pathspecs don't change how filenames are interpreted", () => {
	expect(format(["git", "--no-pager", "-C", "work tree", "show", "HEAD~2:lib/a.ts"])).toEqual({
		kind: "git-blob",
		tree: "tree HEAD~2:lib/a.ts",
		format: "typescript",
	});
	expect(format(["git", "show", "HEAD:a.unknown"])).toBeUndefined();
	expect(format(["git", "ls-files", "--", "-z"])).toBe(PATH_LIST);
	expect(format(["git", "diff", "--cached", "--name-only", "HEAD"])).toBe(PATH_LIST);
	for (const args of [
		["-c", "core.pager=cat", "log", "--oneline"],
		["status", "--porcelain=v2"],
		["status", "-s", "-z"],
		["log", "--format=%h%n%s"],
		["log", "--date=format:%n%Y"],
		["log", "--format=%h %ad %B"],
		["branch", "new-branch"],
		["branch", "--list", "-D", "old-branch"],
		["branch", "-m", "new-name"],
		["worktree", "add", "new"],
		["worktree", "list", "--porcelain"],
		["show", "--stat", "--no-patch"],
		["show", "HEAD:a.ts", "HEAD:b.ts"],
		["show", "--word-diff"],
		["ls-files", "--stage"],
		["diff", "--numstat"],
		["grep", "-C2", "word"],
		["grep", "-h", "word"],
	])
		expect(format(["git", ...args])).toBeUndefined();
});

test("each git show writer's rows stay plain when Git listed a tree, and keep the blob's grammar otherwise", () => {
	const blob = format(["git", "show", "HEAD:src.ts"]);
	if (typeof blob !== "object" || blob.kind !== "git-blob") throw new Error("expected a blob");
	const listing = ["tree HEAD:src.ts", "", "a.py", "lib/"];
	const source = "export const a = 1;";
	const { rows } = styledBashOutput(
		[...listing, source].join("\n"),
		{
			kind: "traced",
			ranges: [
				{ first: 0, end: 4, format: blob },
				{ first: 4, end: 5, format: blob },
			],
		},
		undefined,
	);
	expect(rows).toEqual([...listing, highlightSpans(source, "typescript")[0]!]);
});

test("single-line date formats retain just the hash style", () => {
	for (const [args, hash, tail] of [
		[["log", "--reverse", "--format=%h %ad %s", "--date=short"], "abcd123", " 2026-04-23 message"],
		[["show", "-s", "--pretty=tformat:%H %cd", "--date=iso"], "abcd".repeat(10), " 2026-04-23 10:00:00 +0000"],
	] as const)
		expect(styled(["git", ...args], [hash + tail])).toEqual([[{ t: hash, s: "accent" }, { t: tail }]]);
});

test("explicit stat layouts still use bars, not commit prose", () => {
	const bar = " src/a | 2 ++";
	for (const flags of [
		["--format=", "--stat=80,40,3"],
		["--format=full", "--compact-summary"],
	])
		expect(styled(["git", "log", ...flags], [bar, `   ${bar}`])).toEqual([
			[
				{ t: " " },
				{ t: "src/", s: "dim" },
				{ t: "a", s: "customMessageLabel" },
				{ t: " | 2 " },
				{ t: "++", s: "toolDiffAdded" },
			],
			`   ${bar}`,
		]);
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

test("diffstat rows style each path, and with --compact-summary keep its note out of it", () => {
	const paths = (args: string[]) => styled(["git", "diff", "--cached", ...args], DIFFSTAT).map(pathsOf);
	expect(paths(["--compact-summary"])).toEqual([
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
	// Without --compact-summary a parenthesized suffix is part of the file's name.
	expect(paths(["--stat"]).slice(0, 4)).toEqual([
		["added.rs (new)"],
		["dir with space/f | g.ts"],
		["img.bin"],
		["link.ts (new +l)"],
	]);
	const renamed = " one/x.ts => two/y.ts";
	expect(styled(["git", "diff", "--stat"], [DIFFSTAT[1]!, DIFFSTAT[8]!])).toEqual([
		[
			{ t: " " },
			{ t: "dir with space/", s: "dim" },
			{ t: "f | g.ts", s: "customMessageLabel" },
			{ t: " |   1 " },
			{ t: "+", s: "toolDiffAdded" },
		],
		[
			{ t: " " },
			{ t: "one/", s: "dim" },
			{ t: "x.ts", s: "customMessageLabel" },
			{ t: " => " },
			{ t: "two/", s: "dim" },
			{ t: "y.ts", s: "customMessageLabel" },
			{ t: DIFFSTAT[8]!.slice(renamed.length) },
		],
	]);
});

test("short status splits each path of a rename into its directory and name", () => {
	const rows = ["## master", "M  keep.ts", "R  one/x.ts -> two/y.ts", "?? newdir/"];
	expect(styled(["git", "status", "-sb"], rows)).toEqual([
		"## master",
		[{ t: "M", s: "success" }, { t: " ", s: "warning" }, { t: " " }, { t: "keep.ts", s: "customMessageLabel" }],
		[
			{ t: "R", s: "success" },
			{ t: " ", s: "warning" },
			{ t: " " },
			{ t: "one/", s: "dim" },
			{ t: "x.ts", s: "customMessageLabel" },
			{ t: " -> " },
			{ t: "two/", s: "dim" },
			{ t: "y.ts", s: "customMessageLabel" },
		],
		[{ t: "??", s: "warning" }, { t: " " }, { t: "newdir/", s: "customMessageLabel" }],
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
	for (const args of [
		["git", "show", "HEAD"],
		["git", "diff"],
		["diff", "-u", "old", "new"],
	]) {
		const rows = styled(args, lines, 0, 11);
		expect(rows.slice(0, 11)).toEqual(lines.slice(0, 11));
		expect(rows.slice(11)).toEqual([
			[
				{ t: "+", s: "toolDiffAdded" },
				{ t: "++", s: "toolDiffAdded inverse" },
				{ t: " literal", s: "toolDiffAdded" },
			],
			"@@ -5,0 +5 @@ fn",
			[{ t: "+next", s: "toolDiffAdded" }],
			"+outside",
			"@@ -1 +1 @@",
			"+trailing prose",
		]);
		expect(styled(args, lines, 8)).toEqual(lines);
		expect(styled(args, lines)[9]).toEqual([
			{ t: "-", s: "toolDiffRemoved" },
			{ t: "--", s: "toolDiffRemoved inverse" },
			{ t: " literal", s: "toolDiffRemoved" },
		]);
	}
});

test("patch context draws in the new file's grammar, continuing what its added rows open", () => {
	for (const [args, header, language] of [
		[["git", "diff"], "+++ b/src/x.ts", "typescript"],
		[["git", "show", "HEAD"], '+++ "b/sp\\303\\251cial.go"', "go"],
		[["diff", "-u", "old.py", "new.py"], "+++ new.py\t2026-01-01 00:00:00.000000000 +0000", "python"],
	] as const) {
		const rows = styled(args, ["--- a/old", header, "@@ -1,2 +1,3 @@", " return 1", "+/* note", " end */"]);
		const [context, , closing] = highlightSpans("return 1\n/* note\nend */", language);
		expect(rows.slice(3), header).toEqual([
			[{ t: " " }, ...context!],
			[{ t: "+/* note", s: "toolDiffAdded" }],
			[{ t: " " }, ...closing!],
		]);
	}
});

test("a one-for-one replacement marks the words that differ, as the edit tool does", () => {
	const rows = styled(
		["git", "diff"],
		["--- a/x.ts", "+++ b/x.ts", "@@ -1,2 +1,2 @@", "-\treturn a > 3;", "+\treturn a >= MAX;", " }"],
	);
	expect(rows.slice(3, 5)).toEqual([
		[
			{ t: "-\treturn a > ", s: "toolDiffRemoved" },
			{ t: "3", s: "toolDiffRemoved inverse" },
			{ t: ";", s: "toolDiffRemoved" },
		],
		[
			{ t: "+\treturn a >", s: "toolDiffAdded" },
			{ t: "= MAX", s: "toolDiffAdded inverse" },
			{ t: ";", s: "toolDiffAdded" },
		],
	]);
});

test("word highlighting never rewrites the original patch text", () => {
	const change = ["-return total;", "+return total + 1;"];
	const rows = styled(["git", "diff"], ["--- a/x.ts", "+++ b/x.ts", "@@ -1 +1 @@", ...change]);
	expect(rows.slice(3).map(row => (typeof row === "string" ? row : row.map(span => span.t).join("")))).toEqual(change);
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
	const rows: TspText[] = lines.slice();
	styleGitRows(lines, rows, 0, lines.length, 5, { kind: "git", view: "patch" }, true);
	expect(rows[5]).toEqual([{ t: " " }, ...highlightSpans("/* hidden\nfirst", "typescript")[1]!]);
	expect(rows[7]).toEqual([{ t: " " }, ...highlightSpans("const x = 1;", "typescript")[0]!]);
});

test("rows a filter kept from a patch keep their change colors, but not a row that may be a file header", () => {
	const lines = ["diff --git a/a.ts b/a.ts", "--- a/a.ts", "+++ b/a.ts", "@@ -1 +1 @@", "-\told();", "+\tnew();"];
	for (const command of [
		"git show HEAD -- a.ts | rg '^[-+]'",
		"git diff | grep -v '^ '",
		"diff -u old new | cut -c1-80",
	]) {
		const filtered = bashOutputFormat(command);
		if (typeof filtered !== "object") throw new Error(`expected patch rows: ${command}`);
		expect(styledBashOutput(lines.join("\n"), filtered, undefined).rows, command).toEqual([
			...lines.slice(0, 4),
			[{ t: lines[4]!, s: "toolDiffRemoved" }],
			[{ t: lines[5]!, s: "toolDiffAdded" }],
		]);
	}
});

test("a column-cut patch row still counts toward its hunk, keeps only its diff color and ends the context block", () => {
	const patch = format(["git", "diff"]);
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
