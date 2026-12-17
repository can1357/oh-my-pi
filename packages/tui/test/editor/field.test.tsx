/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, test } from "bun:test";
import { createRoot, type KeyEvent, signal, type UiEvent, type UiNode } from "../../src";
import { type EditorProps, lastLayout, layoutText, rowOf } from "../../src/term/painters/editor";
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
	test("reports only the ghost text cells in the presented frame, not a measurement, cover or ellipsis", () => {
		const painted: unknown[][] = [];
		const covered = signal(false);
		let editor!: UiNode;
		const term = createTestTerminal(
			() => {
				editor = (<editor text="a" ghost="界xy" onGhostPaint={(...args) => painted.push(args)} />) as UiNode;
				paintNode(staticEnvironment(theme, { focus: editor }), editor, 20);
				return { dock: editor, layer: () => covered() && <rows lines={["cover"]} /> };
			},
			{ columns: 2, rows: 1 },
		);
		try {
			term.focus(editor);
			expect(term.screen()).toEqual(["a▏"]);
			term.resize(3, 1);
			expect(term.screen()).toEqual(["a▏…"]);
			covered.set(true);
			term.resize(5, 1);
			expect(term.screen()).toEqual(["cover"]);
			expect(painted).toEqual([]);
			covered.set(false);
			term.render();
			expect(term.screen()).toEqual(["a▏界…"]);
			expect(painted).toEqual([["界xy"]]);
			term.resize(6, 1);
			expect(term.screen()).toEqual(["a▏界xy"]);
			expect(painted).toEqual([["界xy"], ["界xy"]]);
		} finally {
			term.dispose();
		}
	});

	test("counts only ghost cells remaining beside a centered sheet", () => {
		const painted: string[] = [];
		const ghost = signal("abcdefghij");
		let editor!: UiNode;
		const term = createTestTerminal(
			() => {
				editor = (<editor text="a" ghost={ghost} onGhostPaint={text => painted.push(text)} />) as UiNode;
				return { dock: editor, layer: <overlay size="sm" /> };
			},
			{ columns: 12, rows: 3 },
		);
		try {
			term.focus(editor);
			expect(term.screen()[0]).toMatch(/^a▏a.*hij$/);
			expect(painted).toEqual(["abcdefghij"]);
			ghost.set(" abc");
			term.render();
			expect(painted).toEqual(["abcdefghij"]);
		} finally {
			term.dispose();
		}
	});

	test("positions a ghost after the entire recording glyph inside a sheet", () => {
		const painted: string[] = [];
		let editor!: UiNode;
		const term = createTestTerminal(
			() => {
				editor = (
					<editor text="a" term={{ caretGlyph: "MIC" }} ghost="xy" onGhostPaint={text => painted.push(text)} />
				) as UiNode;
				return { layer: <overlay term={{ width: "full" }}>{editor}</overlay> };
			},
			{ columns: 8, rows: 3 },
		);
		try {
			term.focus(editor);
			expect(term.screen().join("")).toContain("aMIC");
			expect(painted).toEqual([]);
			term.resize(10, 3);
			expect(term.screen().join("")).toContain("aMICxy");
			expect(term.cursor()).toBeNull();
			expect(painted).toEqual(["xy"]);
		} finally {
			term.dispose();
		}
	});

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
