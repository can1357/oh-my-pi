import { expect, it } from "bun:test";
import { scope, type } from "@oh-my-pi/omptype/ark";

it("base", () => {
	const T = type("number").pipe(data => `${data}`);
	const out = T(5);
	expect(out).toEqual("5");
	expect(T("foo").toString()).toEqual("must be a number (was a string)");
});

it("to", () => {
	const T = type("string.json.parse").to({ name: "string", age: "number" });
	const Expected = type({ name: "string", age: "number" });
	expect(T.out.expression).toEqual(Expected.expression);
});

it("|> string syntax matches .to()", () => {
	const trim = type("string.trim |> string > 0");
	const expectedTrim = type("string.trim").to("string > 0");
	const parse = type("string.trim |> string.numeric.parse");
	const expectedParse = type("string.trim").to("string.numeric.parse");
	const union = type("string.numeric.parse |> number.integer | number.safe");
	const expectedUnion = type("string.numeric.parse").to("number.integer | number.safe");
	const reversed = type("string.numeric.parse | number.integer |> number.safe");
	const expectedReversed = type("string.numeric.parse | number.integer").to("number.safe");
	const tuple = type(["string.json.parse", "|>", { name: "string" }]);
	const args = type("string.json.parse", "|>", { name: "string" });
	const expectedObj = type("string.json.parse").to({ name: "string" });

	const cases: [Type<unknown>, Type<unknown>, unknown[]][] = [
		[trim, expectedTrim, [" ok ", "   "]],
		[parse, expectedParse, [" 42 "]],
		[union, expectedUnion, ["2.5", "2"]],
		[reversed, expectedReversed, ["2", 2]],
		[tuple, expectedObj, ['{"name":"Ada"}']],
		[args, expectedObj, ['{"name":"Ada"}']],
	];
	for (const [actual, expected, inputs] of cases) {
		for (const input of inputs) expect(String(actual(input))).toEqual(String(expected(input)));
	}
	expect(tuple('{"name":"Ada"}')).toEqual({ name: "Ada" });
	expect(() => type("string |>")).toThrow();
});

it("to morph", () => {
	const T = type("string.json.parse").to([{ name: "string", age: "number" }, "=>", (o: object) => JSON.stringify(o)]);
	expect(T('{"name":"Ada","age":37}')).toEqual('{"name":"Ada","age":37}');
});

it("try catches thrown errors and preserves validated out", () => {
	const ParseJson = type("string").pipe.try((s): object => JSON.parse(s));
	const out = ParseJson("[]");
	expect(out).toEqual([]);
	expect(ParseJson("{ unquoted: true }").toString()).toContain("morph threw SyntaxError");

	const T = type("string").pipe.try(s => JSON.parse(s), type("unknown[]"));
	const ExpectedOut = type("unknown[]");
	expect(T.out.expression).toEqual(ExpectedOut.expression);
});

it.each([
	["disjoint pipe", () => type("number>5").pipe(type("number<3")), "numeric range intersection is unsatisfiable"],
	["constraining a morph", () => type("string.numeric.parse").atMostLength(5), ""],
	[
		"morph intersection",
		() => scope({ a: ["string", "=>", d => `${d}`], b: ["string", "=>", d => `${d}!`], c: "a&b" }).export(),
		"",
	],
	["indiscriminable union", () => scope({ a: ["/.*/", "=>", s => s.trim()], b: "string", c: "a|b" }).export(), ""],
	[
		"deep morph intersection",
		() =>
			scope({
				a: { a: ["number", "=>", d => `${d}`] },
				b: { a: ["number", "=>", d => `${d}!`] },
				c: "a&b",
			}).export(),
		"",
	],
	[
		"array double intersection",
		() =>
			scope({
				a: { a: ["number>0", "=>", d => d + 1] },
				b: { a: ["number>0", "=>", d => d + 2] },
				c: "a[]&b[]",
			}).export(),
		"",
	],
	[
		"undiscriminated morph at path",
		() => scope({ a: { a: ["string", "=>", s => s.trim()] }, b: { b: "bigint" }, c: { key: "a|b" } }).export(),
		"",
	],
	[
		"helper morph intersection",
		() =>
			type("string")
				.pipe(s => s.length)
				.and(type("string").pipe(s => s.length)),
		"",
	],
	[
		"union helper undiscriminated",
		() =>
			type("string")
				.pipe(s => s.length)
				.or("'foo'"),
		"",
	],
	[
		"indiscriminable morph in nested union",
		() => type({ foo: "boolean | string.date.parse" }).or({ foo: "boolean | string.json.parse" }),
		"indeterminate",
	],
] as const)("throws on %s", (_, fn, message) => {
	expect(fn).toThrow(message);
});

