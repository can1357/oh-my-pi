import { describe, expect, it } from "bun:test";
import { createRoot } from "@oh-my-pi/pi-tui";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { cellRow } from "@oh-my-pi/pi-tui/testing/cells";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import "../../../src/ui/styles/tools/grep";
import { grepPresenter, parseGrepOutput } from "../../../src/ui/tools/grep";
import { toolNode, toolScreenSuite } from "./presenter-corpus";

toolScreenSuite("grep", "grep", grepPresenter);

it("colors Rust source after the gutter when a single-file result has no header", () => {
	const env = corpusEnvironment("dark");
	const file = "tests/oracle_vectors.rs";
	const source = 'let answer = "ok";';
	const gutter = "*249│";
	const displayContent = gutter + source;
	const details = { files: [file], fileCount: 1, matchCount: 1, scopePath: file, displayContent };
	const state = { expanded: false, isPartial: false, argsComplete: true, executionStarted: true };
	const rows = createRoot(dispose => {
		try {
			const result = grepPresenter.result?.({ content: [], details }, state, { pattern: "answer", path: file });
			return paintNode(env, toolNode("grep", result, [], "done", state), 100).rows;
		} finally {
			dispose();
		}
	});
	const row = rows.find(line => Bun.stripANSI(line).includes(displayContent));
	if (!row) throw new Error(`Missing grep match: ${displayContent}`);
	const cells = cellRow(row);
	const start = Bun.stripANSI(row).indexOf(source);
	const theme = env.theme();
	const keyword = cellRow(theme.fg("syntaxKeyword", "x"))[0]!.fg;
	expect(cells[start - 1]!.fg).not.toBe(keyword);
	expect(cells[start]!.fg).toBe(keyword);
	expect(cells[start + source.indexOf("ok")]!.fg).toBe(cellRow(theme.fg("syntaxString", "x"))[0]!.fg);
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
