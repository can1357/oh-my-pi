import { beforeAll, describe, expect, it } from "bun:test";
import { KeybindingsManager, setKeybindings } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { UiNode } from "@oh-my-pi/pi-tui";
import { extensionOverlay } from "../../src/modes/controllers/extension-ui-blocks";
import { PtyConsole, PtyConsoleModel } from "../../src/ui/overlays/panels/pty-console";
import { initTheme } from "../../src/ui/theme/service";
import { createModeTerminal, type ModeTerminal, renderRows } from "../helpers/mode-terminal";

/** A view that draws two rows of its own. */
function twoRows(): UiNode {
	return new UiNode("col", {
		children: [new UiNode("text", { text: "Parity overlay" }), new UiNode("text", { text: "Escape closes it" })],
	});
}

/** A started shell on a memory terminal; disposed after `run`. */
async function withTerminal(run: (term: ModeTerminal) => Promise<void>): Promise<void> {
	const term = createModeTerminal({ columns: 60, rows: 12 });
	await term.start();
	try {
		await run(term);
	} finally {
		term.frame.shell.overlays.closeAll();
		await term.frame.shell.stop();
		term.frame.shell.surface.dispose();
		term.dispose();
	}
}

describe("sheets in terminal rows", () => {
	beforeAll(() => {
		initTheme();
	});

	it.each([false, true])("places extension overlay docked or centered (fullscreen: %s)", fullscreen =>
		withTerminal(async term => {
			if (!fullscreen) {
				term.frame.composer.setText("draft under the overlay");
				await term.waitFor(screen => screen.some(row => row.includes("draft under the overlay")));
			}
			term.frame.shell.overlays.show(() => extensionOverlay(twoRows(), fullscreen, false));
			await term.waitFor(screen => screen.some(row => row.includes("Parity overlay")));
			const screen = term.screen().map(row => row.trimEnd());
			expect(screen.slice(fullscreen ? 5 : -2)).toEqual(["Parity overlay", "Escape closes it"]);
			if (fullscreen) expect(screen.slice(0, 5)).toEqual(["", "", "", "", ""]);
		}),
	);

	it("draws the interactive console as one box: status head, the PTY screen, the Force kill foot", async () => {
		const model = new PtyConsoleModel("printf ready", PtyConsoleModel.gridFor(60, 20), {
			onInput: () => {},
			onKill: () => {},
			onResize: () => {},
		});
		try {
			model.append("ready\r\n");
			await model.flush();
			const rows = renderRows(() => PtyConsole({ model }), 60);

			// Head, the 12 PTY rows of a 20-row terminal, foot, inside the frame.
			expect(rows).toHaveLength(16);
			expect(rows.every(row => row.length === 60)).toBe(true);
			expect(rows[0]).toMatch(/^╭─+╮$/);
			expect(rows[1]).toMatch(/^│\S+ Console printf ready \Srunning\S +│$/);
			expect(rows[2]).toMatch(/^│ready +│$/);
			expect(rows[14]).toMatch(/^│F12 Force kill · Esc goes to the program +│$/);
			expect(rows[15]).toMatch(/^╰─+╯$/);

			model.complete({ exitCode: 0, cancelled: false, timedOut: false });
			const ended = renderRows(() => PtyConsole({ model }), 60);
			expect(ended[1]).toMatch(/Console printf ready \Sexit 0\S +│$/);
			expect(ended[14]).toMatch(/^│session finished +│$/);
		} finally {
			model.dispose();
		}
	});

	it("does not say Esc goes to the program when Esc is a Force kill key", () => {
		const model = new PtyConsoleModel("vim notes.txt", PtyConsoleModel.gridFor(80, 20), {
			onInput: () => {},
			onKill: () => {},
			onResize: () => {},
		});
		const foot = () => renderRows(() => PtyConsole({ model }), 80).at(-2)!;
		try {
			setKeybindings(KeybindingsManager.inMemory({ "app.console.kill": ["f12", "esc"] }));
			expect(foot()).toMatch(/^│F12 Force kill +│$/);
			setKeybindings(KeybindingsManager.inMemory({ "app.console.kill": "f9" }));
			expect(foot()).toMatch(/^│F9 Force kill · Esc goes to the program +│$/);
		} finally {
			setKeybindings(KeybindingsManager.inMemory());
			model.dispose();
		}
	});

	it.each([80, 40])("asks before a force kill in the console's foot, %d columns wide", columns => {
		const model = new PtyConsoleModel("vim notes.txt", PtyConsoleModel.gridFor(columns, 20), {
			onInput: () => {},
			onKill: () => {},
			onResize: () => {},
		});
		const foot = () => renderRows(() => PtyConsole({ model }), columns).at(-2)!;
		try {
			expect(foot()).toContain("F12 Force kill");
			model.askKill();
			expect(foot()).toMatch(/Force kill\?.*keep/);
			model.killQuestion.set("kill");
			expect(foot()).toContain("force kill]");
			model.complete({ exitCode: 0, cancelled: false, timedOut: false });
			expect(foot()).toContain("session finished");
		} finally {
			model.dispose();
		}
	});
});
