import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype/ark";
import { expectAllows } from "../helpers/tomptype1";

it.each([
	["nary", () => type("false|null|undefined|0|''"), () => type("===", false, null, undefined, 0, "")],
	["subtype pruning", () => type({ a: "string" }, "|", { a: "'foo'" }), () => type({ a: "string" })],
	["multiple subtypes pruned", () => type("'foo'|'bar'|string|'baz'|/.*/"), () => type("string")],
	["duplicate literals", () => type("'get' | null | 'list' | null"), () => type("'get' | null | 'list'")],
	["covered literal", () => type("'get' | undefined | string"), () => type("undefined | string")],
	["true|false", () => type("true|false"), () => type("boolean")],
	[
		"nested tuple union",
		() => type(["string|bigint", "|", ["number", "|", "boolean"]]),
		() => type("string|bigint|number|boolean"),
	],
] as const)("%s normalizes", (_, actual, expected) => {
	expect(actual().json).toEqual(expected().json);
});

it("binary json", () => {
	expect(type("number|string").json).toEqual(["number", "string"]);
});

it("keeps disjoint tags in order and prunes an overlapping tag", () => {
	const read = type({ action: "'get' | 'list'" });
	const write = type({ action: "'write'" });
	const commands = write.or(read);
	expect(commands.json).toEqual([write.json, read.json]);
	expect(commands.or({ action: "'list'", limit: "number" }).json).toEqual(commands.json);
});

it("length stress", () => {
	const units = Array.from({ length: 46 }, (_, i) => i);
	expect(type(units.join("|")).json).toEqual(units.map(unit => ({ unit })));
});

it("object unions via tuple, root args and chaining", () => {
	for (const T of [
		type([{ a: "string" }, "|", { b: "number" }]),
		type({ a: "string" }, "|", { b: "number" }),
		type({ a: "string" }).or({ b: "number" }),
	]) {
		expectAllows(T, [{ a: "ok" }, { b: 1 }], [{ a: 1, b: "bad" }]);
	}
});

it.each([
	"number|strng",
	"boolean||null",
	"boolean|",
	"boolean[]|(string|number|)|object",
	"symbol%2|string",
	"string|symbol%2",
])("rejects %s", def => {
	expect(() => type(def)).toThrow();
});

it("chained bad reference", () => {
	expect(() => type("string").or("nummer")).toThrow();
});

it("chained description", () => {
	const T = type("number|string").describe("My custom type");
	expect(T.description).toBe("My custom type");
	expect(T.toJsonSchema().description).toBe("My custom type");
	expectAllows(T, [1, "one"]);
});
