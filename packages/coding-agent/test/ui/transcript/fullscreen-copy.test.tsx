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

test("user bubble selection leaves its fill out and rejoins the prompt across visual wraps", () => {
	const prompt = "Alpha bravo charlie delta echo";
	const copied: string[] = [];
	const term = createTestTerminal(
		() => ({
			main: (
				<card role="omp.user">
					<md text={prompt} />
				</card>
			),
			dock: <rows lines={["draft"]} />,
		}),
		{ columns: 20, rows: 8, screen: () => "fullscreen", copySelection: text => copied.push(text) },
	);
	try {
		term.mouse({ action: "press", row: 0, col: 0, button: "left", mods: [] });
		term.mouse({ action: "drag", row: 3, col: 19, button: "left", mods: [] });
		expect(term.rows()[1]).toContain("\x1b[7mAlpha bravo\x1b[27m");
		term.mouse({ action: "release", row: 3, col: 19, button: "none", mods: [] });
		expect(copied).toEqual([prompt]);
		term.mouse({ action: "press", row: 1, col: 1, button: "left", mods: [] });
		term.mouse({ action: "drag", row: 2, col: 0, button: "left", mods: [] });
		term.mouse({ action: "release", row: 2, col: 0, button: "none", mods: [] });
		expect(copied.at(-1)).toBe("Alpha bravo");
		term.mouse({ action: "press", row: 1, col: 15, button: "left", mods: [] });
		term.mouse({ action: "drag", row: 3, col: 18, button: "left", mods: [] });
		term.mouse({ action: "release", row: 3, col: 18, button: "none", mods: [] });
		expect(copied.at(-1)).toBe("charlie delta echo");
	} finally {
		term.dispose();
	}
});

for (const { name, prompt, columns, expected } of [
	{
		name: "keeps the break before a long fenced code line",
		prompt: "```\nbefore\nabcdefghijklmnopqrstuvwxyz\n```",
		columns: 12,
		expected: "```\nbefore\nabcdefghijklmnopqrstuvwxyz\n```",
	},
	{
		name: "keeps nested list indentation only at logical line starts",
		prompt: "- parent\n  - child with several words that wrap\n  - sibling",
		columns: 20,
		expected: "- parent\n  - child with several words that wrap\n  - sibling",
	},
]) {
	test(`user bubble copy ${name}`, () => {
		const copied: string[] = [];
		const term = createTestTerminal(
			() => ({
				main: (
					<card role="omp.user">
						<md text={prompt} />
					</card>
				),
				dock: <rows lines={["draft"]} />,
			}),
			{ columns, rows: 14, screen: () => "fullscreen", copySelection: text => copied.push(text) },
		);
		try {
			const last = term.rows().findLastIndex(row => stripEscapes(row).trim() !== "" && !row.includes("draft"));
			term.mouse({ action: "press", row: 0, col: 0, button: "left", mods: [] });
			term.mouse({ action: "drag", row: last, col: columns - 2, button: "left", mods: [] });
			term.mouse({ action: "release", row: last, col: columns - 2, button: "none", mods: [] });
			expect(copied).toEqual([expected]);
		} finally {
			term.dispose();
		}
	});
}
