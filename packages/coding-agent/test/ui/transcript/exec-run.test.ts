/**
 * Corpus checks for user-run commands and cells (`transcript/bash-exec`,
 * `transcript/eval-exec`): an {@link ExecRun} driven through the recorded
 * steps (output chunks, expand/fold, completion), its block described
 * against each stage's native tree and painted against its rows.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import { RunTrace, Shell } from "@oh-my-pi/pi-natives";
import { createRoot, isUiNode } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { cellRow, firstCellDiff } from "@oh-my-pi/pi-tui/testing/cells";
import {
	CORPUS_DIR,
	CORPUS_NOW,
	type CorpusCase,
	corpusEnvironment,
	describeTree,
	firstDiff,
	stageNative,
} from "@oh-my-pi/pi-tui/testing/corpus";
import { highlightSpans } from "@oh-my-pi/pi-tui/text/highlight";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { TempDir } from "@oh-my-pi/pi-utils";
import { isShellTrace } from "@oh-my-pi/pi-wire";
import type { BashOutputTerm } from "../../../src/ui/tools/bash-output/output";
import "../../../src/ui/styles/transcript/exec-run";
import { type ExecCompletion, ExecRun, ExecRunBlock } from "../../../src/ui/transcript/exec-run";

// This file publishes corpus themes as the active theme; put the previous one back for later files.
const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

const LONG = Array.from({ length: 45 }, (_, i) => `line ${i} ünïcødé 日本語 ${"x".repeat(i)}`).join("\n");
const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const PTY_CHUNK =
	"\x1b[1;32mCPU\x1b[0m [|||||     25%]\r\n\x1b[1;34mMem\x1b[0m [||||||||  60%]\r\nprogress 10%\rprogress 90%\r\n";

/** How each recorded completion ended the run. */
function completion(label: string): [exitCode: number | undefined, cancelled: boolean, extra?: ExecCompletion] {
	if (label.startsWith("completed exit 2"))
		return [
			2,
			false,
			{
				output: `final\n${LONG}`,
				truncation: { truncated: true, totalLines: 900, outputLines: 100 } as never,
				artifactError: { message: "disk full" },
				minimized: { filter: "git", inputBytes: 9000, outputBytes: 100, artifactId: "a1" } as never,
			},
		];
	if (label.startsWith("cancelled")) return [undefined, true];
	if (label === "completed with an inline PNG image")
		return [0, false, { output: "img", images: [{ data: PNG_1X1, mimeType: "image/png" }] }];
	if (label.startsWith("completed with an image, images hidden"))
		return [0, false, { images: [{ data: PNG_1X1, mimeType: "image/png" }], showImages: false }];
	return [0, false];
}

interface ExecInputs {
	readonly component: string;
	readonly command?: string;
	readonly code?: string;
	readonly completion: string;
}

/** The run a case starts from, parsed from its recorded constructor call. */
function startRun(corpusCase: CorpusCase): ExecRun {
	const inputs = corpusCase.inputs as ExecInputs;
	const excluded = /excludeFromContext true/.test(inputs.component);
	if (corpusCase.screen === "transcript/eval-exec") {
		const language = /'js'\)/.test(inputs.component) ? "js" : "python";
		return new ExecRun({ kind: "eval", source: inputs.code ?? "", excluded, language, now: () => CORPUS_NOW });
	}
	const command = /BashExecutionComponent\('(.*?)'/.exec(inputs.component)?.[1] ?? inputs.command ?? "";
	return new ExecRun({ kind: "bash", source: command, excluded, now: () => CORPUS_NOW });
}

const STEPS: Record<string, (run: ExecRun, inputs: ExecInputs) => unknown> = {
	initial: () => {},
	"first chunk": run => run.appendOutput("hello\nwor"),
	"second chunk long": run => run.appendOutput(`ld\n${LONG}`),
	expanded: run => run.setExpanded(true),
	collapsed: run => run.setExpanded(false),
	"native fold": run => run.toggle(true),
	"native unfold": run => run.toggle(false),
	"pty chunk": run => run.appendPtyChunk(PTY_CHUNK),
	complete: (run, inputs) => run.setComplete(...completion(inputs.completion)),
};

