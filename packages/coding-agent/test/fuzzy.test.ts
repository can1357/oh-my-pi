import { expect, test } from "bun:test";
import { fuzzyFilter, fuzzyMatch } from "@oh-my-pi/pi-coding-agent/utils/fuzzy";

test.each([
	["longquery", "short", false],
	["ABC", "aXbXc", true],
	["abc", "cba", false],
])("matches %s in %s only as an ordered, case-insensitive subsequence", (query, text, matches) => {
	expect(fuzzyMatch(query, text).matches).toBe(matches);
});

test("an empty query matches without affecting ranking", () => {
	expect(fuzzyMatch("", "anything")).toEqual({ matches: true, score: 0 });
});

test.each([
	["foo", "foobar", "f_o_o_bar"],
	["fb", "foo-bar", "afbx"],
])("ranks %s higher in %s than in %s", (query, preferred, other) => {
	const a = fuzzyMatch(query, preferred);
	const b = fuzzyMatch(query, other);
	expect(a.matches && b.matches).toBe(true);
	expect(a.score).toBeLessThan(b.score);
});

test("filters and ranks caller-selected fields, but retains input order without a query", () => {
	const scattered = { name: "f_o_o" };
	const exact = { name: "foo" };
	const items = [scattered, { name: "bar" }, exact];
	const byName = (item: { name: string }) => item.name;
	expect(fuzzyFilter(items, "foo", byName)).toEqual([exact, scattered]);
	expect(fuzzyFilter(items, "", byName)).toEqual(items);
});
