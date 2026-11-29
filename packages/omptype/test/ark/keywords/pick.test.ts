import { expect, it } from "bun:test";
import { scope, type } from "@oh-my-pi/omptype/ark";

it("Pick parsed and chained", () => {
	const types = scope({
		from: { foo: "1", "bar?": "1", baz: "1", "quux?": "1" },
		actual: "Pick<from, 'foo' | 'bar'>",
	}).export();
	expect(types.actual.expression).toEqual(type({ foo: "1", "bar?": "1" }).expression);
	expect(types.from.pick("foo", "bar").expression).toEqual(type({ foo: "1", "bar?": "1" }).expression);
});

it("rejects undeclared keys and non-structures", () => {
	// @ts-expect-error
	expect(() => type({ name: "string" }).pick("length")).toThrow();
	// @ts-expect-error
	expect(() => type("string").pick("length")).toThrow();
});
