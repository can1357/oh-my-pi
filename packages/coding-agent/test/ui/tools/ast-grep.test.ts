import { expect, it } from "bun:test";
import { cellRow } from "@oh-my-pi/pi-tui/testing/cells";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { astGrepPresenter } from "../../../src/ui/tools/ast-grep";
import { ToolBlock } from "../../../src/ui/transcript/tool-block";
import { toolCall } from "../../helpers/tool-text";
import { toolScreenSuite } from "./screens";

/** The corpus records the old renderer's `inline` ("no background box"), which never framed the transcript block. */

toolScreenSuite({ dir: "tools/ast_grep", name: "ast_grep", presenter: { ...astGrepPresenter, inline: true } });

it("keeps AST frame colors across folds and resets them at a source gap", () => {
	const displayContent = [
		"# a.rs",
		" 1│/*",
		"*2│let in_comment = 0;",
		"*8│let after_gap = 1;",
		"",
		"# b.rs",
		"*1│let extra = 2;",
		"*2│let last = 3;",
	].join("\n");
	const call = toolCall({
		name: "ast_grep",
		args: { pat: "let" },
		result: { content: [], details: { displayContent, matchCount: 4, fileCount: 2 } },
	});
	const theme = loadThemeSync("dark");
	const terminal = createTestTerminal(() => ({ main: ToolBlock({ call }) }), { theme });
	try {
		for (const expanded of [false, true]) {
			call.setExpanded(expanded);
			terminal.render();
			const rows = terminal.rows();
			const screen = Bun.stripANSI(rows.join("\n"));
			if (expanded) expect(screen).toContain("let last");
			else {
				expect(screen).toContain("2 more matches");
				expect(screen).not.toContain("let extra");
			}
			for (const [source, color] of [
				["let in_comment", "syntaxComment"],
				["let after_gap", "syntaxKeyword"],
			] as const) {
				const row = rows.find(row => Bun.stripANSI(row).includes(source))!;
				expect(cellRow(row)[Bun.stripANSI(row).indexOf(source)]!.fg).toBe(cellRow(theme.fg(color, "x"))[0]!.fg);
			}
		}
	} finally {
		terminal.dispose();
	}
});
