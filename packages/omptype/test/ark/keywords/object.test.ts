import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype/ark";
import { err, expectOutcome } from "../../helpers/tomptype1";

const jsonError = (path: string, was: string) =>
	err(`${path} must be an object, a number, a string, false, null or true (was ${was})`);

it.each([
	["object.json", {}, {}],
	["object.json", [], []],
	["object.json", 5, err("must be an object (was a number)")],
	["object.json", { foo: [5n] }, jsonError("foo[0]", "a bigint")],
	["object.json.stringify", { foo: "bar" }, '{"foo":"bar"}'],
	["object.json.stringify", { foo: undefined }, jsonError("foo", "undefined")],
	["Array.liftFrom<number>", 5, [5]],
	["Array.liftFrom<number>", [5], [5]],
	["Array.liftFrom<number>", "five", err("must be a number or an object (was a string)")],
	["Array.liftFrom<number>", ["five"], err("[0] must be a number (was a string)")],
] as const)("%s(%p)", expectOutcome);

it("declared outputs", () => {
	expect(type("object.json.stringify").out.expression).toBe("string");
	expect(type.keywords.Array.liftFrom({ data: "number" }).expression).toBe(
		"(In: { data: number } | { data: number }[]) => Out<{ data: number }[]>",
	);
});
