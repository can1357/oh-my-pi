import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype/ark";
import type { Eq } from "../type-assert";

it("inserts defaults across notations without replacing supplied values", () => {
	const T = type({
		a: "string",
		text: "number = 5",
		tuple: ["number", "=", 5],
		factory: ["number", "=", () => 5 as const],
	});
	const _shape: Eq<
		typeof T.t,
		{ a: string; text: Default<number, 5>; tuple: Default<number, 5>; factory: Default<number, 5> }
	> = true;
	const _input: Eq<typeof T.inferIn, { a: string; text?: number; tuple?: number; factory?: number }> = true;
	const _output: Eq<typeof T.infer, { a: string; text: number; tuple: number; factory: number }> = true;
	expect(T({ a: "", text: 0 })).toEqual({ a: "", text: 0, tuple: 5, factory: 5 });
	expect(String(T({ tuple: 4 }))).toBe("a must be a string (was missing)");
	expect(String(T({ a: "", tuple: "" }))).toBe("tuple must be a number (was a string)");
});

it("inserts defaults in jitless modules (#1335) and resolves scoped aliases", () => {
	const types = type.module(
		{
			Number: "number",
			Text: { bar: "Number = 5" },
			Tuple: { bar: ["Number", "=", 5] },
		},
		{ jitless: true },
	);
	const _same: Eq<typeof types.Text.t, typeof types.Tuple.t> = true;
	expect(types.Text.json).toEqual({
		domain: "object",
		required: [],
		optional: [{ default: 5, key: "bar", value: "number" }],
	});
	expect(types.Tuple.json).toEqual(types.Text.json);
	expect(types.Text({})).toEqual({ bar: 5 });
	expect(types.Tuple({ bar: 1 })).toEqual({ bar: 1 });
});

it("extracts optional input and required output for chained defaults", () => {
	const T = type({ foo: type("number").default(0) });
	const _shape: Eq<typeof T.t, { foo: Default<number, 0> }> = true;
	const _input: Eq<[typeof T.in.t, typeof T.inferIn], [{ foo?: number }, { foo?: number }]> = true;
	const _output: Eq<[typeof T.out.t, typeof T.inferOut], [{ foo: number }, { foo: number }]> = true;
	expect(T.in.allows({})).toBe(true);
	expect(T.out.allows({})).toBe(false);
});

it("parses primitive string defaults with the same types and IR as tuple defaults", () => {
	const Text = type({
		number: "number = 42",
		bigint: "bigint = 100n",
		string: 'string = "foo"',
		bool: "boolean = false",
		nil: "object | null = null",
		undef: "unknown = undefined",
	});
	const Tuple = type({
		number: ["number", "=", 42],
		bigint: ["bigint", "=", 100n],
		string: ["string", "=", "foo"],
		bool: ["boolean", "=", false],
		nil: ["object | null", "=", null],
		undef: ["unknown", "=", undefined],
	});
	const _same: Eq<typeof Text, typeof Tuple> = true;
	expect(Text.json).toEqual(Tuple.json);
	expect(Text({})).toEqual({ number: 42, bigint: 100n, string: "foo", bool: false, nil: null, undef: undefined });
});

it("parses Date defaults and gives each output a fresh instance", () => {
	const T = type({ date: 'Date = d"1993-05-21"' });
	T.assert({}).date.setMilliseconds(123);
	expect(T.assert({}).date.toISOString()).toBe("1993-05-21T00:00:00.000Z");
});

it.each([
	// @ts-expect-error Defaults are not allowed on the root.
	["root string", () => type("string='foo'")],
	// @ts-expect-error Defaults are not allowed on the root.
	["root tuple", () => type(["string", "=", "foo"])],
	// @ts-expect-error Defaults are not allowed inside expression operands.
	["union operand", () => type(["string = 'foo'", "|", "number"])],
	// @ts-expect-error Defaults are not allowed on a module entry.
	["module entry", () => type.module({ foo: ["string", "=", ""] })],
	// @ts-expect-error A default expression needs a literal value.
	["nonliteral", () => type({ foo: "unknown = number" })],
	// @ts-expect-error An optional key cannot carry a default.
	["optional key", () => type({ "foo?": "number = 5" })],
	// @ts-expect-error An index key cannot carry a default.
	["index signature", () => type({ "[string]": ["number", "=", 5] })],
	// @ts-expect-error A plain object default must use a factory, even for unknown.
	["plain object", () => type({ foo: ["unknown", "=", { foo: "bar" }] })],
] as const)("rejects a default in a %s", (_name, build) => {
	expect(build).toThrow("default");
});

