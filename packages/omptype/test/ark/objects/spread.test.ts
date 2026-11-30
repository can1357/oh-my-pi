import { expect, it } from "bun:test";
import { scope, type } from "@oh-my-pi/omptype/ark";
import type { Eq } from "../type-assert";

it("within scope", () => {
	const s = scope({
		user: { isAdmin: "false", name: "string" },
		admin: { "...": "user", isAdmin: "true" },
	}).export();

	const _type1: Eq<typeof s.admin.infer, { isAdmin: true; name: string }> = true;
	expect(s.admin({ isAdmin: false, name: "root" }).toString()).toContain("isAdmin must be true");
});

it("from another `type` call", () => {
	const User = type({ isAdmin: "false", name: "string" });
	const Admin = type({ "...": User, isAdmin: "true" });

	const _type3: Eq<typeof Admin.infer, { isAdmin: true; name: string }> = true;
});

it("from an object literal", () => {
	const T = type({
		"...": {
			inherited: "boolean",
			overridden: "string",
		},
		overridden: "number",
	});

	const _inferred: Eq<typeof T.infer, { inherited: boolean; overridden: number }> = true;

	expect(T({ inherited: false, overridden: "wrong" }).toString()).toContain("overridden must be a number");
});

it("escaped key", () => {
	const T = type({
		"\\...": "string",
	});

	const _type7: Eq<typeof T.infer, { "...": string }> = true;
});

// this is a regression test to ensure nodes are handled even if they aren't just an object
it("with complex type", () => {
	const AdminUser = type({
		"...": [{ name: "string" }, "&", { isAdmin: "false" }],
		isAdmin: "true",
	});

	const _type10: Eq<typeof AdminUser.infer, { isAdmin: true; name: string }> = true;
	expect(AdminUser({ name: "root", isAdmin: false }).toString()).toContain("isAdmin must be true");
});

it("treats plain and narrowed object keywords as empty spreads", () => {
	const Plain = type({ "...": "object", foo: "string" });
	const Narrowed = type({ "...": type.object.narrow(() => true), foo: "string" });
	const _shape: Eq<[typeof Plain.t, typeof Narrowed.t], [{ foo: string }, { foo: string }]> = true;
	expect(Plain.json).toEqual(Narrowed.json);
});

it.each([
	// @ts-expect-error Spreads must resolve to object literals.
	["string", () => type({ "...": "string" }), "string"],
	["Date", () => type({ "...": "Date" }), "Date"],
] as const)("rejects %s spreads", (_name, build, domain) => {
	expect(build).toThrow(`object spread must resolve to an object literal (was a ${domain})`);
});