/** Drive a case through its stages; every native or row mismatch, labelled. */
async function caseFailures(corpusCase: CorpusCase): Promise<string[]> {
	const env = corpusEnvironment(corpusCase.theme);
	setCurrentTheme(loadThemeSync(corpusCase.theme));
	const run = startRun(corpusCase);
	const tree = createRoot(() => ExecRunBlock({ run }));
	if (!isUiNode(tree)) throw new Error("exec runs: block must be one node");
	const failures: string[] = [];
	for (const [index, stage] of corpusCase.stages.entries()) {
		const step = STEPS[stage.label];
		if (!step) throw new Error(`exec runs: unknown step ${JSON.stringify(stage.label)}`);
		await step(run, corpusCase.inputs as ExecInputs);
		const native = firstDiff(stageNative(corpusCase, index), describeTree(tree, env));
		if (native) failures.push(`${stage.label} native: ${native}`);
		for (const width of corpusCase.widths) {
			const diff = firstCellDiff(stage.rows[String(width)] ?? [], paintNode(env, tree, width).rows);
			if (diff) failures.push(`${stage.label} rows@${width}: ${diff}`);
		}
	}
	return failures;
}

function runView(run: ExecRun) {
	const tree = createRoot(() => ExecRunBlock({ run }));
	if (!isUiNode(tree)) throw new Error("expected a run node");
	const role = `omp.tool.${run.kind}.output`;
	return {
		tree,
		output: () =>
			tree
				.children()[0]
				?.children()
				.find(node => node.props().role === role),
	};
}

