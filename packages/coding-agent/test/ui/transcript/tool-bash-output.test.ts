/** A bash run's presented output as Tern is sent it: what the command printed, its closing newline included. */
import { expect, test } from "bun:test";
import { RunTrace, Shell } from "@oh-my-pi/pi-natives";
import { createRoot, isUiNode, type UiNode } from "@oh-my-pi/pi-tui";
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

const theme = loadThemeSync("dark");
const env = staticEnvironment(theme);

function withBashCard(command: string, check: (call: ToolCall, tree: UiNode) => void) {
	createRoot(dispose => {
		try {
			const call = new ToolCall({ id: "bash", name: "bash", args: { command }, presenter: bashPresenter });
			call.setArgsComplete();
			call.setExecutionStarted();
			const tree = ToolBlock({ call });
			if (!isUiNode(tree)) throw new Error("expected a bash card");
			check(call, tree);
		} finally {
			dispose();
		}
	});
}

async function run(command: string, dir: TempDir) {
	const trace = new RunTrace(command);
	let text = "";
	const result = await new Shell().run({ command, cwd: dir.path(), trace }, (_err, chunk) => {
		text += chunk;
	});
	const snapshot: unknown = JSON.parse(trace.snapshot());
	if (!isShellTrace(snapshot)) throw new Error("invalid native trace");
	return { text, snapshot, exitCode: result.exitCode };
}

function colors(rows: readonly string[], text: string): string[] {
	const row = rows.find(line => Bun.stripANSI(line).includes(`│ ${text} `));
	if (row === undefined) throw new Error(`missing output row: ${text}`);
	const start = Bun.stripANSI(row).indexOf(text);
	return cellRow(row)
		.slice(start, start + text.length)
		.map(cell => cell.fg);
}

function tokenColor(token: string): string {
	return cellRow(theme.fg(token, "x"))[0]!.fg;
}

test("a confirmed leading cd preserves source colors and the shell presentation keeps the original bytes", () => {
	const source = 'const answer = "yes";';
	withBashCard('cd "dir with spaces" && head -n 1 app.ts', (call, tree) => {
		const text = `${source}\n`;
		call.updateResult({ content: [{ type: "text", text }], details: { cwd: "/dir with spaces" } }, false);
		expect(findChild(tree, "input")?.props()).toMatchObject({ presentation: { output: text } });
		const row = colors(paintNode(env, tree, 80).rows, source);
		expect(row[0]).toBe(tokenColor("syntaxKeyword"));
		expect(row[source.indexOf("yes")]).toBe(tokenColor("syntaxString"));
	});
});

test("unclassified live output colors leading JSON but yields to the program's own terminal colors", () => {
	withBashCard("my-report", (call, tree) => {
		const text = '  {"key":1} suffix\nlog: [2]';
		call.updateResult({ content: [{ type: "text", text }] }, true);
		const props = findChild(tree, "output")?.props() as TspTextProps;
		expect(props.spans?.filter(s => s.s === "syntaxNumber").map(s => s.t)).toEqual(["1"]);
		call.updateResult({ content: [{ type: "text", text: `${text}\x1b[0m` }] }, false);
		expect(findChild(tree, "output")?.kind).toBe("ansi");
	});
});

test("a numbered search after a semicolon cd needs confirmation before its source can be colored", () => {
	const prefix = "src/a.ts:42:";
	const text = `${prefix}const answer = 42;`;
	const content = [{ type: "text" as const, text }];
	withBashCard("cd subdir; rg -n 'answer' src | head -5", (call, tree) => {
		call.updateResult({ content }, false);
		expect(new Set(colors(paintNode(env, tree, 96).rows, text)).size).toBe(1);
		call.updateResult({ content, details: { cwd: "/subdir", cdSeparator: ";" } }, false);
		const row = colors(paintNode(env, tree, 96).rows, text);
		expect(row[0]).not.toBe(row[prefix.length]);
		expect(row[prefix.length]).toBe(tokenColor("syntaxKeyword"));
	});
});