it("within type", () => {
	const T = type(["boolean", "=>", data => !data]);
	const out = T(true);
	expect(out).toEqual(false);
	expect(T(1).toString()).toContain("must be boolean");
});

it("unit branches", () => {
	const T = type("0 | 1 | 2").pipe(n => n + 1);
	expect(T(0)).toEqual(1);
	expect(T(3).toString()).toContain("must be 0, 1 or 2");
});

it("type instance reference", () => {
	const parseUser = type("string").pipe(s => JSON.parse(s), type({ name: "string", age: "number" }));
	expect(parseUser(JSON.stringify({ name: "David", age: 30 }))).toEqual({ name: "David", age: 30 });
	expect(parseUser(JSON.stringify({ name: "David" })).toString()).toEqual("age must be a number (was missing)");
});

it("many pipes", () => {
	const pipeAlphabet = type("'a'").pipe(
		s => `${s}b` as const,
		s => `${s}c` as const,
		s => `${s}d` as const,
		s => `${s}e` as const,
		s => `${s}f` as const,
		s => `${s}g` as const,
		s => `${s}h` as const,
		s => `${s}i` as const,
		s => `${s}j` as const,
		s => `${s}k` as const,
		s => `${s}l` as const,
		s => `${s}m` as const,
		s => `${s}n` as const,
		s => `${s}o` as const,
		s => `${s}p` as const,
		s => `${s}q` as const,
		s => `${s}r` as const,
	);
	expect(pipeAlphabet("a")).toEqual("abcdefghijklmnopqr");
});

it("uses pipe for consecutive types", () => {
	const T = type({ foo: "string" }).pipe(type({ bar: "number" }));
	expect(T.json).toEqual(type({ foo: "string", bar: "number" }).json);
	expect(T({ foo: "ok", bar: 1 })).toEqual({ foo: "ok", bar: 1 });

	const U = type({ a: "1" }).pipe(type({ b: "1" }), type({ c: "1" }), type({ d: "1" }));
	expect(U.json).toEqual(type({ a: "1", b: "1", c: "1", d: "1" }).json);
});

it("extract in/out at path", () => {
	const T = type({ foo: type("number").pipe(n => `${n}`, type.string) });
	expect(T.in.expression).toEqual("{ foo: number }");
	expect(T.out.expression).toEqual("{ foo: string }");
});

it("two morphs", () => {
	const isEmpty = type("string").pipe(
		s => s.length,
		length => length === 0,
	);
	expect(isEmpty("")).toEqual(true);
	expect(isEmpty("foo")).toEqual(false);
	expect(isEmpty(0).toString()).toEqual("must be a string (was a number)");
});

it("return error", () => {
	const divide100By = type("number", "=>", (n, ctx) => (n !== 0 ? 100 / n : ctx.error("non-zero")));
	expect(divide100By(5)).toEqual(20);
	expect(divide100By(0).toString()).toContain("must be non-zero");
});

it("at path", () => {
	const T = type({ a: ["string", "=>", data => data.length] });
	const out = T({ a: "four" });
	expect(out).toEqual({ a: 4 });
});

it("doesn't pipe on error", () => {
	const A = type({ a: "number" }).pipe(o => o.a + 1);
	const B = type({ a: "string" }, "=>", o => `${o.a}!`);
	const T = B.or(A);
	expect(T({ a: 2 })).toEqual(3);
});

it("in array", () => {
	const types = scope({
		lengthOfString: ["string", "=>", data => data.length],
		mapToLengths: "lengthOfString[]",
	}).export();
	const out = types.mapToLengths(["1", "22", "333"]);
	expect(out).toEqual([1, 2, 3]);
});

