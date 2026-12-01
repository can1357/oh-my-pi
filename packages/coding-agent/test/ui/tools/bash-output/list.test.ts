import { expect, test } from "bun:test";
import { bashOutputFormat } from "../../../../src/ui/tools/bash-output/source";
import { styledBashOutput } from "../../../../src/ui/tools/bash-output/style";

function rows(command: string, text: string) {
	const format = bashOutputFormat(command);
	if (!format) throw new Error(`No format for ${command}`);
	return styledBashOutput(text, format, undefined).rows;
}

test.each([
	"ls -1p -- -l",
	"find -P dir -name '-printf' -print | head",
	"rg --files -g '*.ts' src | tail -5",
	"grep -rln token src",
])("%s styles known paths, not headings or column layouts", command => {
	expect(rows(command, "src/my file.ts\nsrc/\nsrc/a.ts  b.ts\nsrc:\nextensionless")).toEqual([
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
	expect(rows("ls -lah", `${dir}bin\n${link}current -> my app.ts\n${ambiguous}\ntotal 9`)).toEqual([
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
])("ls --time-style=%s leaves a time-shaped filename intact", (style, date) => {
	const prefix = `-rw-r--r-- 2 owner staff 4096 ${date} `;
	expect(rows(`ls -l --time-style=${style}`, `${prefix}04:35 item.ts`)).toEqual([
		[{ t: prefix }, { t: "04:35 item.ts", s: "customMessageLabel" }],
	]);
});

test("wc counts each selected field once and does not consume a numeric filename prefix", () => {
	expect(rows("wc -llw -- '2026 report.txt' other", "  10  24 2026 report.txt\n  11  25 total")).toEqual([
		[{ t: "  10  24", s: "num" }, { t: " " }, { t: "2026 report.txt", s: "customMessageLabel" }],
		[{ t: "  11  25", s: "num" }, { t: " " }, { t: "total" }],
	]);
	// With one input named "total", the last field is a filename, not a summary label.
	expect(rows("wc total", "1 2 13 total")).toEqual([
		[{ t: "1 2 13", s: "num" }, { t: " " }, { t: "total", s: "customMessageLabel" }],
	]);
});

test("du needs a tab before the path and distinguishes its total from an input path", () => {
	expect(rows("du -chd 2 src", "1.5M\tsrc\n2M\ttotal\n12  directory")).toEqual([
		[{ t: "1.5M", s: "num" }, { t: "\t" }, { t: "src", s: "customMessageLabel" }],
		[{ t: "2M", s: "num" }, { t: "\t" }, { t: "total" }],
		"12  directory",
	]);
});

test("grep count output uses the final colon, and a bare count has no path to style", () => {
	expect(rows("grep -Hc token a.ts", "C:\\work\\a.ts:3\n7")).toEqual([
		[{ t: "C:\\work\\a.ts", s: "customMessageLabel" }, { t: ":" }, { t: "3", s: "num" }],
		"7",
	]);
});
