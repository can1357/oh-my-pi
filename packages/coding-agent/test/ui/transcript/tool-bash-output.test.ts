/** A bash run's presented output as Tern is sent it: what the command printed, its closing newline included. */
import { expect, test } from "bun:test";
import { RunTrace, Shell } from "@oh-my-pi/pi-natives";
import { createRoot, isUiNode } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { cellRow } from "@oh-my-pi/pi-tui/testing/cells";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { TempDir } from "@oh-my-pi/pi-utils";
import { isShellTrace, type TspTextProps } from "@oh-my-pi/pi-wire";
import { findChild } from "../../../src/ui/styles/tools/bash";
import "../../../src/ui/styles/tools/block";
import { bashPresenter } from "../../../src/ui/tools/bash";
import { RunOutput } from "../../../src/ui/tools/run";
import { ToolBlock, ToolCall } from "../../../src/ui/transcript/tool-block";

test("a confirmed leading cd preserves source colors and the shell presentation keeps the original bytes", () => {
	const theme = loadThemeSync("dark");
	const env = staticEnvironment(theme);
	const source = 'const answer = "yes";';
	createRoot(dispose => {
		try {
			const call = new ToolCall({
				id: "call1",
				name: "bash",
				args: { command: 'cd "dir with spaces" && head -n 1 app.ts' },
				presenter: bashPresenter,
			});
			call.setArgsComplete();
			call.setExecutionStarted();
			call.updateResult(
				{ content: [{ type: "text", text: `${source}\n` }], details: { cwd: "/dir with spaces" } },
				false,
			);
			const tree = ToolBlock({ call });
			if (!isUiNode(tree)) throw new Error("ToolBlock must build one node");
			expect(findChild(tree, "input")?.props()).toMatchObject({ presentation: { output: `${source}\n` } });

			const row = paintNode(env, tree, 80).rows.find(line => Bun.stripANSI(line).includes(source));
			if (!row) throw new Error("missing source output");
			const cells = cellRow(row);
			const start = Bun.stripANSI(row).indexOf(source);
			expect(cells[start]?.fg).toBe(cellRow(theme.fg("syntaxKeyword", "const"))[0]?.fg);
			expect(cells[start + source.indexOf("yes")]?.fg).toBe(cellRow(theme.fg("syntaxString", "yes"))[0]?.fg);
		} finally {
			dispose();
		}
	});
});

test("unclassified Bash output colors a leading JSON value only, live and settled", () => {
	const json = JSON.stringify({ key: ['escaped "}]', true, null, -1.2e-12] });
	const lines = [`  ${json} suffix`, "[1, 2]", `[info] ${json}`, `log: ${json}`, "[1,]", "null"];
	createRoot(dispose => {
		try {
			const call = new ToolCall({
				id: "json",
				name: "bash",
				args: { command: "my-report" },
				presenter: bashPresenter,
			});
			call.setExecutionStarted();
			const tree = ToolBlock({ call });
			if (!isUiNode(tree)) throw new Error("expected a bash card");
			for (const partial of [true, false]) {
				call.updateResult({ content: [{ type: "text", text: lines.join("\n") }] }, partial);
				const props = findChild(tree, "output")?.props() as TspTextProps | undefined;
				const spans = props?.spans;
				if (!spans) throw new Error("missing styled Bash output");
				expect(spans.map(s => s.t).join("")).toBe(lines.join("\n"));
				expect(spans.filter(s => s.s === "syntaxNumber").map(s => s.t)).toEqual(["-1.2e-12", "1", "2"]);
				expect(spans.filter(s => s.s === "syntaxKeyword").map(s => s.t)).toEqual(["true", "null"]);
				expect(spans.filter(s => !s.s).map(s => s.t)).toEqual(
					expect.arrayContaining([" suffix", ...lines.slice(2)]),
				);
			}
			call.updateResult({ content: [{ type: "text", text: `${json}\x1b[0m` }] }, false);
			expect(findChild(tree, "output")?.kind).toBe("ansi");
		} finally {
			dispose();
		}
	});
});