test("a native batch colors each reader’s source, not mixed rows or output from a redirected compound", async () => {
	await using dir = await TempDir.create("@omp-bash-color-");
	const ts = 'const word = "café";';
	const py = "def answer():";
	const redirected = "const redirected = 1;";
	await Bun.write(dir.join("alpha.ts"), `${ts}\r\n`);
	await Bun.write(dir.join("beta.py"), `${py}\n    pass\n`);
	await Bun.write(dir.join("redirected.ts"), `${redirected}\n`);
	const command = [
		'for file in alpha.ts beta.py; do cat "$file" 2>/dev/null; done',
		"printf 'mixed: '",
		"cat alpha.t?",
		'for file in redirected.ts; do cat "$file"; done 2>&1',
		"grep -n -A1 '^def' beta.py | head -2",
		"sed -n '1p' beta.py | grep -nv SKIP | cut -c1-12 | tail -1 | cat",
		"grep -l '^def' alpha.ts beta.py | head -1",
		"grep -Hc '^def' beta.py",
	].join("; ");
	const { text, snapshot } = await run(command, dir);
	const displayed = text.replaceAll("\r\n", "\n");
	withBashCard(command, (call, tree) => {
		call.setExpanded(true);
		const content = [{ type: "text" as const, text: displayed }];
		call.updateResult({ content, details: { trace: snapshot } }, true);
		call.updateResult({ content }, false); // The final frame can omit the streaming frame's trace.
		const rows = paintNode(env, tree, 120).rows;
		const keyword = tokenColor("syntaxKeyword");
		expect(colors(rows, ts)[0]).toBe(keyword);
		expect(colors(rows, py)[0]).toBe(keyword);
		expect(new Set(colors(rows, `mixed: ${ts}`)).size).toBe(1);
		expect(new Set(colors(rows, redirected)).size).toBe(1);
		expect(colors(rows, `1:${py}`)[2]).toBe(keyword);
		expect(colors(rows, "2-    pass")[6]).toBe(keyword);
		expect(colors(rows, "1:def answer")[2]).toBe(keyword);
		expect(colors(rows, "beta.py")[0]).toBe(tokenColor("customMessageLabel"));
		expect(colors(rows, "beta.py:1")[8]).toBe(tokenColor("accent"));

		call.updateResult({ content: [{ type: "text", text: displayed.replace("café", "cafe") }] }, false);
		expect(findChild(tree, "output")?.kind).toBe("ansi");
	});
});

test("a marked column cut before CRLF stays plain and does not carry its open comment into later code", async () => {
	await using dir = await TempDir.create("@omp-bash-cut-");
	const long = `const note = 1; /* ${"x".repeat(600)} */`;
	const last = "const resumed = 42;";
	await Bun.write(dir.join("long.ts"), `${long}\r\n${last}\r\n`);
	const command = "echo notice; cat long.ts";
	const { text, snapshot } = await run(command, dir);
	const cut = `${long.slice(0, 40)}…`;
	const content = [{ type: "text" as const, text: text.replace(/\r?\n/g, "\r\n").replace(long, cut) }];
	withBashCard(command, (call, tree) => {
		call.updateResult({ content, details: { trace: snapshot } }, false);
		expect(new Set(colors(paintNode(env, tree, 120).rows, last)).size).toBe(1);
		const meta = { limits: { columnTruncated: { maxColumn: 44, unit: "bytes" } } };
		call.updateResult({ content, details: { trace: snapshot, meta } }, false);
		const rows = paintNode(env, tree, 120).rows;
		expect(new Set(colors(rows, cut)).size).toBe(1);
		expect(colors(rows, last)[0]).toBe(tokenColor("syntaxKeyword"));
	});
});

test("pipefail keeps diff's exit-1 colors through a filter without styling a failed sibling's stdout", async () => {
	await using dir = await TempDir.create("@omp-diff-color-");
	const sibling = "const sibling = 1;";
	await Bun.write(dir.join("sibling.ts"), `${sibling}\n`);
	await Bun.write(dir.join("old"), "before\n");
	await Bun.write(dir.join("new"), "after\n");
	const command = 'set -o pipefail; cat sibling.ts missing.ts; old=old; diff -u "$old" new | cat';
	const { text, snapshot, exitCode } = await run(command, dir);
	expect(exitCode).toBe(1);
	withBashCard(command, (call, tree) => {
		call.setExpanded(true);
		call.updateResult(
			{ content: [{ type: "text", text }], isError: true, details: { trace: snapshot, exitCode } },
			false,
		);
		const rows = paintNode(env, tree, 120).rows;
		expect(new Set(colors(rows, sibling)).size).toBe(1);
		expect(colors(rows, "-before")[0]).toBe(tokenColor("toolDiffRemoved"));
		expect(colors(rows, "+after")[0]).toBe(tokenColor("toolDiffAdded"));
		expect(tree.props()).toMatchObject({ exit: 1 });
	});
});

test("opening a folded Bash card restores wrapped filenames and closing it hides those rows again", () => {
	const hidden = `${"界".repeat(53)}.ts`;
	const tail = Array.from({ length: 10 }, (_, i) => `file-${i}.ts`);
	const text = [hidden, "", ...tail].join("\r\n");
	withBashCard("ls -1", (call, tree) => {
		call.updateResult({ content: [{ type: "text", text }] }, false);
		const rows = paintNode(env, tree, 80).rows.map(row => Bun.stripANSI(row));
		expect(rows.some(row => row.includes("3 earlier lines, showing 10 of 13"))).toBe(true);
		const hiddenName = () => {
			const props = findChild(tree, "output")?.props() as TspTextProps;
			return props.spans?.find(span => span.t === hidden);
		};
		expect(hiddenName()).toBeUndefined();
		call.toggle(false);
		expect(hiddenName()?.s).toBe("customMessageLabel");
		call.toggle(true);
		expect(hiddenName()).toBeUndefined();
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

test("a trailing carriage return cannot become source when the transcript trims it", () => {
	withBashCard("cat a.ts", (call, tree) => {
		call.updateResult({ content: [{ type: "text", text: "const a = 1;\r" }] }, false);
		expect(findChild(tree, "output")?.kind).toBe("ansi");
	});
});
