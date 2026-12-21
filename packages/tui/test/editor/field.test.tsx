/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, test } from "bun:test";
import { createRoot, type KeyEvent, signal, type UiEvent, type UiNode } from "../../src";
import type { MouseEvent } from "../../src/driver/contract";
import {
	type EditorProps,
	fieldScrollState,
	lastLayout,
	lastPaintedField,
	layoutText,
	rowOf,
} from "../../src/term/painters/editor";
import { paintNode, staticEnvironment } from "../../src/term/paint";
import { setWidgetKeymap } from "../../src/term/keymap";
import { widgetContext, widgetFor } from "../../src/term/widgets";
import { plainRows } from "../../src/testing/cells";
import { createTestTerminal } from "../../src/testing/terminal";
import { loadThemeSync } from "../../src/theme";
import "../../src/term/painters";

const theme = loadThemeSync("dark");

interface Field {
	node: UiNode;
	text(): string;
	cursor(): number;
	undos: number;
	press(id: string, text?: string, raw?: string): boolean;
	paste(text: string): void;
	rows(width: number): string[];
}

function field(
	kind: "editor" | "input",
	initial: string,
	cursor = initial.length,
	extra: Partial<EditorProps> = {},
): Field {
	return createRoot(() => {
		const text = signal(initial);
		const caret = signal(cursor);
		const state = { undos: 0 };
		const onEdit = (event: Extract<UiEvent, { type: "edit" }>) => {
			if (event.len !== text().length) return;
			text.set(text().slice(0, event.from) + event.text + text().slice(event.to));
			caret.set(event.cursor);
		};
		const node = (
			<col>
				{kind === "editor" ? (
					<editor text={text} cursor={caret} onEdit={onEdit} onUndo={() => state.undos++} {...extra} />
				) : (
					<input text={text} cursor={caret} onEdit={onEdit} onUndo={() => state.undos++} />
				)}
			</col>
		) as UiNode;
		const target = node.children()[0]!;
		const env = staticEnvironment(theme, { focus: target });
		const cx = widgetContext([node, target], { focus: () => {}, pageRows: 10 });
		const widget = widgetFor(target)!;
		return {
			node: target,
			text,
			cursor: caret,
			get undos() {
				return state.undos;
			},
			press(id: string, typed?: string, raw?: string) {
				const key: KeyEvent = { id, kind: "press", raw: raw ?? typed ?? id, ...(typed ? { text: typed } : {}) };
				return widget.key!(target, key, cx);
			},
			paste(pasted: string) {
				widget.paste!(target, { text: pasted }, cx);
			},
			rows(width: number) {
				return plainRows([...paintNode(env, target, width).rows]);
			},
		};
	});
}

describe("layout", () => {
	test.each([
		[
			"alpha beta gamma",
			10,
			[
				[0, 10, 11],
				[11, 16, 16],
			],
		],
		[
			"abcdefgh",
			3,
			[
				[0, 3, 3],
				[3, 6, 6],
				[6, 8, 8],
			],
		],
		["abcd  ", 4, [[0, 4, 6]]],
	] as const)("lays out text and whitespace offsets for %s", (text, width, expected) => {
		const offsets: readonly (readonly number[])[] = layoutText(text, width).map(row => [
			row.start,
			row.textEnd,
			row.end,
		]);
		expect(offsets).toEqual(expected);
	});
	test("finds the row holding an offset at breaks, blank lines and past the end", () => {
		// "alpha beta" (the blank at 10 is swallowed by the soft break), "gamma", the blank line, "xy".
		const rows = layoutText("alpha beta gamma\n\nxy", 10);
		// A swallowed blank stays on its row, a soft break starts the next, a line's end stays on its last row.
		expect([0, 10, 11, 16, 17, 18, 20, 99].map(offset => rowOf(rows, offset))).toEqual([0, 0, 1, 1, 2, 3, 3, 3]);
	});
	test("lays a field out again after an edit as a fresh layout would", () => {
		const f = field("editor", "one two three\nfour five six\nseven", 8);
		f.rows(9);
		for (const [id, typed] of [
			["x", "x"],
			["enter", undefined],
			["backspace", undefined],
			["space", " "],
		] as const)
			f.press(id, typed);
		f.paste("a much longer pasted line\nand another");
		f.rows(9);
		expect(lastLayout(f.node)).toEqual(layoutText(f.text(), 9));
		f.rows(6);
		expect(lastLayout(f.node)).toEqual(layoutText(f.text(), 6));
	});
});

describe("painting", () => {
	test("bar caret after the text, inverse block on a character", () => {
		const f = field("editor", "hi");
		expect(f.rows(10)).toEqual(["hi▏"]);
		f.press("home");
		const env = staticEnvironment(theme, { focus: f.node });
		const block = paintNode(env, f.node, 10);
		expect(block.rows[0]).toContain("\x1b[7mh\x1b[27m");
		expect(block.cursor).toEqual({ row: 0, col: 0 });
	});
	test("maxLines shows a window around the caret", () => {
		const f = field("editor", "1\n2\n3\n4\n5", 9, { maxLines: 2 });
		expect(f.rows(10)).toEqual(["4", "5▏"]);
	});
	test("an input scrolls horizontally to the caret", () => {
		const f = field("input", "abcdefghij");
		expect(f.rows(5)).toEqual(["ghij▏"]);
	});
});

describe("editing", () => {
	test("word motion keeps identifiers and joined words together; deleting at a line edge only joins the lines", () => {
		const f = field("editor", "one_two rock’n’roll\n三字abc", 0);
		f.press("alt+f");
		expect(f.cursor()).toBe(7);
		f.press("alt+f");
		expect(f.cursor()).toBe(19);
		f.press("alt+d");
		expect(f.text()).toBe("one_two rock’n’roll三字abc");
		f.press("alt+f");
		expect(f.cursor()).toBe(21);
		f.press("alt+b");
		expect(f.cursor()).toBe(19);
		f.press("ctrl+w");
		expect(f.text()).toBe("one_two 三字abc");

		const backward = field("editor", "first\nsecond", 6);
		backward.press("ctrl+w");
		expect(backward.text()).toBe("firstsecond");
		backward.press("ctrl+y");
		expect(backward.text()).toBe("first\nsecond");
	});
	test("paging keeps the column, moves a field viewport at a time and stops at the first or last row", () => {
		const f = field("editor", "abc\ndef\nghi\njkl\nmno", 1, { maxLines: 3 });
		f.rows(20);
		for (const [key, offset] of [
			["pageUp", 1],
			["pageDown", 9],
			["pageDown", 17],
			["pageDown", 17],
		] as const) {
			f.press(key);
			expect(f.cursor()).toBe(offset);
		}
	});
	test("kill ring: consecutive kills merge, yank and yank-pop cycle", () => {
		const f = field("editor", "alpha beta gamma");
		f.press("ctrl+w");
		f.press("ctrl+w");
		expect(f.text()).toBe("alpha ");
		f.press("ctrl+y");
		expect(f.text()).toBe("alpha beta gamma");
		f.press("ctrl+a");
		f.press("ctrl+k");
		f.press("ctrl+y");
		f.press("alt+y");
		expect(f.text()).toBe("beta gamma");
		f.press("alt+y");
		expect(f.text()).toBe("alpha beta gamma");
	});
	test("ctrl+u and ctrl+k take the newline at a line edge", () => {
		const f = field("editor", "ab\ncd", 3);
		f.press("ctrl+u");
		expect(f.text()).toBe("abcd");
		const backward = field("editor", "ab\ncd", 2);
		backward.press("ctrl+k");
		expect(backward.text()).toBe("abcd");
	});
	test("shift selection is replaced by typing", () => {
		const f = field("editor", "hello", 0);
		f.press("shift+right");
		f.press("shift+right");
		f.press("shift+y", "Y");
		expect(f.text()).toBe("Yllo");
	});
	test("select all highlights every line from a middle caret; typing replaces it once", () => {
		const f = field("editor", "ab\ncd", 1);
		f.press("super+a");
		const env = staticEnvironment(theme, { focus: f.node });
		const { rows } = paintNode(env, f.node, 10);
		expect(rows[0]).toContain("\x1b[7mab\x1b[27m");
		expect(rows[1]).toContain("\x1b[7mcd\x1b[27m");
		f.press("x", "x");
		f.press("y", "y");
		expect(f.text()).toBe("xy");
	});
	test("select all in a single-line input is replaced by paste or forward delete", () => {
		const f = field("input", "abcd");
		f.press("super+a");
		f.paste("e\nf");
		expect(f.text()).toBe("e f");
		f.press("super+a");
		f.press("delete");
		expect(f.text()).toBe("");
	});
	test("paste drops control characters and escape sequences but keeps tabs and newlines", () => {
		const f = field("editor", "");
		f.paste("a\tb\x1b[49;5u\r\nc\x07\x1b[31md");
		expect(f.text()).toBe("a\tb\ncd");
	});
	test("rows: up/down keep a column, past the edges go to line start/end", () => {
		const f = field("editor", "first\nsecond\nx", 14);
		f.rows(20);
		for (const [keys, offset] of [
			[["up"], 7],
			[["up"], 1],
			[["end", "down"], 11],
			[["down"], 14],
			[["down"], 14],
			[["ctrl+a", "up", "up", "up"], 0],
		] as const) {
			for (const key of keys) f.press(key);
			expect(f.cursor()).toBe(offset);
		}
	});
	test("new lines in an editor only; paste flattens in an input", () => {
		const e = field("editor", "a");
		e.press("shift+enter");
		e.press("enter", undefined, "\n");
		e.press("ctrl+enter");
		expect(e.text()).toBe("a\n\n\n");
		expect(e.press("enter", undefined, "\r")).toBe(false);
		const i = field("input", "");
		expect(i.press("shift+enter")).toBe(false);
	});
	test("undo is the program's", () => {
		const f = field("editor", "x");
		f.press("ctrl+-");
		expect(f.undos).toBe(1);
	});
	test("readonly fields only move", () => {
		const f = field("editor", "abc", 3, { readonly: true });
		expect(f.press("a", "a")).toBe(false);
		f.press("left");
		expect(f.cursor()).toBe(2);
	});
	test("motions, edits and new lines follow the widget keymap", () => {
		setWidgetKeymap({
			"editor.cursorLeft": ["ctrl+h"],
			"editor.deleteWordBackward": ["alt+w"],
			"editor.newLine": ["ctrl+o"],
		});
		try {
			const f = field("editor", "one two");
			expect(f.press("left")).toBe(false);
			f.press("ctrl+h");
			expect(f.cursor()).toBe(6);
			f.press("ctrl+shift+h");
			f.press("X", "X");
			expect(f.text()).toBe("one tXo");
			f.press("ctrl+w");
			expect(f.text()).toBe("one tXo");
			f.press("alt+w");
			expect(f.text()).toBe("one o");
			f.press("ctrl+j");
			expect(f.text()).toBe("one o");
			f.press("ctrl+o");
			f.press("alt+enter");
			expect(f.text()).toBe("one \n\no");
		} finally {
			setWidgetKeymap();
		}
	});
});

