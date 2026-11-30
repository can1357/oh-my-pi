import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype/ark";

const nested = (keys: string) => keys.split("").map((k, i) => ({ [k]: `${i + 1}` }));
const nestedExpression = (keys: string) =>
	keys
		.split("")
		.map((k, i) => `{ ${k}: ${i + 1} }`)
		.join(", ");

it.each([
	["0 params implicit return", () => type.fn()(() => 5), "() => unknown"],
	["0 params explicit return", () => type.fn(":", "5")(() => 5), "() => 5"],
	["1 param implicit return", () => type.fn("string | number[]")(s => s.length), "(string | number[]) => unknown"],
	[
		"1 param explicit return",
		() => type.fn("string | unknown[]", ":", "number")(s => s.length),
		"(string | Array) => number",
	],
	[
		"2 params implicit return",
		() => type.fn("string", "number")((s, n) => s === `${n}`),
		"(string, number) => unknown",
	],
	[
		"2 params explicit return",
		() => type.fn("string", "number", ":", "boolean")((s, n) => s === `${n}`),
		"(string, number) => boolean",
	],
	[
		"morphs",
		() => {
			const stringToLength = type.string.pipe(s => s.length, type.number);
			return type.fn(stringToLength, ":", stringToLength)(n => n.toFixed(2));
		},
		"((In: string) => To<number>) => (In: string) => To<number>",
	],
	[
		"nary inferred return",
		() => type.fn(...nested("abcdefghijklmnopq"))(() => ({})),
		`(${nestedExpression("abcdefghijklmnopq")}) => unknown`,
	],
	[
		"nary declared return",
		() => type.fn(...nested("abcdefghijklmno"), ":", { p: "16" })(() => ({ p: 16 })),
		`(${nestedExpression("abcdefghijklmno")}) => { p: 16 }`,
	],
	[
		"defaultable and optional",
		() => type.fn("string", "number = 5", "boolean?")((s, n, b) => `${s}${n}${b}`),
		"(string, number = 5, boolean?) => unknown",
	],
	["non-variadic array", () => type.fn("string[]")((...parts) => parts.join(",")), "(string[]) => unknown"],
	[
		"variadic array",
		() => type.fn("...", "string[]", ":", "string")((...parts) => parts.join(",")),
		"(...string[]) => string",
	],
	[
		"scoped",
		() => type.scope({ xxx: "string", zzz: "number" }).type.fn("xxx", ":", "zzz")(s => s.length),
		"(string) => number",
	],
] as const)("%s expression", (_, f, expression) => {
	expect(f().expression).toBe(expression);
});

it("validates params and calls implementation", () => {
	expect(type.fn()(() => 5)()).toEqual(5);
	expect(type.fn("string", "number")((s, n) => s === `${n}`)("5", 5)).toEqual(true);
	for (const len of [
		type.fn("string | number[]")(s => s.length),
		type.fn("string | unknown[]", ":", "number")(s => s.length),
		// raw has no type-level inference, so it's an untyped parser
		type.fn.raw("string | unknown[]")((s: string) => s.length) as (data: unknown) => number,
	]) {
		expect(len("foo")).toEqual(3);
		// @ts-expect-error
		expect(() => len(1)).toThrow("[0] must be a string or an array (was a number)");
	}
	const scoped = type.scope({ xxx: "string", zzz: "number" }).type.fn("xxx", ":", "zzz")(s => s.length);
	// @ts-expect-error
	expect(() => scoped(null)).toThrow("[0] must be a string (was null)");

	const safe = type.fn("string", "number = 0.1")((name, version) => `${name}@${version} is safe AF.`);
	expect(safe("arktype", 2.2)).toBe("arktype@2.2 is safe AF.");
	expect(() => safe("shitescript", "*" as unknown as number)).toThrow("[1] must be a number (was a string)");
});

it("attached params and returns", () => {
	expect(type.fn("string | unknown[]")(s => s.length).params.expression).toEqual(
		type(["string | unknown[]"]).expression,
	);
	expect(type.fn("string | unknown[]")(s => s.length).returns.expression).toEqual(type.unknown.expression);
	expect(type.fn("string | unknown[]", ":", "number")(s => s.length).returns.expression).toEqual(
		type.number.expression,
	);
});

it("name", () => {
	expect(type.fn("string")(function originalName() {}).name).toBe("bound typed originalName");
});

it.each([
	// @ts-expect-error
	[
		"missing return",
		() => type.fn("string", ":"),
		'":" must be followed by exactly one return type e.g:\nfn("string", ":", "number")(s => s.length)',
	],
	// @ts-expect-error
	[
		"multiple variadic",
		() => type.fn("...", "string[]", "...", "number[]")(() => {}),
		"A tuple may have at most one variadic element",
	],
	// no type error yet; nested spread tuple parsing isn't precise enough
	[
		"optional post-variadic in spread",
		() => type.fn("...", "string[]", "...", ["string?"])(() => {}),
		"An optional element may not follow a variadic element",
	],
	[
		"postfix following optional",
		// @ts-expect-error
		() => type.fn("number?", "...", "boolean[]", "symbol")(() => {}),
		"A postfix required element cannot follow an optional or defaultable element",
	],
	[
		"postfix following defaultable",
		// @ts-expect-error
		() => type.fn("number = 0", "...", "boolean[]", "symbol")(() => {}),
		"A postfix required element cannot follow an optional or defaultable element",
	],
] as const)("errors on %s", (_, fn, message) => {
	expect(fn).toThrow(message);
});
