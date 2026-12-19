/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterEach, expect, it } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import { kittyPlaceholderRows } from "@oh-my-pi/pi-tui/driver/images/kitty";
import type { ScreenMode } from "@oh-my-pi/pi-tui/term/backend";
import { cellGrid } from "@oh-my-pi/pi-tui/testing/cells";
import { createTestTerminal, type TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";

let term: TestTerminal | undefined;
const searchStatus = (t: TestTerminal) => t.screen().at(-1);
afterEach(() => {
	term?.dispose();
	term = undefined;
});

it("finds and highlights a tool title after an inline Kitty spinner", () => {
	const [spinner] = kittyPlaceholderRows({ id: 1, placement: 1, columns: 1, rows: 1 });
	const t = (term = createTestTerminal(() => ({ main: <rows lines={[`${spinner} Read file`]} /> }), {
		columns: 30,
		rows: 5,
		screen: () => "fullscreen",
	}));
	t.backend.openSearch();
	t.type("Read");
	expect(searchStatus(t)).toContain("1/1");
	const cells = cellGrid(t.rows())[0]!;
	expect(
		cells
			.filter(cell => cell.inverse)
			.map(cell => cell.ch)
			.join(""),
	).toBe("Read");
});

it("finds rendered phrases across rows, cycles and rescans as output arrives, then restores the draft and anchor", () => {
	const lines = signal(["top", "before", "前 \x1b[31mFOX\x1b[0m", "界", "fox 界", "after", "6", "7", "8", "9", "10"]);
	const draft = signal("query stays here");
	const cursor = signal(5);
	const intercepted: string[] = [];
	const t = (term = createTestTerminal(
		() => ({
			main: <rows lines={lines} />,
			dock: (
				<input
					text={draft}
					cursor={cursor}
					onEdit={edit => {
						draft.update(text => text.slice(0, edit.from) + edit.text + text.slice(edit.to));
						cursor.set(edit.cursor);
					}}
				/>
			),
		}),
		{
			screen: () => "fullscreen",
			columns: 44,
			rows: 7,
			intercept: event => {
				intercepted.push(event.type);
				return false;
			},
		},
	));
	const composer = t.surface.dock()[0]!;
	t.focus(composer);
	t.backend.scroll("start");
	t.backend.scroll(1);
	t.render();
	const before = t.screen()[0];
	const caret = t.cursor();
	expect(t.backend.openSearch()).toBe(true);
	t.type("fOx");
	t.paste("\n界");
	expect(searchStatus(t)).toContain("1/2");
	const grid = cellGrid(t.rows().slice(0, -1));
	const cells = grid.flat();
	expect(cells.find(cell => cell.ch === "F")).toMatchObject({ fg: "p1", inverse: true });
	expect(cells.find(cell => cell.ch === "界")?.inverse).toBe(true);
	expect(grid.find(row => row[0]?.ch === "f" && row[1]?.ch === "o")?.[0]?.underline).toBe(1);
	t.press("shift+enter");
	expect(searchStatus(t)).toContain("2/2");
	lines.update(rows => [...rows, "far fox 界"]);
	t.render();
	expect(searchStatus(t)).toContain("2/3");
	t.press("enter");
	expect(searchStatus(t)).toContain("3/3");
	expect(t.screen().some(row => row.includes("far fox 界"))).toBe(true);
	t.type("!");
	expect(searchStatus(t)).toContain("No matches");
	t.press("backspace");
	expect(searchStatus(t)).toContain("3/3");
	t.press("escape");
	expect(t.screen()[0]).toBe(before);
	expect(t.cursor()).toEqual(caret);
	expect(t.surface.focused()).toBe(composer);
	expect(intercepted).toEqual([]);
	t.type("!");
	expect(draft()).toBe("query! stays here");
});

it("accepts an offscreen match without leaking its shortcut, but never captures inline or a modal sheet's input", () => {
	const modal = signal(false);
	const mode = signal<ScreenMode>("inline");
	const routed: string[] = [];
	const t = (term = createTestTerminal(
		() => ({
			main: <rows lines={["found", "1", "2", "3", "4", "5", "6", "7", "last"]} />,
			dock: <rows lines={["draft"]} />,
			layer: () =>
				modal() ? (
					<overlay modal>
						<rows lines={["modal"]} />
					</overlay>
				) : null,
		}),
		{
			screen: mode,
			columns: 30,
			rows: 5,
			onKey: key => {
				routed.push(key.id);
				return true;
			},
		},
	));
	expect(t.backend.openSearch()).toBe(false);
	mode.set("fullscreen");
	t.render();
	expect(t.backend.openSearch()).toBe(true);
	t.paste("found");
	t.press("ctrl+enter");
	expect(t.screen()[0]).toContain("found");
	expect(t.screen().at(-1)).toBe("draft");
	expect(routed).toEqual([]);
	t.backend.scroll("end");
	t.render();
	expect(t.backend.openSearch()).toBe(true);
	t.paste("found");
	// The modal is already live even though its first frame has not painted yet.
	modal.set(true);
	t.press("escape");
	expect(t.backend.openSearch()).toBe(false);
	expect(routed).toEqual(["escape"]);
	modal.set(false);
	t.render();
	expect(t.backend.following).toBe(true);
});
