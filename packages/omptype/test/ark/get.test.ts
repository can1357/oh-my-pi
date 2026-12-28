import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype/ark";

const indexed = () => type({ "[/^f/]": { a: "1" }, "[/f$/]": { b: "1" }, foof: { c: "1" } });
const variadic = () => type(["1", "2", "...", "3[]", "4", "5"]);

it.each([
	["shallow", () => type({ foo: "string", bar: "number|bigint" }).get("bar"), "number | bigint"],
	["deep", () => type({ foo: { baz: "1" }, bar: { quux: "2" } }).get("bar", "quux"), "2"],
	[
		"merged across deep union",
		() => type({ foo: { bar: "0" } }, "|", { foo: { bar: "1" } }).get("foo", "bar"),
		"0 | 1",
	],
	["index key", () => type({ "[/^f/]": "0", named: "1" }).get("foo"), "0 | undefined"],
	["first matching index", () => indexed().get("foo"), "{ a: 1 } | undefined"],
	["second matching index", () => indexed().get("oof"), "{ b: 1 } | undefined"],
	["both indices", () => indexed().get("fof"), "{ a: 1, b: 1 } | undefined"],
	["named key with indices", () => indexed().get("foof"), "{ c: 1, a: 1, b: 1 }"],
	["optional key adds undefined", () => type({ "foo?": "null" }).get("foo"), "null | undefined"],
	["non-fixed array", () => type("string[]").get("0"), "string | undefined"],
	["array index keyword", () => type("string[]").get(type.arrayIndex), "string | undefined"],
	["specific index on non-tuple", () => type({ foo: "number" }).array().get(0), "{ foo: number } | undefined"],
	// https://github.com/arktypeio/arktype/issues/1261
	[
		"nested index on non-tuple",
		() =>
			type({ id: "number", array: type({ name: "string", age: "number" }).array() })
				.get("array")
				.get(0),
		"{ name: string, age: number } | undefined",
	],
	["tuple fixed", () => type(["1", "2?"]).get(0), "1"],
	["tuple optional", () => type(["1", "2?"]).get(1), "undefined | 2"],
	["variadic tuple fixed", () => variadic().get(1), "2"],
	// based on length, this could be narrowed to remove undefined in the future
	["variadic tuple variadic", () => variadic().get("100"), "undefined | 3 | 4 | 5"],
	[
		"deep symbol index",
		() => type({ foo: { "[symbol]": { bar: "1", "baz?": "2" } } }).get("foo", type.symbol as never, "baz"),
		"2 | undefined",
	],
] as const)("gets %s", (_, get, expression) => {
	expect(get().expression).toEqual(expression);
});

it.each([
	["undeclared key", () => type({ "[/^f/]": "0", named: "1" }).get("bar"), "key bar is not declared"],
	["unmatched index", () => indexed().get("goog"), "key goog is not declared"],
	["negative array index", () => type("string[]").get("-1"), "key -1 is not declared"],
	["fractional array index", () => type("string[]").get("5.5"), "key 5.5 is not declared"],
	["tuple out of range", () => type(["1", "2?"]).get(2), "key 2 is not declared"],
	[
		"schema-valued key",
		() =>
			type({ foo: "number" })
				.array()
				.get(type.number as never),
		"is not allowed as an array or object index",
	],
] as const)("rejects %s", (_, get, message) => {
	expect(get).toThrow(message);
});
