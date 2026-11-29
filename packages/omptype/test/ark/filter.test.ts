import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype/ark";

it.each([
	["stringIsLong", (s: string) => s.length > 5, "123"],
	["stringIsIntegerLike", (s: string): s is `${bigint}` => /^-?\d+$/.test(s), "3.14159"],
] as const)("filter %s applies to the morph input", (name, predicate, invalid) => {
	Object.defineProperty(predicate, "name", { value: name });
	const T = type("string")
		.pipe((s: string) => Number(s))
		.filter(predicate);
	expect(T("123456")).toEqual(123456);
	expect(String(T(invalid))).toBe(`must be valid according to ${name} (was "${invalid}")`);
	expect(String(T(123456))).toBe("must be a string (was a number)");
});
