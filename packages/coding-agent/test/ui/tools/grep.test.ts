import { describe, expect, it } from "bun:test";
import { cellRow } from "@oh-my-pi/pi-tui/testing/cells";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { grepPresenter, parseGrepOutput } from "../../../src/ui/tools/grep";
import { ToolBlock } from "../../../src/ui/transcript/tool-block";
import { toolCall } from "../../helpers/tool-text";
import { toolScreenSuite } from "./presenter-corpus";

toolScreenSuite("grep", "grep", grepPresenter);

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
