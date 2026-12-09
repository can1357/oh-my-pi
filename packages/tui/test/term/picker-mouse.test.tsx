/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, it } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import { PICKER_HOVER } from "@oh-my-pi/pi-tui/term/painters/picker";
import { nodeState, widgetContext, widgetFor } from "@oh-my-pi/pi-tui/term/widgets";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";

function createPickerTerm(
	selected: ReturnType<typeof signal<string | null>>,
	events: { selected: string[]; activated: string[] },
) {
	const transcript = Array.from({ length: 30 }, (_, i) => `transcript ${i}`);
	return createTestTerminal(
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
						events.selected.push(id);
						selected.set(id);
					}}
					onActivate={id => events.activated.push(id)}
				/>
			),
		}),
		{ columns: 50, rows: 16, screen: () => "fullscreen" },
	);
}

describe("picker widget mouse handling", () => {
	it("keeps disabled items reachable by keyboard while skipping them on wheel", () => {
		const selected = signal<string | null>("a");
		const events = { selected: [] as string[], activated: [] as string[] };
		const term = createPickerTerm(selected, events);
		try {
			term.render();
			const pickerNode = term.surface.dock()[0]!;
			const titleRow = term.screen().findIndex(line => line.includes("Pick"));
			expect(titleRow).toBeGreaterThanOrEqual(0);

			// Wheel down skips disabled "b" and lands on "c" without scrolling transcript.
			term.mouse({ action: "press", row: titleRow + 1, col: 6, button: "wheel-down", mods: [] });
			term.render();
			expect(selected()).toBe("c");
			expect(term.backend.following).toBe(true);

			// Keyboard navigation reaches disabled items (so tooltips/reasons stay accessible).
			term.focus(pickerNode);
			term.press("up");
			term.render();
			expect(selected()).toBe("b");

			// Home and End reach leading and trailing disabled items.
			term.press("home");
			term.render();
			expect(selected()).toBe("z0");
			term.press("end");
			term.render();
			expect(selected()).toBe("z9");
		} finally {
			term.dispose();
		}
	});

	it("selects disabled items on single click without activating or hovering them", () => {
		const selected = signal<string | null>("a");
		const events = { selected: [] as string[], activated: [] as string[] };
		const term = createPickerTerm(selected, events);
		try {
			term.render();
			const pickerNode = term.surface.dock()[0]!;
			const betaRow = term.screen().findIndex(line => line.includes("Beta"));
			expect(betaRow).toBeGreaterThanOrEqual(0);

			// Hovering disabled "b" leaves hover clear.
			term.mouse({ action: "move", row: betaRow, col: 6, button: "none", mods: [] });
			term.render();
			expect(nodeState<string | null>(pickerNode, PICKER_HOVER, () => null)()).toBeNull();

			// First left click highlights disabled "b"; second click does not activate it.
			term.mouse({ action: "press", row: betaRow, col: 6, button: "left", mods: [] });
			term.mouse({ action: "release", row: betaRow, col: 6, button: "left", mods: [] });
			term.render();
			expect(selected()).toBe("b");
			expect(events.selected).toEqual(["b"]);

			term.mouse({ action: "press", row: betaRow, col: 6, button: "left", mods: [] });
			term.mouse({ action: "release", row: betaRow, col: 6, button: "left", mods: [] });
			term.render();
			expect(selected()).toBe("b");
			expect(events.activated).toEqual([]);
		} finally {
			term.dispose();
		}
	});

	it("leaves unhandled mouse events unconsumed on generic pickers", () => {
		const selected = signal<string | null>("a");
		const events = { selected: [] as string[], activated: [] as string[] };
		const term = createPickerTerm(selected, events);
		try {
			term.render();
			const pickerNode = term.surface.dock()[0]!;
			const widget = widgetFor(pickerNode)!;
			const cx = widgetContext([pickerNode], { focus: () => {}, pageRows: 10 });
			const sheetHit = { row: 0, col: 0, width: 50, height: 10, node: pickerNode };

			expect(
				widget.mouse!(
					pickerNode,
					{ action: "press", row: 0, col: 4, button: "left", mods: [] },
					{ row: 0, col: 4 },
					cx,
					sheetHit,
				),
			).toBe(false);
			expect(
				widget.mouse!(
					pickerNode,
					{ action: "press", row: 1, col: 4, button: "right", mods: [] },
					{ row: 1, col: 4 },
					cx,
					sheetHit,
				),
			).toBe(false);
			expect(
				widget.mouse!(
					pickerNode,
					{ action: "drag", row: 1, col: 8, button: "left", mods: [] },
					{ row: 1, col: 8 },
					cx,
					sheetHit,
				),
			).toBe(false);
			expect(events.activated).toEqual([]);
		} finally {
			term.dispose();
		}
	});
});
