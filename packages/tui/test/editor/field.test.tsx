/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, test } from "bun:test";
import { createRoot, type KeyEvent, signal, type UiEvent, type UiNode } from "../../src";
import type { MouseEvent } from "../../src/driver/contract";
import { columnOf, type EditorProps, graphemes, lastLayout, layoutText, rowOf } from "../../src/term/painters/editor";
import { type Block, type Hit, paintNode, staticEnvironment } from "../../src/term/paint";
import { setWidgetKeymap } from "../../src/term/keymap";
import { widgetContext, widgetFor } from "../../src/term/widgets";
import { plainRows } from "../../src/testing/cells";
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
	/** A press of `button` at cell (`row`, `col`) of the last painted block; true when the field took it. */
	mouse(button: MouseEvent["button"], row: number, col: number): boolean;
	/** Strike `hit` directly at relative cell (`row`, `col`) (a captured or caller-supplied hit). */
	mouseHit(hit: Hit, row: number, col: number, button?: MouseEvent["button"]): boolean;
	/** The painted block at `width` (and `height`), hits included. */
	block(width: number, height?: number): Block;
	/** Replace the text (and the caret, when given) as a program-side change would. */
	setText(value: string, caretAt?: number): void;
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
					<input text={text} cursor={caret} onEdit={onEdit} onUndo={() => state.undos++} {...extra} />
				)}
			</col>
		) as UiNode;
		const target = node.children()[0]!;
		const env = staticEnvironment(theme, { focus: target });
		const cx = widgetContext([node, target], { focus: () => {}, pageRows: 10 });
		const widget = widgetFor(target)!;
		let painted: Block | undefined;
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
			mouse(button: MouseEvent["button"], row: number, col: number) {
				const hit = painted?.hits?.find(h => row >= h.row && row < h.row + h.height);
				if (!hit) return false;
				const at = { row: row - hit.row, col: col - hit.col };
				return widget.mouse!(target, { row, col, button, action: "press", mods: [] }, at, cx, hit);
			},
			mouseHit(hit: Hit, row: number, col: number, button: MouseEvent["button"] = "left") {
				return widget.mouse!(
					target,
					{ row: hit.row + row, col: hit.col + col, button, action: "press", mods: [] },
					{ row, col },
					cx,
					hit,
				);
			},
			block(width: number, height?: number) {
				painted = paintNode(env, target, width, height);
				return painted;
			},
			setText(value: string, caretAt?: number) {
				text.set(value);
				if (caretAt !== undefined) caret.set(caretAt);
			},
			rows(width: number) {
				painted = paintNode(env, target, width);
				return plainRows([...painted.rows]);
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

describe("mouse", () => {
	const clicks = (text: string, width: number, extra: Partial<EditorProps> = {}): Field => {
		const f = field("editor", text, 0, { ...extra, term: { ...extra.term, hits: true } });
		f.rows(width);
		return f;
	};
	const clickAt = (f: Field, row: number, col: number): number => {
		expect(f.mouse("left", row, col)).toBe(true);
		return f.cursor();
	};
	test.each([
		["hello world", 4],
		// A wide grapheme does not fit the row's last cell: the row ends a cell short.
		["中文测试 abc", 5],
		// A tab draws as spaces; a decomposed accent is one grapheme.
		["a\tb e\u0301", 8],
		["a👨‍👩‍👧b c", 3],
		// A word wider than the row breaks by graphemes.
		[`${"x".repeat(30)} lorem ipsum dolor`, 8],
	] as const)("a click on any cell of a grapheme in %p at width %d puts the caret before it", (text, width) => {
		const f = clicks(text, width);
		const rows = lastLayout(f.node);
		for (const [r, row] of rows.entries())
			for (const g of graphemes(text, row.start, row.textEnd)) {
				const col = columnOf(text, row, g.at);
				for (let c = col; c < col + g.width; c++) expect(clickAt(f, r, c)).toBe(g.at);
			}
	});
	test("past a row's end is that row's end; the prompt is its start", () => {
		const f = clicks("alpha beta gamma\nabcdefgh", 12, { prompt: "> " });
		// The soft-wrapped row's end keeps the caret on it; a word broken mid-row keeps it on its last grapheme.
		expect([clickAt(f, 0, 30), clickAt(f, 1, 30), clickAt(f, 1, 0)]).toEqual([10, 16, 11]);
		const word = clicks("abcdefgh", 3);
		expect(word.rows(3)).toEqual(["abc", "def", "gh"]);
		expect(clickAt(word, 0, 30)).toBe(2);
	});
	test("a click from a size shown again from cache declines; at the last painted size it maps", () => {
		const text = "alpha beta gamma delta";
		const f = clicks(text, 12);
		expect(f.rows(12)).toEqual(["alpha beta", "gamma delta"]);
		f.rows(8);
		expect(f.rows(12)).toEqual(["alpha beta", "gamma delta"]);
		// Shown again from cache without repainting: the last paint was width 8, so this hit is stale.
		expect(f.mouse("left", 1, 0)).toBe(true);
		expect(f.cursor()).toBe(0);
		f.setText(text, 1);
		f.rows(12);
		expect(clickAt(f, 1, 0)).toBe(11);
	});
	test("painting at another width and back, a click keeps the window where it was aimed", () => {
		const text = "x".repeat(30);
		const f = field("editor", text, 0, { maxLines: 2, term: { hits: true } });
		expect(f.rows(10)).toEqual(["x".repeat(10), "x".repeat(10)]);
		f.rows(5);
		f.setText(text, 1);
		expect(f.rows(10)).toEqual(["x".repeat(10), "x".repeat(10)]);
		expect(clickAt(f, 1, 0)).toBe(10);
		expect(f.rows(10)).toEqual(["x".repeat(10), "x".repeat(10)]);
	});
	test("labels, chips and hidden text map by the cells drawn", () => {
		const at = (text: string, decor: NonNullable<EditorProps["term"]>["decor"], col: number): number =>
			clickAt(clicks(text, 40, { term: { decor } }), 0, col);
		// A label or a chip drawn whole lands on its nearer edge, by the clicked cell; cells after a label map past it.
		const label = [{ from: 4, to: 14, label: "IMG" }];
		expect([4, 6, 8].map(col => at("see [Image #1] now", label, col))).toEqual([4, 14, 15]);
		const chip = [{ from: 4, to: 14, whole: true }];
		expect([6, 11, 15].map(col => at("see [Image #1] now", chip, col))).toEqual([4, 14, 15]);
		// The caret sits inside this chip (offset 0), so it draws plain and clicks map per grapheme.
		expect([2, 4].map(col => at("abc界d z", [{ from: 0, to: 5, whole: true }], col))).toEqual([2, 3]);
		// Hidden text takes no cells.
		expect(at("abc", [{ from: 0, to: 1, s: "hide" }], 0)).toBe(1);
	});
	test("the wheel scrolls a field taller than its window and leaves the caret; a caret move follows it again", () => {
		const f = field("editor", "1\n2\n3\n4\n5", 9, { maxLines: 2, term: { hits: true } });
		expect(f.rows(10)).toEqual(["4", "5▏"]);
		// Two ticks before the next paint add up.
		expect(f.mouse("wheel-up", 0, 0)).toBe(true);
		expect(f.mouse("wheel-up", 0, 0)).toBe(true);
		expect(f.rows(10)).toEqual(["2", "3"]);
		expect(f.cursor()).toBe(9);
		// A click lands on the scrolled row and keeps the window.
		f.mouse("left", 1, 0);
		expect(f.cursor()).toBe(4);
		expect(f.rows(10)).toEqual(["2", "3"]);
		f.mouse("wheel-up", 0, 0);
		f.mouse("wheel-up", 0, 0);
		expect(f.rows(10)).toEqual(["1", "2"]);
		f.press("right");
		expect(f.rows(10)).toEqual(["2", "3▏"]);
		// Moving the caret back where the wheel left it does not bring that window back.
		f.press("left");
		expect(f.rows(10)).toEqual(["2", "3"]);
		// Nor does the same draft coming back after an edit that made it fit.
		f.mouse("wheel-up", 0, 0);
		expect(f.rows(10)).toEqual(["1", "2"]);
		f.press("super+a");
		f.press("backspace");
		expect(f.rows(10)).toEqual(["▏"]);
		f.paste("1\n2\n3\n4\n5");
		f.press("up");
		f.press("up");
		f.press("home");
		expect(f.cursor()).toBe(4);
		expect(f.rows(10)).toEqual(["3", "4"]);
		// A field that fits leaves the wheel to what is under it.
		const short = field("editor", "a\nb", 3, { maxLines: 5, term: { hits: true } });
		short.rows(10);
		expect(short.mouse("wheel-up", 0, 0)).toBe(false);
	});
	test("a caller-supplied hit moves the caret by the last layout; a stale painted view declines and is consumed", () => {
		const plain = field("editor", "alpha beta gamma", 0);
		plain.rows(12);
		const hit: Hit = { node: plain.node, row: 0, col: 0, width: 12, height: 1, item: "caller" };
		expect(plain.mouseHit(hit, 1, 2)).toBe(true);
		expect(plain.cursor()).toBe(13);
		expect(plain.mouseHit(hit, 0, 0, "wheel-up")).toBe(false);
		const f = clicks("alpha beta", 20);
		expect(clickAt(f, 0, 3)).toBe(3);
		f.setText("alpha beta gamma");
		// The painted view is for the old text: consumed, nothing moves.
		expect(f.mouse("left", 0, 0)).toBe(true);
		expect(f.cursor()).toBe(3);
		expect(f.mouse("wheel-down", 0, 0)).toBe(false);
	});
	test("a click on a row a wrapped chip is cut by is consumed and moves nothing; caret in the fragment maps plain", () => {
		const wrapped = clicks("abcdefghij", 4, { term: { decor: [{ from: 2, to: 8, whole: true }] } });
		// Rows are "abcd", "efgh", "ij"; the chip is cut by the first two rows, so both decline whole.
		expect(wrapped.mouse("left", 0, 0)).toBe(true);
		expect(wrapped.cursor()).toBe(0);
		expect(wrapped.mouse("left", 0, 3)).toBe(true);
		expect(wrapped.cursor()).toBe(0);
		expect(wrapped.mouse("left", 1, 0)).toBe(true);
		expect(wrapped.cursor()).toBe(0);
		expect(clickAt(wrapped, 2, 0)).toBe(8);
		// The caret sits in the fragment on the first row (offset 3): that row maps per grapheme.
		const inFragment = field("editor", "abcdefghij", 3, {
			term: { hits: true, decor: [{ from: 2, to: 8, whole: true }] },
		});
		inFragment.rows(4);
		expect([clickAt(inFragment, 0, 0), clickAt(inFragment, 0, 3)]).toEqual([0, 3]);
		expect(inFragment.mouse("left", 1, 0)).toBe(true);
		expect(inFragment.cursor()).toBe(3);
		const inside = field("editor", "see [Image #1] now", 10, {
			term: { hits: true, decor: [{ from: 4, to: 14, whole: true }] },
		});
		inside.rows(40);
		// The caret sits in the chip, so it draws plain: clicks land on the grapheme, not the nearer edge.
		expect([clickAt(inside, 0, 6), clickAt(inside, 0, 11)]).toEqual([6, 11]);
	});
	test("past the end of a soft row ending flush in a chip or label is its last grapheme", () => {
		const chip = field("editor", "abcdefgh", 8, { term: { hits: true, decor: [{ from: 0, to: 4, whole: true }] } });
		chip.rows(4);
		expect(clickAt(chip, 0, 30)).toBe(3);
		const label = field("editor", "abcdefgh", 8, { term: { hits: true, decor: [{ from: 0, to: 4, label: "IMG" }] } });
		label.rows(4);
		expect(clickAt(label, 0, 30)).toBe(3);
	});
	test("hidden ranges follow the resolved style, not the raw decor list", () => {
		const shown = clicks("abc", 10, {
			term: {
				decor: [
					{ from: 0, to: 3, s: "strong" },
					{ from: 0, to: 1, s: "hide" },
				],
			},
		});
		// "strong" wins for "a", so it is drawn and a click on its cell lands on it.
		expect(clickAt(shown, 0, 0)).toBe(0);
		const hiddenFirst = clicks("abc", 10, {
			term: {
				decor: [
					{ from: 0, to: 1, s: "hide" },
					{ from: 0, to: 3, s: "strong" },
				],
			},
		});
		expect(clickAt(hiddenFirst, 0, 0)).toBe(1);
	});
	test("a captured hit from an older paint size is stale: consumed and moves nothing", () => {
		const f = clicks("alpha beta gamma delta", 10);
		const aHits = f.block(10).hits!;
		f.block(11);
		expect(f.mouseHit(aHits[1]!, 0, 0)).toBe(true);
		expect(f.cursor()).toBe(0);
		expect(f.mouseHit(aHits[1]!, 0, 0, "wheel-down")).toBe(false);
	});
	test("a wheel tick that cannot move the window falls through", () => {
		const f = field("editor", "1\n2\n3\n4\n5", 9, { maxLines: 2, term: { hits: true } });
		f.rows(10);
		expect(f.mouse("wheel-down", 0, 0)).toBe(false);
		expect(f.mouse("wheel-up", 0, 0)).toBe(true);
		expect(f.rows(10)).toEqual(["3", "4"]);
		expect(f.mouse("wheel-up", 0, 0)).toBe(true);
		expect(f.rows(10)).toEqual(["2", "3"]);
		expect(f.mouse("wheel-up", 0, 0)).toBe(true);
		expect(f.rows(10)).toEqual(["1", "2"]);
		expect(f.mouse("wheel-up", 0, 0)).toBe(false);
	});
	test("after a resize grows the window, the first wheel tick clamps the held top before ticking", () => {
		const f = field("editor", "1\n2\n3\n4\n5\n6", 11, { maxLines: 10, term: { hits: true } });
		f.block(10, 2);
		expect(f.mouse("wheel-up", 0, 0)).toBe(true);
		expect(plainRows([...f.block(10, 4).rows])).toEqual(["3", "4", "5", "6▏"]);
		// The held top (3) is past the grown window's end (2): wheel-down only clamps back, so it falls through.
		expect(f.mouse("wheel-down", 0, 0)).toBe(false);
		expect(f.cursor()).toBe(11);
		expect(plainRows([...f.block(10, 4).rows])).toEqual(["3", "4", "5", "6▏"]);
	});
	test("a wheel scroll does not come back after the wrap width changes away and back", () => {
		const f = field("editor", "1\n2\n3\n4\n5", 9, { maxLines: 2, term: { hits: true } });
		f.rows(10);
		expect(f.mouse("wheel-up", 0, 0)).toBe(true);
		// At another wrap width the window follows the caret again, releasing the hold.
		expect(f.rows(20)).toEqual(["4", "5▏"]);
		expect(f.rows(10)).toEqual(["4", "5▏"]);
	});
	test("an input with term.hits paints no row hits", () => {
		const f = field("input", "abcdefghij", 10, { term: { hits: true } });
		expect(f.block(5).hits).toBeUndefined();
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
