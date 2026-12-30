import { describe, expect, test } from "bun:test";
import { type } from "../src/type";
import { type Static, Type } from "../src/typebox";

type Eq<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Assert<T extends true> = T;

type Validator = (value: unknown) => unknown;

function cases(schema: Validator, accepted: readonly unknown[], rejected: readonly unknown[]): void {
	for (const value of accepted)
		expect({ accepted: !(schema(value) instanceof type.errors), value }).toEqual({ accepted: true, value });
	for (const value of rejected)
		expect({ accepted: !(schema(value) instanceof type.errors), value }).toEqual({ accepted: false, value });
}

describe("TypeBox adapter", () => {
	test.each([
		["string", Type.String(), ["x"], [1]],
		["number", Type.Number(), [1.5], ["1"]],
		["integer", Type.Integer(), [2], [2.5]],
		["boolean", Type.Boolean(), [true], [1]],
		["null", Type.Null(), [null], [undefined]],
		["literal", Type.Literal("ok"), ["ok"], ["no"]],
		["union", Type.Union([Type.Literal("a"), Type.Number()]), ["a", 3], [false]],
		["enum", Type.Enum(["red", "blue"] as const), ["red"], ["green"]],
		["nullable", Type.Nullable(Type.String()), [null, "x"], [false]],
		["never", Type.Never(), [], ["anything"]],
		["any", Type.Any(), [{ anything: true }], []],
		["unknown", Type.Unknown(), [Symbol("anything")], []],
		["unsafe", Type.Unsafe({ type: "string" }), [42], []],
	] as const)("validates %s", (_name, schema, accepted, rejected) => cases(schema, accepted, rejected));

	test("enforces string bounds, pattern and format", () => {
		cases(Type.String({ minLength: 2, maxLength: 4, pattern: "^[a-z]+$" }), ["ab"], ["a", "abcde", "a1"]);
		cases(Type.String({ format: "email" }), ["a@b.co"], ["nope"]);
		cases(Type.String({ pattern: "^[a-z]+$", format: "email" }), [], ["a@b.co", "abc"]);
		expect(Type.String({ format: "url" }).toJsonSchema()).toEqual({ type: "string", format: "uri" });
		expect(Type.String({ pattern: "^[a-z]+$", format: "email" }).toJsonSchema()).toEqual({
			type: "string",
			pattern: "^[a-z]+$",
			format: "email",
		});
	});

	test.each([
		["number", { minimum: 1, maximum: 10, multipleOf: 2 }, [2, 10], [0, 3, 12]],
		["number", { exclusiveMinimum: 1, exclusiveMaximum: 3 }, [2], [1, 3]],
		["integer", { minimum: 1 }, [1], [0, 1.5]],
		["number", { exclusiveMinimum: 0 }, [0.5], [0]],
		["number", { maximum: 5 }, [5], [6]],
		["integer", { minimum: 1, multipleOf: 2 }, [4], [0, 3]],
		["integer", { minimum: 1e21, exclusiveMaximum: 1e22 }, [1e21], [1e21 - 1e6, 1e22]],
	] as const)("enforces and emits %s bounds %j", (type, bounds, accepted, rejected) => {
		const schema = type === "integer" ? Type.Integer(bounds) : Type.Number(bounds);
		cases(schema, accepted, rejected);
		expect(schema.toJsonSchema()).toEqual({ type, ...bounds });
	});

	test("preserves mixed decimal and exponent bounds in validation and emission", () => {
		const mixed = Type.Number({ minimum: -1e-7, maximum: 2, multipleOf: 0.5 });
		const integer = Type.Integer({ minimum: -1e-7, maximum: 2 });
		cases(mixed, [0.5, 2], [0.25, 2.5, -0.5]);
		cases(integer, [0, 2], [0.5]);
		expect(mixed.toJsonSchema()).toEqual({ type: "number", minimum: -1e-7, maximum: 2, multipleOf: 0.5 });
		// A nested schema retains its IR bounds; multipleOf belongs to the top-level override.
		expect(Type.Object({ mixed, integer }).toJsonSchema()).toEqual({
			type: "object",
			properties: {
				mixed: { type: "number", minimum: -1e-7, maximum: 2 },
				integer: { type: "integer", minimum: -1e-7, maximum: 2 },
			},
			required: ["mixed", "integer"],
		});
		expect(() => Type.Number({ minimum: 1e21, maximum: 1 })).toThrow();
		expect(() => Type.Number({ minimum: 1e-7, exclusiveMaximum: 1e-7 })).toThrow();
	});

	test("enforces small exponent bounds inside objects", () => {
		const small = Type.Number({ exclusiveMinimum: -1e-7, maximum: 1e-7 });
		cases(Type.Object({ small }), [{ small: 1e-7 }], [{ small: -1e-7 }, { small: 2e-7 }]);
		expect(Type.Object({ small }).toJsonSchema()).toEqual({
			type: "object",
			properties: { small: { type: "number", exclusiveMinimum: -1e-7, maximum: 1e-7 } },
			required: ["small"],
		});
	});

	test("exponent-form bounds keep structured union errors", () => {
		const union = Type.Union([Type.Number({ minimum: 1e21 }), Type.String()]);
		const failures = union(true);
		expect(failures instanceof type.errors).toBe(true);
		expect(`${failures}`).toContain("at least 1e+21");
	});

	test("validates arrays, tuples, object key policies and patterns", () => {
		const array = Type.Array(Type.Number(), { minItems: 1, maxItems: 3, uniqueItems: true });
		cases(array, [[1, 2]], [[], [1, 1], [1, "2"], [1, 2, 3, 4]]);
		cases(Type.Tuple([Type.String(), Type.Number()]), [["x", 1]], [["x"], ["x", "1"]]);
		const closed = Type.Object(
			{ name: Type.String(), age: Type.Optional(Type.Integer()) },
			{ additionalProperties: false },
		);
		cases(closed, [{ name: "Ada" }], [{ age: 37 }, { name: "Ada", age: 1.5 }, { name: "Ada", extra: true }]);
		const indexed = Type.Object({ known: Type.Number() }, { additionalProperties: Type.Number() });
		cases(indexed, [{ known: 1, extra: 2 }], [{ known: 1, extra: "bad" }]);
		const record = Type.Record(Type.String({ pattern: "^[a-z]+$" }), Type.Number());
		cases(record, [{ a: 1 }], [{ A: 1 }, { a: "1" }]);
	});

	test("preserves key and value validation through object transforms", () => {
		const left = Type.Object({ a: Type.String() });
		const right = Type.Object({ b: Type.Number() });
		const base = Type.Object({ a: Type.String(), b: Type.Number() }, { additionalProperties: false });
		cases(Type.Partial(base), [{}], [{ a: 1 }]);
		for (const schema of [Type.Pick(base, ["a"]), Type.Omit(base, ["b"])]) {
			cases(schema, [{ a: "x" }], [{ b: 1 }]);
		}
		for (const schema of [Type.Intersect([left, right]), Type.Composite([left, right])]) {
			cases(schema, [{ a: "x", b: 1 }], [{ a: "x" }]);
		}
	});

	test("metadata and object JSON Schema are emitted", () => {
		const schema = Type.Object(
			{
				name: Type.String({ description: "Display name" }),
				nick: Type.Optional(Type.String()),
				score: Type.Number({ default: 0 }),
			},
			{ description: "A person", additionalProperties: false },
		);
		expect(schema({ name: "Ada" })).toEqual({ name: "Ada", score: 0 });
		expect(schema.toJsonSchema()).toEqual({
			type: "object",
			properties: {
				name: { type: "string", description: "Display name" },
				nick: { type: "string" },
				score: { type: "number", default: 0 },
			},
			required: ["name"],
			additionalProperties: false,
			description: "A person",
		});
	});

	test("preserves described enum branches in optional, nullable and mixed unions", () => {
		const mode = Type.Enum(["fast", "slow"], { description: "How to run." });
		const described = { enum: ["fast", "slow"], type: "string", description: "How to run." };
		const optional = Type.Optional(mode);
		const nullable = Type.Nullable(mode);
		const mixed = Type.Union([mode, Type.Number()]);
		expect(optional.toJsonSchema()).toEqual(described);
		expect(nullable.toJsonSchema()).toEqual({ anyOf: [described, { type: "null" }] });
		expect(mixed.toJsonSchema()).toEqual({ anyOf: [described, { type: "number" }] });
		cases(optional, ["fast", undefined], [null, "invalid"]);
		cases(nullable, ["slow", null], [undefined, "invalid"]);
		cases(mixed, ["fast", 3], [null, "invalid"]);
	});

	test("legacy validation helpers are non-enumerable and return compatibility results", () => {
		const schema = Type.Object({ name: Type.String(), score: Type.Number({ default: 1 }) });
		expect(schema.safeParse({ name: "Ada" })).toEqual({
			success: true,
			data: { name: "Ada", score: 1 },
		});
		const failure = schema.safeParse({ name: 42 });
		expect(failure.success).toBe(false);
		if (!failure.success) expect(failure.error.message).toContain("name");

		expect(schema.__validator({ name: "Ada" })).toEqual({ name: "Ada", score: 1 });
		const validationFailure = schema.__validator({});
		expect(validationFailure).toEqual({ message: expect.any(String) });
		for (const key of ["safeParse", "__validator"]) {
			expect(Object.getOwnPropertyDescriptor(schema, key)?.enumerable).toBe(false);
		}
	});

	test("Static infers builder outputs", () => {
		const literal = Type.Literal("yes");
		const tuple = Type.Tuple([Type.String(), Type.Number()] as const);
		const object = Type.Object({ id: Type.Number(), label: Type.Optional(Type.String()) });
		type _Literal = Assert<Eq<Static<typeof literal>, "yes">>;
		type _Tuple = Assert<Eq<Static<typeof tuple>, [string, number]>>;
		type ExpectedObject = { id: number } & { label?: string };
		type _Object = Assert<Eq<Static<typeof object>, ExpectedObject>>;
	});
});
