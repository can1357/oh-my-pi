import { describe, expect, test } from "bun:test";
import { matchesShakenText, shakeBlockRanges } from "../src/shake-text";

describe("shakeBlockRanges", () => {
	test("a Markdown example containing a shorter fence can be replaced as one region", () => {
		const block = "````md\n```ts\nconst a = 1;\n```\n````";
		const original = `intro\n${block}\noutro`;
		expect(matchesShakenText(original, "intro\n[shaken ~10 tokens]\noutro")).toBe(true);
	});

	test("neither a different marker nor a line with an info string closes an unfinished block", () => {
		expect(shakeBlockRanges("~~~md\n```\n~~~ts\nexample")).toEqual([]);
	});

	test("a longer closing fence still ends a CRLF block before the following prose", () => {
		const block = "~~~ts\r\nconst a = 1;\r\n~~~~  \r";
		expect(shakeBlockRanges(`${block}\noutro`)).toEqual([{ start: 0, end: block.length }]);
	});
});
