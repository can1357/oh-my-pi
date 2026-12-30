import { expect, test } from "bun:test";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { cellRow } from "@oh-my-pi/pi-tui/testing/cells";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import "../../../src/ui/styles/tools/write";
import { fileChangeCalls } from "../../../src/session/transcript/file-change-calls";
import { BashRunAccess } from "../../../src/tools/bash-access";
import { writePresenter } from "../../../src/ui/tools/write";
import { fileChangeToolCall, ToolBlock, ToolCall } from "../../../src/ui/transcript/tool-block";
import { toolCall } from "../../helpers/tool-text";
import { plainToolRows } from "./screens";

test.each([
	{ name: "write", path: "shader.comp" },
	{ name: "read", path: "shader.GLSL" },
])("$name colors GLSL source in $path", ({ name, path }) => {
	const source = "void main() { float glow = 1.0; }";
	const call = toolCall({
		name,
		args: { path, ...(name === "write" ? { content: source } : {}) },
		result: { content: name === "read" ? [{ type: "text", text: source }] : [] },
	});
	const theme = loadThemeSync("dark");
	const terminal = createTestTerminal(() => ({ main: ToolBlock({ call }) }), { theme });
	try {
		const row = terminal.rows().find(line => Bun.stripANSI(line).includes(source));
		if (!row) throw new Error(`Missing shader source: ${path}`);
		const offset = Bun.stripANSI(row).indexOf(source);
		expect(cellRow(row)[offset]?.fg).toBe(cellRow(theme.fg("syntaxKeyword", "void"))[0]?.fg);
	} finally {
		terminal.dispose();
	}
});

test("IRC writes paint the preset's direction arrow, receipt badge and error separator", () => {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "nerd" }));
	const call = new ToolCall({
		id: "irc-1",
		name: "write",
		presenter: writePresenter,
		args: { path: "agent://Reviewer", content: "Take a look" },
	});
	call.setExecutionStarted();
	call.updateResult(
		{
			content: [],
			details: {
				message: { to: "Reviewer", receipts: [{ to: "Reviewer", outcome: "failed", error: "not running" }] },
			},
		},
		false,
	);
	const rows = plainToolRows(call, env);
	expect(rows).toContain(" IRC  Reviewer failed");
	expect(rows).toContain("  └─ Reviewer ⟨failed⟩ – not running");
});

test("default-preset broadcasts run the quote rail into the receipt branches", () => {
	const env = staticEnvironment(loadThemeSync("dark"));
	const call = new ToolCall({
		id: "irc-all",
		name: "write",
		presenter: writePresenter,
		args: { path: "agent://all", content: "Toolchain bug\nKeep proofs admitted" },
	});
	call.setExecutionStarted();
	const receipts = Array.from({ length: 9 }, (_, index) => ({ to: `Fixer${index}`, outcome: "injected" }));
	call.updateResult({ content: [], details: { message: { to: "all", receipts } } }, false);
	const rows = plainToolRows(call, env);
	const row = (text: string): string => rows.find(line => line.includes(text)) ?? "";

	const spine = row("Fixer0").indexOf("├─");
	expect(spine).not.toBe(-1);
	expect(row("Toolchain bug")[spine]).toBe("│");
	expect(row("Keep proofs admitted")[spine]).toBe("│");
	expect(row("1 more recipients").indexOf("└─")).toBe(spine);
});

test("default-preset messages without receipt branches keep the quote border", () => {
	const env = staticEnvironment(loadThemeSync("dark"));
	const call = new ToolCall({
		id: "irc-one",
		name: "write",
		presenter: writePresenter,
		args: { path: "agent://Reviewer", content: "Take a look" },
	});
	call.setExecutionStarted();
	call.updateResult(
		{ content: [], details: { message: { to: "Reviewer", receipts: [{ to: "Reviewer", outcome: "injected" }] } } },
		false,
	);
	expect(plainToolRows(call, env)).toContain("  ▏ Take a look");
});

function writeBody(call: ToolCall, width = 120): string[] {
	const env = staticEnvironment(loadThemeSync("dark"));
	return plainToolRows(call, env, width)
		.filter(row => row.startsWith("│"))
		.map(row => row.slice(1, -1).trim());
}

test("a JSON file created by bash folds after six wrapped rows and expands in full", async () => {
	const content = JSON.stringify({ data: "x".repeat(65_000), tail: "done" });
	const access = new BashRunAccess();
	access.change({ path: "dump.json", after: Buffer.from(content) });
	const [change] = fileChangeCalls("dump", "bash", await access.details());
	expect(change?.name).toBe("write");
	const call = fileChangeToolCall(change!);

	const rows = writeBody(call);
	expect(rows).toHaveLength(7);
	expect(rows[0]).toContain('{"data":');
	expect(rows.at(-1)).toMatch(/….*Expand/);
	expect(rows.join("")).not.toContain("done");

	call.setExpanded(true);
	expect(writeBody(call).join("")).toBe(`1 ${content}`);
});

test("an over-cap bash JSON capture folds to six wrapped rows across widths and expands to the truncated tail", async () => {
	const content = JSON.stringify({ data: "x".repeat(150_000), tail: "done" });
	const access = new BashRunAccess();
	access.change({ path: "huge.json", after: Buffer.from(content) });
	const [change] = fileChangeCalls("huge", "bash", await access.details());
	expect(change?.name).toBe("write");
	const call = fileChangeToolCall(change!);

	for (const width of [80, 120, 200]) {
		const rows = writeBody(call, width);
		expect(rows).toHaveLength(7);
		expect(rows[0]).toContain('{"data":');
		expect(rows.at(-1)).toMatch(/… 1 more line .*Expand/);
	}

	call.setExpanded(true);
	const expanded = writeBody(call, 120);
	expect(expanded.length).toBeGreaterThan(500);
	expect(expanded.at(-1)).toContain("… (truncated)");
});

test("a streaming write keeps the last twelve wrapped rows in order", () => {
	const segments = Array.from("abcdefghijklmn", letter => letter.repeat(32));
	const call = new ToolCall({
		id: "stream",
		name: "write",
		presenter: writePresenter,
		args: { path: "out.txt", content: segments.join("") },
	});

	const rows = writeBody(call, 40);
	expect(rows).toHaveLength(13);
	expect(rows[0]).toContain("…");
	expect(rows.slice(1)).toEqual(segments.slice(-12));

	call.setExpanded(true);
	expect(writeBody(call, 40)).toHaveLength(segments.length);
});

test("a six-row write has no fold marker and counts only fully hidden lines when it grows", () => {
	const content = ["x".repeat(48), "two", "three", "four", "five"].join("\n");
	const preview = (text: string) =>
		writeBody(toolCall({ name: "write", args: { path: "out.txt", content: text }, result: { content: [] } }), 40);
	const rows = preview(content);
	expect(rows).toHaveLength(6);
	expect(rows.at(-1)).toContain("five");
	expect(rows.join("")).not.toContain("…");
	expect(preview(`${content}\nsix\nseven`).at(-1)).toMatch(/… 2 more lines .*Expand/);
});
