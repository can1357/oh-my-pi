import { expect, test } from "bun:test";
import { highlightSpans } from "@oh-my-pi/pi-tui/text/highlight";
import type { TspText } from "@oh-my-pi/pi-wire";
import { bashArgvOutputFormat } from "../../../../src/ui/tools/bash-output/classify";
import { filePathSpans } from "../../../../src/ui/tools/bash-output/list";
import { checkRows, raw } from "./mutation-helpers";

test("Git format flags are options only before the pathspec boundary", () => {
	for (const [command, option] of [
		[["diff", "--name-only"], "--numstat"],
		[["show", "--stat"], "--word-diff"],
		[["log", "--oneline"], "--format=%b"],
		[["status", "--short"], "--porcelain=v2"],
		[["ls-files", "-cm"], "--stage"],
		[["grep", "-n", "needle"], "-h"],
	] as const) {
		const argv = ["git", ...command];
		const format = bashArgvOutputFormat(argv);
		expect(format, JSON.stringify(argv)).toBeDefined();
		for (const global of [[], ["-C", "work tree", "--no-pager"]]) {
			const prefix = ["git", ...global, ...command];
			expect(bashArgvOutputFormat([...prefix, option]), JSON.stringify(prefix)).toBeUndefined();
			expect(bashArgvOutputFormat([...prefix, "--", option, "a b.ts"])).toEqual(format);
		}
	}
});

test("Git grep splits at the exact revision, filename and requested line number", () => {
	for (const revision of ["", "release/v1~2", "old.ts"]) {
		for (const numbered of [false, true]) {
			const flags = numbered ? ["-nF", "-e", "-needle"] : ["-e", "-needle"];
			const argv = ["git", "grep", ...flags, ...(revision ? [revision] : []), "--", "src"];
			const rows: TspText[] = [];
			for (const body of ["12: const x = 2;", "const x = 'other.py:12:';"]) {
				const prefix = `${revision ? `${revision}:` : ""}src/two words.ts:${numbered ? "123:" : ""}`;
				rows.push([{ t: prefix }, ...highlightSpans(body, "typescript")[0]!]);
				if (revision) rows.push(`src/two words.ts:${numbered ? "123:" : ""}${body}`);
				if (numbered) rows.push(`${revision ? `${revision}:` : ""}src/two words.ts:no-number:${body}`);
			}
			checkRows(argv, rows);
		}
	}
	const body = "const x = 1;";
	const row = [{ t: "docs.ts/example.ts:2:" }, ...highlightSpans(body, "typescript")[0]!];
	checkRows(["git", "grep", "-n", "x", "docs.ts"], [row, `elsewhere.ts:2:${body}`]);
	checkRows(["git", "grep", "-n", "x", "docs.ts", "--"], [raw(row)]);
	// With no --, the same operand can be a filename, a directory, or a revision.
	checkRows(
		["git", "grep", "-n", "x", "app.ts"],
		[
			[{ t: "app.ts:12:" }, ...highlightSpans(body, "typescript")[0]!],
			[{ t: "app.ts:other.py:3:" }, ...highlightSpans("return 3", "python")[0]!],
			"app.ts:12:3:ambiguous",
			"app.ts:0:invalid",
		],
	);
	checkRows(
		["git", "grep", "-e", "--", "--", "src"],
		[[{ t: "src/a.ts:" }, ...highlightSpans(body, "typescript")[0]!]],
	);
	checkRows(["git", "grep", "x", "app.ts"], ["app.ts:other.py:return 3"]);
	for (const [flags, path] of [
		[["-n"], "a.ts:9:other.py"],
		[[], "a.ts:other.py"],
	] as const) {
		expect(bashArgvOutputFormat(["git", "grep", ...flags, "x", "HEAD", "--", path])).toBeUndefined();
	}
});

test("Git listings keep the status, path, branch and worktree columns independent", () => {
	for (const name of ["topic/v2", "fixed-face123"]) {
		const path = `my work tree/${name}.ts`;
		for (const args of [
			["ls-files", "-cm"],
			["diff", "--cached", "--name-only"],
		]) {
			checkRows(["git", ...args, "--", path], [filePathSpans(path), "no-extension"]);
		}
		for (const args of [[], ["--list", "*face*"]]) {
			checkRows(
				["git", "branch", ...args],
				[[{ t: "*", s: "success" }, { t: " " }, { t: name, s: "accent" }], `  ${name}`, `* ${name} extra`],
			);
		}
		for (const tail of [` [${name}] locked`, "   (detached HEAD)"]) {
			const hash = "ace1234";
			checkRows(
				["git", "worktree", "list"],
				[
					[...filePathSpans(path), { t: "   " }, { t: hash, s: "accent" }, { t: tail }],
					`${path} (bare)`,
					`${path} invalid${tail}`,
				],
			);
		}
		const file = [{ t: " " }, ...filePathSpans(path)];
		const columns = (xy: string) => [{ t: xy[0]!, s: "success" }, { t: xy[1]!, s: "warning" }, ...file];
		// Untracked and unmerged pairs are one state each, not an index and a worktree column.
		const statuses = [
			columns("MD"),
			columns(" M"),
			[{ t: "??", s: "warning" }, ...file],
			[{ t: "UU", s: "error" }, ...file],
			[{ t: "AA", s: "error" }, ...file],
		];
		checkRows(["git", "status", "-sb"], [`## ${name}`, ...statuses, `XX ${path}`, `!! ${path}`]);
	}
});

