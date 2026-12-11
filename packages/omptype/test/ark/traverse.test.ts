import { expect, it } from "bun:test";
import { scope, type } from "@oh-my-pi/omptype/ark";

const multiSwitch = () =>
	scope({ a: { foo: "string" }, b: { foo: "number" }, c: { foo: "Function" }, d: "a|b|c" }).export().d;

it.each([
	["divisible", () => type("number%2"), 5, "must be a number divisible by 2 (was 5)"],
	["range", () => type("number>2"), 2, "must be a number more than 2 (was 2)"],
	["domain", () => type("number"), "foo", "must be a number (was a string)"],
	[
		"pattern",
		() => type("/.*@arktype.io/"),
		"shawn@hotmail.com",
		'must be a string matching /.*@arktype.io/ (was "shawn@hotmail.com")',
	],
	[
		"required keys",
		() => type({ name: "string", age: "number", "title?": "string" }),
		{ name: "Shawn" },
		"age must be a number (was missing)",
	],
	["domains (number)", () => type("string|number[]"), 2, "must be a string or an array (was a number)"],
	["domains (object)", () => type("string|number[]"), {}, "must be a string or an array (was an object)"],
	[
		"tuple length",
		() => type(["string", "number", "string", "string[]"]),
		["hello"],
		"must be an array of at least length 4 (was an array)",
	],
	[
		"branches",
		() => type({ bar: "boolean" }, "|", { foo: "string" }),
		{},
		"bar must be boolean (was missing) or foo must be a string (was missing)",
	],
	[
		"branches with values",
		() => type({ bar: "boolean" }, "|", { foo: "string" }),
		{ bar: "swapped", foo: true },
		'bar must be boolean (was "swapped") or foo must be a string (was true)',
	],
	[
		"common errors collapse",
		() => type({ base: "1", a: "1" }, "|", { base: "1", b: "1" }),
		{ a: 1, b: 1 },
		"base must be 1 (was missing)",
	],
	[
		"branches at path",
		() => type({ key: [{ a: "string" }, "|", { b: "boolean" }] }),
		{ key: {} },
		"key.a must be a string (was missing) or key.b must be boolean (was missing)",
	],
	[
		"switch missing",
		() => type({ a: "string" }).or({ a: "null" }).or({ a: "number" }),
		{},
		"a must be a string, null or a number (was missing)",
	],
	[
		"switch unsatisfied",
		() => type({ a: "string" }).or({ a: "null" }).or({ a: "number" }),
		{ a: false },
		"a must be a string, null or a number (was false)",
	],
	// https://github.com/arktypeio/arktype/issues/962 (caching issue)
	["multiple switch missing", multiSwitch, {}, "foo must be a string, a number or an object (was missing)"],
	["multiple switch null", multiSwitch, { foo: null }, "foo must be a string, a number or an object (was null)"],
	[
		"serialized quotes",
		() => type({ a: "'foo'" }).or({ a: "'bar'" }),
		{ a: '"extra quotes"' },
		'a must be "foo" or "bar" (was "\\"extra quotes\\"")',
	],
	[
		"serialized empty string",
		() => type({ a: "'foo'" }).or({ a: "'bar'" }),
		{ a: "" },
		'a must be "foo" or "bar" (was "")',
	],
	["multi", () => type("number.integer>0"), -1.2, "(-1.2) must be...\n  ◦ an integer\n  ◦ positive"],
	[
		"multi at path",
		() => type({ natural: "number.integer>0" }),
		{ natural: -0.1 },
		"natural (-0.1) must be...\n  ◦ an integer\n  ◦ positive",
	],
	[
		"multiple errors across paths",
		() => type({ natural: "number.integer>0", name: "string" }),
		{ natural: -Math.PI, name: ["negative", "PI"] },
		`natural must be an integer (was -3.141592653589793)
natural must be positive (was -3.141592653589793)
name must be a string (was an object)`,
	],
	[
		"homepage example",
		() => type({ name: "string", luckyNumbers: "(number | bigint)[]", "isAdmin?": "boolean | null" }),
		{ luckyNumbers: [31, "255", 1337n], isAdmin: 1 },
		`name must be a string (was missing)
luckyNumbers[1] must be a number or a bigint (was a string)
isAdmin must be boolean or null (was a number)`,
	],
	// https://github.com/arktypeio/arktype/issues/1149: morphs apply when not at an error path
	[
		"morph off error path",
		() => type({ name: "string", "age?": type("string.numeric.parse").to("number>18") }),
		{ name: 2, age: "2" },
		"name must be a string (was a number)\nage must be a number more than 18 (was 2)",
	],
] as const)("%s error", (_, T, input, message) => {
	expect(T()(input).toString()).toEqual(message);
});

it("customized built-in problem", () => {
	const types = scope(
		{ isEven: "number%2" },
		{ divisor: { expected: ctx => `% ${ctx.rule} !== 0`, problem: ctx => `${ctx.actual} ${ctx.expected}` } },
	).export();
	expect(types.isEven(3).toString()).toEqual("3 % 2 !== 0");
});

it("relative path", () => {
	const Signup = type({ password: "string", repeatPassword: "string" }).narrow(
		(d, ctx) =>
			d.password === d.repeatPassword ||
			ctx.reject({ expected: "identical to password", actual: "", relativePath: ["repeatPassword"] }),
	);
	// nesting ensures relativePath is relative
	const NestedSignup = type({ user: Signup });
	const valid = { user: { password: "secure", repeatPassword: "secure" } };
	expect(NestedSignup(valid)).toEqual(valid);
	expect(NestedSignup({ user: { password: "secure", repeatPassword: "insecure" } }).toString()).toEqual(
		"user.repeatPassword must be identical to password",
	);
});

it("morphs don't apply at or under an error path", () => {
	let callCount = 0;
	const atPath = type("unknown")
		.narrow((_data, ctx) => ctx.mustBe("valid"))
		.pipe(() => callCount++);
	expect(atPath(1).toString()).toEqual("must be valid (was 1)");
	const underPath = type({ foo: ["unknown", "=>", () => callCount++] }).filter((_data, ctx) => ctx.mustBe("valid"));
	expect(underPath({ foo: 1 }).toString()).toEqual('must be valid (was {"foo":1})');
	expect(callCount).toEqual(0);
});

it("ctx.path docs example", () => {
	const symbolicKey = Symbol("ctxPathExampleSymbol");
	let path: PropertyKey[] | undefined;
	const notFoo = type.string.narrow((s, ctx) => {
		if (s !== "foo") return true;
		path = ctx.path.slice(0);
		return ctx.mustBe("not foo");
	});
	const Obj = type({ stringKey: { [symbolicKey]: notFoo.array() } });
	expect(Obj({ stringKey: { [symbolicKey]: ["bar", "foo"] } }).toString()).toEqual(
		'stringKey[Symbol(ctxPathExampleSymbol)][1] must be not foo (was "foo")',
	);
	expect(path).toEqual(["stringKey", "Symbol(ctxPathExampleSymbol)", 1]);
});