test("a numbered search piped to head colors only source, and only after its leading cd is confirmed", () => {
	const theme = loadThemeSync("dark");
	const env = staticEnvironment(theme);
	const prefix = "src/a.ts:42:";
	const text = `${prefix}const answer = 42;`;
	createRoot(dispose => {
		try {
			const call = new ToolCall({
				id: "search",
				name: "bash",
				args: { command: "cd subdir; rg -n 'answer' src | head -5" },
				presenter: bashPresenter,
			});
			call.setArgsComplete();
			call.setExecutionStarted();
			const content = [{ type: "text" as const, text: `${text}\n` }];
			call.updateResult({ content }, true);
			const tree = ToolBlock({ call });
			if (!isUiNode(tree)) throw new Error("expected a bash card");
			const colors = () => {
				const row = paintNode(env, tree, 96).rows.find(line => Bun.stripANSI(line).includes(text));
				if (row === undefined) throw new Error("missing numbered search output");
				const start = Bun.stripANSI(row).indexOf(text);
				return cellRow(row)
					.slice(start, start + text.length)
					.map(cell => cell.fg);
			};
			// Without the executor stamp the successful search could have followed a failed cd.
			expect(new Set(colors()).size).toBe(1);
			call.updateResult({ content, details: { cwd: "/subdir", cdSeparator: ";" } }, false);
			const colored = colors();
			expect(new Set(colored.slice(0, prefix.length)).size).toBe(1);
			expect(colored[0]).not.toBe(colored[prefix.length]);
			expect(colored[prefix.length]).toBe(cellRow(theme.fg("syntaxKeyword", "const"))[0]?.fg);
		} finally {
			dispose();
		}
	});
});

test("a traced batch colors each reader’s own source and a match's context, never separators or mixed lines", async () => {
	await using dir = await TempDir.create("@omp-bash-color-");
	const ts = 'const word = "café";';
	const py = "def answer():";
	await Bun.write(dir.join("alpha.ts"), `${ts}\r\n`);
	await Bun.write(dir.join("beta.py"), `${py}\n    pass\n`);
	const command = [
		'for file in alpha.ts beta.py; do cat "$file" 2>/dev/null; done',
		"printf 'mixed: '",
		"cat *.ts",
		"grep -n -A1 '^def' beta.py | head -2",
		"sed -n '1p' beta.py | grep -nv SKIP | cut -c1-12 | tail -1 | cat",
		"grep -n const alpha.ts | cut -c1-1",
		"rg --files -g '*.ts' | head -1",
		"grep -l '^def' alpha.ts beta.py | head -1",
		"grep -Hc '^def' beta.py",
	].join("; ");
	const trace = new RunTrace(command);
	let raw = "";
	const result = await new Shell().run({ command, cwd: dir.path(), trace }, (_err, chunk) => {
		raw += chunk;
	});
	expect(result.exitCode).toBe(0);
	const snapshot: unknown = JSON.parse(trace.snapshot());
	if (!isShellTrace(snapshot)) throw new Error("invalid native trace");
	const displayed = raw.replaceAll("\r\n", "\n");
	const theme = loadThemeSync("dark");
	const env = staticEnvironment(theme);
	createRoot(dispose => {
		try {
			const call = new ToolCall({ id: "mixed", name: "bash", args: { command }, presenter: bashPresenter });
			call.setExecutionStarted();
			call.setExpanded(true);
			const content = [{ type: "text" as const, text: displayed }];
			call.updateResult({ content, details: { trace: snapshot } }, true);
			const tree = ToolBlock({ call });
			if (!isUiNode(tree)) throw new Error("expected a bash card");
			// A final frame without a snapshot must retain the aligned trace from the streaming frame.
			call.updateResult({ content }, false);
			expect(findChild(tree, "output")?.props()).toMatchObject({ text: displayed.trimEnd() });
			const rows = paintNode(env, tree, 120).rows;
			const colors = (text: string) => {
				const row = rows.find(line => Bun.stripANSI(line).includes(`│ ${text} `));
				if (row === undefined) throw new Error(`missing output row: ${text}`);
				const start = Bun.stripANSI(row).indexOf(text);
				return cellRow(row)
					.slice(start, start + text.length)
					.map(cell => cell.fg);
			};
			const keyword = cellRow(theme.fg("syntaxKeyword", "def"))[0]!.fg;
			expect(colors(ts)[0]).toBe(keyword);
			expect(colors(py)[0]).toBe(keyword);
			expect(new Set(colors(`mixed: ${ts}`)).size).toBe(1);
			expect(colors(`1:${py}`)[2]).toBe(keyword);
			// Line 2 follows match 1 of the same file: its source continues the match's block.
			const context = colors("2-    pass");
			expect(context[0]).not.toBe(keyword);
			expect(context[6]).toBe(keyword);
			const clipped = colors("1:def answer");
			expect(clipped[0]).not.toBe(keyword);
			expect(clipped[2]).toBe(keyword);
			expect(colors("1")[0]).toBe(clipped[0]);
			// Listed files read like the transcript's file rows: the name in the file color.
			const fileColor = cellRow(theme.fg("customMessageLabel", "a"))[0]!.fg;
			expect(colors("alpha.ts")[0]).toBe(fileColor);
			expect(colors("beta.py")[0]).toBe(fileColor);
			expect(colors("beta.py:1")[8]).toBe(cellRow(theme.fg("accent", "1"))[0]!.fg);

			// Even a single changed character invalidates attribution of this displayed buffer.
			call.updateResult({ content: [{ type: "text", text: displayed.replace("café", "cafe") }] }, false);
			expect(findChild(tree, "output")?.kind).toBe("ansi");
		} finally {
			dispose();
		}
	});
});

