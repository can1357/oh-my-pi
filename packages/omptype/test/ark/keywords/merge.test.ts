import { expect, it } from "bun:test";
import { scope, type } from "@oh-my-pi/omptype/ark";

it("Merge parsed", () => {
	const types = scope({
		base: { "foo?": "0", "bar?": "0" },
		merged: { bar: "1", "baz?": "1" },
		actual: "Merge<base, merged>",
	}).export();
	expect(types.actual.expression).toEqual(type({ "foo?": "0", bar: "1", "baz?": "1" }).expression);
});

it("Merge invoked overrides index signatures and keeps symbol keys", () => {
	const s = Symbol();
	const T = type.keywords.Merge(
		{ "[string]": "number | bigint", foo: "0", [s]: "true" },
		{ "[string]": "bigint", "foo?": "1n" },
	);
	expect(T.expression).toEqual(type({ "[string]": "bigint", "foo?": "1n", [s]: "true" }).expression);
});

it("merge chained", () => {
	const T = type({ "[string]": "number", "bar?": "0", foo: "0" }).merge({ "foo?": "1", baz: "1" });
	expect(T.expression).toEqual(type({ "[string]": "number", "bar?": "0", "foo?": "1", baz: "1" }).expression);
	// @ts-expect-error -- invalid operand
	expect(() => type({ foo: "0" }).merge("string" as never)).toThrow("merge requires an object schema");
});
