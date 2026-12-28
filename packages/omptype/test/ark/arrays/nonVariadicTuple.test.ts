import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype/ark";
import type { Eq } from "../type-assert";

it("empty", () => {
	const T = type([]);
	const _0: Eq<typeof T.infer, []> = true;
	expect(T([])).toEqual([]);
	expect(String(T([1]))).toBe("must be an array of at most length 0 (was an array)");
});

it("rejects element errors, short and long tuples, and array-like objects", () => {
	const T = type(["string", "number"]);
	const _inferred: Eq<typeof T.infer, [string, number]> = true;
	expect(T.allows(["", 0])).toBe(true);
	for (const [input, error] of [
		[[0, false], "[0] must be a string (was a number)\n[1] must be a number (was boolean)"],
		[[""], "must be an array of at least length 2 (was an array)"],
		[["", 0, 1], "must be an array of at most length 2 (was an array)"],
		[{ length: 2, 0: "", 1: 0 }, "must be an array (was an object)"],
	] as const) {
		expect(T.allows(input)).toBe(false);
		expect(String(T(input))).toBe(error);
	}
});

it("nested", () => {
	const T = type([["string", "number"], [{ a: "bigint", b: ["null"] }]]);
	const _inferred: Eq<typeof T.infer, [[string, number], [{ a: bigint; b: [null] }]]> = true;
	const invalid = [["", 0], [{ a: 0n, b: [undefined] }]];
	expect(T.allows(invalid)).toBe(false);
	expect(String(T(invalid))).toBe("[1][0].b[0] must be null (was undefined)");
});

it("optional tuple", () => {
	const T = type([["string", "?"]]);
	const Embedded = type(["string?"]);
	const _inferred: Eq<typeof T.infer, [string?]> = true;
	const _same: Eq<typeof T, typeof Embedded> = true;
	expect(T.json).toEqual(Embedded.json);
	expect(T([])).toEqual([]);
	expect(T(["foo"])).toEqual(["foo"]);
	expect(String(T([5]))).toBe("[0] must be a string (was a number)");
	expect(String(T(["foo", "bar"]))).toBe("must be an array of at most length 1 (was an array)");
});

it("optional object tuple", () => {
	const T = type([[{ foo: "string" }, "?"], "string?"]);
	const _inferred: Eq<typeof T.t, [{ foo: string }?, string?]> = true;
});

it("optional nested object tuple", () => {
	const T = type([[[{ foo: "string" }, "?"]], ["string", "?"]]);
	const _inferred: Eq<typeof T.t, [{ foo: string }?, string?]> = true;
});
