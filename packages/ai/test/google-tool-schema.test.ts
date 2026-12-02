import { describe, expect, it } from "bun:test";
import { convertTools } from "@oh-my-pi/pi-ai/providers/google-shared";
import type { TJsonSchema, Tool } from "@oh-my-pi/pi-ai/types";
import { normalizeSchemaForGoogle } from "@oh-my-pi/pi-ai/utils/schema";

describe("Google tool schema conversion", () => {
	it.each([
		[{ type: ["string", "null"] }, { type: "string", nullable: true }],
		[{ type: "null" }, { nullable: true }],
		[
			{ anyOf: [{ type: "string", title: "Name" }, { type: "null" }] },
			{ type: "string", title: "Name", nullable: true },
		],
		[
			{ type: "string", const: "FOO" },
			{ type: "string", enum: ["FOO"] },
		],
		[{ type: "integer", const: 123 }, { type: "integer" }],
	])("normalizes %j", (schema, expected) => {
		expect(normalizeSchemaForGoogle(schema)).toEqual(expected);
	});

	it("splits a multi-type array into typed anyOf branches instead of leaving `items` on a string", () => {
		// Stencil Carly's canvas_edit `from`/`to`: a shape ref or an [x, y] point. Collapsing to
		// `{ type: "string", items }` made Gemini reject the request (`items: field predicate
		// failed: $type == Type.ARRAY`).
		const end = { type: ["string", "array", "null"], items: { type: "number" }, description: "Ref or point." };

		expect(normalizeSchemaForGoogle(end)).toEqual({
			description: "Ref or point.",
			nullable: true,
			anyOf: [{ type: "string" }, { type: "array", items: { type: "number" } }],
		});
	});

	it("strips unsupported fields and infers enum type in parametersJsonSchema", () => {
		const values = ["definition", "references", "code_actions"];
		const parameters: TJsonSchema = {
			type: "object",
			properties: { action: { enum: values } },
			required: ["action"],
			additionalProperties: false,
		};
		const tools: Tool[] = [{ name: "lsp", description: "LSP tool", parameters }];
		const declaration = convertTools(tools)?.[0]?.functionDeclarations[0] as Record<string, unknown>;
		expect(declaration.parametersJsonSchema).toEqual({
			type: "object",
			properties: { action: { type: "string", enum: values } },
			required: ["action"],
		});
	});

	it.each([{ enum: [1] }, { type: "object", properties: { value: { enum: [1] } } }, { any_of: [{ const: 1 }] }])(
		"drops a negation containing an unrepresentable enum: %j",
		schema => {
			expect(normalizeSchemaForGoogle({ not: schema })).toEqual({});
		},
	);

	it("propagates property order through refs, array items, properties and unions", () => {
		const object = { type: "object", properties: { foo: { type: "string" }, bar: { type: "string" } } };
		const ordered = { ...object, propertyOrdering: ["foo", "bar"] };
		const scalar = { type: "string" };
		const array = { type: "array", items: object };
		const schema = {
			type: "object",
			$defs: { Foo: object },
			properties: { ref: { $ref: "#/$defs/Foo" }, list: array, union: { anyOf: [object, scalar] }, direct: object },
		};
		expect(normalizeSchemaForGoogle(schema)).toEqual({
			type: "object",
			propertyOrdering: ["ref", "list", "union", "direct"],
			properties: {
				ref: ordered,
				list: { ...array, items: ordered },
				union: { anyOf: [ordered, scalar] },
				direct: ordered,
			},
		});
	});

	it("breaks $ref cycles by emitting an empty schema at the recursion point", () => {
		const schema = {
			type: "object",
			properties: {
				recursive: { $ref: "#/$defs/RecursiveObject" },
			},
			$defs: {
				RecursiveObject: {
					type: "object",
					properties: {
						self: { $ref: "#/$defs/RecursiveObject" },
					},
				},
			},
		} as const;

		expect(normalizeSchemaForGoogle(schema)).toEqual({
			type: "object",
			properties: {
				recursive: {
					type: "object",
					properties: { self: {} },
				},
			},
		});
	});

	it("does not overwrite an existing propertyOrdering", () => {
		const custom = ["code", "symbol", "name"];
		const schema = {
			type: "object",
			properties: {
				name: { type: "string" },
				code: { type: "string" },
				symbol: { type: "string" },
			},
			propertyOrdering: [...custom],
		} as const;

		const sanitized = normalizeSchemaForGoogle(schema) as Record<string, unknown>;
		expect(sanitized.propertyOrdering).toEqual(custom);
	});

	it("normalizes snake_case schema field names to camelCase", () => {
		const schema = {
			type: "object",
			properties: {
				foo: { type: "string" },
				bar: { type: "string" },
			},
			property_ordering: ["bar", "foo"],
		} as const;

		const sanitized = normalizeSchemaForGoogle(schema) as Record<string, unknown>;
		expect(sanitized.propertyOrdering).toEqual(["bar", "foo"]);
		expect(sanitized.property_ordering).toBeUndefined();
	});

	it("lets snake_case overwrite an existing camelCase entry on collision", () => {
		const schema = {
			anyOf: [{ type: "string" }],
			any_of: [{ type: "integer" }, { type: "number" }],
		} as const;

		const sanitized = normalizeSchemaForGoogle(schema) as Record<string, unknown>;
		expect(sanitized.anyOf).toEqual([{ type: "integer" }, { type: "number" }]);
		expect(sanitized.any_of).toBeUndefined();
	});
});
