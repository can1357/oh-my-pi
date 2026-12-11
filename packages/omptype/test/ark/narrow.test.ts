import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype/ark";

it.each([
	[
		"named predicate",
		() =>
			type([
				"number",
				":",
				function isOdd(n: number) {
					return n % 2 === 1;
				},
			]),
		2,
		"must be valid according to isOdd (was 2)",
	],
	[
		"anonymous predicate",
		() => type("number", ":", n => n % 2 === 0),
		1,
		"must be valid according to an anonymous predicate (was 1)",
	],
	[
		"explicit reject",
		() => type(["number", ":", (n, ctx) => n % 3 === 0 || ctx.reject("divisible by 3")]),
		1,
		"must be divisible by 3 (was 1)",
	],
	[
		"reject with serialized actual",
		() => type(["string", ":", (s, ctx) => s === [...s].reverse().join("") || ctx.reject("a palindrome")]),
		"david",
		'must be a palindrome (was "david")',
	],
	[
		"errors at paths",
		() =>
			type([
				{ a: "number", b: "number" },
				":",
				({ a, b }, ctx) => {
					if (a === b) return true;
					ctx.error({ expected: "equal to b", path: ["a"] });
					ctx.error({ expected: "equal to a", path: ["b"] });
					return false;
				},
			]),
		{ a: 1, b: 2 },
		'a must be equal to b (was {"a":1,"b":2})\nb must be equal to a (was {"a":1,"b":2})',
	],
	[
		"narrowed morph output",
		() =>
			type("string")
				.pipe(s => s.length)
				.narrow(function isFive(n): n is 5 {
					return n === 5;
				}),
		"1234",
		"must be valid according to isFive (was 4)",
	],
] as const)("%s", (_, T, input, message) => {
	expect(String(T()(input))).toBe(message);
});

it("chained narrows run in order", () => {
	const DivisibleBy30 = type("number")
		.narrow((n, ctx) => n % 2 === 0 || ctx.reject("divisible by 2"))
		.narrow((n, ctx) => n % 3 === 0 || ctx.reject("divisible by 3"))
		.narrow((n, ctx) => n % 5 === 0 || ctx.reject("divisible by 5"));
	expect(String(DivisibleBy30(1))).toBe("must be divisible by 2 (was 1)");
	expect(String(DivisibleBy30(2))).toBe("must be divisible by 3 (was 2)");
	expect(String(DivisibleBy30(6))).toBe("must be divisible by 5 (was 6)");
	expect(DivisibleBy30(30)).toEqual(30);
});

it("narrows morph output and passes valid data", () => {
	const T = type("string")
		.pipe(s => s.length)
		.narrow((n): n is 5 => n === 5);
	expect(T("12345")).toEqual(5);
	const A = type("bigint")
		.narrow(() => true)
		.pipe((b: bigint) => b.toString());
	expect(A(5n)).toEqual("5");
	expect(type("unknown").narrow(() => true)(Symbol.for("x"))).toBe(Symbol.for("x"));
});
