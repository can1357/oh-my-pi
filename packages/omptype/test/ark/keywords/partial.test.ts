import { expect, it } from "bun:test";
import { scope, type } from "@oh-my-pi/omptype/ark";

it("Partial parsed and chained", () => {
	const types = scope({ user: { name: "string", "age?": "number" }, actual: "Partial<user>" }).export();
	expect(types.actual.expression).toEqual(type({ "name?": "string", "age?": "number" }).expression);
	expect(type({ "[string]": "number", foo: "1", "bar?": "1" }).partial().expression).toEqual(
		"{ [string]: number, foo?: 1, bar?: 1 }",
	);
});
