import { expect, it } from "bun:test";
import { scope, type } from "@oh-my-pi/omptype/ark";
import type { Eq } from "../type-assert";

it("validates string keys but does not constrain symbols", () => {
	const T = type({ "[string]": "string" });
	const _inferred: Eq<typeof T.infer, { [key: string]: string }> = true;
	const withSymbol = { a: "a", [Symbol()]: null };
	expect(T(withSymbol)).toEqual(withSymbol);
	expect(String(T({ a: 1, b: false }))).toBe("a must be a string (was a number)\nb must be a string (was boolean)");
});

it("validates symbol keys but does not constrain strings", () => {
	const T = type({ "[symbol]": "1" });
	const _inferred: Eq<typeof T.infer, { [key: symbol]: 1 }> = true;
	const key = Symbol("key");
	expect(T.allows({ a: 999, [key]: 1 })).toBe(true);
	expect(String(T({ [key]: 0 }))).toBe(`[${String(key)}] must be 1 (was 0)`);
});

it("enumerable indexed union", () => {
	const O = type({ "['foo' | 'bar']": "string" });
	const Expected = type({ foo: "string", bar: "string" });
	const _type16: Eq<typeof O, typeof Expected> = true;
});

it("non-enumerable indexed union", () => {
	const O = type({ "[string | symbol]": "string" });
	const _type18: Eq<typeof O.infer, { [x: string]: string; [x: symbol]: string }> = true;
});

it("dispatches separate string and symbol indexes", () => {
	const T = type({ "[string]": "string", "[symbol]": "number" });
	const _inferred: Eq<typeof T.infer, { [x: string]: string; [x: symbol]: number }> = true;
	const sym = Symbol("key");
	expect(T.allows({ str: "a", [sym]: 1 })).toBe(true);
	expect(String(T({ str: 1, [sym]: "a" }))).toBe(`str must be a string (was a number)
[${String(sym)}] must be a number (was a string)`);
});

it("pattern index", () => {
	const O = type({ "[/^f/]": "number" });

	expect(O({ foo: 1, fizz: 2, other: "unmatched" })).toEqual({ foo: 1, fizz: 2, other: "unmatched" });
	expect(O({ foo: "wrong" }).toString()).toBe("foo must be a number (was a string)");
});

it("constrains named properties alongside an index signature", () => {
	const T = type({ "[string]": "string", required: "'foo'", "optional?": "'bar'" });
	const _inferred: Eq<typeof T.infer, { [x: string]: string; required: "foo"; optional?: "bar" }> = true;
	expect(T.allows({ required: "foo", other: "bar" })).toBe(true);
	expect(String(T({ optional: "wrong", other: 0n }))).toBe(`required must be "foo" (was missing)
optional must be "bar" (was "wrong")
other must be a string (was a bigint)`);
});

it("index key from scope", () => {
	const types = scope({ key: "symbol|'foo'", obj: { "[key]": "string" } }).export();
	const _key: Eq<typeof types.key.infer, symbol | "foo"> = true;
	const Expected = type({ "[symbol]": "string", foo: "string" });
	expect(types.obj.json).toEqual(Expected.json);
});

it("intersection with named", () => {
	const T = type({ "[string]": "4" }).and({ "a?": "1" });
	const _inferred: Eq<typeof T.infer, { [key: string]: 4; a?: never }> = true;
});

it("intersection with right required", () => {
	const T = type({ "a?": "true" }).and({ a: "boolean" });
	const _type35: Eq<typeof T.infer, { a: true }> = true;
	expect(T.json).toEqual(type({ a: "true" }).json);
});

it.each([
	// @ts-expect-error The index references an unknown alias.
	["syntax", () => type({ "[unresolvable]": "string" }), 'unknown keyword "unresolvable"'],
	// @ts-expect-error The error message is not a schema definition.
	["invalid value", () => type({ "[unresolvable]": "'unresolvable' is unresolvable" }), "trailing tokens"],
	// @ts-expect-error Symbols do not have an ordering bound.
	["bounds", () => type({ "[symbol<5]": "string" }), 'cannot bound symbol in "symbol<5"'],
	// @ts-expect-error The domain is not a valid index key.
	[
		"key domain",
		() => type({ "[object]": "string" }),
		"indexed key definition must resolve to a string or symbol (was an object)",
	],
	// @ts-expect-error Validation reports the value expression error first.
	["invalid key and value", () => type({ "[object]": "Indexed key definition" }), 'unknown keyword "Indexed"'],
] as const)("reports index definition errors: %s", (_name, build, error) => {
	expect(build).toThrow(error);
});

it("escaped index", () => {
	const O = type({ "\\[string]": "string" });
	const _type42: Eq<typeof O.infer, { "[string]": string }> = true;
});

// https://github.com/arktypeio/arktype/issues/1040
it("can constrain optional keys", () => {
	const Repro = type({
		normal: "string>0",
		"optional?": "string>0",
	});

	type Expected = { normal: string; optional?: string };

	const _type44: Eq<Expected, typeof Repro.infer> = true;
	const _type45: Eq<Expected, typeof Repro.inferIn> = true;
});