describe("mouse", () => {
	function mountField(
		kind: "editor" | "input",
		initial: string,
		options: {
			cursor?: number;
			columns?: number;
			rows?: number;
			screen?: "inline" | "fullscreen";
			main?: readonly string[];
			copyOnSelect?: boolean;
			extra?: Partial<EditorProps>;
		} = {},
	) {
		const text = signal(initial);
		const cursor = signal(options.cursor ?? initial.length);
		const copied: string[] = [];
		let focusEvents = 0;
		const onEdit = (event: Extract<UiEvent, { type: "edit" }>) => {
			if (event.len !== text().length) return;
			text.set(text().slice(0, event.from) + event.text + text().slice(event.to));
			cursor.set(event.cursor);
		};
		const term = createTestTerminal(
			() => ({
				...(options.main ? { main: <rows lines={options.main} /> } : {}),
				dock:
					kind === "editor" ? (
						<editor
							text={text}
							cursor={cursor}
							onEdit={onEdit}
							onFocus={() => focusEvents++}
							{...options.extra}
						/>
					) : (
						<input text={text} cursor={cursor} onEdit={onEdit} onFocus={() => focusEvents++} {...options.extra} />
					),
			}),
			{
				columns: options.columns ?? 20,
				rows: options.rows ?? 6,
				theme,
				copySelection: selected => copied.push(selected),
				...(options.copyOnSelect === undefined ? {} : { copyOnSelect: () => options.copyOnSelect! }),
				...(options.screen ? { screen: () => options.screen! } : {}),
			},
		);
		const node = term.surface.dock()[0]!;
		term.focus(node);
		term.render();
		const click = (row: number, col: number, mods: MouseEvent["mods"] = []) => {
			term.mouse({ action: "press", button: "left", row, col, mods });
			term.mouse({ action: "release", button: "left", row, col, mods });
		};
		const wheel = (row: number, col: number, button: "wheel-up" | "wheel-down", mods: MouseEvent["mods"] = []) => {
			term.mouse({ action: "press", button, row, col, mods });
		};
		const selected = (): string | undefined => {
			const range = node.fieldSelection?.range(cursor());
			return range ? text().slice(range.from, range.to) : undefined;
		};
		return {
			term,
			node,
			text,
			cursor,
			copied,
			selected,
			click,
			wheel,
			focusCount: () => focusEvents,
		};
	}

	test("click places the caret across wrapped, wide, ZWJ, tabbed, blank and prompted rows", () => {
		const sample = "中文ab\na👨‍👩‍👧b\n\none two three\na\tb";
		const m = mountField("editor", sample, { columns: 12, rows: 10, extra: { prompt: "> " } });
		try {
			// Prompt width is 2, wrapWidth is 10:
			// row 0: "> 中文ab" (中=0..1, 文=2..3, a=4, b=5)
			// row 1: "  a👨‍👩‍👧b" (a=0, emoji=1..2, b=3)
			// row 2: "  " (blank line)
			// row 3: "  one two" (width 7 < 10; soft break swallows space before "three")
			// row 4: "  three"
			// row 5: "  a   b" (tab expands to TAB_WIDTH=3 cells)
			m.click(0, 0); // prompt gutter clamps to row start
			expect(m.cursor()).toBe(0);
			expect(m.focusCount()).toBe(1);
			m.click(0, 3); // second cell of '中' stays on '中'
			expect(m.cursor()).toBe(0);
			m.click(0, 4); // first cell of '文'
			expect(m.cursor()).toBe(1);
			m.click(0, 6); // 'a'
			expect(m.cursor()).toBe(2);
			m.click(0, 11); // past end of line 0 -> line end
			expect(m.cursor()).toBe(4);
			m.click(1, 4); // second cell of ZWJ emoji -> start of emoji, never inside surrogate pair
			expect(m.cursor()).toBe(6);
			m.click(1, 5); // 'b' after ZWJ emoji
			expect(m.cursor()).toBe(sample.indexOf("b\n\n"));
			m.click(2, 8); // blank line
			expect(m.cursor()).toBe(sample.indexOf("\none"));
			m.click(3, 11); // past end of soft-wrapped row -> row.textEnd (before swallowed space)
			expect(m.cursor()).toBe(sample.indexOf(" three"));
			m.click(4, 2); // 't' on wrapped continuation row
			expect(m.cursor()).toBe(sample.indexOf("three"));
			m.click(5, 4); // inside expanded tab -> tab offset
			expect(m.cursor()).toBe(sample.indexOf("\tb"));
			m.click(5, 6); // 'b' after tab
			expect(m.cursor()).toBe(sample.lastIndexOf("b"));
			// Ctrl+click is left to the terminal/host rather than moving the caret.
			const before = m.cursor();
			m.click(0, 2, ["ctrl"]);
			expect(m.cursor()).toBe(before);
		} finally {
			m.term.dispose();
		}
	});

	test("click accounts for hard breaks, labeled ranges and Shift+click selection", () => {
		const hard = mountField("editor", "abcdefgh", { columns: 5, rows: 4, extra: { term: { caretOverflow: 2 } } });
		try {
			// wrapWidth = 3 ("abc", "def", "gh"); clicking past hard-broken row 0 stays on its last grapheme ('c').
			hard.click(0, 4);
			expect(hard.cursor()).toBe(2);
			hard.click(1, 0);
			expect(hard.cursor()).toBe(3);
		} finally {
			hard.term.dispose();
		}

		const m = mountField("editor", ">> hello\nabcdefgh", {
			columns: 16,
			rows: 4,
			extra: {
				term: { decor: [{ from: 0, to: 3, s: "dim", label: "Queueing " }] },
			},
		});
		try {
			// "Queueing " is 9 cells wide (replaces ">> " of 3 chars); "hello" starts at col 9.
			m.click(0, 9);
			expect(m.cursor()).toBe(3);
			m.click(0, 11);
			expect(m.cursor()).toBe(5);
			// Shift+click on the left half of "Queueing " selects [0, 5) and keeps it intact on in-place release
			// even though repaint collapses the label back to ">> ".
			m.click(0, 1, ["shift"]);
			expect(m.selected()).toBe(">> he");
			expect(m.copied).toEqual([]);
			// Clicking offset 5 in raw ">> hello" restores the "Queueing " label, then Shift+click replaces "llo".
			m.click(0, 5);
			expect(m.cursor()).toBe(5);
			m.click(0, 14, ["shift"]);
			m.term.type("!");
			expect(m.text()).toBe(">> he!\nabcdefgh");
		} finally {
			m.term.dispose();
		}
	});

	test("horizontally scrolled input keeps viewport steady on click, drag, double-click, Shift+click, and width round-trip while plain inputs match main", () => {
		// Plain (never-clicked) exact-width input with caret mid-text never reserves a trailing cell or scrolls early.
		const plain = mountField("input", "012345", { columns: 6, rows: 2 });
		try {
			expect(plain.term.screen()[0]).toBe("12345▏");
			plain.term.press("left");
			expect(plain.cursor()).toBe(5);
			expect(plain.term.screen()[0]).toBe("012345");
		} finally {
			plain.term.dispose();
		}

		// Plain (never-clicked) overflowing input follows the caret on keyboard left-arrow without sticky scroll.
		const plainOverflow = mountField("input", "0123456789abcdef", { columns: 6, rows: 2 });
		try {
			expect(plainOverflow.term.screen()[0]).toBe("bcdef▏");
			plainOverflow.term.press("left");
			expect(plainOverflow.cursor()).toBe(15);
			expect(plainOverflow.term.screen()[0]).toBe("abcdef");
		} finally {
			plainOverflow.term.dispose();
		}

		const m = mountField("input", "0123456789abcdef", { columns: 6, rows: 2 });
		try {
			// Displayed slice shows "bcdef▏" starting at column 11 ("b").
			expect(m.term.screen()[0]).toBe("bcdef▏");
			// Shift+click at col 0 selects "bcdef" and preserves it on in-place release without copying to clipboard.
			m.click(0, 0, ["shift"]);
			expect(m.cursor()).toBe(11);
			expect(m.selected()).toBe("bcdef");
			expect(m.copied).toEqual([]);
			expect(m.term.screen()[0]).toBe("bcdef");
			// Plain click at col 0 keeps the viewport steady rather than jumping left.
			m.click(0, 0);
			expect(m.cursor()).toBe(11);
			expect(m.term.screen()[0]).toBe("bcdef");
			// Clicking col 3 lands on 'e' without shifting the viewport.
			m.click(0, 3);
			expect(m.cursor()).toBe(14);
			// Dragging right from col 0 ('b') to col 3 ('e') selects "bcd" cleanly without reverse scrolling.
			m.term.mouse({ action: "press", button: "left", row: 0, col: 0, mods: [] });
			m.term.mouse({ action: "drag", button: "left", row: 0, col: 1, mods: [] });
			m.term.mouse({ action: "drag", button: "left", row: 0, col: 2, mods: [] });
			m.term.mouse({ action: "drag", button: "left", row: 0, col: 3, mods: [] });
			m.term.mouse({ action: "release", button: "left", row: 0, col: 3, mods: [] });
			expect(m.selected()).toBe("bcd");
			expect(m.term.screen()[0]).toBe("bcdef");
			// Double-clicking col 0 recognizes the repeated click at the same text column.
			m.term.tick(600);
			m.click(0, 0);
			m.click(0, 0);
			expect(m.selected()).toBe("0123456789abcdef");
			// Dragging left past col 0 shifts the pinned window left by 1 cell to reveal 'a'.
			m.term.tick(600);
			m.term.mouse({ action: "press", button: "left", row: 0, col: 2, mods: [] });
			m.term.mouse({ action: "drag", button: "left", row: 0, col: -1, mods: [] });
			m.term.mouse({ action: "release", button: "left", row: 0, col: -1, mods: [] });
			expect(m.cursor()).toBe(10);
			expect(m.term.screen()[0]).toBe("abcdef");
			// Resuming keyboard navigation clears the pointer pin and restores plain caret-following scroll.
			m.term.tick(600);
			m.click(0, 0);
			m.term.press("left");
			expect(m.cursor()).toBe(9);
			expect(m.term.screen()[0]).toBe("456789");
			expect(m.copied).toEqual([]);
		} finally {
			m.term.dispose();
		}

		// Width round-trip (20 -> 6 -> 20) hitting paintNode cache must still map through width-20 scrollCol=0.
		const rt = mountField("input", "0123456789abcdef", { columns: 20, rows: 2 });
		try {
			expect(rt.term.screen()[0]).toBe("0123456789abcdef▏");
			rt.term.resize(6, 2);
			expect(rt.term.screen()[0]).toBe("bcdef▏");
			rt.term.resize(20, 2);
			expect(rt.term.screen()[0]).toBe("0123456789abcdef▏");
			rt.click(0, 0);
			expect(rt.cursor()).toBe(0);
		} finally {
			rt.term.dispose();
		}

		// Exact-width boundary (textWidth === cx.width): clicking, double-clicking, dragging, and arrowing back.
		const exact = mountField("input", "012345", { columns: 6, rows: 2 });
		try {
			expect(exact.term.screen()[0]).toBe("12345▏");
			// Single-click at col 0 ('1') keeps the viewport steady at start=1 rather than snapping back to start=0.
			exact.click(0, 0);
			expect(exact.cursor()).toBe(1);
			expect(exact.term.screen()[0]).toBe("12345");
			// Double-click at col 0 recognizes the repeated click at textCol=1 and selects the whole token.
			exact.click(0, 0);
			expect(exact.selected()).toBe("012345");
			expect(exact.term.screen()[0]).toBe("12345▏");
			// Drag right from col 0 ('1') to col 3 ('4') selects "123" without shifting columns on press.
			exact.term.tick(600);
			exact.term.mouse({ action: "press", button: "left", row: 0, col: 0, mods: [] });
			expect(exact.term.screen()[0]).toBe("12345");
			exact.term.mouse({ action: "drag", button: "left", row: 0, col: 1, mods: [] });
			exact.term.mouse({ action: "drag", button: "left", row: 0, col: 2, mods: [] });
			exact.term.mouse({ action: "drag", button: "left", row: 0, col: 3, mods: [] });
			exact.term.mouse({ action: "release", button: "left", row: 0, col: 3, mods: [] });
			expect(exact.selected()).toBe("123");
			expect(exact.term.screen()[0]).toBe("12345");
			// Moving caret left from col 0 ('1') clears the pointer pin and reveals "012345".
			exact.term.tick(600);
			exact.click(0, 0);
			expect(exact.cursor()).toBe(1);
			exact.term.press("left");
			expect(exact.cursor()).toBe(0);
			expect(exact.term.screen()[0]).toBe("012345");
			expect(exact.copied).toEqual([]);
		} finally {
			exact.term.dispose();
		}
	});

	test("wheel scrolls an overflowing editor without moving the caret, hides offscreen hardware cursor, and snaps back on edit", () => {
		const draft = Array.from({ length: 8 }, (_, i) => `row-${i}`).join("\n");
		const m = mountField("editor", draft, {
			columns: 12,
			rows: 4,
			extra: { maxLines: 3 },
		});
		try {
			// Initially scrolled to tail (rows 5, 6, 7), caret at end of row-7.
			expect(
				m.term
					.screen()
					.slice(0, 3)
					.map(r => r.trimEnd()),
			).toEqual(["row-5", "row-6", "row-7▏"]);
			expect(m.term.cursor()).toEqual({ row: 2, col: 5 });
			const caretBefore = m.cursor();

			// Wheel up scrolls 2 rows (min(3, limit - 1) for limit=3) without moving the caret.
			m.wheel(1, 2, "wheel-up");
			expect(m.cursor()).toBe(caretBefore);
			expect(
				m.term
					.screen()
					.slice(0, 3)
					.map(r => r.trimEnd()),
			).toEqual(["row-3", "row-4", "row-5"]);
			expect(m.term.cursor()).toBeNull();

			// Another wheel up reaches row-1; clicking visible row 1 lands on row-2 without jumping the scroll window.
			m.wheel(1, 2, "wheel-up");
			expect(
				m.term
					.screen()
					.slice(0, 3)
					.map(r => r.trimEnd()),
			).toEqual(["row-1", "row-2", "row-3"]);
			m.click(1, 4);
			expect(m.cursor()).toBe(draft.indexOf("row-2") + 4);
			expect(
				m.term
					.screen()
					.slice(0, 3)
					.map(r => r.trimEnd()),
			).toEqual(["row-1", "row-2", "row-3"]);
			expect(m.term.cursor()).toEqual({ row: 1, col: 4 });

			// Wheel down scrolls caret out of view again; typing snaps the viewport back to the caret.
			m.wheel(1, 2, "wheel-down");
			m.wheel(1, 2, "wheel-down");
			expect(
				m.term
					.screen()
					.slice(0, 3)
					.map(r => r.trimEnd()),
			).toEqual(["row-5", "row-6", "row-7"]);
			expect(m.term.cursor()).toBeNull();
			m.term.type("X");
			expect(
				m.term
					.screen()
					.slice(0, 3)
					.map(r => r.trimEnd()),
			).toEqual(["row-X2", "row-3", "row-4"]);
			expect(m.term.cursor()).toEqual({ row: 0, col: 5 });
		} finally {
			m.term.dispose();
		}
	});

	test("wheel over a non-overflowing editor in fullscreen mode falls through to scroll the transcript", () => {
		const transcript = Array.from({ length: 15 }, (_, i) => `log ${i}`);
		const m = mountField("editor", "short", {
			columns: 20,
			rows: 6,
			screen: "fullscreen",
			main: transcript,
			extra: { maxLines: 3 },
		});
		try {
			expect(m.term.backend.following).toBe(true);
			// Dock editor sits on row 5; wheel-up there scrolls the transcript because the editor does not overflow.
			m.wheel(5, 2, "wheel-up");
			expect(m.term.backend.following).toBe(false);
		} finally {
			m.term.dispose();
		}
	});

	test("drag selects across wrapped lines without overwriting OS clipboard and clears zero-width drags without eating Backspace", () => {
		const m = mountField("editor", "alpha beta\n中文cd", { columns: 20, rows: 4 });
		try {
			// Forward drag from 'b' in "beta" to 'c' after "中文".
			m.term.mouse({ action: "press", button: "left", row: 0, col: 6, mods: [] });
			m.term.mouse({ action: "drag", button: "left", row: 1, col: 4, mods: [] });
			m.term.mouse({ action: "release", button: "none", row: 1, col: 4, mods: [] });
			expect(m.selected()).toBe("beta\n中文");
			expect(m.copied).toEqual([]);
			m.term.type("X");
			expect(m.text()).toBe("alpha Xcd");

			// Drag out and back to the starting cell leaves no zero-width selection so Backspace still deletes.
			m.term.mouse({ action: "press", button: "left", row: 0, col: 6, mods: [] });
			m.term.mouse({ action: "drag", button: "left", row: 0, col: 8, mods: [] });
			m.term.mouse({ action: "release", button: "left", row: 0, col: 6, mods: [] });
			expect(m.selected()).toBeUndefined();
			expect(m.copied).toEqual([]);
			m.term.press("backspace");
			expect(m.text()).toBe("alphaXcd");
		} finally {
			m.term.dispose();
		}
	});

	test("double-click selects a word or path without trailing punctuation, triple-click selects the wrapped logical line, and reversed drags keep the origin unit", () => {
		const m = mountField("editor", "open src/a-b.ts.\nsecond line", { columns: 10, rows: 5 });
		try {
			// Double-click inside "src/a-b.ts." (row 1 after soft wrap) selects "src/a-b.ts".
			m.click(1, 2);
			m.click(1, 2);
			expect(m.selected()).toBe("src/a-b.ts");
			// Triple-click within 500ms selects the entire wrapped logical line ("open src/a-b.ts.").
			m.click(1, 2);
			expect(m.selected()).toBe("open src/a-b.ts.");
			// After timeout, a double-click + reversed drag over "second line" keeps "line" selected too.
			m.term.tick(501);
			const secondRow = m.term.screen().findIndex(line => line.includes("second"));
			const lineRow = m.term.screen().findIndex(line => line.includes("line"));
			m.click(lineRow, 1);
			m.term.mouse({ action: "press", button: "left", row: lineRow, col: 1, mods: [] });
			m.term.mouse({ action: "drag", button: "left", row: secondRow, col: 1, mods: [] });
			m.term.mouse({ action: "release", button: "left", row: secondRow, col: 1, mods: [] });
			expect(m.selected()).toBe("second line");
			expect(m.copied).toEqual([]);
			m.term.type("done");
			expect(m.text()).toBe("open src/a-b.ts.\ndone");
		} finally {
			m.term.dispose();
		}
	});

	test("dragging past an overflowing editor's top edge auto-scrolls and focus loss cancels pointer capture", () => {
		const draft = Array.from({ length: 6 }, (_, i) => `row-${i}`).join("\n");
		const m = mountField("editor", draft, {
			columns: 12,
			rows: 6,
			screen: "fullscreen",
			main: ["header"],
			extra: { maxLines: 3 },
			copyOnSelect: false,
		});
		try {
			// Fullscreen layout: dock editor occupies the bottom 3 rows (rows 3, 4, 5 showing row-3, row-4, row-5).
			m.term.mouse({ action: "press", button: "left", row: 5, col: 5, mods: [] });
			// Drag above the editor (into row 2) twice to auto-scroll up through row-2 and row-1.
			m.term.mouse({ action: "drag", button: "left", row: 2, col: 0, mods: [] });
			m.term.mouse({ action: "drag", button: "left", row: 2, col: 0, mods: [] });
			expect(
				m.term
					.screen()
					.slice(3, 6)
					.map(r => r.trimEnd()),
			).toEqual(["row-1", "row-2", "row-3"]);
			// Losing focus mid-drag cancels capture so a later release does not change the caret or copy.
			const cursorBeforeBlur = m.cursor();
			m.term.backend.dispatch({ type: "focus", focused: false });
			m.term.backend.dispatch({ type: "focus", focused: true });
			m.term.mouse({ action: "release", button: "left", row: 5, col: 5, mods: [] });
			expect(m.cursor()).toBe(cursorBeforeBlur);
			expect(m.copied).toEqual([]);
		} finally {
			m.term.dispose();
		}
	});

	test("same-frame wheel bursts, Alt+wheel paging, downward edge auto-scroll, and same-frame edge drags do not drop steps", () => {
		const draft = Array.from({ length: 12 }, (_, i) => `row-${String(i).padStart(2, "0")}`).join("\n");
		const m = mountField("editor", draft, {
			columns: 12,
			rows: 6,
			screen: "fullscreen",
			main: ["header"],
			extra: { maxLines: 4 },
		});
		try {
			// Fullscreen dock occupies rows 2..5 showing row-08..row-11 (top=8, step=3 for limit=4).
			expect(
				m.term
					.screen()
					.slice(2, 6)
					.map(r => r.trimEnd()),
			).toEqual(["row-08", "row-09", "row-10", "row-11▏"]);

			// Two wheel-up dispatches within the same frame (no renderNow between them) advance 2 × 3 = 6 rows to top=2.
			m.term.backend.dispatch({
				type: "mouse",
				mouse: { action: "press", button: "wheel-up", row: 3, col: 2, mods: [] },
			});
			m.term.backend.dispatch({
				type: "mouse",
				mouse: { action: "press", button: "wheel-up", row: 3, col: 2, mods: [] },
			});
			m.term.render();
			expect(
				m.term
					.screen()
					.slice(2, 6)
					.map(r => r.trimEnd()),
			).toEqual(["row-02", "row-03", "row-04", "row-05"]);

			// Alt+wheel-down scrolls by a full page (limit - 1 = 3 rows) to top=5.
			m.wheel(3, 2, "wheel-down", ["alt"]);
			expect(
				m.term
					.screen()
					.slice(2, 6)
					.map(r => r.trimEnd()),
			).toEqual(["row-05", "row-06", "row-07", "row-08"]);

			// Two same-frame edge drags above top scroll 2 rows (top 5 -> 4 -> 3).
			m.term.mouse({ action: "press", button: "left", row: 2, col: 2, mods: [] });
			m.term.backend.dispatch({
				type: "mouse",
				mouse: { action: "drag", button: "left", row: 1, col: 2, mods: [] },
			});
			m.term.backend.dispatch({
				type: "mouse",
				mouse: { action: "drag", button: "left", row: 1, col: 2, mods: [] },
			});
			m.term.render();
			expect(
				m.term
					.screen()
					.slice(2, 6)
					.map(r => r.trimEnd()),
			).toEqual(["row-03", "row-04", "row-05", "row-06"]);

			// Two same-frame edge drags below bottom scroll 2 rows down (top 3 -> 4 -> 5).
			m.term.backend.dispatch({
				type: "mouse",
				mouse: { action: "drag", button: "left", row: 6, col: 2, mods: [] },
			});
			m.term.backend.dispatch({
				type: "mouse",
				mouse: { action: "drag", button: "left", row: 6, col: 2, mods: [] },
			});
			m.term.render();
			expect(
				m.term
					.screen()
					.slice(2, 6)
					.map(r => r.trimEnd()),
			).toEqual(["row-05", "row-06", "row-07", "row-08"]);
			m.term.mouse({ action: "release", button: "left", row: 5, col: 2, mods: [] });
		} finally {
			m.term.dispose();
		}
	});

	test("edge auto-scroll does not borrow labels from previously visible rows", () => {
		// Row 3 ("!! alpha") carries a wide label ("Header label ") on the first visible row when top=3.
		const lines = ["row-0", "row-1", "row-2", "!! alpha", "row-4", "row-5"];
		const draft = lines.join("\n");
		const row3Start = draft.indexOf("!! alpha");
		const m = mountField("editor", draft, {
			columns: 24,
			rows: 5,
			screen: "fullscreen",
			main: ["head"],
			extra: {
				maxLines: 3,
				term: { decor: [{ from: row3Start, to: row3Start + 3, s: "dim", label: "Header label " }] },
			},
		});
		try {
			// Initially top=3 (visible rows 3, 4, 5) on dock rows 2, 3, 4.
			expect(m.term.screen()[2]).toBe("Header label alpha");
			// Drag from row-4 above the top edge (row 1): scrolls to top=2 ("row-2"), never borrowing row 3's label.
			m.term.mouse({ action: "press", button: "left", row: 3, col: 2, mods: [] });
			m.term.mouse({ action: "drag", button: "left", row: 1, col: 2, mods: [] });
			m.term.mouse({ action: "release", button: "left", row: 1, col: 2, mods: [] });
			expect(m.cursor()).toBe(draft.indexOf("row-2") + 2);
			expect(m.selected()).toBe("w-2\n!! alpha\nro");
		} finally {
			m.term.dispose();
		}
	});

	test("double-click joins path prefixes and consecutive joiners while keeping CJK boundaries and atomic whole ranges", () => {
		const line = "~/foo/bar /usr/local/bin ./src/a.ts ../src/a.ts foo--bar --verbose 你好世界 [chip-one]";
		const chipFrom = line.indexOf("[chip-one]");
		const chipTo = chipFrom + "[chip-one]".length;
		const m = mountField("editor", line, {
			columns: 100,
			rows: 3,
			extra: {
				term: { decor: [{ from: chipFrom, to: chipTo, s: "accent", whole: true }] },
			},
		});
		try {
			const dbl = (needle: string, innerOffset = 0): string | undefined => {
				m.term.tick(600);
				const idx = line.indexOf(needle) + innerOffset;
				// Compute cell col accounting for 2-cell CJK characters before `idx`.
				let col = 0;
				for (const ch of line.slice(0, idx)) col += /[\u4e00-\u9fff]/.test(ch) ? 2 : 1;
				m.click(0, col);
				m.click(0, col);
				return m.selected();
			};
			expect(dbl("~/foo/bar", 3)).toBe("~/foo/bar");
			expect(dbl("/usr/local/bin", 5)).toBe("/usr/local/bin");
			expect(dbl("./src/a.ts", 4)).toBe("./src/a.ts");
			expect(dbl("../src/a.ts", 5)).toBe("../src/a.ts");
			expect(dbl("foo--bar", 1)).toBe("foo--bar");
			expect(dbl("--verbose", 4)).toBe("--verbose");
			expect(dbl("你好世界", 0)).toBe("你好");
			expect(dbl("你好世界", 2)).toBe("世界");
			expect(dbl("[chip-one]", 3)).toBe("[chip-one]");
		} finally {
			m.term.dispose();
		}
	});

	test("static preview input without onEdit never constructs or copies a selection", () => {
		const copied: string[] = [];
		const term = createTestTerminal(
			() => ({
				dock: <input readonly text="hello world" cursor={11} />,
			}),
			{
				columns: 20,
				rows: 2,
				theme,
				copySelection: selected => copied.push(selected),
			},
		);
		try {
			const node = term.surface.dock()[0]!;
			term.render();
			// Double-click both the first word and the final word (where cursor already sits).
			term.mouse({ action: "press", button: "left", row: 0, col: 1, mods: [] });
			term.mouse({ action: "release", button: "left", row: 0, col: 1, mods: [] });
			term.mouse({ action: "press", button: "left", row: 0, col: 1, mods: [] });
			term.mouse({ action: "release", button: "left", row: 0, col: 1, mods: [] });
			term.tick(600);
			term.mouse({ action: "press", button: "left", row: 0, col: 8, mods: [] });
			term.mouse({ action: "release", button: "left", row: 0, col: 8, mods: [] });
			term.mouse({ action: "press", button: "left", row: 0, col: 8, mods: [] });
			term.mouse({ action: "release", button: "left", row: 0, col: 8, mods: [] });
			expect(node.fieldSelection?.anchor).toBeNull();
			expect(copied).toEqual([]);
		} finally {
			term.dispose();
		}
	});

	test("pointer capture cancels cleanly on non-left release, ancestor-consumed keys, paste, modal overlay, hidden node, openSearch, and stop", () => {
		const text = signal("alpha beta gamma");
		const cursor = signal(text.peek().length);
		const hidden = signal(false);
		const showModal = signal(false);
		const modal = signal(false);
		const copied: string[] = [];
		const onEdit = (event: Extract<UiEvent, { type: "edit" }>) => {
			if (event.len !== text().length) return;
			text.set(text().slice(0, event.from) + event.text + text().slice(event.to));
			cursor.set(event.cursor);
		};
		const term = createTestTerminal(
			() => ({
				main: <rows lines={["msg 0", "msg 1", "msg 2"]} />,
				dock: (
					<col
						onKey={key => {
							if (key.id === "enter" || key.id === "escape") {
								text.set("fresh draft");
								cursor.set("fresh draft".length);
								return true;
							}
							return false;
						}}
					>
						<editor text={text} cursor={cursor} hidden={hidden} onEdit={onEdit} />
					</col>
				),
				layer: () =>
					showModal() ? (
						<overlay modal={modal}>
							<text text="sheet" />
						</overlay>
					) : undefined,
			}),
			{
				columns: 24,
				rows: 6,
				theme,
				screen: () => "fullscreen",
				copySelection: selected => copied.push(selected),
			},
		);
		try {
			const editor = term.surface.dock()[0]!.children()[0]!;
			const editorRow = () => term.screen().findIndex(line => line.includes(text().slice(0, 5)));
			term.focus(editor);
			term.render();

			// 1. Non-left releases (right and middle) mid-drag cancel capture and clear drag state without leaking.
			const row0 = editorRow();
			term.mouse({ action: "press", button: "left", row: row0, col: 0, mods: [] });
			term.mouse({ action: "drag", button: "left", row: row0, col: 5, mods: [] });
			term.mouse({ action: "release", button: "right", row: row0, col: 5, mods: [] });
			term.mouse({ action: "release", button: "left", row: row0, col: 10, mods: [] });
			expect(cursor()).toBe(5);
			expect(copied).toEqual([]);
			term.tick(600);
			term.mouse({ action: "press", button: "left", row: row0, col: 0, mods: [] });
			term.mouse({ action: "drag", button: "left", row: row0, col: 4, mods: [] });
			term.mouse({ action: "release", button: "middle", row: row0, col: 4, mods: [] });
			term.mouse({ action: "release", button: "left", row: row0, col: 10, mods: [] });
			expect(cursor()).toBe(4);
			expect(copied).toEqual([]);

			// 2. Paste mid-drag cancels capture so release does not select or copy.
			term.tick(600);
			term.mouse({ action: "press", button: "left", row: row0, col: 0, mods: [] });
			term.mouse({ action: "drag", button: "left", row: row0, col: 3, mods: [] });
			term.paste("!");
			const afterPaste = cursor();
			term.mouse({ action: "release", button: "left", row: editorRow(), col: 8, mods: [] });
			expect(cursor()).toBe(afterPaste);
			expect(copied).toEqual([]);

			// 3. Ancestor-consumed Enter mid-drag cancels capture so release does not select from the new draft.
			term.tick(600);
			term.mouse({ action: "press", button: "left", row: row0, col: 0, mods: [] });
			term.mouse({ action: "drag", button: "left", row: row0, col: 4, mods: [] });
			term.press("enter");
			expect(text()).toBe("fresh draft");
			term.mouse({ action: "release", button: "left", row: editorRow(), col: 8, mods: [] });
			expect(cursor()).toBe("fresh draft".length);
			expect(copied).toEqual([]);

			// 3. Modal overlay becoming modal mid-drag cancels capture.
			showModal.set(true);
			modal.set(false);
			term.render();
			term.mouse({ action: "press", button: "left", row: editorRow(), col: 0, mods: [] });
			term.mouse({ action: "drag", button: "left", row: editorRow(), col: 3, mods: [] });
			modal.set(true);
			term.render();
			term.mouse({ action: "drag", button: "left", row: editorRow(), col: 7, mods: [] });
			term.mouse({ action: "release", button: "left", row: editorRow(), col: 7, mods: [] });
			expect(cursor()).toBe(3);
			expect(copied).toEqual([]);
			showModal.set(false);
			modal.set(false);
			term.render();

			// 4. Hiding the editor mid-drag cancels capture.
			const rHidden = editorRow();
			term.mouse({ action: "press", button: "left", row: rHidden, col: 0, mods: [] });
			term.mouse({ action: "drag", button: "left", row: rHidden, col: 2, mods: [] });
			hidden.set(true);
			term.render();
			term.mouse({ action: "drag", button: "left", row: rHidden, col: 6, mods: [] });
			term.mouse({ action: "release", button: "left", row: rHidden, col: 6, mods: [] });
			expect(cursor()).toBe(2);
			expect(copied).toEqual([]);
			hidden.set(false);
			term.render();

			// 5. openSearch mid-drag cancels capture.
			const rSearch = editorRow();
			term.mouse({ action: "press", button: "left", row: rSearch, col: 0, mods: [] });
			term.mouse({ action: "drag", button: "left", row: rSearch, col: 3, mods: [] });
			expect(term.backend.openSearch()).toBe(true);
			term.render();
			term.press("escape");
			term.mouse({ action: "release", button: "left", row: editorRow(), col: 9, mods: [] });
			expect(cursor()).toBe(3);
			expect(copied).toEqual([]);

			// 6. stop() mid-drag cancels capture cleanly even after restart.
			const rStop = editorRow();
			term.mouse({ action: "press", button: "left", row: rStop, col: 0, mods: [] });
			term.mouse({ action: "drag", button: "left", row: rStop, col: 4, mods: [] });
			term.backend.stop();
			term.backend.start();
			term.render();
			term.mouse({ action: "release", button: "left", row: editorRow(), col: 9, mods: [] });
			expect(cursor()).toBe(4);
			expect(copied).toEqual([]);
		} finally {
			term.dispose();
		}

		// Inline mode: an existing overlay switching to modal=true mid-drag cancels capture via place().
		const inlineText = signal("inline text");
		const inlineCursor = signal(inlineText.peek().length);
		const inlineModal = signal(false);
		const inlineCopied: string[] = [];
		const inlineTerm = createTestTerminal(
			() => ({
				dock: (
					<editor
						text={inlineText}
						cursor={inlineCursor}
						onEdit={event => {
							if (event.len !== inlineText().length) return;
							inlineText.set(inlineText().slice(0, event.from) + event.text + inlineText().slice(event.to));
							inlineCursor.set(event.cursor);
						}}
					/>
				),
				layer: () => (
					<overlay modal={inlineModal}>
						<text text="inline sheet" />
					</overlay>
				),
			}),
			{
				columns: 24,
				rows: 6,
				theme,
				screen: () => "inline",
				copySelection: selected => inlineCopied.push(selected),
			},
		);
		try {
			const editor = inlineTerm.surface.dock()[0]!;
			inlineTerm.focus(editor);
			inlineTerm.render();
			const row = inlineTerm.screen().findIndex(line => line.includes("inline text"));
			inlineTerm.mouse({ action: "press", button: "left", row, col: 0, mods: [] });
			inlineTerm.mouse({ action: "drag", button: "left", row, col: 3, mods: [] });
			inlineModal.set(true);
			inlineTerm.render();
			inlineTerm.mouse({ action: "drag", button: "left", row, col: 8, mods: [] });
			inlineTerm.mouse({ action: "release", button: "left", row, col: 8, mods: [] });
			expect(inlineCursor()).toBe(3);
			expect(inlineCopied).toEqual([]);
		} finally {
			inlineTerm.dispose();
		}
	});

	test("width round-trip cache hit (80 -> 20 -> 80) resolves clicks and wheel against the cached width-80 geometry", () => {
		const draft = [
			"zero one two three four five six seven eight nine ten eleven",
			"second line here",
			"third line here",
			"fourth line here",
		].join("\n");
		const m = mountField("editor", draft, {
			columns: 80,
			rows: 6,
			extra: { maxLines: 3 },
		});
		try {
			// At width 80: 4 logical rows (1 per line), maxLines=3 shows lines 1, 2, 3 (top=1).
			expect(
				m.term
					.screen()
					.slice(0, 3)
					.map(r => r.trimEnd()),
			).toEqual(["second line here", "third line here", "fourth line here▏"]);
			// Narrow to width 20 (wraps heavily) then return to width 80 without editing (hits paintNode cache).
			m.term.resize(20, 6);
			m.term.resize(80, 6);
			expect(
				m.term
					.screen()
					.slice(0, 3)
					.map(r => r.trimEnd()),
			).toEqual(["second line here", "third line here", "fourth line here▏"]);
			// Click on visible row 0 col 7 ("line" on "second line here") must use cached width-80 layout.
			m.click(0, 7);
			expect(m.cursor()).toBe(draft.indexOf("second line here") + 7);
			// Wheel up must scroll from width-80 top=1 to top=0 ("zero one two...").
			m.wheel(0, 2, "wheel-up");
			expect(m.term.screen()[0]).toStartWith("zero one two");
		} finally {
			m.term.dispose();
		}
	});

	test("extreme narrow and short terminals handle click and wheel safely without no-op scroll churn", () => {
		const narrow = mountField("editor", "abcdef\n中文", { columns: 2, rows: 4, extra: { maxLines: 2 } });
		try {
			narrow.wheel(0, 0, "wheel-up");
			narrow.click(0, 0);
			expect(narrow.cursor()).toBeGreaterThanOrEqual(0);
		} finally {
			narrow.term.dispose();
		}

		const tiny = mountField("editor", "r0\nr1\nr2\nr3", { columns: 1, rows: 1, extra: { maxLines: 1 } });
		try {
			// maxLines=1, width=1: wheel-up steps 1 row per notch without stalling.
			const before = tiny.term.screen()[0];
			tiny.wheel(0, 0, "wheel-up");
			expect(tiny.term.screen()[0]).not.toBe(before);
			// Wheel all the way to top, then confirm redundant wheel-up skips scroll signal writes.
			for (let i = 0; i < 12; i++) tiny.wheel(0, 0, "wheel-up");
			const scroll = fieldScrollState(tiny.node);
			const atTop = scroll.peek();
			tiny.wheel(0, 0, "wheel-up");
			expect(scroll.peek()).toBe(atTop);
			// Clicking current caret (after multi-click window) and pressing left at start skip no-op scroll writes too.
			tiny.click(0, 0);
			const settled = scroll.peek();
			tiny.term.tick(600);
			tiny.click(0, 0);
			expect(scroll.peek()).toBe(settled);
			tiny.term.press("left");
			expect(scroll.peek()).toBe(settled);
		} finally {
			tiny.term.dispose();
		}
	});

	test("modal click emits mouse: true without duplicating host modal clamping, and wheel pin never revives after an external cursor round-trip", () => {
		const draft = Array.from({ length: 8 }, (_, i) => `row-${i}`).join("\n");
		const text = signal(draft);
		const cursor = signal(draft.length);
		const edits: Extract<UiEvent, { type: "edit" }>[] = [];
		const term = createTestTerminal(
			() => ({
				dock: (
					<editor
						text={text}
						cursor={cursor}
						maxLines={3}
						mode="NORMAL"
						onEdit={event => {
							edits.push(event);
							cursor.set(event.cursor);
						}}
					/>
				),
			}),
			{ columns: 12, rows: 4, theme },
		);
		try {
			const node = term.surface.dock()[0]!;
			term.focus(node);
			term.render();
			// Click inside row-7 emits `mouse: true` without creating a raw fieldSelection.
			term.mouse({ action: "press", button: "left", row: 2, col: 2, mods: [] });
			term.mouse({ action: "release", button: "left", row: 2, col: 2, mods: [] });
			expect(cursor()).toBe(draft.indexOf("row-7") + 2);
			expect(edits.at(-1)?.mouse).toBe(true);
			expect(node.fieldSelection?.anchor).toBeNull();
			// Clicking past end delegates modal clamping to the host (emits raw end offset with mouse: true).
			term.mouse({ action: "press", button: "left", row: 2, col: 10, mods: [] });
			term.mouse({ action: "release", button: "left", row: 2, col: 10, mods: [] });
			expect(cursor()).toBe(draft.length);
			expect(edits.at(-1)?.mouse).toBe(true);
			// Wheel up to top=0.
			for (let i = 0; i < 4; i++) {
				term.mouse({ action: "press", button: "wheel-up", row: 1, col: 1, mods: [] });
			}
			expect(term.screen()[0]).toBe("row-0");
			// Externally move cursor away and back to the exact same value within one frame (simulating Vim k then j).
			const saved = cursor();
			cursor.set(saved - 6);
			cursor.set(saved);
			term.render();
			// Viewport must snap back to the caret at row-7 and never revive the old wheel pin.
			expect(term.screen()[2]).toBe("row-7▏");
		} finally {
			term.dispose();
		}
	});

	test.each([
		["fullscreen", "input"],
		["fullscreen", "editor"],
		["inline", "input"],
		["inline", "editor"],
	] as const)(
		"%s mode supports drag selection and double-click selection inside a modal overlay %s without copying to OS clipboard",
		(screen, kind) => {
			const text = signal("hello world");
			const cursor = signal(text.peek().length);
			const copied: string[] = [];
			const onEdit = (event: Extract<UiEvent, { type: "edit" }>) => {
				if (event.len !== text().length) return;
				text.set(text().slice(0, event.from) + event.text + text().slice(event.to));
				cursor.set(event.cursor);
			};
			const term = createTestTerminal(
				() => ({
					...(screen === "fullscreen" ? { main: <rows lines={["background line"]} /> } : {}),
					dock: <text text="dock" />,
					layer: () => (
						<overlay modal>
							{kind === "input" ? (
								<input text={text} cursor={cursor} onEdit={onEdit} />
							) : (
								<editor text={text} cursor={cursor} onEdit={onEdit} />
							)}
						</overlay>
					),
				}),
				{
					columns: 30,
					rows: 6,
					theme,
					screen: () => screen,
					copySelection: selected => copied.push(selected),
				},
			);
			try {
				const overlay = term.surface.layer()[0]!;
				const target = overlay.children()[0]!;
				term.focus(target);
				term.render();
				const rows = term.screen();
				const row = rows.findIndex(line => line.includes("hello world"));
				expect(row).toBeGreaterThan(-1);
				const col0 = rows[row]!.indexOf("hello world");

				// Drag selection inside the modal overlay.
				term.mouse({ action: "press", button: "left", row, col: col0, mods: [] });
				term.mouse({ action: "drag", button: "left", row, col: col0 + 5, mods: [] });
				term.mouse({ action: "release", button: "left", row, col: col0 + 5, mods: [] });
				expect(cursor()).toBe(5);
				expect(target.fieldSelection?.anchor).toBe(0);
				expect(copied).toEqual([]);

				// Double-click selection inside the modal overlay.
				term.tick(600);
				term.mouse({ action: "press", button: "left", row, col: col0 + 7, mods: [] });
				term.mouse({ action: "release", button: "left", row, col: col0 + 7, mods: [] });
				term.mouse({ action: "press", button: "left", row, col: col0 + 7, mods: [] });
				term.mouse({ action: "release", button: "left", row, col: col0 + 7, mods: [] });
				expect(cursor()).toBe(11);
				expect(target.fieldSelection?.anchor).toBe(6);
				expect(copied).toEqual([]);
			} finally {
				term.dispose();
			}
		},
	);

	test("horizontally scrolled wide-character inputs align left glyph edges for cursor, click, double-click, drag, and left-arrow scroll", () => {
		// Pure CJK overflow: "中文测试甲乙" (12 cells + trailing bar = 13) in width 6 aligns past straddling '试' to col 8 ("甲乙▏").
		const cjk = mountField("input", "中文测试甲乙", { columns: 6, rows: 2 });
		try {
			expect(cjk.term.screen()[0]).toBe("甲乙▏");
			expect(cjk.term.cursor()).toEqual({ row: 0, col: 4 });

			// Exact column hits across both cells of '乙', trailing bar, and both cells of '甲'.
			cjk.click(0, 2);
			expect(cjk.cursor()).toBe(5);
			expect(cjk.term.cursor()).toEqual({ row: 0, col: 2 });
			expect(cjk.term.screen()[0]).toBe("甲乙");

			cjk.term.tick(600);
			cjk.click(0, 3);
			expect(cjk.cursor()).toBe(5);
			expect(cjk.term.cursor()).toEqual({ row: 0, col: 2 });
			expect(cjk.term.screen()[0]).toBe("甲乙");

			cjk.term.tick(600);
			cjk.click(0, 4);
			expect(cjk.cursor()).toBe(6);
			expect(cjk.term.cursor()).toEqual({ row: 0, col: 4 });
			expect(cjk.term.screen()[0]).toBe("甲乙▏");

			// Clicking col 0 ('甲') keeps the viewport steady at "甲乙" without jumping left to '试'.
			cjk.term.tick(600);
			cjk.click(0, 0);
			expect(cjk.cursor()).toBe(4);
			expect(cjk.term.cursor()).toEqual({ row: 0, col: 0 });
			expect(cjk.term.screen()[0]).toBe("甲乙");

			// Double-clicking col 0 ('甲') selects the visible word "甲乙".
			cjk.click(0, 0);
			expect(cjk.cursor()).toBe(6);
			expect(cjk.selected()).toBe("甲乙");
			expect(cjk.term.screen()[0]).toBe("甲乙▏");
			expect(cjk.term.cursor()).toEqual({ row: 0, col: 4 });

			// Dragging from col 0 ('甲') to col 2 ('乙') selects "甲" without shifting the viewport.
			cjk.term.tick(600);
			cjk.term.mouse({ action: "press", button: "left", row: 0, col: 0, mods: [] });
			cjk.term.mouse({ action: "drag", button: "left", row: 0, col: 2, mods: [] });
			cjk.term.mouse({ action: "release", button: "left", row: 0, col: 2, mods: [] });
			expect(cjk.cursor()).toBe(5);
			expect(cjk.selected()).toBe("甲");
			expect(cjk.term.screen()[0]).toBe("甲乙");

			// Dragging left past col 0 ('甲') shifts the pinned window left to reveal '试'.
			cjk.term.tick(600);
			cjk.term.mouse({ action: "press", button: "left", row: 0, col: 2, mods: [] });
			cjk.term.mouse({ action: "drag", button: "left", row: 0, col: -1, mods: [] });
			cjk.term.mouse({ action: "release", button: "left", row: 0, col: -1, mods: [] });
			expect(cjk.cursor()).toBe(3);
			expect(cjk.term.screen()[0]).toBe("试甲乙");
			expect(cjk.term.cursor()).toEqual({ row: 0, col: 0 });

			// Pressing left arrow clears the pointer pin, collapses the selection to offset 3,
			// and a second left arrow moves to offset 2 using plain caret-following scroll aligned to glyph edges.
			cjk.term.press("left");
			expect(cjk.cursor()).toBe(3);
			expect(cjk.term.screen()[0]).toBe("文测试");
			expect(cjk.term.cursor()).toEqual({ row: 0, col: 4 });
			cjk.term.press("left");
			expect(cjk.cursor()).toBe(2);
			expect(cjk.term.screen()[0]).toBe("中文测");
			expect(cjk.term.cursor()).toEqual({ row: 0, col: 4 });
			expect(cjk.copied).toEqual([]);
		} finally {
			cjk.term.dispose();
		}

		// Exact-width mixed CJK + ASCII: "中文ab" (6 cells + trailing bar = 7) in width 6 aligns past '中' to col 2 ("文ab▏").
		const mixed = mountField("input", "中文ab", { columns: 6, rows: 2 });
		try {
			expect(mixed.term.screen()[0]).toBe("文ab▏");
			expect(mixed.term.cursor()).toEqual({ row: 0, col: 4 });

			// Click 'a', 'b', end, and col 0 ('文') with exact cursor alignment and steady viewport.
			mixed.click(0, 2);
			expect(mixed.cursor()).toBe(2);
			expect(mixed.term.cursor()).toEqual({ row: 0, col: 2 });
			expect(mixed.term.screen()[0]).toBe("文ab");

			mixed.term.tick(600);
			mixed.click(0, 3);
			expect(mixed.cursor()).toBe(3);
			expect(mixed.term.cursor()).toEqual({ row: 0, col: 3 });
			expect(mixed.term.screen()[0]).toBe("文ab");

			mixed.term.tick(600);
			mixed.click(0, 4);
			expect(mixed.cursor()).toBe(4);
			expect(mixed.term.cursor()).toEqual({ row: 0, col: 4 });
			expect(mixed.term.screen()[0]).toBe("文ab▏");

			mixed.term.tick(600);
			mixed.click(0, 0);
			expect(mixed.cursor()).toBe(1);
			expect(mixed.term.cursor()).toEqual({ row: 0, col: 0 });
			expect(mixed.term.screen()[0]).toBe("文ab");

			// Double-click col 0 ('文') selects "中文"; double-click col 2 ('a') selects "ab".
			mixed.click(0, 0);
			expect(mixed.selected()).toBe("中文");
			expect(mixed.cursor()).toBe(2);
			expect(mixed.term.cursor()).toEqual({ row: 0, col: 2 });

			mixed.term.tick(600);
			mixed.click(0, 2);
			mixed.click(0, 2);
			expect(mixed.selected()).toBe("ab");
			expect(mixed.cursor()).toBe(4);
			expect(mixed.term.cursor()).toEqual({ row: 0, col: 4 });

			// Drag from col 0 ('文') to col 3 ('b') selects "文a".
			mixed.term.tick(600);
			mixed.term.mouse({ action: "press", button: "left", row: 0, col: 0, mods: [] });
			mixed.term.mouse({ action: "drag", button: "left", row: 0, col: 2, mods: [] });
			mixed.term.mouse({ action: "drag", button: "left", row: 0, col: 3, mods: [] });
			mixed.term.mouse({ action: "release", button: "left", row: 0, col: 3, mods: [] });
			expect(mixed.selected()).toBe("文a");
			expect(mixed.cursor()).toBe(3);
			expect(mixed.term.screen()[0]).toBe("文ab");

			// Left arrow from col 0 ('文') clears the pointer pin and reveals "中文ab".
			mixed.term.tick(600);
			mixed.click(0, 0);
			expect(mixed.cursor()).toBe(1);
			mixed.term.press("left");
			expect(mixed.cursor()).toBe(0);
			expect(mixed.term.screen()[0]).toBe("中文ab");
			expect(mixed.term.cursor()).toEqual({ row: 0, col: 0 });
			expect(mixed.copied).toEqual([]);
		} finally {
			mixed.term.dispose();
		}
	});

	test("external draft replacement or modal switch mid-drag cancels drag without out-of-bounds anchor or copy", () => {
		const text = signal("hello world very long");
		const cursor = signal(text.peek().length);
		const mode = signal<string | undefined>(undefined);
		const copied: string[] = [];
		const onEdit = (event: Extract<UiEvent, { type: "edit" }>) => {
			if (event.len !== text().length) return;
			text.set(text().slice(0, event.from) + event.text + text().slice(event.to));
			cursor.set(event.cursor);
		};
		const term = createTestTerminal(
			() => ({
				dock: <editor text={text} cursor={cursor} mode={mode} onEdit={onEdit} />,
			}),
			{
				columns: 30,
				rows: 4,
				theme,
				copySelection: selected => copied.push(selected),
			},
		);
		try {
			const editor = term.surface.dock()[0]!;
			term.focus(editor);
			term.render();

			// 1. Plain left press followed by async draft replacement cancels drag on subsequent drag/release.
			term.mouse({ action: "press", button: "left", row: 0, col: 15, mods: [] });
			text.set("hi");
			cursor.set(2);
			term.render();
			term.mouse({ action: "drag", button: "left", row: 0, col: 0, mods: [] });
			term.mouse({ action: "release", button: "left", row: 0, col: 0, mods: [] });
			expect(cursor()).toBe(2);
			expect(editor.fieldSelection?.anchor).toBeNull();
			expect(copied).toEqual([]);
			term.type("!");
			expect(text()).toBe("hi!");

			// 2. Active drag selection followed by async draft replacement before release cancels cleanly.
			text.set("hello world very long");
			cursor.set(21);
			term.render();
			term.tick(600);
			term.mouse({ action: "press", button: "left", row: 0, col: 15, mods: [] });
			term.mouse({ action: "drag", button: "left", row: 0, col: 10, mods: [] });
			expect(editor.fieldSelection?.anchor).toBe(15);
			text.set("hi");
			cursor.set(2);
			term.render();
			term.mouse({ action: "release", button: "left", row: 0, col: 0, mods: [] });
			expect(cursor()).toBe(2);
			expect(editor.fieldSelection?.anchor).toBeNull();
			expect(copied).toEqual([]);

			// 3. Shift+click drag followed by async draft replacement cancels cleanly.
			text.set("hello world very long");
			cursor.set(15);
			term.render();
			term.tick(600);
			term.mouse({ action: "press", button: "left", row: 0, col: 10, mods: ["shift"] });
			expect(editor.fieldSelection?.anchor).toBe(15);
			text.set("hi");
			cursor.set(2);
			term.render();
			term.mouse({ action: "drag", button: "left", row: 0, col: 0, mods: [] });
			term.mouse({ action: "release", button: "left", row: 0, col: 0, mods: [] });
			expect(cursor()).toBe(2);
			expect(editor.fieldSelection?.anchor).toBeNull();
			expect(copied).toEqual([]);

			// 4. Switching to a modal mode mid-drag cancels drag without updating cursor or copying.
			text.set("hello world very long");
			cursor.set(21);
			term.render();
			term.tick(600);
			term.mouse({ action: "press", button: "left", row: 0, col: 10, mods: [] });
			term.mouse({ action: "drag", button: "left", row: 0, col: 15, mods: [] });
			mode.set("NORMAL");
			term.render();
			term.mouse({ action: "drag", button: "left", row: 0, col: 2, mods: [] });
			term.mouse({ action: "release", button: "left", row: 0, col: 2, mods: [] });
			expect(cursor()).toBe(15);
			expect(editor.fieldSelection?.anchor).toBeNull();
			expect(copied).toEqual([]);

			// 5. Out-of-bounds anchor passed into moveTo via Shift+motion is clamped to [0, text.length].
			mode.set(undefined);
			text.set("hi");
			cursor.set(1);
			term.render();
			editor.fieldSelection!.anchor = 99;
			term.press("shift+left");
			expect(cursor()).toBe(0);
			expect(editor.fieldSelection?.anchor).toBe(2);
		} finally {
			term.dispose();
		}
	});

	test("sameBlock keeps ancestor blocks cached across unchanged editor repaints and measuring passes do not clobber presented geometry", () => {
		const text = signal("alpha beta\ngamma delta");
		const cursor = signal(text.peek().length);
		const tag = signal("a");
		const term = createTestTerminal(
			() => ({
				dock: (
					<col>
						<editor text={text} cursor={cursor} term={{ placeholder: tag() }} />
					</col>
				),
			}),
			{ columns: 30, rows: 4, theme },
		);
		try {
			const container = term.surface.dock()[0]!;
			const editor = container.children()[0]!;
			const env = term.backend.environment;
			term.focus(editor);
			term.render();
			const beforeContainer = paintNode(env, container, 30);
			expect(lastPaintedField(editor)?.wrapWidth).toBe(30);

			// Change a prop that triggers paintField recompute while leaving rows, cursor, and geometry identical
			// (placeholder is unused when text is non-empty). Ancestor <col> block must short-circuit via sameBlock.
			tag.set("b");
			const afterContainer = paintNode(env, container, 30);
			expect(afterContainer).toBe(beforeContainer);

			// Measuring paintNode at another width must not overwrite the presented frame's lastPaintedField.
			paintNode(env, editor, 8);
			expect(lastPaintedField(editor)?.wrapWidth).toBe(30);
		} finally {
			term.dispose();
		}
	});

	test("shift+arrow keyboard selection keeps its anchor on async onEdit hosts", () => {
		const text = signal("hello world");
		const cursor = signal(5);
		const pending: Extract<UiEvent, { type: "edit" }>[] = [];
		const term = createTestTerminal(
			() => ({
				dock: (
					<editor
						text={text}
						cursor={cursor}
						onEdit={event => {
							// Defer applying the edit (simulates an async host whose props update after emitEdit returns).
							pending.push(event);
						}}
					/>
				),
			}),
			{ columns: 20, rows: 3, theme },
		);
		try {
			const editor = term.surface.dock()[0]!;
			term.focus(editor);
			term.render();
			term.press("shift+left");
			expect(pending).toHaveLength(1);
			expect(pending[0]?.cursor).toBe(4);
			expect(pending[0]?.mouse).toBeUndefined();
			// moveTo must not drop the keyboard selection anchor merely because props.cursor has not updated yet.
			expect(editor.fieldSelection?.anchor).toBe(5);
		} finally {
			term.dispose();
		}
	});
});
