import { expect, test } from "bun:test";
import { shellOutputFormat } from "../../../../src/ui/tools/bash-output/format";
import { styledBashOutput } from "../../../../src/ui/tools/bash-output/style";

/** Rows as the renderer draws the shell's format class `fmt`. */
function rows(fmt: string, text: string) {
	const format = shellOutputFormat(fmt);
	if (!format) throw new Error(`No renderer for ${fmt}`);
	return styledBashOutput(text, format, undefined).rows;
}

test("path lists style known paths, not headings or column layouts", () => {
	expect(rows("paths", "src/my file.ts\nsrc/\nsrc/a.ts  b.ts\nsrc:\nextensionless")).toEqual([
		[
			{ t: "src/", s: "dim" },
			{ t: "my file.ts", s: "customMessageLabel" },
		],
		[{ t: "src/", s: "customMessageLabel" }],
		"src/a.ts  b.ts",
		"src:",
		"extensionless",
	]);
});

test("long listings style the directory or link name, not its timestamp or target", () => {
	const dir = "drwxr-xr-x 2 user staff 4.0K Jan  2 14:30 ";
	const link = "lrwxr-xr-x 1 user staff 9 2026-11-19 14:30 ";
	const ambiguous = `${link}one -> two -> three`;
	expect(rows("ls-long", `${dir}bin\n${link}current -> my app.ts\n${ambiguous}\ntotal 9`)).toEqual([
		[{ t: dir }, { t: "bin", s: "customMessageLabel" }],
		[{ t: link }, { t: "current", s: "link" }, { t: " -> my app.ts" }],
		ambiguous,
		"total 9",
	]);
});

test.each([
	["iso", "2010-01-02 "],
	["full-iso", "2026-05-09 12:34:56.012345678 -0700"],
	["+%H:%M", "12:34"],
])("a --time-style=%s date leaves a time-shaped filename intact", (_style, date) => {
	const prefix = `-rw-r--r-- 2 owner staff 4096 ${date} `;
	expect(rows("ls-long", `${prefix}04:35 item.ts`)).toEqual([
		[{ t: prefix }, { t: "04:35 item.ts", s: "customMessageLabel" }],
	]);
});

test("wc counts as many fields as every row has, so a numeric filename prefix stays in the name", () => {
	expect(rows("wc", "  10  24 2026 report.txt\n  11  25 total")).toEqual([
		[{ t: "  10  24", s: "num" }, { t: " " }, { t: "2026 report.txt", s: "customMessageLabel" }],
		[{ t: "  11  25", s: "num" }, { t: " " }, { t: "total" }],
	]);
	// One row has no summary: an input named "total" is a filename.
	expect(rows("wc", "1 2 13 total")).toEqual([
		[{ t: "1 2 13", s: "num" }, { t: " " }, { t: "total", s: "customMessageLabel" }],
	]);
});

test("du needs a tab before the path and distinguishes its total from an input path", () => {
	expect(rows("du", "1.5M\tsrc\n2M\ttotal\n12  directory")).toEqual([
		[{ t: "1.5M", s: "num" }, { t: "\t" }, { t: "src", s: "customMessageLabel" }],
		[{ t: "2M", s: "num" }, { t: "\t" }, { t: "total" }],
		"12  directory",
	]);
});

test("count rows use the final colon, and a bare count has no path to style", () => {
	expect(rows("path-count", "C:\\work\\a.ts:3\n7")).toEqual([
		[{ t: "C:\\work\\a.ts", s: "customMessageLabel" }, { t: ":" }, { t: "3", s: "num" }],
		"7",
	]);
});
