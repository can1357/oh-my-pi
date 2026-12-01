import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype/ark";

const arities = Array.from({ length: 17 }, (_, i) => i + 1);
const letters = "abcdefghijklmnopq".split("");

it("nullary operators default to the ark scope identity", () => {
	for (const [T, expression] of [
		[type.or(), "never"],
		[type.and(), "unknown"],
		[type.merge(), "object"],
		[type.pipe(), "unknown"],
	] as const) {
		expect(T.expression).toEqual(expression);
		expect(T.$.internal.name).toEqual("ark");
	}
});

it("spread empty arrays behave like nullary", () => {
	const types: type<object>[] = [];
	expect(type.or(...types).expression).toEqual("never");
	expect(type.and(...types).expression).toEqual("unknown");
	expect(type.merge(...types).expression).toEqual("object");
	expect(type.pipe(...types).expression).toEqual("unknown");
	expect(type.pipe(...([] as ((In: unknown) => unknown)[])).expression).toEqual("unknown");
});

it.each(arities)("%d-ary or", n => {
	const $ = type.scope(Object.fromEntries(letters.map((k, i) => [k, `${i + 1}`])));
	const T = $.type.or(...letters.slice(0, n));
	expect(T.expression).toEqual(arities.slice(0, n).join(" | "));
});

it.each(arities)("%d-ary and/merge", n => {
	const defs = arities.slice(0, n).map(i => ({ [`a${i}`]: `${i}` }));
	const expected = `{ ${arities
		.slice(0, n)
		.map(i => `a${i}: ${i}`)
		.join(", ")} }`;
	expect(type.and(...defs).expression).toEqual(expected);
	expect(type.merge(...defs).expression).toEqual(expected);
});

it("scoped and/merge resolve aliases", () => {
	const $ = type.scope({ a: { a1: "1" }, b: { a2: "2" }, c: { a3: "3" } });
	expect($.type.and("a", "b", "c").expression).toEqual("{ a1: 1, a2: 2, a3: 3 }");
	expect($.type.merge("a", "b").expression).toEqual("{ a1: 1, a2: 2 }");
});

it.each(arities)("%d-ary pipe", n => {
	const morphs = letters.slice(1, n).map(c => (s: string) => `${s}${c}`);
	expect(type.pipe(type.unit("a"), ...morphs)("a")).toEqual(letters.slice(0, n).join(""));
});

it("pipe expressions for unary Type and morphs", () => {
	expect(type.pipe(type.string).expression).toEqual("string");
	expect(type.pipe((u: unknown) => JSON.stringify(u)).expression).toEqual("(In: unknown) => Out<unknown>");
	expect(type.pipe(type.string, (s: string) => s.toUpperCase()).expression).toEqual("(In: string) => Out<unknown>");
});

it("handles base scopes correctly", () => {
	// previously errored because after the first intersection, this was a SchemaScope
	const T = type.and({ a1: "1" }).and({ a2: "2" });
	expect(T.expression).toEqual("{ a1: 1, a2: 2 }");
	expect(T.$.internal.name).toEqual("ark");
});
