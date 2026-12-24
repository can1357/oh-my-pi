import { describe, expect, it } from "bun:test";
import { cellRow } from "@oh-my-pi/pi-tui/testing/cells";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { parseGrepOutput } from "../../../src/ui/tools/grep";
import { ToolBlock } from "../../../src/ui/transcript/tool-block";
import { toolCall, toolText } from "../../helpers/tool-text";

it("highlights headerless Rust matches without carrying a comment across a gap", () => {
	const file = "src/a.rs";
	const displayContent = " 10│/* comment\n*11│let commented = 0;\n*20│let answer = 42;";
	const call = toolCall({
		name: "grep",
		args: { pattern: "let", path: file },
		result: { content: [], details: { files: [file], fileCount: 1, matchCount: 2, displayContent } },
	});
	const theme = loadThemeSync("dark");
	const terminal = createTestTerminal(() => ({ main: ToolBlock({ call }) }), { theme });
	const rows = terminal.rows();
	terminal.dispose();
	for (const [source, token] of [
		["let commented", "syntaxComment"],
		["let answer", "syntaxKeyword"],
	] as const) {
		const row = rows.find(line => Bun.stripANSI(line).includes(source));
		if (!row) throw new Error(`Missing grep match: ${source}`);
		const start = Bun.stripANSI(row).indexOf(source);
		const cells = cellRow(row);
		expect(cells[start]!.fg).toBe(cellRow(theme.fg(token, "x"))[0]!.fg);
		expect(cells[start - 1]!.fg).toBe(cellRow(theme.fg("muted", "x"))[0]!.fg);
	}
});

it("admits a match after long leading context in an oversized expanded file", () => {
	const lines = Array.from({ length: 32 }, (_, i) => ` ${i + 1}│context`);
	const following = Array.from({ length: 24 }, (_, i) => ` ${34 + i}│context`);
	const displayContent = [
		"# file.ts",
		...lines,
		"*33│first hit",
		...following,
		"*58│second hit",
		"# b.ts",
		"*1│third hit",
	].join("\n");
	const text = toolText({
		name: "grep",
		args: { pattern: "hit" },
		expanded: true,
		result: { content: [], details: { displayContent, matchCount: 3, fileCount: 2 } },
	});
	expect(text).toContain("31│context");
	expect(text).not.toContain("30│context");
	expect(text).toContain("first hit");
	expect(text).not.toContain("second hit");
	expect(text).toContain("2 more matches");
});

it("counts omitted context lines but not file headers when the only match is visible", () => {
	const leading = Array.from({ length: 32 }, (_, i) => ` ${i + 1}│context`);
	const displayContent = ["# file.ts", ...leading, "*33│sole hit", "# b.ts", " 1│more context"].join("\n");
	const text = toolText({
		name: "grep",
		args: { pattern: "hit" },
		expanded: true,
		result: { content: [], details: { displayContent, matchCount: 1, fileCount: 2 } },
	});
	expect(text).toContain("sole hit");
	expect(text).toContain("12 more lines");
});

it("keeps a collapsed card short for an old result whose rows it cannot parse", () => {
	// Before `displayContent`, grep stored its counts and `N:text` rows.
	const rows = Array.from({ length: 300 }, (_, i) => `${i + 1}:\tneedle`);
	const text = toolText({
		name: "grep",
		args: { pattern: "needle" },
		result: { content: [{ type: "text", text: rows.join("\n") }], details: { matchCount: 300, fileCount: 1 } },
	});
	expect(text).toContain("300 more matches");
	expect(text.trim().split("\n").length).toBeLessThanOrEqual(7);
});

describe("parseGrepOutput", () => {
	it("resolves file headers at any depth against the directory chain above them", () => {
		const output = [
			"# AGENTS.md",
			"*57│top-level file",
			"",
			"# services/",
			"",
			"## src/icr/",
			"### server.py",
			"*178│nested match",
			"    │...",
			" 180│context",
		].join("\n");
		expect(parseGrepOutput(output).map(group => [group.path, group.lines.map(line => line.line)])).toEqual([
			["AGENTS.md", [57]],
			["services/src/icr/server.py", [178, 180]],
		]);
	});
});
