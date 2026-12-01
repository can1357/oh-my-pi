import { expect, test } from "bun:test";
import type { TspText } from "@oh-my-pi/pi-wire";
import { shellOutputFormat } from "../../../../src/ui/tools/bash-output/format";
import { styledBashOutput } from "../../../../src/ui/tools/bash-output/style";

/** Rows as the renderer draws the shell's format class `fmt`. */
function styled(fmt: string, lines: string[]) {
	const source = shellOutputFormat(fmt);
	if (!source) throw new Error(`No renderer for ${fmt}`);
	return styledBashOutput(lines.join("\n"), source, undefined).rows;
}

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
