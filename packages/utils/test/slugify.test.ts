import { expect, it } from "bun:test";
import { slugify } from "@oh-my-pi/pi-utils";

it.each([
	["Review_42 / API! v2", undefined, "review-42-api-v2"],
	[" -- Café / résumé -- ", undefined, "caf-r-sum"],
	["東京😀", undefined, ""],
	["ABC / DEFG", 6, "abc-de"],
	["ABC / DEFG", 4, "abc"],
	["ABC / DEFG", 0, ""],
	["A".repeat(64), undefined, "a".repeat(64)],
] as const)("slugifies %j with limit %s", (input, maxLength, expected) => {
	expect(slugify(input, maxLength === undefined ? {} : { maxLength })).toBe(expected);
});

it.each([-1, 1.5])("rejects non-integer or negative limit %s", maxLength => {
	expect(() => slugify("ab", { maxLength })).toThrow(RangeError);
});
