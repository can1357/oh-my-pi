import { expect, it } from "bun:test";
import { TraversalError, type } from "@oh-my-pi/omptype/ark";

it("errors can be thrown", () => {
	const result = type("number")("invalid");
	if (!(result instanceof type.errors)) throw new Error("expected errors");
	expect(() => result.throw()).toThrow(TraversalError);
});

it("allows", () => {
	expect(type("number%2").allows(4)).toEqual(true);
	expect(type("number%2").allows(5)).toEqual(false);
	expect([0, "one", 2n].filter(type("number | bigint").allows)).toEqual([0, 2n]);
});

it("assert, including standalone", () => {
	const T = type({ a: "string" });
	expect(T.assert({ a: "1" })).toEqual({ a: "1" });
	expect(() => T.assert({ a: 1 })).toThrow("a must be a string (was a number)");
	const { assert } = type("string");
	expect(assert("foo")).toEqual("foo");
	expect(() => assert(5)).toThrow("must be a string (was a number)");
});

it("distribute", () => {
	const numbers = type("===", 0, "1", "2", 3, "4", 5).distribute(
		n => n.ifExtends(type.number) ?? type.raw(n.expression.slice(1, -1)).as<number>(),
		branches => type.raw(branches).as<number[]>(),
	);
	expect(numbers.expression).toEqual("[0, 1, 2, 3, 4, 5]");
});

it("ark keywords and unit constructors", () => {
	expect(type.keywords.number.integer.expression).toEqual("number % 1");
	expect(type.unit(5).expression).toEqual("5");
	expect(type.enumerated(5, true, null).expression).toEqual("5 | true | null");
});

it("ifEquals and ifExtends", () => {
	const T = type("string");
	expect(T.ifEquals("string")).toEqual(T);
	expect(T.ifEquals("'foo'")).toEqual(undefined);
	expect(T.ifEquals("string | number")).toEqual(undefined);
	expect(T.ifExtends("string")).toEqual(T);
	expect(T.ifExtends("'foo'")).toEqual(undefined);
	expect(T.ifExtends("string | number")).toEqual(T);
	expect(type("boolean | string").ifExtends("boolean")).toBeUndefined();
});

it("valueOf ignores TS enum reverse-mapped numeric keys", () => {
	const EquivalentObject = { numeric: 1, symmetrical: "symmetrical", asymmetrical: "lacirtemmysa" } as const;
	// TS reverse-assigns numeric enum values; Object.assign keeps TS from inferring this key
	Object.assign(EquivalentObject, { "1": "numeric" });
	expect(type.valueOf(EquivalentObject).expression).toEqual(
		type.enumerated(1, "symmetrical", "lacirtemmysa").expression,
	);
});

it("toJsonSchema docs", () => {
	const User = type({ name: "string", email: "string.email", "age?": "number >= 18" });
	expect(User.toJsonSchema({ target: "draft-2020-12" })).toEqual({
		$schema: "https://json-schema.org/draft/2020-12/schema",
		type: "object",
		properties: {
			name: { type: "string" },
			email: { type: "string", format: "email", pattern: "^[\\w%+.-]+@[\\d.A-Za-z-]+\\.[A-Za-z]{2,}$" },
			age: { type: "number", minimum: 18 },
		},
		required: ["name", "email"],
	});
});