test("revision:path blobs use only the named file's language", () => {
	for (const revision of ["HEAD^", "release/v1.2"]) {
		for (const [file, language, source] of [
			["a file.ts", "typescript", "const n = 1;"],
			["inner/b.py", "python", "def f(): return 1"],
		] as const) {
			const arg = `${revision}:${file}`;
			const argv = ["git", "show", arg];
			expect(bashArgvOutputFormat(argv)).toEqual({ kind: "git-blob", tree: `tree ${arg}`, format: language });
			checkRows(argv, [highlightSpans(source, language)[0]!]);
			expect(bashArgvOutputFormat([...argv, arg])).toBeUndefined();
		}
	}
});

test("only hash tokens and diffstat bars receive paint, not neighboring prose", () => {
	for (const command of ["diff", "show", "log"]) {
		const rows: TspText[] = [];
		for (const [pluses, minuses] of [
			[1, 0],
			[0, 2],
			[2, 1],
		] as const) {
			const bar = [
				{ t: " " },
				...filePathSpans("src/a | b.ts"),
				{ t: `   |  ${pluses + minuses} ` },
				{ t: "+".repeat(pluses), s: "toolDiffAdded" },
				{ t: "-".repeat(minuses), s: "toolDiffRemoved" },
			];
			rows.push(bar, `   ${raw(bar)}`, `${raw(bar)} text`);
		}
		for (const size of [40, 64]) {
			const hash = "a".repeat(size);
			const header = [{ t: "commit " }, { t: hash, s: "accent" }, { t: " (HEAD -> main)" }];
			rows.push(command === "diff" ? raw(header) : header, `    ${raw(header)}`);
		}
		rows.push(`commit ${"a".repeat(41)}`);
		checkRows(["git", command, "--stat=80,40,2"], rows);
	}
	for (const size of [4, 7, 40, 64]) {
		const hash = "badcafe".repeat(10).slice(0, size);
		const tail = " 2026-01-01 a subject | 1 +";
		const argv = ["git", "log", "--reverse", "--format=%h %ad %s", "--date=short"];
		checkRows(argv, [[{ t: hash, s: "accent" }, { t: tail }], `    ${hash}${tail}`, `${hash}z${tail}`]);
	}
});

test("hunk lengths, output ownership and preview cuts independently bound changed rows", () => {
	for (const args of [
		["old", "new"],
		["-u", "-old", "new"],
		["-u", "old", "new", "extra"],
	]) {
		expect(bashArgvOutputFormat(["diff", ...args]), JSON.stringify(args)).toBeUndefined();
	}
	const header = ["--- a/old", "+++ b/new"];
	for (const removed of [0, 1, 2]) {
		for (const added of [0, 1, 2]) {
			if (!removed && !added) continue;
			for (const context of [0, 1]) {
				const range = (n: number) => (n === 1 ? "10" : `10,${n}`);
				const hunk = `@@ -${range(context + removed)} +${range(context + added)} @@ function`;
				// `paired`: both rows of a one-for-one replacement are in the range, so their differing words are marked.
				const patch = (paired: boolean): TspText[] => {
					const changed = (mark: string, s: string): TspText =>
						paired
							? [
									{ t: mark, s },
									{ t: mark.repeat(2), s: `${s} inverse` },
									{ t: " looks like a header", s },
								]
							: [{ t: `${mark.repeat(3)} looks like a header`, s }];
					const rows: TspText[] = [...header, hunk];
					if (context) rows.push(" same");
					for (let i = 0; i < removed; i++) rows.push(changed("-", "toolDiffRemoved"));
					if (removed) rows.push("\\ No newline at end of file");
					for (let i = 0; i < added; i++) rows.push(changed("+", "toolDiffAdded"));
					rows.push(
						"@@ -21,0 +21 @@",
						[{ t: "+another hunk", s: "toolDiffAdded" }],
						"+after budget",
						hunk,
						"+outside",
					);
					return rows;
				};
				for (const argv of [
					["diff", "-u", "old file", "new"],
					["git", "show", "HEAD"],
					["git", "diff", "-U1"],
				]) {
					checkRows(argv, patch(removed === 1 && added === 1), 2 + context);
					// A range beginning inside the hunk cannot borrow a preceding writer's headers.
					checkRows(argv, patch(false).map(raw), 0, 2);
					// Ending the producer range mid-hunk must leave the rest raw, and its first change unpaired.
					const cut = 3 + context + 1;
					checkRows(
						argv,
						patch(false).map((row, i) => (i < cut ? row : raw(row))),
						0,
						0,
						cut,
					);
				}
			}
		}
	}
});
