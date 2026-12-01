import { expect, test } from "bun:test";
import { highlightSpans } from "@oh-my-pi/pi-tui/text/highlight";
import { gitOutputFormat } from "../../../../src/ui/tools/bash-output/git";
import { JSON_OUTPUT } from "../../../../src/ui/tools/bash-output/json";
import { styledBashOutput } from "../../../../src/ui/tools/bash-output/style";

test("a Git tree listing does not suppress syntax in the next writer's blob", () => {
	const format = gitOutputFormat(["git", "show", "HEAD:src.ts"]);
	if (format?.kind !== "git-blob") throw new Error("expected a Git blob format");
	const listing = ["tree HEAD:src.ts", "a.py"];
	const source = "export const a = 1;";
	const ranges = [
		{ first: 0, end: 2, format },
		{ first: 2, end: 3, format },
	];
	const { rows } = styledBashOutput([...listing, source].join("\n"), { kind: "traced", ranges }, undefined);
	expect(rows).toEqual([...listing, highlightSpans(source, "typescript")[0]]);
});

test("a patch cannot borrow a file header or a replacement row from another writer", () => {
	const lines = ["--- a/x", "+++ b/x", "@@ -1 +1 @@", "-old", "+new"];
	const format = { kind: "git", view: "patch" } as const;
	const splitAt = (end: number) =>
		styledBashOutput(
			lines.join("\n"),
			{
				kind: "traced",
				ranges: [
					{ first: 0, end, format },
					{ first: end, end: lines.length, format },
				],
			},
			undefined,
		).rows;
	expect(splitAt(2).slice(2)).toEqual(lines.slice(2));
	expect(splitAt(4).slice(3)).toEqual([[{ t: "-old", s: "toolDiffRemoved" }], "+new"]);
});

test("two jq writers cannot jointly validate a pretty-printed document", () => {
	const lines = ["[", '  {"ok":true}', "]"];
	const ranges = [
		{ first: 0, end: 2, format: JSON_OUTPUT },
		{ first: 2, end: 3, format: JSON_OUTPUT },
	];
	expect(styledBashOutput(lines.join("\n"), { kind: "traced", ranges }, undefined).rows).toEqual(lines);
});

test("JSON fallback only colors intact, visible rows outside attributed ranges", () => {
	const lines = ["[1]", "\t[2]", "[3] cut…", '[4] {"uncolored":true}'];
	const ranges = [{ first: 1, end: 2, format: JSON_OUTPUT }];
	const { rows } = styledBashOutput(lines.join("\n"), { kind: "traced", ranges }, 3, 3, true, true);
	expect(rows.slice(0, 3)).toEqual(lines.slice(0, 3));
	expect(rows[3]).toEqual(expect.arrayContaining([{ t: "4", s: "syntaxNumber" }, { t: ' {"uncolored":true}' }]));
});
