/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterEach, expect, it } from "bun:test";
import { type JSXNode, signal } from "@oh-my-pi/pi-tui";
import type { ScreenMode } from "@oh-my-pi/pi-tui/term/backend";
import { cellGrid } from "@oh-my-pi/pi-tui/testing/cells";
import { createTestTerminal, type TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";

let term: TestTerminal | undefined;
const searchStatus = (t: TestTerminal) => t.screen().at(-1);
afterEach(() => {
	term?.dispose();
	term = undefined;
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

function longSearch(columns: number) {
	const paragraphs = Array.from({ length: 12 }, (_, i) => {
		const id = String(i + 1).padStart(2, "0");
		return `Paragraph ${id} runs on long enough to wrap, then says needle${id} and carries on a while before it stops.`;
	});
	const t = (term = createTestTerminal(
		() => ({ main: <text text={paragraphs.join("\n\n")} />, dock: <text text="draft" /> }),
		{ screen: () => "fullscreen", columns, rows: 10 },
	));
	t.backend.scroll("start");
	t.render();
	return t;
}

it("keeps the selected result, on screen, when the width changes", () => {
	const t = longSearch(80);
	expect(t.backend.openSearch()).toBe(true);
	t.type("needle");
	for (let result = 1; result <= 12; result++) {
		const id = `needle${String(result).padStart(2, "0")}`;
		for (const columns of [80, 40, 80]) {
			t.resize(columns, 10);
			expect({ columns, status: searchStatus(t) }).toEqual({
				columns,
				status: expect.stringContaining(`${result}/12`),
			});
			expect({ columns, id, shown: t.screen().some(row => row.includes(id)) }).toEqual({ columns, id, shown: true });
		}
		t.press("enter");
	}
});

/** Searches `main` for "needle", whose results end in a letter each, and steps to one of them by letter. */
function lettered(main: () => JSXNode) {
	const t = (term = createTestTerminal(() => ({ main: main(), dock: <text text="draft" /> }), {
		screen: () => "fullscreen",
		columns: 80,
		rows: 20,
	}));
	const selected = () =>
		t
			.screen()
			.filter((_, row) => cellGrid([t.rows()[row]!])[0]!.some(cell => cell.inverse))
			.find(row => row.includes("needle"))
			?.match(/needle[A-E]/)?.[0];
	expect(t.backend.openSearch()).toBe(true);
	t.type("needle");
	return {
		select(result: string) {
			for (let i = 0; i < 5 && selected() !== result; i++) t.press("enter");
			expect(selected()).toBe(result);
		},
		at(columns: number) {
			t.resize(columns, 20);
			return `${/\d+\/\d+/.exec(searchStatus(t)!)?.[0]} ${selected()}`;
		},
	};
}

it("keeps the selected result when an earlier one splits across rows", () => {
	const pad = "x".repeat(27);
	const { select, at } = lettered(() => <text text={`${pad}needleA\n${pad}needleB\nneedleC\nneedleD\nneedleE`} />);
	select("needleD");
	expect([80, 30, 80].map(at)).toEqual(["4/5 needleD", "2/3 needleD", "4/5 needleD"]);
	// When the selected one splits as well, the next whole one takes over.
	select("needleB");
	expect(at(30)).toBe("1/3 needleC");
});

it("keeps the selected result after a table whose cells wrap differently", () => {
	const table = "| Step | What happens |\n|---|---|\n| build the needleA app | then run needleB and wait |";
	const { select, at } = lettered(() => <md text={`${table}\n\nThen check needleC and needleD.`} />);
	select("needleC");
	expect([34, 80].map(at)).toEqual(["3/4 needleC", "3/4 needleC"]);
});

it("keeps the reading position on resize while the selected result is still in view", () => {
	const t = longSearch(40);
	expect(t.backend.openSearch()).toBe(true);
	t.type("needle");
	for (let i = 1; i < 8; i++) t.press("enter");
	expect(searchStatus(t)).toContain("8/12");
	expect(t.screen()[0]).toStartWith("a while before it stops."); // the end of paragraph 6
	t.resize(80, 10);
	expect(searchStatus(t)).toContain("8/12");
	expect(t.screen()[0]).toStartWith("Paragraph 06");
	expect(t.screen().some(row => row.includes("needle08"))).toBe(true);
});

it("does not pull a reader who paged away back to the selected result on resize", () => {
	const t = longSearch(80);
	expect(t.backend.openSearch()).toBe(true);
	t.type("needle");
	t.press("shift+enter");
	expect(searchStatus(t)).toContain("12/12");
	for (let i = 0; i < 6; i++) t.press("pageUp");
	expect(t.screen()[0]).toStartWith("Paragraph 01");
	t.resize(40, 10);
	expect(searchStatus(t)).toContain("12/12");
	expect(t.screen()[0]).toStartWith("Paragraph 01");
	t.press("escape");
	expect(t.screen()[0]).toStartWith("Paragraph 01");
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
