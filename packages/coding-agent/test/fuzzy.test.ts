import { expect, test } from "bun:test";
import { fuzzyFilter, fuzzyMatch } from "@oh-my-pi/pi-coding-agent/utils/fuzzy";

test.each([
	["longquery", "short", false],
	["ABC", "aXbXc", true],
	["abcdef", "abc", false],
	["abc", "abzzzzc", false],
	["abc", "cba", false],
])("matches %s in %s within word-prefix and subsequence limits", (query, text, matches) => {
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

test.each([
	["image", "reimage image provider", -2399.77],
	["image", "images image", -1399.93],
	["ab", "cab ab", -199.96],
	["abcde", "abc", -148],
	["abcdefgh", "a b c d e f g h", -1340],
	["abcd", "a x b c d", -18],
	["abc", "abzzzc", -48.4],
	["q5x", "5qx", -195],
	["foo bar", "x foo bar", -2599.89],
])("scores %s in %s with word, phrase and swap bonuses", (query, text, score) => {
	expect(fuzzyMatch(query, text)).toEqual({ matches: true, score });
});

test("keeps equal-scoring matches in input order after moving a better match first", () => {
	const items = ["abcy", "noise", "abcx", "abc"];
	expect(fuzzyFilter(items, "abc", item => item)).toEqual(["abc", "abcy", "abcx"]);
});
