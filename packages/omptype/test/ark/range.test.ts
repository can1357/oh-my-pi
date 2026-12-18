import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype/ark";
import { expectAllows } from "../helpers/tomptype1";

it("== length", () => {
	const T = type({ code: "string==6" });
	expect(T({ code: "123456" })).toEqual({ code: "123456" });
	expect(String(T({ code: "foo" }))).toBe("code must be at least length 6 (was 3)");
});

it("Date bounds", () => {
	expectAllows(type("Date==d'2020-1-1'"), [new Date("2020/01/01")], [new Date("2020/01/02")]);
	expectAllows(
		type("d'2001/10/10'< Date < d'2005/10/10'"),
		[new Date("2003/10/10")],
		[new Date("2001/10/10"), new Date("2005/10/10")],
	);
	const now = new Date();
	expectAllows(
		type(`d'2000'< Date <=d'${now.toISOString()}'`),
		[new Date(now.valueOf() - 1000), now],
		[new Date(now.valueOf() + 1000)],
	);
});

it("numeric bounds", () => {
	expectAllows(type("-5<number<=5"), [5, -4.9], [-5, 5.1]);
	expectAllows(type("number > 3"), [3.1], [3]);
	// unit overlap
	expectAllows(type("5 <= number < 10").and("0 < number <= 5"), [5], [4, 6]);
});

it.each([
	["string > 0", "string >= 1"],
	["string >= 0", "string"],
	["1<(number[]|object[])<10", "1<number[]<10 | 1<object[]<10"],
] as const)("%s normalizes to %s", (actual, expected) => {
	expect(type(actual).json).toEqual(type(expected).json);
});

it.each([
	["atLeast", () => type("number").atLeast(5), "number>=5"],
	["moreThan", () => type("number").moreThan(5), "number>5"],
	["atMost", () => type("number").atMost(10), "number<=10"],
	["lessThan", () => type("number").lessThan(10), "number<10"],
	["atLeastLength", () => type("string").atLeastLength(5), "string>=5"],
	["moreThanLength", () => type("string[]").moreThanLength(5), "string[]>5"],
	["atMostLength", () => type("string").atMostLength(10), "string<=10"],
	["lessThanLength", () => type("string[]").lessThanLength(10), "string[]<10"],
	["atOrAfter", () => type("Date").atOrAfter(new Date("2022-01-01")), "Date>=d'2022-01-01'"],
	["laterThan", () => type("Date").laterThan(new Date("2022-01-01")), "Date>d'2022-01-01'"],
	["atOrBefore", () => type("Date").atOrBefore(5), "Date<=5"],
	["earlierThan", () => type("Date").earlierThan(5), "Date<5"],
] as const)("chained %s matches string syntax", (_, chained, expected) => {
	expect(chained().json).toEqual(type(expected).json);
});

it.each([
	"3>number<5",
	"3<number==5",
	"3<number",
	"(-1<=number)",
	"3<5<8",
	"string < 0",
	"string >= 2.5",
	"number<07",
	"3.0<number<5",
	"(number | boolean[])>0",
	"unknown<10",
	"object>10",
	"number<d'2001/01/01'",
	"d'2001/01/01'<number<2",
])("rejects %s", def => {
	expect(() => type(def)).toThrow();
});

it("error messages for empty ranges and bounded morphs", () => {
	expect(() => type("3<=number<2")).toThrow('numeric range is unsatisfiable in "3<=number<2"');
	expect(() => type("string.trim > 2")).toThrow('cannot bound morph in "string.trim > 2"');
});

it.each([
	["atLeast", () => type("string").atLeast(5)],
	["lessThan", () => type("string").lessThan(5)],
	["atLeastLength", () => type("bigint").atLeastLength(5)],
	["lessThanLength", () => type("null").lessThanLength(5)],
	["laterThan", () => type("false").laterThan(new Date())],
	["atOrBefore", () => type("unknown").atOrBefore(new Date())],
] as const)("rejects invalid %s operand", (_, fn) => {
	expect(fn).toThrow();
});
