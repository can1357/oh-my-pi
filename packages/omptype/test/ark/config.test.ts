import { expect, it } from "bun:test";
import { scope, type } from "@oh-my-pi/omptype/ark";

const writers = {
	expected: (ctx: { description: string }) => `custom expected ${ctx.description}`,
	actual: (data: unknown) => `custom actual ${data}`,
	problem: (ctx: { expected: string; actual: string }) => `custom problem ${ctx.expected} ${ctx.actual}`,
	message: (ctx: { problem: string }) => `custom message ${ctx.problem}`,
};

it("tuple expression description, including references and paths", () => {
	const types = scope({ a: ["string", "@", "a series of characters"], b: { a: "a" } }).export();
	expect(types.a.description).toEqual("a series of characters");
	expect(types.a(1).toString()).toEqual("must be a series of characters (was a number)");
	expect(types.b({ a: true }).toString()).toEqual("a must be a series of characters (was boolean)");

	const T = type({ monster: ["196883", "@", "the number of dimensions in the monster group"] });
	expect(T.description).toEqual("{ monster: the number of dimensions in the monster group }");
	expect(T({ monster: 196882 }).toString()).toEqual(
		"monster must be the number of dimensions in the monster group (was 196882)",
	);
});

it.each([
	[
		"anonymous type config",
		() => type(type("true", "@", { description: "unfalse" })),
		false,
		"must be unfalse (was false)",
	],
	[
		"anonymous config at path",
		() => type({ myKey: type("true", "@", { description: "unfalse" }) }),
		{ myKey: "500" },
		'myKey must be unfalse (was "500")',
	],
	[
		"anonymous thunk at path",
		() => type({ myKey: () => type("false", "@", { description: "untrue" }) }),
		{ myKey: true },
		"myKey must be untrue (was true)",
	],
	[
		"shallow node writers",
		() => type("1", "@", writers),
		2,
		"custom message custom problem custom expected 1 custom actual 2",
	],
	[
		"string node configs",
		() =>
			type("2", "@", {
				expected: "2",
				actual: "something else",
				problem: "was terrible",
				message: "root was terrible",
			}),
		1,
		"root was terrible",
	],
	[
		"writers on nested constraint",
		() => type("number % 2", "@", writers),
		3,
		"custom message custom problem custom expected even custom actual 3",
	],
	// .describe applies only shallowly: descendants keep their own errors
	[
		"describe at root",
		() => type({ name: "string", age: "number" }).describe("a valid user"),
		null,
		"must be a valid user (was null)",
	],
	[
		"describe leaves paths",
		() => type({ name: "string", age: "number" }).describe("a valid user"),
		{ name: "david", age: true },
		"age must be a number (was boolean)",
	],
	// hides the actual value, e.g. for passwords
	[
		"empty actual",
		() => type({ password: type("string >= 8", "@", { actual: () => "" }) }),
		{ password: "ez123" },
		"password must be at least length 8",
	],
] as const)("%s", (_, T, input, message) => {
	expect(T()(input).toString()).toEqual(message);
});

it("anonymous type thunk description", () => {
	expect(type(() => type("false", "@", { description: "untrue" })).description).toEqual("untrue");
});

it("configure applies shallowly", () => {
	const User = type({ password: "string >= 8" }).configure({
		message: ctx => `${ctx.propString || "(root)"}: ${ctx.actual} isn't ${ctx.expected}`,
	});
	expect(User("ez123").toString()).toEqual("(root): a string isn't an object");
	expect(User({ password: "ez123" }).toString()).toEqual("password must be at least length 8 (was 5)");

	const Self = type({ foo: "string", "bar?": { nested: "string" } }).configure({ description: "root-only" }, "self");
	expect(Self.description).toBe("root-only");
	expect(Self("not an object").toString()).toBe("must be root-only (was a string)");
	expect(Self({ foo: 5 }).toString()).toBe("foo must be a string (was a number)");
});
