import { describe, expect, it } from "bun:test";
import { scope, type } from "@oh-my-pi/omptype/ark";

const boxScope = () => scope({ "box<t,u>": { box: "t|u" }, bitBox: "box<0,1>" });

describe("instantiation matches the equivalent non-generic type", () => {
	it.each([
		[
			"unary",
			() => type("<t>", { box: "t" })({ cat: { isAlive: "boolean" } }),
			() => type({ box: { cat: { isAlive: "boolean" } } }),
		],
		// ideally reduced to { cat: { isAlive: boolean } }: https://github.com/arktypeio/arktype/issues/751
		[
			"binary",
			() => type("<first, second>", "first|second")({ cat: { isAlive: "true" } }, { cat: { isAlive: "false" } }),
			() => type({ cat: { isAlive: "true" } }, "|", { cat: { isAlive: "false" } }),
		],
		[
			"referenced from other scope",
			() =>
				scope({ arrayOf: type("<t>", "t[]") })
					.export()
					.arrayOf("string"),
			() => type("string[]"),
		],
		["scoped reference", () => boxScope().export().bitBox, () => type({ box: "0|1" })],
		[
			"scoped nested",
			() => boxScope().type("box<0|1, box<'one', 'zero'>>"),
			() => type({ box: ["0|1", "|", { box: "'one'|'zero'" }] }),
		],
		[
			"scoped in expression",
			() => boxScope().type("string | box<0, 1> | boolean"),
			() => type("string", "|", { box: "0|1" }).or("boolean"),
		],
		// differentiates a right bound's > from the closing > of an instantiation
		["right bounds", () => boxScope().type("box<number>5, string>=7>"), () => type({ box: "number>5|string>=7" })],
		[
			"parameter supercedes alias with same name",
			() =>
				scope({ "box<Foo>": { box: "Foo|Bar" }, Foo: "'foo'", Bar: "'bar'" })
					.export()
					.box("'baz'"),
			() => type({ box: "'baz' | 'bar'" }),
		],
		[
			"leading and trailing whitespace",
			() => scope({ "box< a , b >": { box: " a | b " }, actual: "  box  < 'foo'  ,   'bar'  > " }).export().actual,
			() => type({ box: "'foo' | 'bar'" }),
		],
		[
			"external scope reference",
			() => {
				const types = scope({ external: "'external'", "orExternal<t>": "t|external" }).export();
				return scope({ orExternal: types.orExternal, internal: "orExternal<'internal'>" }).export().internal;
			},
			() => type("'internal' | 'external'"),
		],
		[
			"type.generic",
			() => type.generic(["t", { foo: "number" }])({ boxOf: "t" })({ foo: "number" }),
			() => type({ boxOf: { foo: "number" } }),
		],
		[
			"type.generic constrained",
			() => type.generic(["s", "string"])("s > 0")("string.alpha"),
			() => type("string.alpha > 0"),
		],
		[
			"hkt schema callback",
			() => type.generic("T")(args => type("instanceof", Box).and({ data: args.T }))({ name: "string" }),
			() => type("instanceof", Box).and({ data: { name: "string" } }),
		],
		[
			"parameter constraint",
			() => type("<arr extends unknown[]>", "arr > 0")("number[]"),
			() => type("number[] > 0"),
		],
		[
			"constraint with whitespace",
			() => type("<   arr     extends    unknown  []>", "arr > 0")("number[]"),
			() => type("number[] > 0"),
		],
		[
			"constrained constraint",
			() => type("<n extends number > 0>", "n % 1")("number > 0"),
			() => type("number.integer > 0"),
		],
		[
			"constraint with scope alias",
			() =>
				scope({ "entry<k extends key, v>": ["k", "v"], key: "string | symbol" })
					.export()
					.entry("string", "number"),
			() => type(["string", "number"]),
		],
		[
			"constraint satisfied by string parameter",
			() => scope({ "entry<k extends Key, v>": ["k", "v"], foobar: "entry<'foo', 'bar'>" }).export().foobar,
			() => type(["'foo'", "'bar'"]),
		],
	] as const)("%s", (_, actual, expected) => {
		expect(actual().json).toEqual(expected().json);
	});
});

class Box<T> {
	data: T;
	constructor(data: T) {
		this.data = data;
	}
}

