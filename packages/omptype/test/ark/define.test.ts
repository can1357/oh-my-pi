import { expect, it } from "bun:test";
import { scope, type } from "@oh-my-pi/omptype/ark";

it("define returns the definition unchanged for ark and custom scopes", () => {
	const def = { a: "string|number", b: ["boolean"] } as const;
	expect(type.define(def)).toBe(def);
	const tuple = ["a[]|boolean"] as const;
	expect(scope({ a: "string[]" }).define(tuple)).toBe(tuple);
});
