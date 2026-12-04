/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import "../../../src/ui/styles/messages";

for (const stream of [false, true]) {
	test(`assistant fullscreen copy preserves code indentation and logical breaks (${stream ? "streaming" : "finished"})`, () => {
		const code = "  printf '%s\\n' abcdefghijklmnopqrstuvwxyz\n    echo done";
		const copied: string[] = [];
		const term = createTestTerminal(
			() => ({
				main: (
					<col role="omp.assistant">
						<md text={`- Alpha bravo charlie delta\n\n\`\`\`sh\n${code}\n\`\`\``} stream={stream} />
					</col>
				),
				dock: <rows lines={["draft"]} />,
			}),
			{ columns: 20, rows: 14, screen: () => "fullscreen", copySelection: text => copied.push(text) },
		);
		try {
			const rows = term.rows().map(stripEscapes);
			const end = rows.findIndex(row => row.includes("echo done"));
			term.mouse({ action: "press", row: 0, col: 0, button: "left", mods: [] });
			term.mouse({ action: "drag", row: end, col: 19, button: "left", mods: [] });
			term.mouse({ action: "release", row: end, col: 19, button: "none", mods: [] });
			expect(copied).toHaveLength(1);
			expect(copied[0]!.split("\n\n")[0]).toBe("- Alpha bravo charlie delta");
			expect(copied[0]!.endsWith(`\n${code}`)).toBe(true);
		} finally {
			term.dispose();
		}
	});
}
