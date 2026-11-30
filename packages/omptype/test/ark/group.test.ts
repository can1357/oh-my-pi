import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype/ark";
import { expectAllows } from "../helpers/tomptype1";

it("groups override precedence", () => {
	expect(type("(string)").json).toEqual(type("string").json);
	expect(type("(boolean|number)[]").json).toEqual(type("boolean|number").array().json);
	expectAllows(
		type("((boolean|number)[]|(string|undefined)[])[]"),
		[
			[
				[true, 1],
				["a", undefined],
			],
		],
		[[[true, "a"]]],
	);
});

it.each([
	"()",
	"string|(boolean|number[]",
	"string|number[]|boolean)",
	")",
	"(",
	"(null|(undefined|(1))|2",
	"((string|number)[]|boolean))[]",
])("rejects %s", def => {
	expect(() => type(def)).toThrow();
});
