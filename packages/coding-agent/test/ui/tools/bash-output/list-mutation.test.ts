import { expect, test } from "bun:test";
import type { TspText } from "@oh-my-pi/pi-wire";
import { bashArgvOutputFormat } from "../../../../src/ui/tools/bash-output/classify";
import { filePathSpans } from "../../../../src/ui/tools/bash-output/list";
import { checkRows } from "./mutation-helpers";

const labels = ["2026 report.ts", "  leading space.rs", "C:\\two words\\δ:7.py", "total"];
const labelSpans = (t: string, total: boolean) => (total && t === "total" ? [{ t }] : filePathSpans(t));

test("wc field subsets and repeated aliases keep every byte of the label after the last count", () => {
	const flags = ["lines", "words", "chars", "bytes", "max-line-length"];
	for (let mask = 0; mask < 1 << flags.length; mask++) {
		const selected = flags.filter((_, bit) => mask & (1 << bit));
		const args = selected.map(flag => `--${flag}`);
		if (mask)
			args.push(
				`-${Array.from("lwmcL")
					.filter((_, bit) => mask & (1 << bit))
					.join("")}`,
			);
		const count = Array.from({ length: selected.length || 3 }, (_, i) => `  ${i + 13}`).join("");
		checkRows(
			["wc", ...args, "--", "-input", ...labels],
			[...labels.map(label => [{ t: count, s: "num" }, { t: " " }, ...labelSpans(label, true)]), count],
		);
	}
	checkRows(["wc", "-l", "--", "total"], [[{ t: "13", s: "num" }, { t: " " }, ...filePathSpans("total")]]);
});

test("du sizes need a tab before the label, independent of traversal depth", () => {
	for (const options of [["-sh"], ["--max-depth=2"], ["-hd", "2"], ["-hd2"], ["--max-depth", "2"]]) {
		const rows: TspText[] = [];
		for (const size of ["0", "1.5M", "12K"]) {
			for (const label of labels) {
				rows.push([{ t: size, s: "num" }, { t: "\t" }, ...labelSpans(label, false)]);
			}
			rows.push(`${size}  directory`, `${size}\t`);
		}
		checkRows(["du", ...options, "--", "--time"], rows);
	}
	for (const option of ["-sch", "--total"]) {
		checkRows(["du", option, "src"], [[{ t: "13", s: "num" }, { t: "\t" }, { t: "total" }]]);
	}
});

test("long listing timestamp styles do not consume time-shaped words from names", () => {
	for (const [style, date] of [
		["locale", "Jan  2  2010"],
		["iso", "05-09 12:34"],
		["iso", "2010-01-02 "],
		["long-iso", "2026-05-09 12:34"],
		["full-iso", "2026-05-09 12:34:56.012345678 -0700"],
		["+%H:%M", "12:34"],
		["+%T", "12:34:56"],
	] as const) {
		const rows: TspText[] = [];
		for (const [mode, size] of [
			["-rw-r--r--", "1.5K"],
			["drwsr-Sr-t+", "4096"],
			["crw-rw----", "1,  3"],
		] as const) {
			const prefix = `${mode} 2 owner staff ${size} ${date} `;
			for (const name of ["04:35 item.ts", "2 1999 script.py"]) rows.push([{ t: prefix }, ...filePathSpans(name)]);
		}
		const link = `lrwxrwxrwx@ 1 user staff 12 ${date} `;
		rows.push([{ t: link }, { t: "latest.ts", s: "link" }, { t: " -> 2 1999 old.py" }]);
		for (const tail of ["no target", "x -> ", "x -> -> target", "a -> b -> c"]) rows.push(link + tail);
		rows.push(`-rrrrrrrrr 1 user staff 1 ${date} file.rs`, "total 42");
		checkRows(["ls", "-lah", "--time-style=locale", `--time-style=${style}`], rows);
	}
});

test("path-only producers leave headings and ambiguous column layouts untouched", () => {
	for (const argv of [
		["ls", "-1p", "--", "-l"],
		["find", "-P", "dir", "-name", "-printf", "-print"],
		["find", "a", "b", "-type", "f"],
	]) {
		const rows: TspText[] = ["", "extensionless"];
		for (const root of [".", "dir name", "C:\\work"]) {
			rows.push(
				filePathSpans(`${root}/`),
				filePathSpans(`${root}/2 1999.ts`),
				`${root}:`,
				`${root}/a.py  b.ts`,
				`${root}/a.ts\tb.py`,
			);
		}
		checkRows(argv, rows);
	}
});

test("layout-changing options and missing values cannot claim list output", () => {
	for (const [argv, mutations] of [
		[
			["ls", "-l"],
			[["-C"], ["-i"], ["--time-style=+%s"], ["--color=always"]],
		],
		[
			["wc", "input"],
			[["--files0-from=-"], ["--total=only"]],
		],
		[
			["du", "src"],
			[["--time"], ["-0"], ["--max-depth"], ["-d", "many"]],
		],
		[
			["find", "src", "-type", "f"],
			[["-print0"], ["-printf", "%s\\n"], ["-ls"], ["-name"]],
		],
	] as const) {
		for (const mutation of mutations) {
			const input = [...argv, ...mutation];
			expect(bashArgvOutputFormat(input), JSON.stringify(input)).toBeUndefined();
		}
	}
});
