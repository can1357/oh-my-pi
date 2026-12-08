/**
 * `inputLine` windows a one-line field around its caret: the graphemes before
 * the caret that fit, the caret cell, and what fits after it, at a cost bound
 * by the visible width rather than the text's length.
 */
import { afterEach, expect, test, vi } from "bun:test";
import { inputLine } from "../../src/term/painters/prefs";

const caret = (cell: string) => `\x1b[7m${cell}\x1b[27m`;
const LETTERS = "abcdefghijklmnopqrstuvwxyz";
const CJK = "日本語テキスト入力";

test.each([
	["a caret at the end scrolls the start off", LETTERS, LETTERS.length, 12, "> ", `> rstuvwxyz${caret(" ")}`],
	["a caret mid-text keeps the cells before it", LETTERS, 13, 12, "> ", `> efghijklm${caret("n")}`],
	["a caret near the start shows the text after it", LETTERS, 3, 12, "> ", `> abc${caret("d")}efghij`],
	["wide graphemes fill the window two cells each", CJK, CJK.length, 9, "", `スト入力${caret(" ")}`],
	["a wide grapheme straddling the edge is left out", CJK, 1, 7, "", `日${caret("本")}語 `],
	["a wide caret mid-text", CJK, 4, 7, "", `語テ${caret("キ")} `],
] as const)("%s", (_name, text, cursor, width, prompt, expected) => {
	expect(inputLine(text, cursor, width, prompt)).toBe(expected);
});

afterEach(() => {
	vi.restoreAllMocks();
});

test("a megabyte of text costs grapheme lookups bound by the width, wherever the caret is", () => {
	const text = "x".repeat(1 << 20);
	const width = 80;
	// Every grapheme `inputLine` reads is one `Intl.Segments#containing` lookup.
	const containing = vi.spyOn(Object.getPrototypeOf(new Intl.Segmenter().segment("")), "containing");
	for (const cursor of [text.length, text.length >> 1, 0]) {
		containing.mockClear();
		const line = inputLine(text, cursor, width);
		// Nonzero: the spy sees the lookups, so the bound is not vacuous.
		expect(containing.mock.calls.length).toBeGreaterThan(0);
		expect(containing.mock.calls.length).toBeLessThanOrEqual(2 * width + 4);
		expect(line).toContain(caret(cursor === text.length ? " " : "x"));
	}
});
