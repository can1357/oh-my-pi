import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype/ark";

it("ignores whitespace between identifiers/operators", () => {
	const T = type(`  \n   string  |
           number
    \t|boolean    []   `);
	expect(T.json).toEqual(type("string|number|boolean[]").json);
});

it.each(["", "string | boo lean[]", "'bob"])("rejects %p", def => {
	expect(() => type(def)).toThrow();
});
