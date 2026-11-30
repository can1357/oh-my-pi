import { expect, test } from "bun:test";
import { highlightSpans } from "@oh-my-pi/pi-tui/text/highlight";
import type { TspText } from "@oh-my-pi/pi-wire";
import {
	type BashLineFilter,
	bashArgvOutputFormat,
	bashLineFilter,
} from "../../../../src/ui/tools/bash-output/classify";
import { checkRows } from "./mutation-helpers";

/** Construct the oracle from known prefix/body boundaries, not by parsing the finished row. */
function source(prefix: string, body: string, language: string): TspText {
	return [{ t: prefix }, ...highlightSpans(body, language)[0]!];
}

for (const cmd of ["grep", "rg"]) {
	test(`${cmd}: context, path and one-based number delimit exactly the attributed source`, () => {
		const expected: TspText[] = ["--", "", "8:const x = 1;"];
		for (const [path, lang, body] of [
			["src/a.ts", "typescript", '\tconst café = "b.py:17:abc";'],
			["C:\\src dir\\β.py", "python", 'def f(s="a.ts:2:x"):'],
			["c", "c", "42: return 3;"], // a one-letter filename is not a Windows drive here
		] as const) {
			for (const n of ["1", "007", "219"]) {
				expected.push(source(`${path}:${n}:`, body, lang), `${path}-${n}-other.rs:7:${body}`, `${path}:${n}:`);
			}
			for (const n of ["0", "000", "-4", "Ⅳ", ""]) expected.push(`${path}:${n}:${body}`);
		}
		for (const [short, long] of [
			["A", "after-context"],
			["B", "before-context"],
			["C", "context"],
		] as const) {
			for (const options of [[`-nH${short}2`], ["--with-filename", `--${long}=2`, "--line-number"]]) {
				checkRows([cmd, ...options, "-e", "--files", "root"], expected);
			}
		}
		const body = "\tconst x = 9;";
		const noPaths = [cmd, cmd === "grep" ? "-h" : "-I", "-nC1", "x", "main.ts"];
		// rg searches a directory operand too; without paths its rows cannot show that it did.
		if (cmd === "rg") expect(bashArgvOutputFormat(noPaths)).toBeUndefined();
		else
			checkRows(noPaths, [
				source("009:", body, "typescript"),
				`00:${body}`,
				`9-other.rs:1:${body}`,
				`other.rs:1:${body}`,
			]);
	});

	test(`${cmd}: filename and count modes list files rather than print them, and never filter stdin`, () => {
		const summaries = ["-inl", "--files-with-matches", "--files-without-match", "-inc", "--count"];
		for (const flag of [...summaries, ...(cmd === "grep" ? ["-L"] : ["--count-matches"])]) {
			expect(bashArgvOutputFormat([cmd, "-H", flag, "x", "report.ts"]), flag).toBeUndefined();
			expect(bashLineFilter([cmd, flag, "x"]), flag).toBeUndefined();
		}
		for (const path of ["old.ts:2:new.py", "old.ts:2", "old.ts\nnew.py"]) {
			const argv = [cmd, "-nH", "x", path];
			expect(bashArgvOutputFormat(argv), JSON.stringify(argv)).toBeUndefined();
		}
	});

	test(`${cmd}: pattern payloads and max-count operands are not output switches`, () => {
		for (const pattern of ["--files", "-l", "--count", "", "report.ts"]) {
			for (const numbered of [false, true]) {
				for (const limited of [false, true]) {
					const n = numbered ? "n" : "";
					const expected: BashLineFilter = { rows: numbered ? "number" : "select", limit: limited };
					const options = [
						[`-i${n}e`, pattern, ...(limited ? ["-m2"] : [])],
						[
							...(numbered ? ["--line-number"] : []),
							...(limited ? ["--max-count", "2"] : []),
							`--regexp=${pattern}`,
						],
					];
					for (const args of options) {
						const argv = [cmd, ...args];
						expect(bashLineFilter(argv), JSON.stringify(argv)).toEqual(expected);
						expect(bashLineFilter([...argv, "--", "-"]), JSON.stringify(argv)).toEqual(expected);
						expect(bashLineFilter([...argv, "--", "source.py"]), JSON.stringify(argv)).toBeUndefined();
					}
				}
			}
		}
		for (const flag of ["-nio", "--line-number=2", "-nmfoo", "-ncHlo", "--color=always"]) {
			const argv = [cmd, flag, "x"];
			expect(bashLineFilter(argv), flag).toBeUndefined();
			expect(bashArgvOutputFormat([...argv, "source.py"]), flag).toBeUndefined();
		}
	});
}

test("rg: --files as a pattern, glob or operand is not a switch", () => {
	for (const beforePath of [["-Le--files"], ["--regexp=--files", "-L"], ["--glob=--files", "x"], ["--", "--files"]]) {
		const argv = ["rg", ...beforePath, "a.py"];
		expect(bashArgvOutputFormat(argv), JSON.stringify(argv)).toEqual({
			kind: "lines",
			language: "python",
			operand: "a.py",
		});
	}
});

test("the same short switch can select a different record shape or consume a value", () => {
	const args = ["-nI", "x", "a.py", "b.ts"];
	expect(bashArgvOutputFormat(["grep", ...args])).toEqual({ kind: "numbered", paths: "always" });
	expect(bashArgvOutputFormat(["rg", ...args])).toBeUndefined(); // no path to distinguish the two languages
	for (const options of [
		["-E", "utf8"],
		["-h", "x"],
	]) {
		expect(bashArgvOutputFormat(["grep", ...options, "a.py"]), JSON.stringify(options)).toEqual({
			kind: "lines",
			language: "python",
		});
		expect(bashArgvOutputFormat(["rg", ...options, "a.py"]), JSON.stringify(options)).toBeUndefined();
	}
});
