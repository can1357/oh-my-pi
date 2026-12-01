import { describe, expect, it } from "bun:test";
import { visibleWidth, wrap, wrapBeside, wrapChars, wrapHanging } from "@oh-my-pi/pi-tui/text/width";

const UNDERLINE_ON = "\x1b[4m";
const UNDERLINE_OFF = "\x1b[24m";

describe("wrap", () => {
	it("wraps by words within the width, one row per line break", () => {
		const rows = wrap("hello world this is a test", 10);
		expect(rows.length).toBeGreaterThan(1);
		for (const row of rows) expect(visibleWidth(row)).toBeLessThanOrEqual(10);
		expect(wrap("a\n\nb", 10)).toEqual(["a", "", "b"]);
		expect(wrap("", 10)).toEqual([""]);
		expect(wrap("x", 0)).toEqual([]);
	});

	it("hard-breaks words longer than a row and breaks between CJK ideographs", () => {
		expect(wrap("aaaaaaaaaaaaaaaaaaaaa bb", 8)).toEqual(["aaaaaaaa", "aaaaaaaa", "aaaaa bb"]);
		expect(wrap("日本語のテキストです", 5)).toEqual(["日本", "語の", "テキ", "スト", "です"]);
	});

	it("never exceeds the width with trailing whitespace", () => {
		expect(visibleWidth(wrap("  ", 1)[0]!)).toBeLessThanOrEqual(1);
	});

	it.each([
		[4, 24],
		[9, 29],
		[7, 27],
	])("stops terminal attribute %s at row ends without dropping colors", (open, close) => {
		const fg = "\x1b[38;5;196m";
		const bg = "\x1b[48;5;236m";
		const rows = wrap(`${fg}${bg}prefix \x1b[${open}mabcdefghijklmno\x1b[${close}m suffix\x1b[0m`, 10);
		expect(rows.map(row => Bun.stripANSI(row))).toEqual(["prefix", "abcdefghij", "klmno", "suffix"]);
		expect(rows[0]).not.toContain(`\x1b[${open}m`);
		expect(rows[1]).toEndWith(`\x1b[${close}m`);
		for (const row of rows) {
			expect(row).toContain("38;5;196");
			expect(row).toContain("48;5;236");
		}
	});

	it("does not retain styled trailing spaces before an attribute reset", () => {
		expect(wrap(`${UNDERLINE_ON}underlined text here ${UNDERLINE_OFF}more`, 18)[0]).not.toContain(
			` ${UNDERLINE_OFF}`,
		);
	});
});

describe("wrapChars", () => {
	it("hard-wraps at exact columns keeping every space", () => {
		expect(wrapChars("ab cd ef", 3)).toEqual(["ab ", "cd ", "ef"]);
		expect(wrapChars("a\n\nb", 4)).toEqual(["a", "", "b"]);
	});

	it("never splits a wide grapheme; one wider than the row gets its own row", () => {
		expect(wrapChars("a日本", 2)).toEqual(["a", "日", "本"]);
		expect(wrapChars("日x", 1)).toEqual(["日", "x"]);
	});

	it("keeps styles open across rows", () => {
		const rows = wrapChars("\x1b[31mabcdef", 3);
		expect(rows).toHaveLength(2);
		expect(rows[1]!.startsWith("\x1b[31m")).toBe(true);
	});
});

describe("hanging wraps", () => {
	it("indents continuation rows under the line's own leading whitespace", () => {
		expect(wrapHanging("    one two three four five six", 16)).toEqual([
			"    one two",
			"    three four",
			"    five six",
		]);
		expect(wrapHanging("\tone two three four", 12)).toEqual(["\tone two", "   three", "   four"]);
	});

	it("hangs after an explicit number of cells", () => {
		expect(wrapHanging("1. alpha beta gamma delta", 12, 3)).toEqual(["1. alpha", "   beta", "   gamma", "   delta"]);
	});

	it("falls back to a plain wrap when the hang would take over half the row", () => {
		expect(wrapHanging("          alpha beta", 12)).toEqual(wrap("          alpha beta", 12));
		expect(wrapHanging("  short", 20)).toEqual(["  short"]);
	});

	it("wraps content beside a prefix with a custom continuation", () => {
		expect(wrapBeside(" 12│", "alpha beta gamma", 10, "   │")).toEqual([" 12│alpha", "   │beta", "   │gamma"]);
		expect(wrapBeside("- ", "alpha beta", 7)).toEqual(["- alpha", "  beta"]);
	});
});
