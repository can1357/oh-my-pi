import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype/ark";

it("Record parsed and invoked", () => {
	const expected = type({ "[string]": "number" }).json;
	expect(type("Record<string, number>").json).toEqual(expected);
	expect(type.keywords.Record("string", "number").json).toEqual(expected);
});

it("Record invoked with invalid value or key constraint", () => {
	expect(() => type.keywords.Record("string", "string % 2")).toThrow();
	expect(() => type.keywords.Record("boolean", "number")).toThrow();
});
