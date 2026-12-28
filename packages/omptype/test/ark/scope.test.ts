import { describe, expect, it } from "bun:test";
import { scope, type } from "@oh-my-pi/omptype/ark";

it.each([
	["base definition", () => scope({ actual: { name: "string" } }), () => type({ name: "string" })],
	["type definition inline", () => scope({ actual: type({ name: "string" }) }), () => type({ name: "string" })],
	[
		"interdependent",
		() => scope({ l: "string > 5", r: "string.email <= 10", actual: "l & r" }),
		() => type("string.email <= 10 & string > 5"),
	],
	["object tuple", () => scope({ ref: "string", actual: [{ c: "ref" }] }), () => type([{ c: "string" }])],
	[
		"semantically valid helpers",
		() => {
			const $ = scope({ n: () => $.type("number"), actual: () => $.type("n<10") });
			return $;
		},
		() => type("number").lessThan(10),
	],
] as const)("%s", (_, $, expected) => {
	expect($().export().actual.expression).toEqual(expected().expression);
});

it("infers its own helpers", () => {
	const $ = scope({ a: () => $.type("string"), b: () => $.type("number") });
	const types = $.export();
	expect(types.a.expression).toEqual("string");
	expect(types.b.expression).toEqual("number");
	expect(types.a.$.json).toEqual($.json);
	expect(types.b.$.json).toEqual($.json);
});

it.each([
	["unresolvable alias", () => scope({ a: "strong" }).export()],
	["invalid inline type", () => scope({ a: type("strong") })],
	[
		"helper parse error",
		() => {
			const $ = scope({ a: () => $.type("kung|foo") });
			return $.export();
		},
	],
	[
		"semantically invalid helper",
		() => {
			const $ = scope({ b: () => $.type("boolean"), lessThan10: () => $.type("b<10") });
			return $.export();
		},
	],
	// previously the alias `Unexpected` allowed a type string matching its own error message
	[
		"ridiculous unexpected alias",
		() => scope({ Unexpected: {}, User: { name: "Unexpected character 'c'" } }).export(),
	],
] as const)("errors on %s", (_, fn) => {
	expect(fn).toThrow();
});

it("cross-scope reference", () => {
	const { Apple } = scope({ Apple: { pear: "Pear" }, Pear: { tasty: "true" } }).export();
	expect(
		scope({ X: Apple })
			.export()
			.X({ pear: { tasty: true } }),
	).toEqual({ pear: { tasty: true } });
});

describe("cyclic", () => {
	it("base", () => {
		const types = scope({ a: { b: "b" }, b: { a: "a" } }).export();
		const a = {} as { b: typeof b };
		const b = { a };
		a.b = b;
		expect(types.a(a)).toEqual(a);
		expect(types.a({ b: { a: { b: { a: 5 } } } }).toString()).toBe("b.a.b.a must be an object (was a number)");
	});

	const getCyclicScope = () =>
		scope({
			package: { name: "string", "dependencies?": "package[]", "contributors?": "contributor[]" },
			contributor: { email: "string.email", "packages?": "package[]" },
		});

	type Package = { name: string; dependencies?: Package[]; contributors?: { email: string; packages?: Package[] }[] };

	const getCyclicData = () => {
		const packageData = {
			name: "arktype",
			dependencies: [{ name: "typescript" }],
			contributors: [{ email: "david@arktype.io" }],
		} satisfies Package;
		packageData.dependencies.push(packageData);
		return packageData;
	};

	it("allows valid", () => {
		const data = getCyclicData();
		const out = getCyclicScope().export().package(data);
		expect(out).toBe(data);
		expect((out as Package).dependencies?.[1]).toBe(data);
	});

	it("adds errors on invalid", () => {
		const data = getCyclicData();
		data.contributors[0].email = "ssalbdivad";
		// ideally would only include one error: https://github.com/arktypeio/arktype/issues/924
		expect(getCyclicScope().export().package(data).toString())
			.toBe(`dependencies[1].contributors[0].email must be an email address (was "ssalbdivad")
contributors[0].email must be an email address (was "ssalbdivad")`);
	});

	it("can include cyclic data in message", () => {
		const nonSelfDependent = getCyclicScope().type([
			"package",
			":",
			p => !p.dependencies?.some(d => d.name === p.name),
		]);
		expect(nonSelfDependent(getCyclicData()).toString()).toBe(
			'must be valid according to an anonymous predicate (was {"name":"arktype","dependencies":[{"name":"typescript"},"(cycle)"],"contributors":[{"email":"david@arktype.io"}]})',
		);
	});

	it("intersect cyclic reference", () => {
		const types = scope({ arf: { b: "bork" }, bork: { c: "arf&bork" } }).export();
		const a = {} as typeof types.arf.infer;
		const b = { c: {} } as typeof types.bork.infer;
		a.b = b;
		b.c.b = b;
		b.c.c = b.c;
		expect(types.arf(a)).toEqual(a);
		expect(types.arf({ b: { c: {} } }).toString()).toBe("b.c.b must be bork (was missing)");
	});

	it("union cyclic reference", () => {
		const types = scope({ a: { b: "b" }, b: { a: "a|3" } }).export();
		const valid: typeof types.a.infer = { b: { a: 3 } };
		expect(types.a(valid)).toEqual(valid);
		valid.b.a = valid;
		expect(types.a(valid)).toEqual(valid);
		expect(types.a({ b: { a: { b: { a: 4 } } } }).toString()).toBe("b.a.b.a must be a or 3 (was a number)");
	});

	// https://github.com/arktypeio/arktype/issues/1138
	it("cyclic array", () => {
		const types = scope({
			primitive: "boolean | number | string",
			record: { "[string]": "value" },
			value: "primitive | record | value[]",
		}).export();
		expect(types.value(5)).toEqual(5);
		expect(types.value([{ a: [true] }])).toEqual([{ a: [true] }]);
		expect(types.value([null])).toBeInstanceOf(type.errors);
	});
});

it("can override ambient aliases", () => {
	const types = scope({ foo: { bar: "string" }, string: type.number }).export();
	expect(types.foo({ bar: 1 })).toEqual({ bar: 1 });
	expect(types.foo({ bar: "1" }).toString()).toBe("bar must be a number (was a string)");
});

it("resolves keyword array elements in their own scope, even with a warm global definition", () => {
	const global = type("string[]");
	const scoped = scope({ string: type.number, list: "string[]" }).export().list;
	expect(scoped.allows([1])).toBe(true);
	expect(scoped.allows([""])).toBe(false);
	expect(global.allows([""])).toBe(true);
	expect(type("string[]").allows([1])).toBe(false);
});
