import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype/ark";
import { expectAllows } from "../helpers/tomptype1";

const now = new Date();

it.each([
	["base", "d'2000/05/05'", [new Date("2000/05/05")], [new Date("2000/06/05"), new Date("2000-05-05T09:00:00.000Z")]],
	[
		"with punctuation",
		"d'2000-05-05T04:00:00.000Z'",
		[new Date("2000-05-05T04:00:00.000Z")],
		[new Date("2000/07/05")],
	],
	["spaces", "d' 2021  /  05  /  01  '", [new Date("2021/05/01")], [new Date("2021/05/02")]],
	["epoch", `d'${now.valueOf()}'`, [now], [new Date(now.valueOf() + 1)]],
] as const)("%s", (_, def, accepted, rejected) => {
	expectAllows(type(def), [...accepted], [...rejected]);
});

it("invalid date", () => {
	expect(() => type("d'tuesday'")).toThrow();
});