test("one column-cut row stays plain without costing the rest of a traced batch its colors", async () => {
	await using dir = await TempDir.create("@omp-bash-cut-");
	const long = `const note = "${"x".repeat(600)}";`;
	await Bun.write(dir.join("long.ts"), `${long}\n`);
	await Bun.write(dir.join("short.ts"), "const answer = 42;\n");
	const command = "cat long.ts; grep -n answer short.ts";
	const trace = new RunTrace(command);
	let raw = "";
	await new Shell().run({ command, cwd: dir.path(), trace }, (_err, chunk) => {
		raw += chunk;
	});
	const snapshot: unknown = JSON.parse(trace.snapshot());
	if (!isShellTrace(snapshot)) throw new Error("invalid native trace");
	// The tool's column cap keeps a cut row's head and ends it with an ellipsis.
	const cut = `${long.slice(0, 40)}…`;
	const text = raw.replaceAll("\r\n", "\n").replace(long, cut);
	createRoot(dispose => {
		try {
			const call = new ToolCall({ id: "cut", name: "bash", args: { command }, presenter: bashPresenter });
			call.setExpanded(true);
			const meta = { limits: { columnTruncated: { maxColumn: 44, unit: "bytes" } } };
			call.updateResult({ content: [{ type: "text", text }], details: { trace: snapshot, meta } }, false);
			const tree = ToolBlock({ call });
			if (!isUiNode(tree)) throw new Error("expected a bash card");
			const spans = (findChild(tree, "output")?.props() as TspTextProps | undefined)?.spans;
			expect(spans).toContainEqual({ t: cut });
			expect(spans).toContainEqual({ t: "42", s: "syntaxNumber" });
		} finally {
			dispose();
		}
	});
});

test("a traced diff styles differences on exit 1 without styling failed siblings or changing the exit code", async () => {
	await using dir = await TempDir.create("@omp-diff-color-");
	await Bun.write(dir.join("old"), "before\n");
	await Bun.write(dir.join("new"), "after\n");
	const command = 'cat missing.ts; old=old; diff -u "$old" new';
	const trace = new RunTrace(command);
	let text = "";
	const result = await new Shell().run({ command, cwd: dir.path(), trace }, (_err, chunk) => {
		text += chunk;
	});
	expect(result.exitCode).toBe(1);
	const snapshot: unknown = JSON.parse(trace.snapshot());
	if (!isShellTrace(snapshot)) throw new Error("invalid native trace");
	createRoot(dispose => {
		try {
			const call = new ToolCall({ id: "diff", name: "bash", args: { command }, presenter: bashPresenter });
			call.setExpanded(true);
			call.updateResult(
				{ content: [{ type: "text", text }], isError: true, details: { trace: snapshot, exitCode: 1 } },
				false,
			);
			const tree = ToolBlock({ call });
			if (!isUiNode(tree)) throw new Error("expected a bash card");
			const spans = (findChild(tree, "output")?.props() as TspTextProps | undefined)?.spans;
			expect(spans?.filter(span => span.s)).toEqual([
				{ t: "-", s: "toolDiffRemoved" },
				{ t: "before", s: "toolDiffRemoved inverse" },
				{ t: "+", s: "toolDiffAdded" },
				{ t: "after", s: "toolDiffAdded inverse" },
			]);
			expect(tree.props()).toMatchObject({ exit: 1 });
		} finally {
			dispose();
		}
	});
});

