import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype/ark";

it("parses divisors with bounds and whitespace", () => {
	const T = type("7<number%8<222");
	expect(T.json).toEqual(type("number%8").and("7<number<222").json);
	expect(T.description).toBe("a number more than 7 and less than 222 divisible by 8");
	expect(type("number % 5").json).toEqual(type("number%5").json);
	expect(type("number").divisibleBy(2).json).toEqual(type("number%2").json);
	expect(type("0 < number <= 100").description).toBe("a number more than 0 and at most 100");
});

it.each([
	["non-integer divisor", () => type("number%2.3"), ""],
	["non-numeric divisor", () => type("number%foobar"), ""],
	["zero divisor", () => type("number%0"), ""],
	["unknown", () => type("unknown%2"), ""],
	["indivisible", () => type("string%1"), ""],
	["bounded morph", () => type("string.numeric.parse > 2"), 'cannot bound morph in "string.numeric.parse > 2"'],
	["chained indivisible", () => type("string").divisibleBy(2), ""],
	["overlapping", () => type("(number|string)%10"), ""],
	["excluded literal", () => type("number%3&8"), "literal is excluded by intersection"],
] as const)("rejects %s", (_, fn, message) => {
	expect(fn).toThrow(message);
});

it.each([
	["common divisor", "number%6&number%4", 12, 6],
	["relatively prime", "number%2&number%3", 6, 3],
	["valid literal", "number%5&0", 0, 5],
] as const)("intersection: %s", (_, def, valid, invalid) => {
	const T = type(def);
	expect(T(valid)).toBe(valid);
	expect(T.allows(invalid)).toBe(false);
});