it("object to string", () => {
	const out = type([{ a: "string" }, "=>", data => JSON.stringify(data)])({ a: "foo" });
	expect(out).toEqual('{"a":"foo"}');
});

it("intersection", () => {
	const $ = scope({
		b: "3.14",
		a: ["number", "=>", data => `${data}`],
		aAndB: () => $.type("a&b"),
		bAndA: () => $.type("b&a"),
	});
	const types = $.export();
	expect(types.aAndB(3.14)).toBe("3.14");
	expect(types.bAndA(3.14)).toBe("3.14");
});

it("object intersection", () => {
	const types = scope({
		// as of TS 5.8, removing data's explicit annotation infers the output as `never`
		a: [{ a: "1" }, "=>", (data: { a: 1 }) => `${data}`],
		b: { b: "2" },
		c: "a&b",
	}).export();
	expect(types.c({ a: 1, b: 2 })).toBe("[object Object]");
});

it("union", () => {
	const types = scope({
		a: ["number", "=>", data => `${data}`],
		b: "boolean",
		aOrB: "a|b",
		bOrA: "b|a",
	}).export();
	expect(types.aOrB(2)).toBe("2");
	expect(types.bOrA(true)).toBe(true);
});

it("deep union", () => {
	const types = scope({
		a: { a: ["number>0", "=>", data => `${data}`] },
		b: { a: "Function" },
		c: "a|b",
	}).export();
	expect(types.c({ a: 2 })).toEqual({ a: "2" });
	expect(types.c({ a() {} })).toHaveProperty("a");
});

it("chained reference and nested", () => {
	const $ = scope({
		a: type("string").pipe(s => s.length),
		b: () => $.type("a").pipe(n => n === 0),
		c: () => $.type({ a: "a" }).pipe(({ a }) => a === 0),
	});
	const types = $.export();
	expect(types.b("")).toBe(true);
	expect(types.b("x")).toBe(false);
	expect(types.c({ a: "" })).toBe(true);
});

it("directly nested", () => {
	const A = type("string", "=>", s => s.length);
	// doesn't work with a nested tuple expression here due to a TS limitation
	const T = type({ A }, "=>", ({ A }) => A === 0);
	expect(T({ A: "" })).toBe(true);
});

it("discriminable tuple union", () => {
	const $ = scope({
		a: () => $.type(["string"]).pipe(s => [...s, "!"]),
		b: ["number"],
		c: () => $.type("a|b"),
	});
	const types = $.export();
	expect(types.c(["x"])).toEqual(["x", "!"]);
	expect(types.c([1])).toEqual([1]);
});

it("deep intersection", () => {
	const types = scope({ a: { a: ["number>0", "=>", data => data + 1] }, b: { a: "1" }, c: "a&b" }).export();
	expect(types.c({ a: 1 })).toEqual({ a: 2 });
});

it("deep indiscriminable", () => {
	const $ = scope({ a: { foo: ["string", "=>", s => s.trim()] }, b: { foo: "symbol" }, c: { bar: "symbol" } });
	// a | b can be discriminated via foo
	expect($.type("a|b")({ foo: " x " })).toEqual({ foo: "x" });
	expect(() => $.type("a|c")).toThrow();
});

it("allows undiscriminated union if morphs are equal", () => {
	const T = type({ foo: "1" })
		.or({ bar: "1" })
		.pipe(o => Object.values(o));
	expect(T({ foo: 1 })).toEqual([1]);
	expect(T({ bar: 1 })).toEqual([1]);
	expect(T({ baz: 2 }).toString()).toContain("bar must be 1");

	const U = type({ l: "1", n: "string.numeric.parse" }, "|", { r: "1", n: "string.numeric.parse" });
	expect(U({ l: 1, n: "234" })).toEqual({ l: 1, n: 234 });
	expect(U({ l: 1, r: 1, n: "234" })).toEqual({ l: 1, r: 1, n: 234 });
	expect(U({ n: "234" }).toString()).toContain("l must be 1 (was missing)");
	expect(U({ n: "234" }).toString()).toContain("r must be 1 (was missing)");
});

// https://github.com/arktypeio/arktype/issues/1144
it("multiple chained pipes with literal output", () => {
	const T = type("string.trim").to("string.lower").to("'success'");
	expect(T("SUCCESS  ")).toEqual("success");
	expect(T("success")).toEqual("success");
});

