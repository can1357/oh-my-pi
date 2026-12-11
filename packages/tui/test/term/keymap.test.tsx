/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The widget keymap: lists, menus and settings answer to the keys a program
 * binds with `setWidgetKeymap`, and to their native keys by default.
 */
import { afterEach, expect, test } from "bun:test";
import type { JSXNode, UiEvent } from "../../src";
import { setWidgetKeymap, widgetKeys } from "../../src/term/keymap";
import { createTestTerminal } from "../../src/testing/terminal";

afterEach(() => setWidgetKeymap());

const ITEMS = [
	{ id: "a", label: "Alpha" },
	{ id: "b", label: "Beta" },
	{ id: "c", label: "Gamma" },
];

/** A widget mounted alone and focused; presses `keys` and returns its events in order. */
function press(view: (onEvent: (event: UiEvent) => void) => JSXNode, keys: string[]): UiEvent[] {
	const events: UiEvent[] = [];
	const term = createTestTerminal(() => ({ layer: view(event => void events.push(event)) }), {
		columns: 60,
		rows: 20,
	});
	term.render();
	term.focus(term.surface.layer()[0]!);
	for (const key of keys) term.press(key);
	term.dispose();
	return events;
}

const picker = (keys: string[]) =>
	press(
		onEvent => (
			<picker
				items={ITEMS}
				selected="a"
				actions={[{ id: "close", label: "Close", keys: ["esc"], end: true }]}
				onEvent={onEvent}
			/>
		),
		keys,
	).map(event => ("item" in event ? `${event.type}:${event.item}` : event.type));

test("picker answers to its native keys by default", () => {
	expect(picker(["down", "enter", "escape", "ctrl+c"])).toEqual(["select:b", "activate:a", "action"]);
});

test("picker answers to remapped navigation, confirm and cancel only; an action keyed Escape runs on every cancel key", () => {
	setWidgetKeymap({ "select.down": ["ctrl+n"], "select.confirm": ["ctrl+y"], "select.cancel": ["escape", "ctrl+g"] });
	expect(picker(["down", "enter"])).toEqual([]);
	expect(picker(["ctrl+n", "ctrl+y", "ctrl+g"])).toEqual(["select:b", "activate:a", "action"]);
});

test("remapped keys move and close a menu", () => {
	setWidgetKeymap({ "select.down": ["j"], "select.cancel": ["q"] });
	const events = press(
		onEvent => <menu text="Pick" open={true} items={ITEMS} onEvent={onEvent} />,
		["down", "j", "escape", "q"],
	);
	expect(events.map(event => event.type)).toEqual(["select", "toggle"]);
});

test("an action left out keeps its default; an empty list unbinds it", () => {
	setWidgetKeymap({ "select.up": [] });
	expect([widgetKeys("select.up"), widgetKeys("select.down")]).toEqual([[], ["down"]]);
	setWidgetKeymap();
	expect(widgetKeys("select.up")).toEqual(["up"]);
});
