import { expect, it } from "bun:test";
import { scope, type } from "@oh-my-pi/omptype/ark";

it("Exclude parsed and chained", () => {
	const types = scope({ from: "0 | 1", actual: "Exclude<from, 1>" }).export();
	expect(types.actual.expression).toEqual(type("0").expression);
	expect(type("true | 0 | 'foo'").exclude("string").expression).toEqual(type("true | 0").expression);
});
