import { describe, expect, it } from "bun:test";
import { isJTDSchema, jtdToJsonSchema } from "@oh-my-pi/pi-coding-agent/tools/jtd-to-json-schema";

const string = { type: "string" };
const array = { elements: string };
const jsonArray = { type: "array", items: string };

function object(properties: Record<string, object>, additionalProperties?: false) {
	return {
		type: "object",
		properties,
		required: Object.keys(properties),
		...(additionalProperties === false && { additionalProperties }),
	};
}

function expectUnchanged(input: object) {
	const original = structuredClone(input);
	expect(jtdToJsonSchema(input)).toBe(input);
	expect(input).toEqual(original);
}

describe("jtdToJsonSchema", () => {
	it("converts JTD arrays and integers without treating a property named ref as a keyword (#1345)", () => {
		const int32 = { type: "int32" };
		const item = { properties: { ref: string, issue: int32 } };
		const items = object({ ref: string, issue: { type: "integer" } }, false);
		expect(isJTDSchema(int32)).toBe(true);
		expect(jtdToJsonSchema(int32)).toEqual({ type: "integer" });
		expect(jtdToJsonSchema({ properties: { files: { elements: item } } })).toEqual(
			object({ files: { type: "array", items } }, false),
		);
		expect(jtdToJsonSchema(object({ files: { type: "array", elements: item } }))).toEqual(
			object({ files: { type: "array", items } }),
		);
	});

	it("keeps native references and a root properties map without type (#12893)", () => {
		expectUnchanged({
			$schema: "https://json-schema.org/draft/2020-12/schema",
			oneOf: [{ properties: { target: { $ref: "#/$defs/ref" } } }],
			$defs: { ref: string },
		});
		const input = { properties: { findings: jsonArray }, required: ["findings"] };
		expect(isJTDSchema(input)).toBe(false);
		expectUnchanged(input);
	});

	const single = [
		"not",
		"if",
		"then",
		"else",
		"items",
		"contains",
		"propertyNames",
		"additionalProperties",
		"unevaluatedProperties",
		"unevaluatedItems",
		"contentSchema",
	];
	const lists = ["allOf", "anyOf", "oneOf", "prefixItems"];
	const maps = ["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"];
	const ref = { const: "kept" };

	it.each([
		...single.map(keyword => ({ keyword, input: array, expected: jsonArray })),
		...lists.map(keyword => ({ keyword, input: [array], expected: [jsonArray] })),
		...maps.map(keyword => ({ keyword, input: { ref, nested: array }, expected: { ref, nested: jsonArray } })),
	])("converts nested schemas in $keyword, not data or sibling references", ({ keyword, input, expected }) => {
		const annotation = { default: array };
		const schema = { type: "object", annotation, [keyword]: input };
		const converted = jtdToJsonSchema(schema) as Record<string, unknown>;
		expect(converted[keyword]).toEqual(expected);
		expect(converted.annotation).toBe(annotation);
		expect(schema[keyword]).toBe(input);
		if ("ref" in input) expect((converted[keyword] as { ref: unknown }).ref).toBe(ref);
	});

	it("preserves data-valued and native extension members", () => {
		expectUnchanged({
			type: "object",
			enum: [array],
			examples: [array],
			default: array,
			required: ["elements"],
			dependentRequired: { x: ["elements"] },
			$vocabulary: { "https://example.test/elements": true },
			allOf: [{ discriminator: "kind", mapping: { a: "#/$defs/a" } }],
		});
	});

	it("leaves malformed and deprecated native keywords for validation", () => {
		for (const fields of [
			{ type: "constructor" },
			{ items: [] },
			{ properties: [] },
			{ oneOf: {} },
			{ dependencies: { x: array } },
			{ additionalItems: array },
		])
			expectUnchanged({ type: "object", ...fields });
	});
});
