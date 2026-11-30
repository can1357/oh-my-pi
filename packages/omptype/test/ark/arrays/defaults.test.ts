import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype/ark";
import type { Eq } from "../type-assert";

it("single element tuple", () => {
	const T = type([["number", "=", 5]]);
	expect(T([])).toEqual([5]);
	expect(T([1])).toEqual([1]);
	expect(String(T([null]))).toBe("[0] must be a number (was null)");
	expect(String(T([1, 2]))).toBe("must be an array of at most length 1 (was an array)");
});

it("string", () => {
	const T = type(["string = 'foo'"]);
	expect(T([])).toEqual(["foo"]);
	expect(T(["bar"])).toEqual(["bar"]);
	expect(String(T([false]))).toBe("[0] must be a string (was boolean)");
});

it("defaults following prefix", () => {
	const T = type(["string", "number = 5"]);
	expect(T([""])).toEqual(["", 5]);
	expect(T(["", 7])).toEqual(["", 7]);

	expect(String(T([]))).toBe("must be an array of at least length 1 (was an array)");
});

it("defaults preceding variadic", () => {
	const T = type(["number", "string = 'foo'", "...", "number[]"]);

	expect(T([5])).toEqual([5, "foo"]);
	expect(T([8, "bar", 5])).toEqual([8, "bar", 5]);

	expect(String(T([]))).toBe("must be an array of at least length 1 (was an array)");
	expect(String(T([5, 5]))).toBe("[1] must be a string (was a number)");
});

it("default after undefaulted optional", () => {
	expect(() => type(["number?", "number = 5"])).toThrow(
		"A defaultable element may not follow an optional element without a default",
	);
});

it("extracts optional tuple input and required output", () => {
	const T = type(["number = 5"]);
	const _input: Eq<[typeof T.in.t, typeof T.inferIn], [[number?], [number?]]> = true;
	const _output: Eq<[typeof T.out.t, typeof T.inferOut], [[number], [number]]> = true;
	expect(T.in.allows([])).toBe(true);
	expect(T.out.allows([])).toBe(false);
});
