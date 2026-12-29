import { describe, expect, it } from "bun:test";
import {
	isAlternateFormReadSelector,
	LINE_RANGE_CHUNK_SOURCE,
	splitInternalUrlSel,
	splitPathAndSel,
	splitUrlScheme,
} from "../src/index";

describe("isAlternateFormReadSelector", () => {
	it.each([
		["raw", true],
		["conflicts", true],
		["img", true],
		["1-50:raw", true],
		["raw:1-50", true],
		["-60:raw", true],
		["raw:-60", true],
		["1-3,9:raw", true],
		["-60", false],
		["50-200", false],
		["5-16,960-973", false],
		["1-12,-15", false],
	])("%s → %s", (sel, expected) => {
		expect(isAlternateFormReadSelector(sel)).toBe(expected);
	});
});

describe("splitPathAndSel", () => {
	it.each([
		["src/foo.ts:-60", { path: "src/foo.ts", sel: "-60" }],
		["src/foo.ts:1-12,-15", { path: "src/foo.ts", sel: "1-12,-15" }],
		["src/foo.ts:-60:raw", { path: "src/foo.ts", sel: "-60:raw" }],
		["src/foo.ts:raw:-60", { path: "src/foo.ts", sel: "raw:-60" }],
		["logo.svg:img", { path: "logo.svg", sel: "img" }],
		["src/foo.ts:1-3:raw,9:raw", { path: "src/foo.ts", sel: "1-3,9:raw" }],
		["src/foo.ts:20:40,85:100", { path: "src/foo.ts", sel: "20-40,85-100" }],
		["clip.mp4:1:30", { path: "clip.mp4:1", sel: "30" }],
		["src/foo.ts:50+", { path: "src/foo.ts:50+" }],
	])("%s", (input, expected) => {
		expect(splitPathAndSel(input)).toEqual(expected);
	});

	it("shares LINE_RANGE_CHUNK_SOURCE while keeping incomplete trailing operators on the filename", () => {
		const chunkRe = new RegExp(`^${LINE_RANGE_CHUNK_SOURCE}$`, "i");
		expect(chunkRe.test("50+")).toBe(true);
		expect(splitPathAndSel("src/foo.ts:50+")).toEqual({ path: "src/foo.ts:50+" });
	});
});

describe("splitUrlScheme and splitInternalUrlSel", () => {
	it("normalizes scheme case and peels selectors only for line-addressable schemes", () => {
		expect(splitUrlScheme("LOCAL://7.log:1-20")).toEqual({ scheme: "local", rest: "7.log:1-20" });
		expect(splitUrlScheme("src/foo.ts:1-20")).toBeUndefined();
		expect(
			splitInternalUrlSel("local://7.log:1-3:raw,9:raw", scheme =>
				scheme === "local" ? { selectors: "lines" } : undefined,
			),
		).toEqual({ path: "local://7.log", sel: "1-3,9:raw" });
		expect(splitInternalUrlSel("ssh://box:2222", () => ({ selectors: "lines", portAuthority: true }))).toEqual({
			path: "ssh://box:2222",
		});
		// An empty authority has no port, so a selector after `ssh://` still peels.
		expect(splitInternalUrlSel("ssh://:raw", () => ({ selectors: "lines", portAuthority: true }))).toEqual({
			path: "ssh://",
			sel: "raw",
		});
		expect(splitInternalUrlSel("ssh://:1-10", () => ({ selectors: "lines", portAuthority: true }))).toEqual({
			path: "ssh://",
			sel: "1-10",
		});
		expect(splitInternalUrlSel("ssh://:-5", () => ({ selectors: "lines", portAuthority: true }))).toEqual({
			path: "ssh://",
			sel: "-5",
		});
	});
});
