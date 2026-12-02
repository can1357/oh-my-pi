import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype/ark";

class ArkClass {
	isArk = true;
}
abstract class Base {
	abstract foo: string;
}
class Sub extends Base {
	foo = "";
}

it("tuple, fluent and root expressions are equivalent", () => {
	const T = type(["instanceof", Error]);
	expect(T.json).toEqual(type.instanceOf(Error).json);
	expect(T.json).toEqual(type("instanceof", Error).json);
	expect(type("instanceof", Date, Map).json).toEqual(type("Date | Map").json);
});

it.each([
	["builtin", () => type(["instanceof", Error]), new Error(), {}, "must be an Error (was an object)"],
	["builtin undefined", () => type(["instanceof", Error]), new Error(), undefined, "must be an Error (was undefined)"],
	[
		"inherited",
		() => type(["instanceof", TypeError]),
		new TypeError(),
		new Error(),
		"must be an instance of TypeError (was Error)",
	],
	[
		"user-defined class",
		() => type(["instanceof", ArkClass]),
		new ArkClass(),
		{},
		"must be an instance of ArkClass (was an object)",
	],
	["abstract class", () => type(["instanceof", Base]), new Sub(), {}, "must be an instance of Base (was an object)"],
] as const)("%s", (_, T, valid, invalid, message) => {
	expect(T()(valid)).toBe(valid);
	expect(T()(invalid).toString()).toEqual(message);
});

it.each([
	// @ts-expect-error exercises runtime validation for untyped JavaScript callers
	["tuple non-constructor", () => type(["instanceof", () => {}]), "instanceof operands must be constructors"],
	// @ts-expect-error exercises runtime validation for untyped JavaScript callers
	["root non-constructor", () => type("instanceof", new Error()), "instanceof operands must be constructors"],
	// @ts-expect-error exercises runtime validation for untyped JavaScript callers
	["fluent non-function", () => type.instanceOf({}), ""],
] as const)("rejects %s", (_, fn, message) => {
	expect(fn).toThrow(message);
});