it.each([
	// @ts-expect-error
	["this in generic def", () => type("<t>", { box: "t | this" })],
	["too few args", () => type("<a, b>", ["a", "b"])("string")],
	["too many args", () => type("<a, b>", ["a", "b"])("string", "number", "boolean")],
	["unsatisfied constraint", () => type("<n extends number > 0>", "n % 1")("number")],
	// @ts-expect-error
	["unsatisfied string constraint", () => scope({ "entry<k extends Key, v>": ["k", "v"] }).type("entry<0, 1>")],
	// @ts-expect-error
	[
		"unsatisfied scope alias constraint",
		() =>
			scope({ "entry<k extends key, v>": ["k", "v"], key: "string" })
				.export()
				.entry("boolean", "number"),
	],
	[
		"unsatisfied constraint in scope definition",
		// @ts-expect-error
		() =>
			scope({
				"entry<k extends specialKey, v>": ["k", "v"],
				specialKey: "string | symbol",
				badEntry: "entry<1, 0>",
			}).export(),
	],
	// @ts-expect-error
	["constraint parse error", () => type("<n extends nummer>", "n > 0")],
	// @ts-expect-error
	["constraint semantic error", () => type("<boo extends boolean > 0>", "boo")],
	// @ts-expect-error
	["default constraint is unknown", () => type("<arr>", "arr > 0")],
	// @ts-expect-error
	["unclosed instantiation", () => boxScope().type("box<0,  1")],
	// @ts-expect-error
	["extra >", () => boxScope().type("box<0,  1>>")],
	// @ts-expect-error
	["too few scoped args", () => boxScope().type("box<0,box<2 | 3>>")],
	// @ts-expect-error
	["too many scoped args", () => boxScope().type("box<0, box<1, 2, 3>>")],
	// @ts-expect-error
	["syntactic error in arg", () => boxScope().type("box<1, number%0>")],
	// @ts-expect-error
	["semantic error in arg", () => boxScope().type("box<1,string%2>")],
	// @ts-expect-error
	["empty string in declaration", () => scope({ "box<t,,u>": "string" }).export()],
	// @ts-expect-error
	["generic param violation", () => type.generic(["t", { foo: "number" }])({ boxOf: "t" })({ foo: "string" })],
	["invalid external helper def", () => type.raw({ box: "nummer" })],
] as const)("throws on %s", (_, fn) => {
	expect(fn).toThrow();
});

it("this in arg", () => {
	const T = type("<t>", { box: "t" })({ a: "string | this" });
	expect(String(T.expression)).toMatch(/{ box: { a: string \| .* } }/);
	expect(T.allows({ box: { a: { a: "leaf" } } })).toBe(true);
	expect(T.allows({ box: { a: 1 } })).toBe(false);
});

it("builds callback generics with constrained parameters", () => {
	const g = type.generic(["S", "string"], ["N", { value: "number" }])(args => [args.S.atLeastLength(1), args.N]);
	const T = g("string", { value: "1" });
	expect(T.allows(["x", { value: 1 }])).toBe(true);
	expect(T.allows(["", { value: 1 }])).toBe(false);
	expect(() => g("string", { value: "string" })).toThrow();
});

it("preserves generic parameters across recursive instantiations", () => {
	const types = scope({
		"alternate<a, b>": { swap: "alternate<b, a>", order: ["a", "b"] },
		reference: "alternate<0, 1>",
	}).export();
	expect(types.reference.expression).toContain("order: [0, 1]");
	expect(types.reference.expression).toContain("order: [1, 0]");
	expect(types.reference.expression).toContain("alternate<0,1>");

	const fromCall = types.alternate("'off'", "'on'");
	expect(fromCall.expression).toContain('order: ["off", "on"]');
	expect(fromCall.expression).toContain('order: ["on", "off"]');
	expect(fromCall.expression).toMatch(/alternate<"(off|on)","(off|on)">/);
});

it("supports generic helpers authored with type.validate", () => {
	const createBox = <const def>(of: type.validate<def>): type.instantiate<{ box: def }> =>
		type.raw({ box: of }) as never;
	const BoxType = createBox("string");
	expect(BoxType.allows({ box: "value" })).toBe(true);
	expect(BoxType.allows({ box: 1 })).toBe(false);
});
