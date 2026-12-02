import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype/ark";

it.each([
	["class & literal", () => type("===", [0]), () => type("instanceof", Array), "literal"],
	["domain & literal", () => type("'foo'"), () => type("string"), "literal"],
	["domain & class", () => type("instanceof", Date), () => type("object"), "literal"],
] as const)("%s reduces to the narrower side in both orders", (_, narrow, wide) => {
	const N = narrow();
	const W = wide();
	expect(N.and(W).json).toEqual(N.json);
	expect(W.and(N).json).toEqual(N.json);
});

it.each([
	["class & literal", () => type("===", [0]), () => type("instanceof", Date)],
	["domain & literal", () => type("'foo'"), () => type("number")],
] as const)("unsatisfiable %s throws in both orders", (_, a, b) => {
	expect(() => a().and(b())).toThrow();
	expect(() => b().and(a())).toThrow();
});
