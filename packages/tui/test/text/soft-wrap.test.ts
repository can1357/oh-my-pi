import { describe, expect, it } from "bun:test";
import {
	SOFT_WRAP_JOIN,
	SOFT_WRAP_SPACE,
	SOFT_WRAP_START,
	softWrapRow,
	stripSoftWrapMarks,
	wrapSoft,
} from "../../src/text/soft-wrap";

describe("wrapSoft", () => {
	it("marks a break that replaced a space", () => {
		expect(wrapSoft("hello world", 5)).toEqual([`hello${SOFT_WRAP_SPACE}`, `${SOFT_WRAP_START}world`]);
	});

	it("marks a word cut mid-way so a copy rejoins it without a space", () => {
		const rows = wrapSoft("aaaaaaaaaaaaaaaaaaaaa bb", 8);
		expect(rows[0]!.endsWith(SOFT_WRAP_JOIN)).toBe(true);
		expect(rows[1]!.endsWith(SOFT_WRAP_JOIN)).toBe(true);
		expect(rows[1]!.startsWith(SOFT_WRAP_START)).toBe(true);
		expect(rows[2]!.startsWith(SOFT_WRAP_START)).toBe(true);
		expect(rows.map(stripSoftWrapMarks)).toEqual(["aaaaaaaa", "aaaaaaaa", "aaaaa bb"]);
	});

	it("keeps the space before a word that is itself cut", () => {
		const rows = wrapSoft("foo aaaaaaaaaaaa", 8);
		expect(rows[0]!.endsWith(SOFT_WRAP_SPACE)).toBe(true);
		expect(rows.map(stripSoftWrapMarks).join("")).toContain("foo");
	});

	it("treats a tab at the break as whitespace, not a cut word", () => {
		const rows = wrapSoft("a\tb cc dd ee", 4);
		expect(rows[0]!.endsWith(SOFT_WRAP_SPACE)).toBe(true);
	});

	it("leaves hard breaks unmarked", () => {
		expect(wrapSoft("a\n\nb", 10)).toEqual(["a", "", "b"]);
		expect(wrapSoft("one two three\nfour", 7).filter(row => row.includes("four"))).toEqual(["four"]);
	});

	it("tracks marks through styled text", () => {
		const rows = wrapSoft("\x1b[1mhello world\x1b[22m", 5);
		expect(rows.map(row => Bun.stripANSI(stripSoftWrapMarks(row)))).toEqual(["hello", "world"]);
		expect(softWrapRow(rows[1]!)).toEqual({ start: 0, end: undefined, joiner: "" });
	});
});

describe("softWrapRow", () => {
	it("reports offsets into the visible text, after the row's indent", () => {
		expect(softWrapRow(`  ${SOFT_WRAP_START}\x1b[1mabc\x1b[22m${SOFT_WRAP_SPACE}   `)).toEqual({
			start: 2,
			end: 5,
			joiner: " ",
		});
		expect(softWrapRow(`ab${SOFT_WRAP_JOIN}`)).toEqual({ start: undefined, end: 2, joiner: "" });
	});

	it("refuses rows composed from several wrapped blocks", () => {
		expect(softWrapRow(`${SOFT_WRAP_START}a  ${SOFT_WRAP_START}b`)).toBeUndefined();
		expect(softWrapRow(`a${SOFT_WRAP_SPACE}b${SOFT_WRAP_SPACE}`)).toBeUndefined();
		expect(softWrapRow(`a${SOFT_WRAP_SPACE}  ${SOFT_WRAP_START}b`)).toBeUndefined();
		expect(softWrapRow("plain")).toBeUndefined();
	});
});
