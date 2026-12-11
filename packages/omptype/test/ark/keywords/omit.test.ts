import { expect, it } from "bun:test";
import { scope, type } from "@oh-my-pi/omptype/ark";

it("Omit parsed and chained", () => {
	const types = scope({
		from: { foo: "1", "bar?": "1", baz: "1", "quux?": "1" },
		actual: "Omit<from, 'foo' | 'bar'>",
	}).export();
	expect(types.actual.expression).toEqual(type({ baz: "1", "quux?": "1" }).expression);
	expect(types.from.omit("foo", "bar").expression).toEqual(type({ baz: "1", "quux?": "1" }).expression);
});
