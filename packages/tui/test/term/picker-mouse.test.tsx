/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, it } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import { PICKER_HOVER } from "@oh-my-pi/pi-tui/term/painters/picker";
import { nodeState } from "@oh-my-pi/pi-tui/term/widgets";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";

describe("picker widget mouse handling", () => {
	it("skips disabled items on wheel/home/end, ignores disabled clicks/hover, and blocks penetration over fullscreen transcript", () => {
		const selected = signal<string | null>("a");
		const selectedEvents: string[] = [];
		const activated: string[] = [];
		const transcript = Array.from({ length: 30 }, (_, i) => `transcript ${i}`);
		const term = createTestTerminal(
			() => ({
				main: <rows lines={transcript} />,
				dock: (
					<picker
						modal={false}
						title="Pick"
						items={[
							{ id: "z0", label: "Leading Disabled", disabled: true },
							{ id: "a", label: "Alpha" },
							{ id: "b", label: "Beta", disabled: true },
							{ id: "c", label: "Gamma" },
							{ id: "z9", label: "Trailing Disabled", disabled: true },
						]}
						selected={selected}
						onSelect={id => {
							selectedEvents.push(id);
							selected.set(id);
						}}
						onActivate={id => activated.push(id)}
					/>
				),
			}),
			{ columns: 50, rows: 16, screen: () => "fullscreen" },
		);
		try {
			term.render();
			const pickerNode = term.surface.dock()[0]!;
			const titleRow = term.screen().findIndex(line => line.includes("Pick"));
			const betaRow = term.screen().findIndex(line => line.includes("Beta"));
			expect(titleRow).toBeGreaterThanOrEqual(0);
			expect(betaRow).toBeGreaterThanOrEqual(0);

			// Wheel down on the picker skips disabled "b" and lands on "c" without scrolling transcript.
			term.mouse({ action: "press", row: titleRow + 1, col: 6, button: "wheel-down", mods: [] });
			term.render();
			expect(selected()).toBe("c");
			expect(term.backend.following).toBe(true);

			// Hovering and left-clicking disabled "b" does not hover, select, or activate it.
			term.mouse({ action: "move", row: betaRow, col: 6, button: "none", mods: [] });
			term.render();
			expect(nodeState<string | null>(pickerNode, PICKER_HOVER, () => null)()).toBeNull();
			const beforeEvents = selectedEvents.length;
			term.mouse({ action: "press", row: betaRow, col: 6, button: "left", mods: [] });
			term.mouse({ action: "release", row: betaRow, col: 6, button: "left", mods: [] });
			term.render();
			expect(selected()).toBe("c");
			expect(selectedEvents.length).toBe(beforeEvents);
			expect(activated).toEqual([]);

			// Home and End skip leading and trailing disabled items.
			term.focus(pickerNode);
			term.press("home");
			term.render();
			expect(selected()).toBe("a");
			term.press("end");
			term.render();
			expect(selected()).toBe("c");

			// Clicking the picker border (non-item sheetHit) consumes the event without touching transcript.
			term.mouse({ action: "press", row: titleRow, col: 4, button: "left", mods: [] });
			term.mouse({ action: "release", row: titleRow, col: 4, button: "left", mods: [] });
			term.render();
			expect(term.backend.following).toBe(true);
			expect(activated).toEqual([]);
		} finally {
			term.dispose();
		}
	});
});
