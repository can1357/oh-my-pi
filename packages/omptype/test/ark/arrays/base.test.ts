import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype/ark";
import type { Eq } from "../type-assert";

it("validates array elements and reports all indexed errors", () => {
	const T = type("string[]");
	const _inferred: Eq<typeof T.infer, string[]> = true;
	expect(T.allows([])).toBe(true);
	expect(T.allows([1, 2])).toBe(false);
	expect(String(T([1, 2]))).toBe(`[0] must be a string (was a number)
[1] must be a string (was a number)`);
});

it("distinguishes invalid inner arrays from invalid inner elements", () => {
	const T = type("string[][]");
	const _inferred: Eq<typeof T.infer, string[][]> = true;
	expect(T.allows([["a"]])).toBe(true);
	expect(String(T(["foo"]))).toBe("[0] must be an array (was a string)");
	expect(String(T([["foo", 5]]))).toBe("[0][1] must be a string (was a number)");
});

it("tuple expression", () => {
	const T = type(["string", "[]"]);
	const _0: Eq<typeof T.infer, string[]> = true;
	expect(T.json).toEqual(type("string[]").json);
});

it("root expression", () => {
	const T = type("string", "[]");
	const _0: Eq<typeof T.infer, string[]> = true;
	expect(T.json).toEqual(type("string[]").json);
});

it("chained", () => {
	const T = type({ a: "string" }).array();
	const _0: Eq<typeof T.infer, { a: string }[]> = true;

	expect(() => type({ a: "hmm" }).array()).toThrow('unknown keyword "hmm" in "hmm"');
});

it("incomplete token", () => {
	expect(() => type("string[")).toThrow("expected ']' in \"string[\"");
});
