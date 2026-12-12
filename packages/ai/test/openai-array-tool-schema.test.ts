import { describe, expect, it } from "bun:test";
import { convertOpenAICodexResponsesTools } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { convertTools } from "@oh-my-pi/pi-ai/providers/openai-responses";
import type { Tool } from "@oh-my-pi/pi-ai/types";
import { adaptSchemaForStrict, sanitizeSchemaForOpenAIResponses } from "@oh-my-pi/pi-ai/utils/schema";
import { createCodexModel } from "./helpers";
import { testModel } from "./helpers/uai2";

describe("Codex itemless array schemas", () => {
	// Each row: the schema, then the same schema with `items: true` on every itemless array.
	it.each([
		["top-level array", { type: "array" }, { type: "array", items: true }],
		["nullable array", { type: ["array", "null"] }, { type: ["array", "null"], items: true }],
		[
			"nested property",
			{ type: "object", properties: { listeners: { type: "array" } } },
			{ type: "object", properties: { listeners: { type: "array", items: true } } },
		],
		[
			"anyOf branch",
			{ anyOf: [{ type: "array" }, { type: "null" }] },
			{ anyOf: [{ type: "array", items: true }, { type: "null" }] },
		],
		[
			"nested array items",
			{ type: "array", items: { type: "array" } },
			{ type: "array", items: { type: "array", items: true } },
		],
		[
			"prefix-only tuple",
			{ type: "array", prefixItems: [{ type: "string" }] },
			{ type: "array", prefixItems: [{ type: "string" }], items: true },
		],
		["empty prefix tuple", { type: "array", prefixItems: [] }, { type: "array", prefixItems: [], items: true }],
		[
			"typeless prefix-only tuple",
			{ prefixItems: [{ type: "string" }] },
			{ prefixItems: [{ type: "string" }], items: true },
		],
		["typeless empty prefix tuple", { prefixItems: [] }, { prefixItems: [], items: true }],
	])("adds open items to %s and falls back to non-strict", (_name, schema, expected) => {
		const original = structuredClone(schema);
		expect(sanitizeSchemaForOpenAIResponses(schema)).toBe(schema);
		const sanitized = sanitizeSchemaForOpenAIResponses(schema, { repairArrayItems: true });
		expect(sanitized).toEqual(expected);
		expect(adaptSchemaForStrict(sanitized, true)).toEqual({ schema: expected, strict: false });
		expect(schema).toEqual(original);
		expect(sanitizeSchemaForOpenAIResponses(sanitized, { repairArrayItems: true })).toBe(sanitized);
	});

	it.each([
		{ type: "array", items: true },
		{ type: "array", items: false },
		{ type: "array", prefixItems: [{ type: "string" }], items: { type: "number" } },
		{ type: "array", prefixItems: [], items: false },
	])("preserves existing items: %j", schema => {
		expect(sanitizeSchemaForOpenAIResponses(schema, { repairArrayItems: true })).toBe(schema);
	});

	it("does not repair an array with its own unevaluatedItems", () => {
		const schema = { type: "array", prefixItems: [{ type: "string" }], unevaluatedItems: false };
		expect(sanitizeSchemaForOpenAIResponses(schema, { repairArrayItems: true })).toBe(schema);
	});

	it("skips the whole schema, including unrelated arrays, when unevaluatedItems is present", () => {
		const tuple = { type: "array", prefixItems: [{ type: "string" }] };
		const closed = { type: "array", allOf: [tuple], unevaluatedItems: false };
		const schema = { type: "object", properties: { closed, open: tuple } };
		expect(sanitizeSchemaForOpenAIResponses(schema, { repairArrayItems: true })).toBe(schema);
		expect(tuple).not.toHaveProperty("items");
	});

	const referencedTupleSchema = {
		type: "object",
		$defs: { Tuple: { type: "array", prefixItems: [{ type: "string" }] } },
		properties: {
			row: { type: "array", allOf: [{ $ref: "#/$defs/Tuple" }], unevaluatedItems: false },
			other: { type: "array" },
		},
		required: ["row", "other"],
		additionalProperties: false,
	};

	it("does not mistake property or definition names for unevaluatedItems constraints", () => {
		const schema = {
			type: "object",
			$defs: { unevaluatedItems: { type: "string" } },
			properties: { unevaluatedItems: { type: "string" }, listeners: { type: "array" } },
		};
		expect(sanitizeSchemaForOpenAIResponses(schema, { repairArrayItems: true })).toEqual({
			...schema,
			properties: { ...schema.properties, listeners: { type: "array", items: true } },
		});
	});

	it("does not inspect unevaluatedItems inside a const payload", () => {
		const schema = {
			type: "object",
			properties: { listeners: { type: "array" } },
			const: { unevaluatedItems: false },
		};
		expect(sanitizeSchemaForOpenAIResponses(schema, { repairArrayItems: true })).toEqual({
			...schema,
			properties: { listeners: { type: "array", items: true } },
		});
	});

	it("does not rewrite itemless array-shaped literal values", () => {
		const literal = { type: "array" };
		const schema = { type: "string", enum: [literal], const: literal, default: literal, examples: [literal] };
		expect(sanitizeSchemaForOpenAIResponses(schema, { repairArrayItems: true })).toBe(schema);
	});

	it("keeps the Responses converter's itemless arrays unchanged for grammar backends", () => {
		// llama.cpp compiles tool schemas into grammars and rejects boolean subschemas.
		const model = testModel("openai-responses", "llama.cpp", "local-model", {
			baseUrl: "http://127.0.0.1:8080/v1",
			reasoning: false,
		});
		const parameters = {
			type: "object",
			properties: {
				listeners: { type: "array" },
				row: { type: "array", prefixItems: [{ type: "string" }] },
				inferred: { prefixItems: [{ type: "string" }] },
			},
			required: ["listeners", "row", "inferred"],
			additionalProperties: false,
		};
		const tool: Tool = { name: "list", description: "List results", strict: true, parameters };
		const [wire] = convertTools([tool], model.compat.supportsStrictMode, model);
		if (wire?.type !== "function") throw new Error("expected a function tool payload");
		expect(wire.parameters).toEqual(parameters);
		expect(wire.strict).toBeFalsy();
	});

	describe("Codex converter", () => {
		const model = createCodexModel("gpt-5.5");
		const convert = (tool: Tool) => convertOpenAICodexResponsesTools([tool], model)[0];
		const objectSchema = (properties: Record<string, unknown>) => ({
			type: "object",
			properties,
			required: Object.keys(properties),
			additionalProperties: false,
		});
		const strictTool = (properties: Record<string, unknown>): Tool => ({
			name: "tuple",
			description: "Read a tuple",
			strict: true,
			parameters: objectSchema(properties),
		});
		const prefixItems = [{ type: "string" }];

		it("preserves an own __proto__ property and its required entry when repairing a sibling array", () => {
			const properties: Record<string, unknown> = JSON.parse(
				'{"__proto__":{"type":"string"},"listeners":{"type":"array"}}',
			);
			const converted = convert(strictTool(properties));
			if (converted.type !== "function") throw new Error("Expected a function tool");
			const wireProperties = converted.parameters.properties as Record<string, unknown>;
			expect(Object.hasOwn(wireProperties, "__proto__")).toBe(true);
			expect(wireProperties.__proto__).toEqual({ type: "string" });
			expect(wireProperties.listeners).toEqual({ type: "array", items: true });
			expect(converted.parameters.required).toEqual(Object.keys(wireProperties));
		});

		it("preserves the whole tool when a referenced tuple has an enclosing unevaluatedItems constraint", () => {
			const tool: Tool = {
				name: "tuple",
				description: "Read a tuple",
				parameters: referencedTupleSchema,
				strict: false,
			};
			expect(convert(tool)).toEqual({
				type: "function",
				name: "tuple",
				description: "Read a tuple",
				parameters: referencedTupleSchema,
				strict: false,
			});
		});

		// Open array items cannot be strict, so repaired tools drop strict mode.
		it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
			[
				"typeless prefix-only tuples before strict inference",
				{ row: { prefixItems } },
				{ row: { prefixItems, items: true } },
			],
			[
				"prefix-only tuples with an explicit open tail",
				{ row: { type: "array", prefixItems } },
				{ row: { type: "array", prefixItems, items: true } },
			],
			["itemless arrays", { listeners: { type: "array" } }, { listeners: { type: "array", items: true } }],
			// JSON.stringify drops `items: undefined`, so it must be treated as omitted.
			[
				"arrays whose items member is present but undefined",
				{ listeners: { type: "array", items: undefined } },
				{ listeners: { type: "array", items: true } },
			],
		])("repairs %s without strict mode", (_label, properties, repaired) => {
			expect(JSON.parse(JSON.stringify(convert(strictTool(properties))))).toEqual({
				type: "function",
				name: "tuple",
				description: "Read a tuple",
				parameters: objectSchema(repaired),
			});
		});

		it("keeps the original prefixItems array when repairing", () => {
			expect(
				sanitizeSchemaForOpenAIResponses({ type: "array", prefixItems }, { repairArrayItems: true }).prefixItems,
			).toBe(prefixItems);
		});

		it.each([
			["typed tuple tails", { row: { type: "array", prefixItems, items: { type: "number" } } }],
			["typed array items", { listeners: { type: "array", items: { type: "string" } } }],
		])("retains strict mode for %s", (_label, properties) => {
			const parameters = objectSchema(properties);
			expect(convert(strictTool(properties))).toEqual({
				type: "function",
				name: "tuple",
				description: "Read a tuple",
				parameters,
				strict: true,
			});
		});
	});
});
