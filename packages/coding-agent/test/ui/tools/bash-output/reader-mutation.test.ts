import { expect, test } from "bun:test";
import { highlightSpans } from "@oh-my-pi/pi-tui/text/highlight";
import {
	type BashLineFilter,
	bashArgvOutputFormat,
	bashLineFilter,
} from "../../../../src/ui/tools/bash-output/classify";
import type { SelectedLinesOutput } from "../../../../src/ui/tools/bash-output/file";
import { bashOutputFormat } from "../../../../src/ui/tools/bash-output/source";
import { styledBashOutput } from "../../../../src/ui/tools/bash-output/style";

// Quote actual argument values, including the executable, rather than constructing executable shell fragments.
function literal(argv: readonly string[]): string {
	return argv.map(word => `'${word.replaceAll("'", "'\\''")}'`).join(" ");
}

const keep: BashLineFilter = { rows: "keep", limit: false };

/** A reader and the filter it is on stdin. */
function* readers(): Generator<[string[], BashLineFilter]> {
	for (const args of [[], ["-us"], ["--squeeze-blank"]]) yield [["cat", ...args], keep];
	for (const cmd of ["head", "tail"]) {
		for (const n of ["+2", "-2"]) {
			const filter: BashLineFilter = { rows: "keep", limit: cmd === "head" && !n.startsWith("-") };
			for (const args of [["-n", n], [`-n${n}`], ["--quiet", "--lines", n], [`--lines=${n}`]]) {
				yield [[cmd, ...args], filter];
			}
		}
		yield [[cmd, "-2"], { rows: "keep", limit: cmd === "head" }];
	}
	yield [["sed", "-n", "2,$p"], keep];
	yield [["sed", "--quiet", "--expression=$p"], keep];
	// Two print commands can print lines that were never adjacent.
	yield [["sed", "-ne", "2p", "-e", "$p"], { rows: "select", limit: false }];
	for (const args of [["-c1-8"], ["-c", "1-8"], ["--characters=1-8"], ["--characters", "1-8"]]) {
		yield [["cut", ...args], { rows: "prefix", limit: false }];
	}
}

test("reader options have the same operand boundary on argv and quoted command paths", () => {
	const file = "a 'literal' | [v2].ts";
	for (const [reader, filter] of readers()) {
		for (const [args, stdin, language] of [
			[[], true, undefined],
			[["--"], true, undefined],
			[["--", "-"], true, undefined],
			[[file], false, "typescript"],
			[["--", "-report.py"], false, "python"],
			[["-report.py"], false, undefined],
			[["--", "-", file], false, undefined],
		] as const) {
			const argv = [...reader, ...args];
			const command = literal(argv);
			const read = (lang: string | undefined): SelectedLinesOutput | string | undefined =>
				lang && filter.rows !== "keep" ? { kind: "lines", language: lang } : lang;
			const format = reader[0] === "cut" ? undefined : read(language);
			expect(bashArgvOutputFormat(argv), command).toEqual(format);
			expect(bashOutputFormat(command), command).toEqual(format);
			expect(bashLineFilter(argv), command).toEqual(stdin ? filter : undefined);
			const pipeline = `cat sample.rs | ${command}`;
			expect(bashOutputFormat(pipeline), pipeline).toEqual(stdin ? read("rust") : undefined);
		}
	}
});

test("each additional cat operand must agree, including dash-prefixed filenames after --", () => {
	const files = [
		["-one.ts", "typescript"],
		["two.ts", "typescript"],
		["three.py", "python"],
		["-", undefined],
	] as const;
	for (const [a, lang] of files) {
		for (const [b, other] of files) {
			const argv = ["cat", "-u", "--", a, b];
			expect(bashArgvOutputFormat(argv), literal(argv)).toBe(lang === other ? lang : undefined);
		}
	}
});

test("sed must prove every command in every expression prints unmodified rows, and selects with two", () => {
	for (const address of ["", "2,$", String.raw`/src\/p;[ab]/`]) {
		const print = `${address}p`;
		for (const op of ["p", "s/a/b/p"]) {
			for (const [a, b] of [
				[print, op],
				[op, print],
			] as const) {
				for (const argv of [
					["sed", "-n", "--", `${a};${b}`],
					["sed", `-ne${a}`, "--expression", b],
				]) {
					const file = [...argv, ...(argv[2] === "--" ? [] : ["--"]), "-src.ts"];
					const lines: SelectedLinesOutput | undefined =
						op === "p" ? { kind: "lines", language: "typescript" } : undefined;
					expect(bashArgvOutputFormat(file), literal(file)).toEqual(lines);
					expect(bashLineFilter(argv), literal(argv)).toEqual(
						op === "p" ? { rows: "select", limit: false } : undefined,
					);
				}
			}
		}
	}
});

const fixture = ["const a = 1;", "let b = a + 2;", "export { a, b };"].map((body, i) => ({
	prefix: `${i + 1}:`,
	body,
}));
type Rows = typeof fixture;
const stages: { argv: string[]; transform: string[]; select: (rows: Rows) => Rows; clips?: boolean }[] = [
	{ argv: ["cat", "-"], transform: ["cat", "-n"], select: rows => rows },
	{ argv: ["head", "-n", "2"], transform: ["head", "-c", "2"], select: rows => rows.slice(0, 2) },
	{ argv: ["tail", "-2"], transform: ["tail", "-v", "-2"], select: rows => rows.slice(-2) },
	{ argv: ["sed", "-n", "2,$p"], transform: ["sed", "-n", "s/let/var/p"], select: rows => rows.slice(1) },
	...[2, 10].map(width => ({
		argv: ["cut", `-c1-${width}`],
		transform: ["cut", `-c2-${width}`],
		select: (rows: Rows) => rows.map(({ prefix, body }) => ({ prefix, body: body.slice(0, width - prefix.length) })),
		clips: true,
	})),
];

test("composed row selections preserve only the surviving numbered body; transforms lose provenance", () => {
	const source = "grep -n . fixture.ts";
	for (const first of stages) {
		for (const second of stages) {
			const pipe = (a: string[], b: string[]) => `${source} | ${literal(a)} | ${literal(b)}`;
			const command = pipe(first.argv, second.argv);
			const format = bashOutputFormat(command);
			// A clip may cut a closing delimiter, so clipped rows are colored alone.
			const standalone = first.clips || second.clips;
			expect(format, command).toEqual({
				kind: "numbered",
				paths: "never",
				language: "typescript",
				...(standalone && { standalone: true }),
			});
			if (typeof format !== "object" || format.kind !== "numbered") throw new Error(command);
			const visible = second.select(first.select(fixture));
			const text = visible.map(({ prefix, body }) => prefix + body).join("\n");
			const { rows, spans } = styledBashOutput(text, format, undefined);
			const expected = visible.map(({ prefix, body }) =>
				body ? [{ t: prefix }, ...highlightSpans(body, "typescript")[0]!] : prefix,
			);
			expect(rows, command).toEqual(expected);
			expect(spans.map(span => span.t).join(""), command).toBe(text);
			for (const changed of [pipe(first.transform, second.argv), pipe(first.argv, second.transform)]) {
				expect(bashOutputFormat(changed), changed).toBeUndefined();
			}
		}
	}
});
