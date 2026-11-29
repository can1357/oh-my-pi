import { expect, it } from "bun:test";
import { scope, type } from "@oh-my-pi/omptype/ark";

const $ = scope({ ab: { a: "1", "b?": "1" }, bc: { b: "1", "c?": "1" } });

it.each([
	["root expression", () => type("keyof", { foo: "string" }), () => type("===", "foo")],
	["object literal", () => type({ a: "123", b: "123" }).keyof(), () => type("'a'|'b'")],
	[
		"overlapping union",
		() => type({ a: "number", b: "boolean" }).or({ b: "number", c: "string" }).keyof(),
		() => type("'b'"),
	],
	["tuple expression", () => type(["keyof", { a: "string" }]), () => type("'a'")],
	["groupable", () => $.type("(keyof ab & string)[]"), () => type("===", "a", "b").array()],
	["intersection precedence", () => $.type("keyof bc & string"), () => type("===", "b", "c")],
] as const)("%s", (_, actual, expected) => {
	expect(actual().json).toEqual(expected().json);
});

it("union precedence", () => {
	expect($.type("keyof ab | bc").expression).toEqual('"a" | "b" | { b: 1, c?: 1 }');
});

it.each([
	["non-overlapping union", () => type({ a: "number" }).or({ b: "number" }).keyof(), ""],
	["non-object in union", () => type({ a: "number" }).or("bigint").keyof(), ""],
	["non-object", () => type("keyof undefined"), ""],
	["missing operand", () => type("keyof "), ""],
	["invalid operand", () => type("keyof nope"), ""],
	["multiple keyofs", () => $.type("keyof keyof ab"), "keyof operand must be an object"],
] as const)("rejects %s", (_, fn, message) => {
	expect(fn).toThrow(message);
});
