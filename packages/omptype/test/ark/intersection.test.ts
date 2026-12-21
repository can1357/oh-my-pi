import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype/ark";

it.each([
	["two types", () => type("boolean&true"), () => type("true")],
	// parsed as "0" | ("1"&string) | "2"
	["intersection before union", () => type("'0'|'1'&string|'2'"), () => type("===", "0", "1", "2")],
	["tuple expression", () => type([{ a: "string" }, "&", { b: "number" }]), () => type({ a: "string", b: "number" })],
	["several types", () => type("unknown&boolean&false"), () => type("false")],
	["method", () => type({ a: "string" }).and({ b: "boolean" }), () => type({ a: "string", b: "boolean" })],
] as const)("%s", (_, actual, expected) => {
	expect(actual().json).toEqual(expected().json);
});

it("chained deep intersections merge morphs and literals", () => {
	// B can't be inlined: https://github.com/arktypeio/arktype/issues/806
	const B = type({ b: "boolean" }, "=>", o => [o.b]);
	const T = type({ a: ["string", "=>", s => s.length] })
		.and({ b: B })
		.and({ b: { b: "true" }, c: "'hello'" });
	expect(T({ a: "abc", b: { b: true }, c: "hello" })).toEqual({ a: 3, b: [true], c: "hello" });
	expect(T({ a: "abc", b: { b: false }, c: "hello" })).toBeInstanceOf(type.errors);
});

it.each([
	["bad reference", () => type("boolean&tru"), ""],
	["double and", () => type("boolean&&true"), ""],
	["implicit never", () => type("string&number"), "intersection of string and number is unsatisfiable"],
	["intersection with never", () => type("string&never"), ""],
	["left semantic error", () => type("string%2&'foo'"), ""],
	["right semantic error", () => type("'foo'&string%2"), ""],
	["chained validation error", () => type({ a: "string" }).and({ b: "what" }), ""],
	[
		"error at path",
		() => type({ a: "string" }).and({ a: "number" }),
		"intersection of string and number is unsatisfiable",
	],
] as const)("rejects %s", (_, fn, message) => {
	expect(fn).toThrow(message);
});

it("never subtype comparisons", () => {
	const MyType = type({ something: "string" });
	expect(type.never.extends(MyType)).toEqual(true);
	expect(MyType.extends(type.never)).toEqual(false);
});
