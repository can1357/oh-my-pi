import { describe, expect, it } from "bun:test";
import type { Tool } from "@oh-my-pi/pi-ai/types";
import { isValidJsonSchema, toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { validateToolArguments } from "@oh-my-pi/pi-ai/utils/validation";
import { type TSchema, Type } from "@oh-my-pi/pi-coding-agent/extensibility/legacy-typebox";

/** Legacy `__validator` contract: a `{ message }` object marks failure; anything else is the parsed value. */
function accepts(schema: TSchema, value: unknown): boolean {
	const result = schema.__validator(value);
	return !(result && typeof result === "object" && "message" in result);
}

function expectValidation(schema: TSchema, valid: readonly unknown[], invalid: readonly unknown[]): void {
	expect(valid.map(value => accepts(schema, value))).toEqual(valid.map(() => true));
	expect(invalid.map(value => accepts(schema, value))).toEqual(invalid.map(() => false));
}

const asSchema = (raw: Record<string, unknown>) => raw as unknown as TSchema;

describe("pi.typebox compatibility shim", () => {
	it.each([
		[
			"additionalProperties: false",
			Type.Object({ path: Type.String() }, { additionalProperties: false }),
			[{ path: "a" }],
			[{ path: "a", mode: "x" }],
		],
		[
			"optional Type.Unsafe members",
			Type.Object({
				kind: Type.Unsafe({ type: "string", enum: ["question"] }),
				mode: Type.Optional(Type.Unsafe({ type: "string", enum: ["overlay", "inline"] })),
			}),
			[{ kind: "question" }, { kind: "question", mode: "overlay" }],
			[{ kind: "question", mode: "other" }],
		],
		[
			"schema-valued additionalProperties on undeclared keys only",
			Type.Object({ known: asSchema({ type: "number" }) }, { additionalProperties: asSchema({ type: "string" }) }),
			[{ known: 1, extra: "ok" }],
			[
				{ known: "bad", extra: "ok" },
				{ known: 1, extra: 2 },
			],
		],
		[
			"Type.Unsafe draft-07 tuple items",
			Type.Unsafe({
				type: "object",
				properties: { xs: { type: "array", items: [{ type: "string" }] } },
				required: ["xs"],
			}),
			[{ xs: ["a"] }],
			[{ xs: [1] }, {}],
		],
		["numeric TypeScript enum values", Type.Enum({ 0: "Fast", 1: "Slow", Fast: 0, Slow: 1 }), [0, 1], ["Fast"]],
		["uniqueItems", Type.Array(Type.String(), { uniqueItems: true }), [["a", "b"]], [["a", "a"]]],
		[
			"record key schemas",
			Type.Record(Type.Literal("target"), Type.String()),
			[{ target: "ok" }],
			[{ other: "bad" }],
		],
		[
			"every Composite member",
			Type.Composite([
				Type.Object({ a: Type.String() }),
				Type.Object({ b: Type.String() }),
				Type.Object({ c: Type.String() }),
			]),
			[{ a: "a", b: "b", c: "c" }],
			[{ a: "a", b: "b" }],
		],
		[
			"minLength on top of a format",
			Type.String({ format: "email", minLength: 20 }),
			["longer-address@example.com"],
			["a@b.co"],
		],
		[
			"pattern on top of a url format",
			Type.String({ format: "url", pattern: "^https://" }),
			["https://example.com"],
			["http://example.com"],
		],
	])("enforces %s", (_label, schema, valid, invalid) => {
		expectValidation(schema, valid, invalid);
	});

	it("preserves unknown properties by default on Type.Object", () => {
		expect(Type.Object({ a: Type.String() }).__validator({ a: "x", extra: 1 })).toMatchObject({ extra: 1 });
	});

	it("preserves and enforces raw JSON Schema wrapped with Type.Unsafe through validation and wire emission", () => {
		const rawSchema = {
			type: "object",
			properties: { path: { type: "string" } },
			required: ["path"],
			additionalProperties: false,
		};
		const schema = Type.Unsafe<{ path: string }>(rawSchema);
		const tool: Tool = { name: "unsafe-schema", description: "", parameters: schema };
		const validArgs = { path: "README.md" };
		const validate = (args: Record<string, unknown>) =>
			validateToolArguments(tool, { type: "toolCall", id: "call", name: tool.name, arguments: args });

		expect(schema.__validator(validArgs)).toBe(validArgs);
		expectValidation(Type.Object({ input: schema }), [{ input: validArgs }], [{ input: {} }]);
		expect(toolWireSchema(tool)).toEqual(rawSchema);
		expect(validate(validArgs)).toEqual(validArgs);
		expect(() => validate({})).toThrow('Validation failed for tool "unsafe-schema"');
	});

	it("emits wire JSON Schema for optional Unsafe siblings and uniqueItems", () => {
		const document = Type.Object({
			kind: Type.Unsafe({ type: "string", enum: ["question"] }),
			mode: Type.Optional(Type.Unsafe({ type: "string", enum: ["overlay", "inline"] })),
			label: Type.Optional(Type.String()),
		}).toJsonSchema();
		expect(document).toMatchObject({
			required: ["kind"],
			properties: { mode: { type: "string", enum: ["overlay", "inline"] }, label: { type: "string" } },
		});
		expect(
			toolWireSchema({
				name: "files",
				description: "",
				parameters: Type.Array(Type.String(), { uniqueItems: true }),
			}).uniqueItems,
		).toBe(true);
		expect(
			Type.Object(
				{ known: asSchema({ type: "number" }) },
				{ additionalProperties: asSchema({ type: "string" }) },
			).toJsonSchema(),
		).toEqual({
			type: "object",
			properties: { known: { type: "number" } },
			required: ["known"],
			additionalProperties: { type: "string" },
		});
	});

	it("preserves nested Type.Unsafe keywords fromJsonSchema cannot lower", () => {
		const nested = {
			type: "object",
			properties: { a: { type: "string" } },
			patternProperties: { "^x-": { type: "number" } },
			additionalProperties: false,
		};
		const raw = Type.Unsafe(nested);
		// A `.toJsonSchema` method override would vanish at nested Object/Optional positions.
		for (const member of [raw, Type.Optional(raw)]) {
			expect((Type.Object({ cfg: member }).toJsonSchema().properties as Record<string, unknown>).cfg).toEqual(
				nested,
			);
		}
		expectValidation(
			Type.Object({ cfg: raw }),
			[{ cfg: { a: "ok", "x-n": 3 } }],
			[{ cfg: { a: "ok", "x-n": "bad" } }],
		);
	});

	// Callable omptype schemas have no enumerable JSON Schema keywords; wire output uses their emitter.
	it("toJsonSchema emits valid wire JSON Schema without Zod internals, including composition operators", () => {
		const base = Type.Object({ a: Type.String(), b: Type.Number() });
		const complex = Type.Object({
			direction: Type.Enum({ upstream: "upstream", downstream: "downstream" }),
			depth: Type.Optional(Type.Integer({ minimum: 1, maximum: 10, default: 3 })),
			tags: Type.Array(Type.String()),
		});
		expect(complex.toJsonSchema().type).toBe("object");
		for (const schema of [
			complex,
			Type.Partial(base),
			Type.Required(base),
			Type.Pick(base, ["a"]),
			Type.Omit(base, ["a"]),
			Type.Composite([base, Type.Object({ c: Type.Boolean() })]),
		]) {
			const round = schema.toJsonSchema();
			expect(isValidJsonSchema(round)).toBe(true);
			expect(round).not.toHaveProperty("_zod");
			expect(round).not.toHaveProperty("def");
		}
	});

	// Issue #8420: raw documents embedding (callable, uncloneable) omptype builders must be lowered to wire JSON.
	describe("lowers embedded omptype schemas inside Type.Unsafe documents", () => {
		const agentObject = { type: "object", properties: { agent: { type: "string" } }, required: ["agent"] };
		const anyOfFalse = [
			{ type: "object", additionalProperties: true },
			{ type: "boolean", enum: [false] },
		];

		it.each([
			{
				name: "sibling builders in an anyOf branch",
				build: () =>
					Type.Unsafe({
						anyOf: [
							Type.Array(Type.Object({ agent: Type.String() }), { minItems: 1 }),
							Type.Object({ agent: Type.String() }, { additionalProperties: false }),
						],
						description: "static array or single template",
					}),
				wire: {
					anyOf: [
						{ type: "array", minItems: 1, items: agentObject },
						{ ...agentObject, additionalProperties: false },
					],
					description: "static array or single template",
				},
				valid: [[{ agent: "scout" }], { agent: "scout" }],
				invalid: [42],
			},
			{
				name: "a legitimate run property holding a builder",
				build: () =>
					Type.Unsafe({
						type: "object",
						properties: { run: Type.Boolean() },
						required: ["run"],
						additionalProperties: false,
					}),
				wire: {
					type: "object",
					properties: { run: { type: "boolean" } },
					required: ["run"],
					additionalProperties: false,
				},
				valid: [{ run: true }],
				invalid: [true],
			},
			{
				name: "wire-only constraints on embedded builders",
				build: () =>
					Type.Unsafe({
						type: "object",
						properties: { code: Type.String({ pattern: "^x" }), count: Type.Number({ multipleOf: 2 }) },
						required: ["code", "count"],
						additionalProperties: false,
					}),
				wire: {
					type: "object",
					properties: { code: { type: "string", pattern: "^x" }, count: { type: "number", multipleOf: 2 } },
					required: ["code", "count"],
					additionalProperties: false,
				},
				valid: [{ code: "xray", count: 4 }],
				invalid: [
					{ code: "bad", count: 4 },
					{ code: "xray", count: 3 },
				],
			},
			{
				// The spread copies omptype internals; `anyOf` is recovered from the copied self-reference.
				name: "a builder spread into a new document",
				build: () => Type.Unsafe({ ...Type.Unsafe({ anyOf: anyOfFalse }), description: "mission object or false" }),
				wire: { anyOf: anyOfFalse, description: "mission object or false" },
				valid: [false, { objective: "ship" }],
				invalid: ["nope"],
			},
		])("handles $name", ({ build, wire, valid, invalid }) => {
			const schema = build();
			const document = schema.toJsonSchema();
			expect(structuredClone(document)).toEqual(wire);
			expect(document).toEqual(wire);
			expectValidation(schema, valid, invalid);
		});
	});
});