if (!Bun.env.PI_UI_SCREEN_RUNNER) {
	test("a folded user file read keeps its lexical context and exposes plain source to native clients", () => {
		const run = new ExecRun({ kind: "bash", source: "cat test.ts" });
		const { tree, output } = runView(run);
		const lines = Array.from({ length: 25 }, (_, i) => `const row${i} = ${i};`);
		lines[0] = "/* row0";
		lines[24] += " */";
		const source = lines.join("\n");
		run.appendOutput(source);
		expect(output()?.kind).toBe("code");
		run.setComplete(0, false, { output: source });
		const theme = loadThemeSync("dark");
		const env = staticEnvironment(theme);
		const rows = paintNode(env, tree, 80).rows;
		expect(rows.some(row => Bun.stripANSI(row).includes("/* row0"))).toBe(false);
		expect(rows.find(row => Bun.stripANSI(row).includes("const row24"))).toContain(theme.fgSgr("syntaxComment"));
		run.setExpanded(true);
		expect(paintNode(env, tree, 80).rows.some(row => Bun.stripANSI(row).includes("/* row0"))).toBe(true);
		expect(output()?.props()).toMatchObject({ text: source });
	});

	test("a user command colors a complete leading JSON array, not a partial stream or later prose", () => {
		const run = new ExecRun({ kind: "bash", source: "my-report" });
		const { tree, output } = runView(run);
		run.appendOutput('progress\n["value"');
		expect(output()?.kind).toBe("ansi");
		run.appendOutput(", 7] done");
		const theme = loadThemeSync("dark");
		const row = paintNode(staticEnvironment(theme), tree, 80).rows.find(r => Bun.stripANSI(r).includes("] done"));
		expect(row).toContain(theme.fg("syntaxNumber", "7"));
		run.setComplete(0, false, { output: 'message ["value", 7]' });
		expect(output()?.kind).toBe("ansi");
	});

	test("a long live log keeps JSON colors and normalizes split CRLF in native rows", () => {
		const run = new ExecRun({ kind: "bash", source: "my-report" });
		const { output } = runView(run);
		run.appendOutput(`${"progress\r\n".repeat(120)}[42]\r`);
		expect(output()?.kind).toBe("ansi"); // A bare CR could still be cursor movement.
		run.appendOutput("\nnext");
		expect(output()?.props()).toMatchObject({
			text: expect.stringMatching(/progress\n\[42\]\nnext$/),
			spans: expect.arrayContaining([{ t: "42", s: "syntaxNumber" }]),
		});
	});

	test("an unclassified PTY switches from JSON colors back to the program's own colors", async () => {
		const run = new ExecRun({ kind: "bash", source: "my-report" });
		const { tree, output } = runView(run);
		await run.appendPtyChunk("[true]\r\n");
		expect(output()?.props()).toMatchObject({
			text: "[true]",
			spans: expect.arrayContaining([{ t: "true", s: "syntaxKeyword" }]),
		});
		await run.appendPtyChunk("\x1b[31m[false]\x1b[0m");
		expect(output()?.kind).toBe("ansi");
		const rows = paintNode(staticEnvironment(loadThemeSync("dark")), tree, 80).rows;
		const red = rows.find(row => Bun.stripANSI(row).includes("[false]"))!;
		expect(cellRow(red)[Bun.stripANSI(red).indexOf("[false]")]?.fg).toBe("p1");
	});

	test("a traced compound command colors each part by its own writer", async () => {
		await using dir = await TempDir.create("@omp-exec-trace-");
		await Bun.write(dir.join("a.ts"), "const answer = 1;\n");
		await Bun.write(dir.join("b.py"), "def answer():\n");
		const command = `cd ${JSON.stringify(dir.path())} && echo notice; for f in a.ts b.py; do cat $f; done`;
		const trace = new RunTrace(command);
		let output = "";
		await new Shell().run({ command, cwd: dir.path(), trace }, (_err, chunk) => {
			output += chunk;
		});
		const snapshot: unknown = JSON.parse(trace.snapshot());
		if (!isShellTrace(snapshot)) throw new Error("invalid native trace");
		const run = new ExecRun({ kind: "bash", source: command });
		run.setComplete(0, false, { output, trace: snapshot });
		const theme = loadThemeSync("dark");
		const rows = paintNode(staticEnvironment(theme), runView(run).tree, 80).rows;
		const row = (text: string) => rows.find(line => Bun.stripANSI(line).includes(text)) ?? "";
		expect(row("const answer")).toContain(theme.fgSgr("syntaxKeyword"));
		expect(row("def answer")).toContain(theme.fgSgr("syntaxKeyword"));
		expect(row("notice")).not.toContain(theme.fgSgr("syntaxKeyword"));
	});

	test("a user search keeps only source colored after filtering and clipping numbered matches", () => {
		const run = new ExecRun({
			kind: "bash",
			source: "grep -n pass module.py | grep -v skip | cut -c1-11 | head -n1",
		});
		const source = "17:    pass";
		run.setComplete(0, false, { output: source });
		const { tree } = runView(run);
		const theme = loadThemeSync("dark");
		const rows = paintNode(staticEnvironment(theme), tree, 80).rows;
		const match = rows.find(line => Bun.stripANSI(line).includes(source));
		if (!match) throw new Error("missing search result");
		expect(match).toContain(theme.fgSgr("syntaxKeyword"));
		expect(match.indexOf("17:")).toBeLessThan(match.indexOf(theme.fgSgr("syntaxKeyword")));
	});

	test("controls are detected before sanitation; only plain PTY replay can be highlighted", async () => {
		const run = new ExecRun({ kind: "bash", source: "cat test.py" });
		const { tree, output } = runView(run);
		await run.appendPtyChunk("x = 1\r");
		expect(output()?.kind).toBe("ansi");
		await run.appendPtyChunk("\n");
		expect(output()?.kind).toBe("code");
		expect(output()?.props()).toMatchObject({ text: "x = 1" });
		await run.appendPtyChunk("\x1b[31mred\x1b[0m");
		expect(output()?.kind).toBe("ansi");
		run.setComplete(0, false);
		const rows = paintNode(staticEnvironment(loadThemeSync("dark")), tree, 80).rows;
		const red = rows.find(row => Bun.stripANSI(row).includes("red"))!;
		expect(cellRow(red)[Bun.stripANSI(red).indexOf("red")]?.fg).toBe("p1");

		const plainRun = new ExecRun({ kind: "bash", source: "cat test.py" });
		plainRun.setComplete(0, false, { output: "\x1b[31mred\x1b[0m" });
		const clean = runView(plainRun).output();
		expect(clean?.kind).toBe("ansi");
		expect(clean?.props()).toMatchObject({ text: "red" });
	});

	test("physical PTY wraps are displayed rather than treated as source newlines", async () => {
		const run = new ExecRun({ kind: "bash", source: "cat test.py", ptyViewport: { cols: 8, rows: 4 } });
		await run.appendPtyChunk("'long string'");
		run.setComplete(0, false);
		const node = runView(run).output();
		expect(node?.kind).toBe("ansi");
		expect(run.lines().map(line => Bun.stripANSI(line))).toEqual(["'long st", "ring'"]);
	});

	test("PTY completion restores syntax only when it recovers the start of the source", async () => {
		const run = new ExecRun({ kind: "bash", source: "cat test.ts" });
		const { output } = runView(run);
		await run.appendPtyChunk(`/*\r\n${"const x = 1;\r\n".repeat(100)}*/`);
		expect(output()?.kind).toBe("ansi");
		run.setComplete(0, false);
		expect(output()?.kind).toBe("code");
		expect(output()?.props()).toMatchObject({ text: expect.stringMatching(/^\/\*\n/) });
	});

	test("completion drains already delivered PTY writes before disposing the replay", async () => {
		const run = new ExecRun({ kind: "bash", source: "cat test.py" });
		const first = run.appendPtyChunk("first\r\n");
		const last = run.appendPtyChunk("last");
		run.setComplete(0, false);
		await Promise.all([first, last]);
		expect(runView(run).output()?.props()).toMatchObject({ text: "first\nlast" });
	});

	test("streaming retains a bounded tail and counts omitted columns across chunks", () => {
		const run = new ExecRun({ kind: "bash", source: "cat test.py" });
		run.appendOutput(`${"old\n".repeat(200_000)}${"x".repeat(4500)}`);
		run.appendOutput("123\nlast");
		expect(run.lines()).toHaveLength(100);
		expect(run.lines().at(-2)).toBe(`${"x".repeat(4000)}… [503 visible columns omitted]`);
		run.setComplete(0, false, { output: "final" });
		run.appendOutput("late");
		expect(run.lines()).toEqual(["final"]);
	});

	test("a clipped stream does not guess lexical context, but complete source can restore it", () => {
		const run = new ExecRun({ kind: "bash", source: "cat test.ts" });
		const source = `/*\n${"const x = 1;\n".repeat(100)}*/`;
		run.appendOutput(source);
		const { output } = runView(run);
		expect(output()?.kind).toBe("ansi");
		run.setComplete(0, false, { output: source });
		expect(output()?.kind).toBe("code");
		expect(output()?.props()).toMatchObject({ text: source });
	});

	test.each([
		["\nb", "code"], // CR and LF arrived separately.
		["progress", "ansi"], // A bare CR rewrote the row.
		["", "ansi"], // Completion never confirmed a newline.
	] as const)("a streamed CR followed by %j chooses %s output", (next, kind) => {
		const run = new ExecRun({ kind: "bash", source: "cat x.py" });
		run.appendOutput("a\r");
		run.appendOutput(next);
		run.setComplete(0, false);
		expect(runView(run).output()?.kind).toBe(kind);
	});

	test("a user-run diff keeps patch colors on exit 1 but not on an error", () => {
		for (const code of [1, 2]) {
			const run = new ExecRun({ kind: "bash", source: "diff -u old new" });
			const output = "--- old\n+++ new\n@@ -0,0 +1 @@\n+yes";
			run.setComplete(code, false, { output });
			const node = runView(run).output();
			if (code === 1) {
				expect(node?.kind).toBe("code");
				expect(node?.props()).toMatchObject({ lang: "diff", text: output });
			} else expect(node?.kind).toBe("ansi");
		}
	});

	test.each([
		[1, false],
		[0, true],
	] as const)("does not color an unsuccessful read (exit %p, cancelled %p)", (exit, cancelled) => {
		const run = new ExecRun({ kind: "bash", source: "cat test.py" });
		run.appendOutput("partial output");
		run.setComplete(exit, cancelled);
		expect(runView(run).output()?.kind).toBe("ansi");
	});

	test("a column-cut row stays plain and keeps what it opened from coloring the rows after it", () => {
		const cut = 's = """a docstring whose closing quotes the cap cu…';
		const run = new ExecRun({ kind: "bash", source: "cat test.py" });
		run.setComplete(0, false, { output: ["x = 1", cut, "z = 3"].join("\n"), columnTruncated: true });
		const output = runView(run).output()?.props() as { term?: BashOutputTerm } | undefined;
		expect(output?.term?.rows).toEqual([
			highlightSpans("x = 1", "python")[0],
			cut,
			highlightSpans("z = 3", "python")[0],
		]);
	});

	for (const screen of ["transcript/bash-exec", "transcript/eval-exec"]) {
		const dir = path.join(CORPUS_DIR, screen);
		const files = fs.existsSync(dir)
			? fs
					.readdirSync(dir)
					.filter(file => file.endsWith(".json"))
					.sort()
			: [];
		describe.skipIf(files.length === 0)(`${screen} corpus`, () => {
			for (const file of files) {
				test(file, async () => {
					const corpusCase = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")) as CorpusCase;
					expect(await caseFailures(corpusCase)).toEqual([]);
				});
			}
		});
	}
}
