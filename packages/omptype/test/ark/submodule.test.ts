import { expect, it } from "bun:test";
import { scope, type } from "@oh-my-pi/omptype/ark";

const subScope = () => scope({ a: "string", b: "sub.alias", sub: scope({ alias: "number" }).export() });

it("submodule aliases resolve via dot access", () => {
	const types = subScope().export();
	expect(types.sub.alias(1)).toBe(1);
	expect(types.b(1)).toBe(1);
	expect(types.b("1").toString()).toBe("must be a number (was a string)");
});

it.each([
	["non-submodule dot access", () => subScope().type("b.foo")],
	["bare submodule reference", () => subScope().type("sub")],
	["bad subalias reference", () => subScope().type("sub.marine")],
	["keyword dot access", () => type({ a: "true.subtype" })],
] as const)("errors on %s", (_, fn) => {
	expect(fn).toThrow();
});

it("thunk submodule importing from parent", () => {
	const $ = scope({
		a: "string",
		c: "a",
		sub: () => scope({ ...$.import("a", "c"), foo: "a", bar: "foo" }).export(),
	});
	expect($.export().sub.bar("x")).toBe("x");
});

it("can reference subaliases in expression", () => {
	const dateFrom = type("string.date.parse | Date");
	expect(dateFrom("05-21-1993")).toBeInstanceOf(Date);
	expect(dateFrom(new Date())).toBeInstanceOf(Date);
	expect(dateFrom("foobar").toString()).toBe('must be a parsable date or a Date (was "foobar")');
});

// https://github.com/arktypeio/arktype/issues/1103
it("allows unbound and bound modules in scope", () => {
	for (const mod of [scope({ a: "number" }).export(), scope({ a: "number", c: "string" }).export("a")]) {
		const types = scope({ mod, b: "mod.a" }).export();
		expect(types.b(1)).toBe(1);
		expect(types.b("1").toString()).toBe("must be a number (was a string)");
	}
});

it("rooted submodules", () => {
	const types = scope({
		foo: type.module({ root: "'foo'", bar: "'bar'" }),
		fooBare: "foo",
		fooBar: "foo.bar",
	}).export();
	expect(types.foo.bar.expression).toBe('"bar"');
	expect(types.foo.root.expression).toBe('"foo"');
	expect(types.fooBar.expression).toBe('"bar"');
	expect(types.fooBare.expression).toBe('"foo"');
});

it("rooted submodule docs example", () => {
	const user = type.module({
		root: { name: "string" },
		// subaliases can extend a base type by referencing 'root'
		admin: { "...": "root", isAdmin: "true" },
		saiyan: { "...": "root", powerLevel: "number > 9000" },
	});
	const types = type.scope({ user, group: "user[]", elevatedUser: "user.admin | user.saiyan" }).export();
	expect(types.group([{ name: "Ada" }])).toEqual([{ name: "Ada" }]);
	expect(types.elevatedUser({ name: "Ada", isAdmin: true })).toEqual({ name: "Ada", isAdmin: true });
	expect(types.elevatedUser({ name: "Goku", powerLevel: 9001 })).toEqual({ name: "Goku", powerLevel: 9001 });
	expect(types.elevatedUser({ name: "Krillin", powerLevel: 9000 })).toBeInstanceOf(type.errors);
});

it("nested submodule", () => {
	const $ = scope({ outer: scope({ inner: scope({ alias: "1" }).export() }).export() });
	const types = $.export();
	expect(types.outer.inner.alias.expression).toEqual("1");
	expect(types.outer.inner.alias(1)).toBe(1);
	expect($.type(["outer.inner.alias"]).expression).toBe("[1]");
});
