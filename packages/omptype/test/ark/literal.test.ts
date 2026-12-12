import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype/ark";
import { expectAllows } from "../helpers/tomptype1";

it("symbol literals describe themselves in errors", () => {
	const ism = Symbol("ism");
	const T = type(["===", ism]);
	expect(T(ism)).toBe(ism);
	expect(String(T(Symbol("ick")))).toBe("must be Symbol(ism) (was a symbol)");

	const anon = Symbol();
	expect(String(type(["===", anon])("test"))).toBe(`must be ${String(anon)} (was "test")`);
});

it("tuple and root === branches compare by identity", () => {
	const o = { ark: true };
	const s = Symbol();
	const values = [true, "foo", 5, 1n, null, undefined, o, s];
	expectAllows(type(["===", ...values]), values, [{ ark: true }, Symbol(), 6, false]);
	expectAllows(type("===", ...values), values, [{ ark: true }]);
	expect(type(["===", 5]).json).toEqual(type("5").json);
});
