import { describe, expect, it } from "bun:test";
import { cellRow } from "@oh-my-pi/pi-tui/testing/cells";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { grepPresenter, parseGrepOutput } from "../../../src/ui/tools/grep";
import { ToolBlock } from "../../../src/ui/transcript/tool-block";
import { toolCall, toolText } from "../../helpers/tool-text";
import { toolScreenSuite } from "./presenter-corpus";

toolScreenSuite("grep", "grep", grepPresenter);

it("colors headerless Rust matches using only their own contiguous context across folds and edits", () => {
	const file = "src/a.rs";
	const result = (context: string) => ({
		content: [],
		details: {
			files: [file],
			fileCount: 1,
			matchCount: 2,
			displayContent: ` 10│${context}\n*11│let commented = 0;\n*20│let answer = 42;`,
		},
	});
	const call = toolCall({ name: "grep", args: { pattern: "let", path: file }, result: result("/* comment") });
	const theme = loadThemeSync("dark");
	const terminal = createTestTerminal(() => ({ main: ToolBlock({ call }) }), { theme });
	const check = (source: string, token: string) => {
		const row = terminal.rows().find(line => Bun.stripANSI(line).includes(source));
		if (!row) throw new Error(`Missing grep match: ${source}`);
		const start = Bun.stripANSI(row).indexOf(source);
		const cells = cellRow(row);
		expect(cells[start]!.fg).toBe(cellRow(theme.fg(token, "x"))[0]!.fg);
		expect(cells[start - 1]!.fg).toBe(cellRow(theme.fg("muted", "x"))[0]!.fg);
	};
	try {
		for (const expanded of [false, true]) {
			call.setExpanded(expanded);
			terminal.render();
			check("let commented", "syntaxComment");
			check("let answer", "syntaxKeyword");
		}
		call.updateResult(result("// comment"), false);
		terminal.render();
		check("let commented", "syntaxKeyword");
		check("let answer", "syntaxKeyword");
	} finally {
		terminal.dispose();
	}
});

it("admits a match after long leading context in an oversized expanded file", () => {
	const lines = Array.from({ length: 32 }, (_, i) => ` ${i + 1}│context`);
	const following = Array.from({ length: 24 }, (_, i) => ` ${34 + i}│context`);
	const displayContent = ["# file.ts", ...lines, "*33│first hit", ...following, "*58│second hit"].join("\n");
	const text = toolText({
		name: "grep",
		args: { pattern: "hit" },
		expanded: true,
		result: { content: [], details: { displayContent, matchCount: 2, fileCount: 1 } },
	});
	expect(text).toContain("first hit");
	expect(text).not.toContain("second hit");
	expect(text).toContain("1 more match");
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
