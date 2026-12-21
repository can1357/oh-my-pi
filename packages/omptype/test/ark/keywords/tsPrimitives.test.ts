import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype/ark";
import { expectAllows } from "../../helpers/tomptype1";

it("ts primitive keywords", () => {
	expect(type("unknown.any").json).toEqual(type.unknown.json);
	expectAllows(type("string", "&", "unknown.any"), ["value"], [1]);
	expectAllows(type("boolean"), [true, false], [0]);
	expectAllows(type("never"), [], [undefined]);
	expectAllows(type("string|never"), ["value"], [null]);
	expectAllows(type("unknown"), [undefined, {}]);
});
