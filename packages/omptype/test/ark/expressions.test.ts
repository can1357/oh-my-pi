import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype/ark";
import { expectAllows } from "../helpers/tomptype1";

it.each([
	["missing | operand", () => type(["string", "|"])],
	["missing & operand", () => type(["string", "&"])],
	["missing |> operand", () => type(["string", "|>"])],
	["nested parse error", () => type(["string", "|", "numbr"])],
	["nested object parse error", () => type([{ s: "strng" }, "|", "number"])],
] as const)("tuple expression rejects %s", (_, fn) => {
	expect(fn).toThrow();
});

it.each([
	["=== single", () => type("===", 5), () => type("5")],
	["postfix", () => type({ a: "string" }, "[]"), () => type({ a: "string" }).array()],
	["infix", () => type({ a: "string" }, "|", { b: "boolean" }), () => type({ a: "string" }).or({ b: "boolean" })],
	// TS has a hard time narrowing tuples as a second arg
	["tuple as second arg", () => type("keyof", [{ a: "string" }, "&", { b: "boolean" }]), () => type("'a' | 'b'")],
] as const)("root expression %s", (_, actual, expected) => {
	expect(actual().json).toEqual(expected().json);
});

it("root expression === branches, instanceof, morph and narrow", () => {
	expect(type("===", "foo", "bar", "baz").json).toEqual([{ unit: "foo" }, { unit: "bar" }, { unit: "baz" }]);
	expectAllows(type("instanceof", RegExp), [/omptype/], [{}]);
	expectAllows(type("instanceof", Array, Date), [new Date(), []], [/not-a-branch/]);
	expect(type({ a: "string" }, "=>", In => ({ b: In.a })).expression).toEqual("(In: { a: string }) => Out<unknown>");
	expectAllows(
		type({ a: "string" }, ":", (In): In is { a: "foo" } => In.a === "foo"),
		[{ a: "foo" }],
		[{ a: "bar" }],
	);
});
