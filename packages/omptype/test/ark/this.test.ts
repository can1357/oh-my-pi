import { expect, it } from "bun:test";
import { scope, type } from "@oh-my-pi/omptype/ark";

it("resolves from type", () => {
	const Gift = type({ label: "string", "box?": "this" });
	expect(Gift({ label: "foo", box: { label: "bar" } })).toEqual({ label: "foo", box: { label: "bar" } });
	expect(Gift({ label: "foo", box: { label: "bar", box: {} } }).toString()).toBe(
		"box.box.label must be a string (was missing)",
	);
});

it("at nested path", () => {
	const T = type({ foo: { bar: "this" } });
	const validData = { foo: { bar: {} } } as typeof T.infer;
	validData.foo.bar = validData;
	expect(T(validData)).toEqual(validData);
	const invalidData: { foo: { bar: object } } = { foo: { bar: {} } };
	invalidData.foo.bar = invalidData.foo;
	expect(T(invalidData).toString()).toBe("foo.bar.foo must be an object (was missing)");
});

it("this preserved when referencing at path", () => {
	const Initial = type({ initial: "this" });
	const Reference = type({ reference: Initial });
	const initialData = {} as typeof Initial.infer;
	initialData.initial = initialData;
	expect(Reference({ reference: initialData })).toEqual({ reference: initialData });
	expect(Reference({ reference: {} }).toString()).toBe("reference.initial must be an object (was missing)");
});

it("unresolvable in scope", () => {
	expect(() => scope({ disappointingGift: { label: "string", "box?": "this" } }).export()).toThrow();
});

it("tuple and root union expressions", () => {
	for (const T of [type([{ a: "string" }, "|", { b: "this" }]), type({ a: "string" }, "|", { b: "this" })]) {
		expect(T({ b: { a: "bar" } })).toEqual({ b: { a: "bar" } });
		expect(T({ b: { b: {} } }).toString()).toBe(
			"a must be a string (was missing) or b.a must be a string (was missing) or b.b.a must be a string (was missing) or b.b.b must be an object (was missing)",
		);
	}
});