it("repeated Type pipe with intermediate morph", () => {
	const appendLength = type("string", "=>", (s: string) => `${s}${s.length}`);
	const T = type("string").pipe(appendLength, appendLength, (s: string) => `${s}|`, appendLength, appendLength);
	expect(T("a")).toEqual("a12|45");
});

it("doesn't lose input prop morphs", () => {
	const T = type({ foo: type("string").pipe(s => s.length) })
		.pipe(o => o)
		.to({ foo: "number" });
	expect(T({ foo: "bar" })).toEqual({ foo: 3 });

	const types = scope({ From: { a: ["1", "=>", () => 2] }, Morph: ["From", "=>", e => e], To: { a: "2" } }).export();
	const out = types.Morph.pipe(e => e, types.To)({ a: 1 });
	expect(out).toEqual({ a: 2 });
});

// https://github.com/arktypeio/arktype/issues/1185
it("pipe doesn't run on rejected descendant prop", () => {
	let callCount = 0;
	const T = type({ key: "string" }).pipe(v => {
		callCount++;
		return v;
	});
	expect(T({}).toString()).toEqual("key must be a string (was missing)");
	expect(callCount).toEqual(0);
});

it("infers distributed pipes", () => {
	expect(type("string.numeric.parse | number").to("number > 0")("5")).toBe(5);
});

it("extracted from cyclic type", () => {
	const t = type({ morphed: "string.numeric.parse", "nested?": "this" }).assert({ morphed: "5" });
	expect(t).toEqual({ morphed: 5 });
});

it("extract in/out preserves undeclared rejection", () => {
	expect(type({ "+": "reject", foo: "true" }).in({ foo: true, bar: 1 }).toString()).toContain("bar must be removed");
});

it("complex morphs are applied on correct path", () => {
	let c: null | 1 = null;
	const M = type({
		list: type("object")
			.pipe(e => e)
			.pipe(type({ z: type("unknown").pipe(() => c) }))
			.array(),
		_: ["unknown", ":", () => true],
	});
	for (const value of [null, 1] as const) {
		c = value;
		expect(() => M.assert({ list: [{ z: "" }, { z: "" }] })).toThrow(
			"_ must be valid according to an anonymous predicate (was missing)",
		);
	}
});

// https://github.com/arktypeio/arktype/pull/1464
it("branched optimistic pipe union", () => {
	class TypeA {}
	class TypeB {}
	const Thing = type.or(
		type.instanceOf(TypeB),
		type.string.pipe(() => new TypeB()),
		type.instanceOf(TypeA).pipe(() => new TypeB()),
	);
	expect(Thing.assert(new TypeA())).toBeInstanceOf(TypeB);
});

// https://github.com/arktypeio/arktype/pull/1464
it("complex pipes", () => {
	const schema = type("Record<string, unknown>[]")
		.pipe.try(arr => arr.map(item => ({ kind: Object.keys(item)[0], value: Object.values(item)[0] })))
		.pipe(
			type({ kind: "string", value: "unknown" })
				.pipe(item => ({ kind: item.kind, value: item.value }))
				.array(),
			arr => Object.fromEntries(arr.map(({ kind, value }) => [kind, { value }])),
			type({
				OuterKey: {
					value: type({
						MiddleKey: type({ InnerKey: type("object") })
							.array()
							.pipe(v => v[0]),
					}).array(),
				},
			}),
		);
	expect(schema([{ OuterKey: [{ MiddleKey: [{ InnerKey: [] }] }] }])).toEqual({
		OuterKey: { value: [{ MiddleKey: { InnerKey: [] } }] },
	});
});

// https://github.com/arktypeio/arktype/pull/1464
it("nested pipes", () => {
	const SubItem = type({
		Value: type("string[]")
			.pipe(v => v[0])
			.to("string.numeric.parse"),
	})
		.array()
		.pipe(v => v[0]);
	const T = type({ Item: type({ SubItem, Meta: {} }).array() });
	const item = { SubItem: [{ Value: ["0"] }] };
	expect(T({ Item: [item, item] }).toString()).toEqual(`Item[0].Meta must be an object (was missing)
Item[1].Meta must be an object (was missing)`);
});
