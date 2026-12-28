import { expect, it } from "bun:test";
import { scope, type } from "@oh-my-pi/omptype/ark";

const threeSixtyNoScope = () => scope({ three: "3", sixty: "60", no: "'no'" });

it("imported aliases are usable but not exported", () => {
	const base = scope({ ...threeSixtyNoScope().export(), ...scope({ yes: "'yes'" }).export(), extra: "true" });
	const exports = scope({ ...base.import(), a: "three|sixty|no|yes|extra" }).export();
	expect(Object.keys(exports)).toEqual(["a"]);
	expect(exports.a.expression).toBe('3 | 60 | "no" | "yes" | true');
});

it("import & export with private alias", () => {
	const types = scope({
		...threeSixtyNoScope().import("three", "no"),
		...scope({ hasCrept: "true" }).export(),
		public: "hasCrept|three|no|private",
		"#private": "string.uuid",
	}).export();
	expect(Object.keys(types)).toEqual(["hasCrept", "public"]);
	expect(types.public.json).toEqual(type("true|3|'no'|string.uuid").json);
});

it("private aliases are referenceable from scoped definitions but not exported", () => {
	const shapeScope = scope({
		"#baseShapeProps": { perimeter: "number", area: "number" },
		ellipse: { "...": "baseShapeProps", radii: ["number", "number"] },
		rectangle: { "...": "baseShapeProps", width: "number", height: "number" },
	});
	expect(shapeScope.type("Partial<baseShapeProps>").expression).toBe("{ perimeter?: number, area?: number }");
	expect(Object.keys(shapeScope.export())).toEqual(["ellipse", "rectangle"]);

	const userModule = type.module({
		...scope({ "withId<o extends object>": { "...": "o", id: "string" } }).import(),
		payload: { name: "string", age: "number" },
		db: "withId<payload>",
	});
	expect(Object.keys(userModule)).toEqual(["payload", "db"]);
});

it("binds destructured exports", () => {
	const types = scope({ foo: "1", bar: "foo", baz: "bar" }).export("baz");
	const T = types.baz.or({ foo: "foo", bar: "bar", baz: "baz" });
	expect(T.expression).toBe("1 | { foo: 1, bar: 1, baz: 1 }");
	expect(T.$.json).toEqual({ foo: { unit: 1 }, bar: { unit: 1 }, baz: { unit: 1 } });
});

it("private non-generic and generic aliases", () => {
	const types = scope({ foo: "bar[]", "#bar": "boolean" }).export();
	expect(Object.keys(types)).toEqual(["foo"]);
	expect(types.foo.json).toEqual(type("boolean[]").json);
	expect(scope({ foo: "bar<string>[]", "#bar<t>": ["t"] }).export().foo.expression).toBe("[string][]");
});

it.each([
	["private reference with #", { xdd: "#kekw", "#kekw": "true" }],
	["private reference with # in expression", { xdd: "string|#kekw", "#kekw": "true" }],
	["public then private with same name", { kekw: "1", "#kekw": "1" }],
	["private then public with same name", { "#kekw": "1", kekw: "1" }],
] as const)("errors on %s", (_, def) => {
	// @ts-expect-error
	expect(() => scope(def).export()).toThrow();
});
