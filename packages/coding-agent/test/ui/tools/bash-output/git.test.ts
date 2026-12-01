import { expect, test } from "bun:test";
import { highlightSpans } from "@oh-my-pi/pi-tui/text/highlight";
import type { TspText } from "@oh-my-pi/pi-wire";
import { gitOutputFormat as format } from "../../../../src/ui/tools/bash-output/git";
import { PATH_LIST } from "../../../../src/ui/tools/bash-output/list";
import { bashOutputFormat } from "../../../../src/ui/tools/bash-output/source";
import { styledBashOutput } from "../../../../src/ui/tools/bash-output/style";

function styled(argv: readonly string[], lines: string[], visible?: number) {
	const source = format(argv);
	if (!source) throw new Error(`Not Git output: ${argv}`);
	return styledBashOutput(lines.join("\n"), source, visible).rows;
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
		["branch", "-m", "new-name"],
		["worktree", "add", "new"],
		["show", "--stat", "--no-patch"],
		["show", "HEAD:a.ts", "HEAD:b.ts"],
		["show", "--word-diff"],
		["ls-files", "--stage"],
		["diff", "--numstat"],
		["grep", "-C2", "word"],
	])
		expect(format(["git", ...args])).toBeUndefined();
});

test("a date and subject after a commit hash stay plain, even when they resemble a stat", () => {
	const tail = " 2026-04-23 subject | 1 +";
	const lines = [`abcd123${tail}`, `    abcd123${tail}`, `abcd123z${tail}`];
	expect(styled(["git", "log", "--format=%h %ad %s", "--date=short"], lines)).toEqual([
		[{ t: "abcd123", s: "accent" }, { t: tail }],
		...lines.slice(1),
	]);
});

test("a diffstat bar in commit prose stays plain", () => {
	const bar = " src/a | 2 +-";
	const lines = [bar, `   ${bar}`, `${bar} prose`];
	const rows = styled(["git", "log", "--stat"], lines);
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
	expect(paths(["--stat"])[0]).toEqual(["added.rs (new)"]);
});

test("short status splits each path of a rename into its directory and name", () => {
	const lines = ["R  one/x.ts -> two/y.ts", "UU both.ts", "!! ignored.ts", "## master"];
	const rows = styled(["git", "status", "-sb"], lines);
	expect(pathsOf(rows[0]!)).toEqual(["one/x.ts", "two/y.ts"]);
	expect(rows[1]).toContainEqual({ t: "UU", s: "error" });
	expect(rows.slice(2)).toEqual(lines.slice(2));
});

test("branch and worktree listings distinguish a current checkout from plain prose", () => {
	const branches = styled(["git", "branch"], ["* topic/v2", "  main", "* not a branch"]);
	expect(branches[0]).toContainEqual({ t: "topic/v2", s: "accent" });
	expect(branches.slice(1)).toEqual(["  main", "* not a branch"]);
	const trees = styled(["git", "worktree", "list"], ["my work tree   ace1234 [main] locked", "mirror (bare)"]);
	expect(trees[0]).toContainEqual({ t: "ace1234", s: "accent" });
	expect(trees[1]).toBe("mirror (bare)");
});

test("git grep highlights only unambiguous numbered matches for a path or revision", () => {
	const code = "const x = 1;";
	const lines = [`app.ts:12:${code}`, "app.ts:other.py:3:return 3", "app.ts:12:3:ambiguous", "app.ts:0:invalid"];
	expect(styled(["git", "grep", "-n", "x", "app.ts"], lines)).toEqual([
		[{ t: "app.ts:12:" }, ...highlightSpans(code, "typescript")[0]!],
		[{ t: "app.ts:other.py:3:" }, ...highlightSpans("return 3", "python")[0]!],
		...lines.slice(2),
	]);
	const prefix = "HEAD:src/two words.ts:2:";
	const missingRevision = `src/two words.ts:2:${code}`;
	expect(styled(["git", "grep", "-n", "x", "HEAD", "--", "src"], [prefix + code, missingRevision])).toEqual([
		[{ t: prefix }, ...highlightSpans(code, "typescript")[0]!],
		missingRevision,
	]);
	expect(format(["git", "grep", "-n", "x", "HEAD", "--", "a.ts:9:other.py"])).toBeUndefined();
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
	const argv = ["git", "diff"];
	const rows = styled(argv, lines, lines.length - 11);
	expect(rows[11]).toContainEqual({ t: "++", s: "toolDiffAdded inverse" });
	expect(rows[13]).toEqual([{ t: "+next", s: "toolDiffAdded" }]);
	expect(rows.slice(14)).toEqual(lines.slice(14));
	// A hunk without its file headers is not proof that the output is a patch.
	expect(styled(argv, lines.slice(8))).toEqual(lines.slice(8));
	expect(styled(argv, lines).slice(0, 6)).toEqual(lines.slice(0, 6));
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

test("a one-for-one replacement marks inserted words without inserting spaces into the old line", () => {
	const change = ["-return total;", "+return total + 1;"];
	const rows = styled(["git", "diff"], ["--- a/x.ts", "+++ b/x.ts", "@@ -1 +1 @@", ...change]).slice(3);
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
	const lines = ["diff --git a/a.ts b/a.ts", "--- a/a.ts", "+++ b/a.ts", "@@ -1 +1 @@", "-\told();", "+\tnew();"];
	const filtered = bashOutputFormat("git show HEAD -- a.ts | rg '^[-+]'");
	if (!filtered) throw new Error("expected filtered patch output");
	expect(styledBashOutput(lines.join("\n"), filtered, undefined).rows).toEqual([
		...lines.slice(0, 4),
		[{ t: lines[4]!, s: "toolDiffRemoved" }],
		[{ t: lines[5]!, s: "toolDiffAdded" }],
	]);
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
