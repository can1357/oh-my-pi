import { expect, it } from "bun:test";
import { type Type, type } from "@oh-my-pi/omptype/ark";
import type { Eq } from "../type-assert";

it("infers empty, required and optional object shapes", () => {
	const Empty = type({});
	const Required = type({ a: "string", b: "number" });
	const Optional = type({ "a?": "string", b: "number" });
	const _empty: Eq<typeof Empty.t, object> = true;
	const _required: Eq<typeof Required.infer, { a: string; b: number }> = true;
	const _optional: Eq<typeof Optional.infer, { a?: string; b: number }> = true;
	expect(Optional.allows({ b: 0 })).toBe(true);
	expect(String(Optional({ a: 1, b: 0 }))).toBe("a must be a string (was a number)");
});

it("chained optional", () => {
	const OptionalString = type("string").optional();
	const _type7: Eq<typeof OptionalString, [Type<string>, "?"]> = true;

	const O = type({ a: OptionalString });
	const _typeOptionalT: Eq<typeof O.t, { a?: string }> = true;
	const _typeOptionalInfer: Eq<typeof O.infer, { a?: string }> = true;
	const _typeOptionalInferIn: Eq<typeof O.inferIn, { a?: string }> = true;
});

it("string-embedded value optional", () => {
	const s = Symbol("ok");
	const T = type({ [s]: "string?" });

	const _optional: Eq<typeof T.t, { [s]?: string }> = true;
	const _type13: Eq<typeof T.infer, { [s]?: string }> = true;
});

it("tuple value optional", () => {
	const s = Symbol("ok");
	const T = type({ [s]: [{ foo: "string" }, "?"] });

	const _type15: Eq<typeof T.infer, { [s]?: { foo: string } }> = true;

	expect(T({ [s]: { foo: "ok" } })).toEqual({ [s]: { foo: "ok" } });
	expect(T({ [s]: { foo: 1 } }).toString()).toContain(`[${String(s)}].foo must be a string`);
});

it("does not erase optional-only shapes within objects or unions (#1102)", () => {
	const O = type({ "a?": "number" });
	const Outer = type({ b: O });
	const Union = type({ b: O.or("number") });
	const _nested: Eq<typeof Outer.t, { b: { a?: number } }> = true;
	const _aliases: Eq<[typeof Outer.infer, typeof Outer.inferIn], [typeof Outer.t, typeof Outer.t]> = true;
	const _union: Eq<typeof Union.t, { b: { a?: number } | number }> = true;
});

it("symbol key", () => {
	const s = Symbol();
	const T = type({ [s]: "string" });
	const _type23: Eq<typeof T.infer, { [s]: string }> = true;
	expect(T({ [s]: "ok" })).toEqual({ [s]: "ok" });
	expect(T({ [s]: 1 }).toString()).toContain(`[${String(s)}] must be a string`);
});

it("serializes to same value but not reference equal", () => {
	const T = type("===", {});
	expect(T({}).toString()).toBe("must be reference equal to {} (serialized to the same value)");
});

it("error in obj that has tuple that writes error at proper path", () => {
	expect(() =>
		// @ts-expect-error
		type({ "a?": ["string", ["stringx", "?"]] }),
	).toThrow('unknown keyword "stringx" in "stringx"');
});

it("nested", () => {
	const T = type({ "a?": { b: "boolean" } });
	const _type27: Eq<typeof T.infer, { a?: { b: boolean } }> = true;
});

it("intersections", () => {
	const a = { "a?": "string" } as const;
	const b = { b: "string" } as const;
	const c = { "c?": "string" } as const;
	const Abc = type(a).and(b).and(c);
	const _type28: Eq<typeof Abc.infer, { a?: string; b: string; c?: string }> = true;
});

it("detects collisions with normalized names in either order and after index signatures", () => {
	for (const def of [
		{ name: "string", "name?": "number" },
		{ "name?": "number", name: "string" },
		{ "a?": "number", "['name']": "string", "name?": "number" },
	]) {
		expect(() => type(def)).toThrow("duplicate object key name");
	}
	const merged = type({ "...": { name: "number" }, "name?": "string" });
	expect(merged.allows({})).toBe(true);
	expect(merged.allows({ name: 42 })).toBe(false);
});

it("escaped optional token", () => {
	const T = type({ "a\\?": "string" });
	const _type33: Eq<typeof T.infer, { "a?": string }> = true;
});

it("optional symbol", () => {
	const s = Symbol();
	const T = type({ [s]: type.number.optional() });
	const _type38: Eq<typeof T.infer, { [s]?: number }> = true;
	expect(T({})).toEqual({});
	expect(T({ [s]: 1 })).toEqual({ [s]: 1 });
});

it("morphed", () => {
	const ProcessForm = type({
		bool_value: type("string")
			.pipe(v => v === "on")
			.optional(),
	});

	const _typeMorphed: Eq<typeof ProcessForm.t, { bool_value?: (In: string) => Out<boolean> }> = true;
	const _input: Eq<typeof ProcessForm.inferIn, { bool_value?: string }> = true;
	const _output: Eq<typeof ProcessForm.infer, { bool_value?: boolean }> = true;

	expect(ProcessForm({})).toEqual({});

	expect(ProcessForm({ bool_value: "on" })).toEqual({ bool_value: true });

	expect(ProcessForm({ bool_value: true }).toString()).toBe("bool_value must be a string (was boolean)");
});
