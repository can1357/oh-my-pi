import { expect, it } from "bun:test";
import { scope, type } from "@oh-my-pi/omptype/ark";

it("Required parsed and chained", () => {
	const types = scope({ user: { name: "string", "age?": "number" }, actual: "Required<user>" }).export();
	expect(types.actual.expression).toEqual(type({ name: "string", age: "number" }).expression);
	expect(type({ "[string]": "number", foo: "1", "bar?": "1" }).required().expression).toEqual(
		"{ [string]: number, foo: 1, bar: 1 }",
	);
});

// https://github.com/arktypeio/arktype/issues/1156
it("required drops defaults", () => {
	expect(type({ foo: "string = 'bar'" }).required().expression).toEqual(type({ foo: "string" }).expression);
});