test("folding highlighted Bash output counts wrapped hidden lines and blank rows", () => {
	createRoot(dispose => {
		try {
			const call = new ToolCall({
				id: "wrapped",
				name: "bash",
				args: { command: "cat file.ts" },
				presenter: bashPresenter,
			});
			const tail = Array.from({ length: 10 }, (_, i) => `const row${i} = ${i};`);
			const text = ["界".repeat(53), "", ...tail].join("\r\n");
			call.updateResult({ content: [{ type: "text", text }] }, false);
			const tree = ToolBlock({ call });
			if (!isUiNode(tree)) throw new Error("expected a bash card");
			const rows = paintNode(staticEnvironment(loadThemeSync("dark")), tree, 80).rows.map(row => Bun.stripANSI(row));
			expect(rows.some(row => row.includes("3 earlier lines, showing 10 of 13"))).toBe(true);
			expect(rows.some(row => row.includes(tail[0]!))).toBe(true);
			expect(rows.some(row => row.includes("界"))).toBe(false);
		} finally {
			dispose();
		}
	});
});

test("opening a single Bash card restores the hidden native spans and closing it folds them again", () => {
	createRoot(dispose => {
		try {
			const call = new ToolCall({ id: "fold", name: "bash", args: { command: "ls -1" } });
			const names = Array.from({ length: 12 }, (_, i) => `file-${i}.ts`);
			call.updateResult({ content: [{ type: "text", text: names.join("\n") }] }, false);
			const tree = ToolBlock({ call });
			if (!isUiNode(tree)) throw new Error("expected a bash card");
			const visiblePaths = () => {
				const props = findChild(tree, "output")?.props() as TspTextProps;
				return props.spans?.filter(s => s.s === "customMessageLabel").map(s => s.t);
			};
			expect(visiblePaths()).toEqual(names.slice(-10));
			call.toggle(false);
			expect(visiblePaths()).toEqual(names);
			call.toggle(true);
			expect(visiblePaths()).toEqual(names.slice(-10));
		} finally {
			dispose();
		}
	});
});

test("a mounted command's output node cannot replace the enclosing shell's stdout", () => {
	createRoot(dispose => {
		try {
			const call = new ToolCall({
				id: "nested",
				name: "bash",
				args: { command: "inspect; cat footer.txt" },
				resolveToolCommand: () => ({
					presenter: {
						result: () => ({
							body: RunOutput({ output: "nested-row", role: "inspect.output", previewLines: 2 }),
						}),
					},
				}),
			});
			call.setExpanded(true);
			call.updateResult(
				{
					content: [{ type: "text", text: "shell-row" }],
					details: { toolCommands: [{ tool: "inspect", mode: "execute", args: {}, exitCode: 0 }] },
				},
				false,
			);
			const tree = ToolBlock({ call });
			if (!isUiNode(tree)) throw new Error("expected a bash card");
			const rows = paintNode(staticEnvironment(loadThemeSync("dark")), tree, 100).rows.map(row =>
				Bun.stripANSI(row),
			);
			expect(rows.some(row => row.includes("shell-row"))).toBe(true);
		} finally {
			dispose();
		}
	});
});

test.each(["\r", "\v", "\f"])("a trailing control cannot become source when the transcript trims it", control => {
	createRoot(dispose => {
		try {
			const call = new ToolCall({
				id: "raw",
				name: "bash",
				args: { command: "cat a.ts" },
				presenter: bashPresenter,
			});
			call.updateResult({ content: [{ type: "text", text: `const a = 1;${control}` }] }, false);
			const tree = ToolBlock({ call });
			if (!isUiNode(tree)) throw new Error("expected a bash card");
			expect(findChild(tree, "output")?.kind).toBe("ansi");
		} finally {
			dispose();
		}
	});
});