it("rejects a trailing expression after a default (#1507)", () => {
	// @ts-expect-error The pipe expression is not part of the default literal.
	expect(() => type({ test: "'y' | 'n' = 'n' |> 'y'" })).toThrow("unexpected");
});

it.each([
	// @ts-expect-error The literal is not assignable to the declared input.
	["tuple", () => type({ foo: ["number", "=", "5"] }), "foo must be a number (was a string)"],
	// @ts-expect-error The literal is not assignable to the declared input.
	["string", () => type({ foo: "number = true" }), "foo must be a number (was boolean)"],
	// @ts-expect-error The inferred factory result does not satisfy the object schema.
	[
		"factory",
		() => type({ foo: [{ a: "number" }, "=", () => ({ a: "bar" })] }),
		"foo.a must be a number (was a string)",
	],
	// @ts-expect-error Neither union member accepts boolean.
	[
		"union",
		() => type({ foo: [["number[]", "|", "string"], "=", true] }),
		"foo must be an array or a string (was boolean)",
	],
	// @ts-expect-error A bad literal default must not cause an instantiation depth error.
	["chained union", () => type("number[]", "|", "string").default(true), "must be an array or a string (was boolean)"],
	// @ts-expect-error A bad factory default must not cause an instantiation depth error.
	[
		"chained union factory",
		() => type("number[]", "|", "string").default(() => true),
		"must be an array or a string (was boolean)",
	],
	// @ts-expect-error The default must satisfy the morph input, not its output.
	["morph literal", () => type({ foo: "string.numeric.parse = true" }), "must be a string (was boolean)"],
	// @ts-expect-error The default factory must satisfy the morph input, not its output.
	["morph factory", () => type({ foo: ["string.numeric.parse", "=", () => 1] }), "must be a string (was a number)"],
	// @ts-expect-error Every factory array element must satisfy the morph input.
	[
		"morphed array",
		() =>
			type("number[]")
				.pipe(String)
				.default(() => ["a"]),
		"Default value at [0] must be a number (was a string)",
	],
	// @ts-expect-error Nested factory values must satisfy the property schema.
	[
		"chained object",
		() => type({ foo: "number" }).default(() => ({ foo: "bar" })),
		"Default foo must be a number (was a string)",
	],
] as const)("validates the input of a %s default", (_name, build, problem) => {
	expect(build).toThrow(problem);
});

it("morphs a default before returning it and distinguishes input and output types", () => {
	const T = type({
		bool: type("string")
			.pipe(v => v === "on")
			.default("off"),
		num: ["string.numeric.parse", "=", () => "123"],
	});
	const _shape: Eq<
		typeof T.t,
		{ bool: (In: Default<string, "off">) => Out<boolean>; num: (In: Default<string, string>) => To<number> }
	> = true;
	const _input: Eq<typeof T.inferIn, { bool?: string; num?: string }> = true;
	const _output: Eq<typeof T.infer, { bool: boolean; num: number }> = true;
	expect(T({})).toEqual({ bool: false, num: 123 });
	expect(T({ bool: "on", num: "4" })).toEqual({ bool: true, num: 4 });
	expect(String(T({ bool: true }))).toBe("bool must be a string (was boolean)");
});

it("precomputes primitive morphs with and without an output schema", () => {
	let calls = 0;
	const toggle = (b: boolean) => {
		calls++;
		return !b;
	};
	const pipe = type("boolean").pipe(toggle);
	const T = type({ unchecked: pipe.default(false), checked: pipe.to("boolean").default(false) });
	const _shape: Eq<
		typeof T.t,
		{
			unchecked: (In: Default<boolean, false>) => Out<boolean>;
			checked: (In: Default<boolean, false>) => To<boolean>;
		}
	> = true;
	const expected = { unchecked: true, checked: true };
	expect(T({})).toEqual(expected);
	expect(calls).toBe(2);
	expect(T({})).toEqual(expected);
	expect(calls).toBe(2);
});

