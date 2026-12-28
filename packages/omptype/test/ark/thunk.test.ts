import { expect, it } from "bun:test";
import { scope, type } from "@oh-my-pi/omptype/ark";

it("thunks in type resolve shallow and deep", () => {
	expect(type(() => type("string"))("ok")).toBe("ok");
	expect(type({ a: () => type("string") }).json).toEqual(type({ a: "string" }).json);
	expect(type(() => type({ inelegantKey: () => type("'inelegant value'") })).expression).toBe(
		'{ inelegantKey: "inelegant value" }',
	);
});

it("thunks in scope reference each other", () => {
	const $ = scope({
		a: () => $.type({ b: "b" }),
		b: () => $.type({ a: "string" }),
		c: { c: "boolean" },
		bAndC: () => $.type("b&c"),
	});
	const types = $.export();
	expect(types.a({ b: { a: "ok" } })).toEqual({ b: { a: "ok" } });
	expect(types.bAndC({ a: "ok", c: true })).toEqual({ a: "ok", c: true });
	expect(types.bAndC({ a: "ok", c: 1 }).toString()).toBe("c must be boolean (was a number)");
});

it.each([
	["invalid thunk in type", () => type(() => type("moolean")), ""],
	["non-type thunk in scope", () => scope({ a: () => 42 }).export(), "number"],
	[
		"parse error in scope thunk",
		() => {
			const $ = scope({ a: () => $.type("bad") });
			return $.export();
		},
		"bad",
	],
] as const)("errors on %s", (_, fn, message) => {
	expect(fn).toThrow(message);
});

it("docs example", () => {
	const $ = type.scope({
		id: "string#id",
		expandUserGroup: () =>
			$.type({ name: "string", id: "id" })
				.or("id")
				.pipe(user => (typeof user === "string" ? { id: user, name: "Anonymous" } : user))
				.array()
				.atLeastLength(2),
	});
	expect($.export().expandUserGroup([{ name: "Magical Crawdad", id: "777" }, "778"])).toEqual([
		{ name: "Magical Crawdad", id: "777" },
		{ id: "778", name: "Anonymous" },
	]);
});
