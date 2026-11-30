import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype/ark";
import type { Eq } from "../type-assert";

it("can parse an undeclared restriction", () => {
	const T = type({ "+": "reject" });
	const _type1: Eq<typeof T.infer, {}> = true;
	expect(T({ extra: true }).toString()).toBe("extra must be removed");
});

it("fails on type definition for undeclared", () => {
	// @ts-expect-error
	expect(() => type({ "+": "string" })).toThrow("string");
});

it("can escape undeclared meta key", () => {
	const T = type({ "\\+": "string" });
	const _type4: Eq<typeof T.infer, { "+": string }> = true;
	expect(T({ "+": "ok" })).toEqual({ "+": "ok" });
});

it("keeps extras by default and can delete them shallowly or deeply", () => {
	const schema = type({ a: "string", nested: { a: "string" } });
	const input = { a: "ok", b: "extra", nested: { a: "ok", b: "extra" } };
	expect(schema(input)).toEqual(input);
	expect(schema.onUndeclaredKey("delete")(input)).toEqual({ a: "ok", nested: input.nested });
	expect(schema.onDeepUndeclaredKey("delete")(input)).toEqual({ a: "ok", nested: { a: "ok" } });
});

it("delete union key", () => {
	const O = type([{ a: "string" }, "|", { a: "boolean", b: "true" }]).onUndeclaredKey("delete");
	// can distill to first branch
	expect(O({ a: "to", z: "bra" })).toEqual({ a: "to" });
	// can distill to second branch
	expect(O({ a: true, b: true, c: false })).toEqual({ a: true, b: true });
	// can handle missing keys
	expect(O({ a: true }).toString()).toBe("a must be a string (was true) or b must be true (was missing)");
});

it("fails on delete indiscriminable union key", () => {
	expect(() => type([{ a: "string" }, "|", { b: "boolean" }]).onUndeclaredKey("delete"))
		.toThrow(`ParseError: An unordered union of a type including a morph and a type with overlapping input is indeterminate:
Left: { a: string, + (undeclared): delete }
Right: { b: boolean, + (undeclared): delete }`);
});

it("reject array key", () => {
	const O = type({ "+": "reject", a: "string[]" });
	expect(O({ a: [2] }).toString()).toBe("a[0] must be a string (was a number)");
	expect(O({ b: ["shawn"] }).toString()).toBe(`a must be an array (was missing)
b must be removed`);
});

it("reject key from union", () => {
	const O = type([{ a: "string" }, "|", { b: "boolean" }]).onUndeclaredKey("reject");
	expect(O({ a: 2, b: true }).toString()).toBe("a must be a string or removed (was 2)");
});
