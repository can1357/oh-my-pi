import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype/ark";

it("brands are type-only: fluent and string syntax compile to the unbranded node", () => {
	expect(type("string").brand("foo").expression).toEqual("string");
	expect(type("number#cool").expression).toEqual("number");
	expect(type("string.numeric.parse#num").json).toEqual(type("string.numeric.parse").brand("num").json);
	const Even = type("(number % 2)#even");
	expect(Even.json).toEqual(type.number.divisibleBy(2).brand("even").json);
	expect(Even(4)).toBe(4);
	expect(type({ foo: "string#foo", bar: "string.json.parse#json" })({ foo: "x", bar: "[1]" })).toEqual({
		foo: "x",
		bar: [1],
	});
	expect(type("string#foo | boolean").json).toEqual(type("string | boolean").json);
});
