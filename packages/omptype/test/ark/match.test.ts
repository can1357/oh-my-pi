import { describe, expect, it } from "bun:test";
import { match, scope, type } from "@oh-my-pi/omptype/ark";

it("single object", () => {
	const sizeOf = type.match({ "string|Array": v => v.length, number: v => v, bigint: v => v, default: "assert" });
	expect(sizeOf("abc")).toEqual(3);
	expect(sizeOf([1, 2, 3])).toEqual(3);
	expect(sizeOf(5n)).toEqual(5n);
	expect(() => sizeOf(true)).toThrow("must be a string, an array, a number or a bigint (was boolean)");
});

it("chained cases", () => {
	const matcher = match({ string: s => s, number: n => n })
		.case("boolean", b => b)
		.default("assert");
	expect(matcher("abc")).toEqual("abc");
	expect(matcher(4)).toEqual(4);
	expect(matcher(true)).toEqual(true);
	expect(() => matcher(null)).toThrow(/must be (?=[^(]*boolean)(?=[^(]*number)(?=[^(]*string).*\(was null\)/);
});

it("multiple case blocks", () => {
	const m = match({ "1": n => n, "2": n => n + 2 }).match({ "3": n => n + 3, default: "assert" });
	expect([m(1), m(2), m(3)]).toEqual([1, 4, 6]);
});

it("default handler, never and reject", () => {
	const withDefault = type.match({ string: s => s.length, default: v => v });
	expect(withDefault("foo")).toEqual(3);
	expect(withDefault(5)).toEqual(5);
	expect(type.match({ string: s => s.length, default: "never" })("foo")).toEqual(3);

	const reject = type.match({ string: s => s.length, number: n => n, default: "reject" });
	expect(reject(3)).toEqual(3);
	expect(reject(null).summary).toBe("must be a string or a number (was null)");
});

it("within scope", () => {
	const calls: number[] = [];
	const matcher = scope({ three: "3", sixty: "60", no: "'no'" })
		.match({ three: () => calls.push(3) })
		.case("sixty", () => calls.push(60))
		.default("assert");
	matcher(3);
	matcher(60);
	expect(calls).toEqual([3, 60]);
});

it("semantic error in case", () => {
	// @ts-expect-error
	expect(() => match({ "boolean < 5": () => true })).toThrow();
});

it("in() restricts input for fluent and object cases", () => {
	const fluent = match
		.in<string | number>()
		.case("string", s => s)
		.case("number", n => n)
		.default("never");
	const fromDef = match
		.in("string | number")
		.match({ string: s => s, number: n => n })
		.default("assert");
	// @ts-expect-error
	expect(() => fluent(true)).toThrow("must be a string or a number (was boolean)");
	// @ts-expect-error
	expect(() => fromDef(true)).toThrow("must be a string or a number (was boolean)");
});

it("allows ordered overlapping and prunes subtype cases", () => {
	const m = match({
		"0 < number < 10": n => [0, n],
		"number > 0": n => [1, n],
		number: n => [2, n],
		default: v => [3, v],
	});
	expect([m(5), m(11), m(0), m(undefined)]).toEqual([
		[0, 5],
		[1, 11],
		[2, 0],
		[3, undefined],
	]);

	// "4 < number < 6" is a subtype of a previous case so it is never hit
	const pruned = match({
		"0 < number < 10": n => [0, n],
		"4 < number < 6": n => [1, n],
		number: n => [2, n],
		default: v => [3, v],
	});
	expect([pruned(5), pruned(11), pruned(null)]).toEqual([
		[0, 5],
		[2, 11],
		[3, null],
	]);
});

describe("at", () => {
	it("unknown allows any key", () => {
		const m = match
			.at("n")
			.match({ "0": o => `${o.n} = 0` as const, "1": o => `${o.n} = 1` as const, default: "never" });
		expect(m({ n: 0 })).toEqual("0 = 0");
		expect(m({ n: 1 })).toEqual("1 = 1");
		// @ts-expect-error
		expect(() => m({})).toThrow("n must be 0 or 1 (was missing)");
	});

	it("in", () => {
		const m = match
			.in<{ kind: string }>()
			.at("kind")
			.case("'a'", o => [o.kind])
			.default(o => o.kind);
		expect(m({ kind: "a" })).toEqual(["a"]);
		expect(m({ kind: "b" })).toEqual("b");
	});

	it("keyless in", () => {
		const m = match
			.in<object>()
			.at("foo")
			.match({ true: t => t, default: "assert" });
		expect(m({ foo: true, extra: 1 })).toEqual({ foo: true, extra: 1 });
	});

	it("at with cases param", () => {
		const m = match.at("foo", { string: o => o.foo.length, number: o => `${o.foo + 1}`, default: "never" });
		expect(m({ foo: "abc" })).toEqual(3);
		expect(m({ foo: 1 })).toEqual("2");
	});

	it("at after in", () => {
		const m = match
			.in<{ id: 0 | 1 | 2 }>()
			.at("id")
			.match({ "0": o => o.id, number: o => o.id, default: "never" });
		expect(m({ id: 0 })).toEqual(0);
		expect(m({ id: 2 })).toEqual(2);
	});

	it("multiple ats", () => {
		// @ts-expect-error
		expect(() => match.at("foo", { string: o => o.foo.length }).at("bar")).toThrow();
	});
});

it("initial case", () => {
	expect(match.case("string", Number.parseInt).default("assert")("42")).toEqual(42);
});

it("reference in object", () => {
	const T = type({ foo: match({ string: s => s.length, default: "assert" }) });
	expect(T({ foo: "foo" })).toEqual({ foo: 3 });
	expect(T({ foo: 5 }).toString()).toEqual("foo must be a string (was a number)");
});

it("morph keys", () => {
	const parseNum = type.match({ "string.numeric.parse": valid => valid, default: () => null });
	expect(parseNum("12.34")).toEqual(12.34);
	expect(parseNum(12.34)).toEqual(null);

	const parseIntMatch = match.case("string.integer.parse", valid => valid).default(() => null);
	expect(parseIntMatch("1234", 10)).toEqual(1234);
	expect(parseIntMatch(1234, 10)).toEqual(null);
});

it("accounts for ordering during discrimination", () => {
	const m = match
		.case({ id: "string" }, o => o.id)
		.case({ kind: "'string'" }, o => o.kind)
		.case({ kind: "'number'" }, o => o.kind)
		.case({ id: "number" }, o => o.id)
		.default("assert");
	expect(m({ id: "id", kind: "string" })).toEqual("id");
	expect(m({ id: 5, kind: "string" })).toEqual("string");
	expect(m({ id: 5, kind: "number" })).toEqual("number");
	expect(m({ id: 5, kind: "other" })).toEqual(5);
});

it("allows number keys and union inputs", () => {
	const numeric = match({ 0: n => `${n}` as const, 1: n => `${n}` as const, default: "assert" });
	expect(numeric(1)).toEqual("1");
	expect(() => numeric(2)).toThrow("must be 0 or 1");

	const stringify = type.match({ "true | 1": n => `${n}`, "false | 0": n => `${n}`, default: "assert" });
	expect([true, false, 1, 0].map(stringify)).toEqual(["true", "false", "1", "0"]);
});

it("discriminated", () => {
	type Data = { id: 1; oneValue: number } | { id: 2; twoValue: string };
	const m = match
		.in<Data>()
		.at("id")
		.match({ 1: o => `${o.oneValue}!`, 2: o => o.twoValue.length, default: "assert" });
	expect(m({ id: 1, oneValue: 1 })).toEqual("1!");
	expect(m({ id: 2, twoValue: "two" })).toEqual(3);
	// @ts-expect-error
	expect(() => m({ oneValue: 3 })).toThrow("id must be 1 or 2 (was missing)");
});

it("docs example 2", () => {
	const sizeOf = match({ string: v => v.length, number: v => v, bigint: v => v })
		.case({ length: "number" }, o => o.length)
		.default("assert");
	expect(sizeOf({ name: "David", length: 5 })).toEqual(5);
	expect(() => sizeOf(null)).toThrow("must be a string, a number, a bigint or an object (was null)");
});

it("validates in without assertion, asserts with default: assert", () => {
	const exclaimFoo = match.in({ foo: "string" }).at("foo", { default: o => `${o.foo}!` as const });
	expect(exclaimFoo({ foo: "foo" })).toEqual("foo!");
	// @ts-expect-error
	const invalid = exclaimFoo({ foo: 5 });
	expect(invalid).toBeInstanceOf(type.errors);
	expect(invalid.summary).toEqual("foo must be a string (was a number)");

	const fooToLength = match.in({ foo: "string" }).at("foo", { "string > 0": o => o.foo.length, default: "assert" });
	expect(fooToLength({ foo: "foo" })).toEqual(3);
	// @ts-expect-error
	expect(() => fooToLength({ foo: 5 })).toThrow("foo must be a string (was a number)");
});

it("string matchers", () => {
	const noIn = match.at("kind").strings({ a: o => o.kind, b: o => o.kind, default: "assert" });
	expect([noIn({ kind: "a", value: "a" }), noIn({ kind: "b" })]).toEqual(["a", "b"]);

	type Discriminated = { kind: "a"; value: "a" } | { kind: "b"; value: "b" };
	const literal = match
		.in<Discriminated>()
		.at("kind")
		.strings({ a: o => o.value, b: o => o.value, default: "assert" });
	expect(literal({ kind: "b", value: "b" })).toEqual("b");
	// @ts-expect-error
	expect(() => literal({ kind: "d", value: "d" })).toThrow('kind must be "a" or "b" (was "d")');

	const noDefault = match
		.at("foo")
		.strings({ value: o => o.foo })
		.default("assert");
	expect(noDefault({ foo: "value" })).toEqual("value");
	const fromIn = match
		.in({ foo: "string" })
		.at("foo")
		.strings({ value: o => o.foo })
		.default("assert");
	expect(fromIn({ foo: "value" })).toEqual("value");
});

it("union at input key", () => {
	const m = type.match
		.in<{ id: 1 | 2; value: number }>()
		.at("id")
		.match({ 1: o => `${o.value}!`, 2: o => o.value, default: "assert" });
	expect(m({ id: 1, value: 42 })).toBe("42!");
	expect(m({ id: 2, value: 42 })).toBe(42);
});