it("does not share a mutable result of a primitive morph", () => {
	const T = type({
		foo: type("string")
			.pipe(s => ({ nest: s }))
			.default("foo"),
	});
	const _shape: Eq<typeof T.t, { foo: (In: Default<string, "foo">) => Out<{ nest: string }> }> = true;
	T.assert({}).foo.nest = "changed";
	expect(T({})).toEqual({ foo: { nest: "foo" } });
});

it("pipes both undefined and missing fields", () => {
	const fallback = new Date("2020-01-01");
	const T = type({
		week: type("string | undefined")
			.pipe(input => (input ? new Date(input) : fallback))
			.default(fallback.toISOString()),
	});
	expect(T({ week: "2023-01-01" })).toEqual({ week: new Date("2023-01-01") });
	expect(T({ week: undefined })).toEqual({ week: fallback });
	expect(T({})).toEqual({ week: fallback });
});

it("reconciles defaults when intersecting optional and required properties", () => {
	const L = type({ bar: ["number", "=", 5] });
	expect(L.and({ "bar?": "5" })({})).toEqual({ bar: 5 });
	expect(L.and({ bar: ["5", "=", 5] })({})).toEqual({ bar: 5 });
	expect(String(L.and({ bar: "number" })({}))).toBe("bar must be a number (was missing)");
	expect(() => L.and({ bar: ["number", "=", 6] })).toThrow("Invalid intersection of default values 5 & 6");
});

it("can default unknowns to primitives, arrays and functions", () => {
	const fn = () => {};
	const T = type({
		primitive: ["unknown", "=", true],
		array: ["unknown", "=", () => [true]],
		fn: ["unknown.any", "=", () => fn],
	});
	expect(T({})).toEqual({ primitive: true, array: [true], fn });
});

it("validates regex-subtype defaults as well as plain primitives", () => {
	const T = type({
		foo: [/^foo/ as type.cast<`foo${string}`>, "=", "foobar"],
		bar: [/bar$/ as type.cast<`${string}bar`>, "=", () => "foobar" as const],
	});
	expect(T({})).toEqual({ foo: "foobar", bar: "foobar" });
});

it("requires callable, argless factories", () => {
	// @ts-expect-error A class is not callable as a factory.
	expect(() => type({ bar: ["Function", "=", class {}] })).toThrow("Cannot call a class constructor without |new|");
	// @ts-expect-error The factory needs an argument.
	expect(() => type({ bar: ["number", "=", (a: number) => a] })).toThrow("must be a number");
});

it("calls function and union factories for each missing field", () => {
	let functionCalls = 0;
	let unionCalls = 0;
	const T = type({
		fn: type("Function").default(() => {
			const value = ++functionCalls;
			return () => value;
		}),
		union: [["number", "|", "number[]"], "=", () => (unionCalls % 2 ? ++unionCalls : [++unionCalls])],
	});
	const _function: Eq<typeof T.t.fn, Default<Function, () => number>> = true;
	const first = T.assert({});
	const second = T.assert({});
	expect([first.fn(), first.union]).toEqual([3, 2]);
	expect([second.fn(), second.union]).toEqual([4, [3]]);
});

it("produces fresh arrays and objects, applying nested defaults and morphs", () => {
	const T = type({
		array: type("number[]").default(() => [1]),
		list: type("number[]")
			.pipe(v => v.map(String))
			.default(() => [1]),
		nested: type({ foo: "string = 'foo'" }).default(() => ({})),
	});
	const first = T.assert({});
	first.array.push(2);
	first.nested.foo = "bar";
	expect(T({})).toEqual({ array: [1], list: ["1"], nested: { foo: "foo" } });
});

it("extracts defaults from cyclic types", () => {
	const T = type({ defaulted: "number = 0", "nested?": "this" });
	const value = T.assert({ nested: {} });
	const _root: Eq<typeof value.defaulted, number> = true;
	const nested = value.nested?.defaulted;
	const _nested: Eq<typeof nested, number | undefined> = true;
	expect(value).toEqual({ defaulted: 0, nested: { defaulted: 0 } });
});
