import { expect, it } from "bun:test";
import { scope, type } from "@oh-my-pi/omptype/ark";

it("type references resolve shallow, deep and in scope", () => {
	expect(type(type("boolean")).json).toEqual(type("boolean").json);
	expect(type({ a: type("boolean") }).json).toEqual(type({ a: "boolean" }).json);
	const A = type({ a: "string" });
	expect(scope({ a: A }).export().a.json).toEqual(A.json);
});

it("bad type references throw", () => {
	expect(() => type(type("foolean"))).toThrow();
	expect(() => type({ a: type("goolean") })).toThrow();
});
