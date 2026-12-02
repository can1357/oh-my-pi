import { expect, it } from "bun:test";
import { scope, type } from "@oh-my-pi/omptype/ark";

it("Extract parsed and chained", () => {
	const types = scope({ from: "0 | 1", actual: "Extract<from, 1>" }).export();
	expect(types.actual.expression).toEqual(type("1").expression);
	expect(type("true | 0 | 'foo'").extract("boolean | number").expression).toEqual(type("true | 0").expression);
});
