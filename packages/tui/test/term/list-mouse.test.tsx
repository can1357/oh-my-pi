/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterEach, describe, expect, it } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";
import { createTestTerminal, type TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";

let term: TestTerminal;

function click(row: number, col = 2): void {
	const base: Pick<MouseEvent, "row" | "col" | "button" | "mods"> = { row, col, button: "left", mods: [] };
	term.mouse({ ...base, action: "press" });
	term.mouse({ ...base, action: "release" });
}

function wheel(row: number, button: "wheel-up" | "wheel-down", col = 2): void {
	term.mouse({ action: "press", row, col, button, mods: [] });
}

afterEach(() => {
	term?.dispose();
});

describe("list widget pointer behavior", () => {
	it("selects an unselected row, activates the selected row, and never activates disabled rows", () => {
		const selected = signal<string>("a");
		const events: string[] = [];
		term = createTestTerminal(
			() => ({
				dock: (
					<list
						selected={selected}
						onSelect={item => {
							events.push(`select:${item}`);
							selected.set(item);
						}}
						onActivate={item => events.push(`activate:${item}`)}
					>
						<item key="a" label="Alpha" />
						<item key="b" label="Beta" disabled />
						<item key="c" label="Gamma" />
					</list>
				),
			}),
			{ columns: 30, rows: 6, screen: () => "fullscreen" },
		);

		const rowOf = (label: string) => term.screen().findIndex(line => line.includes(label));
		// Clicking an unselected row sends select only.
		click(rowOf("Gamma"));
		expect(events).toEqual(["select:c"]);
		expect(selected()).toBe("c");

		// Clicking the now-selected row sends activate.
		click(rowOf("Gamma"));
		expect(events).toEqual(["select:c", "activate:c"]);

		// Disabled rows can be selected, but clicking an already-selected disabled row never activates.
		click(rowOf("Beta"));
		expect(events).toEqual(["select:c", "activate:c", "select:b"]);
		expect(selected()).toBe("b");
		click(rowOf("Beta"));
		expect(events).toEqual(["select:c", "activate:c", "select:b"]);
	});

	it("moves selection on wheel without wrapping and skips disabled rows", () => {
		const selected = signal<string>("a");
		const events: string[] = [];
		term = createTestTerminal(
			() => ({
				dock: (
					<list
						selected={selected}
						onSelect={item => {
							events.push(`select:${item}`);
							selected.set(item);
						}}
						onActivate={item => events.push(`activate:${item}`)}
					>
						<item key="a" label="Alpha" />
						<item key="b" label="Beta" disabled />
						<item key="c" label="Gamma" />
					</list>
				),
			}),
			{ columns: 30, rows: 6, screen: () => "fullscreen" },
		);

		const row = term.screen().findIndex(line => line.includes("Alpha"));
		// Clamped at top: wheel-up does not wrap.
		wheel(row, "wheel-up");
		expect(events).toEqual([]);
		expect(selected()).toBe("a");

		// Wheel-down skips disabled "b" and lands on "c".
		wheel(row, "wheel-down");
		expect(events).toEqual(["select:c"]);
		expect(selected()).toBe("c");

		// Clamped at bottom: another wheel-down does not wrap.
		wheel(row, "wheel-down");
		expect(events).toEqual(["select:c"]);

		// Wheel-up skips disabled "b" and returns to "a".
		wheel(row, "wheel-up");
		expect(events).toEqual(["select:c", "select:a"]);
		expect(selected()).toBe("a");
	});

	it("preserves select-only list callers when clicking an already-selected row", () => {
		const selected = signal<string>("a");
		const clicks: string[] = [];
		term = createTestTerminal(
			() => ({
				dock: (
					<list
						selected={selected}
						onSelect={item => {
							clicks.push(item);
							selected.set(item);
						}}
					>
						<item key="a" label="Alpha" />
						<item key="b" label="Beta" disabled />
					</list>
				),
			}),
			{ columns: 30, rows: 5, screen: () => "fullscreen" },
		);

		const rowOf = (label: string) => term.screen().findIndex(line => line.includes(label));
		// No onActivate handler on the bubble path: clicking the selected enabled row falls back to select.
		click(rowOf("Alpha"));
		expect(clicks).toEqual(["a"]);

		// Disabled row can be selected once, then clicking it while selected does not re-fire.
		click(rowOf("Beta"));
		expect(clicks).toEqual(["a", "b"]);
		click(rowOf("Beta"));
		expect(clicks).toEqual(["a", "b"]);
	});

	it("leaves wheel events to the transcript on plain non-selectable lists", () => {
		const many = Array.from({ length: 20 }, (_, i) => `line ${i}`);
		term = createTestTerminal(
			() => ({
				main: [
					<rows lines={many} />,
					<list>
						<item key="x" label="Plain bullet" />
					</list>,
				],
				dock: <rows lines={["draft"]} />,
			}),
			{ columns: 30, rows: 6, screen: () => "fullscreen" },
		);

		const bulletRow = term.screen().findIndex(line => line.includes("Plain bullet"));
		expect(bulletRow).toBeGreaterThanOrEqual(0);
		expect(term.backend.following).toBe(true);
		wheel(bulletRow, "wheel-up");
		expect(term.backend.following).toBe(false);
	});
});
