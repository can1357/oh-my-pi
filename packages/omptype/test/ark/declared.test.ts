import { expect, it } from "bun:test";
import { declare, type } from "@oh-my-pi/omptype/ark";
import { expectAllows } from "../helpers/tomptype1";

it("declared types validate like their undeclared equivalents", () => {
	expect(declare<number>().type("number").json).toEqual(type("number").json);
	expectAllows(declare<{ a: string; b?: number }>().type({ a: "string", "b?": "number" }), [{ a: "" }], [{ b: 1 }]);
	expectAllows(declare<[string, number]>().type(["string", "number"]), [["", 0]], [[0, ""]]);
	expectAllows(declare<0 | 1>().type(["0", "|", "1"]), [0, 1], [2]);
	expectAllows(declare<"foo">().type(type("'foo'")), ["foo"], ["bar"]);
	expectAllows(type.declare<{ f?: string }>().type({ f: "string?" }), [{}, { f: "" }], [{ f: undefined }]);
	expect(declare<{ a: number }, { side: "out" }>().type({ a: "string.numeric.parse" })({ a: "5" })).toEqual({ a: 5 });
});

it("syntax error", () => {
	// @ts-expect-error
	expect(() => declare<{ a: string }>().type({ a: "string[" })).toThrow();
});

// https://github.com/arktypeio/arktype/issues/1537
it("declared member including undefined", () => {
	type Member = "a" | "b" | undefined;
	const memberValidator = type.declare<Member>().type(`"a" | "b" | undefined`);
	expectAllows(
		type.declare<{ m: Member }>().type({ m: memberValidator }),
		[{ m: undefined }, { m: "a" }],
		[{}, { m: "c" }],
	);
});
