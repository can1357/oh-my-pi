import { describe, expect, it } from "bun:test";
import { dereferenceJsonSchema } from "@oh-my-pi/pi-ai/utils/schema";

const ref = (name: string, store = "$defs") => ({ $ref: `#/${store}/${name}` });
const object = (properties: Record<string, object>) => ({ type: "object", properties });
const text = { type: "string" };
const line = { type: "integer", minimum: 0 };

describe("dereferenceJsonSchema", () => {
	for (const referenced of [false, true]) {
		it(`preserves literal JSON in ${referenced ? "reference siblings" : "ordinary schemas"}`, () => {
			const literal = {
				$ref: "#/$defs/Text",
				$defs: { keep: "literal" },
				definitions: { keep: "literal" },
				properties: { nested: { $ref: "#/$defs/Text" } },
			};
			const annotations = {
				const: literal,
				enum: [literal],
				default: literal,
				examples: [literal],
				"x-payload": literal,
			};
			const schema = {
				$defs: { Text: { type: "string" }, Value: { type: "object" } },
				properties: { value: { ...(referenced ? { $ref: "#/$defs/Value" } : { type: "object" }), ...annotations } },
			};
			expect(dereferenceJsonSchema(schema)).toEqual({
				properties: { value: { type: "object", ...annotations } },
			});
		});

		it(`dereferences schema-valued keywords in ${referenced ? "reference siblings" : "ordinary schemas"}`, () => {
			const textRef = ref("Text");
			const schema = {
				$defs: { Text: text, Value: { type: "object" } },
				...(referenced ? { $ref: "#/$defs/Value" } : { type: "object" }),
			};
			const namedRefs = { $ref: textRef, $defs: textRef, definitions: textRef, const: textRef };
			const namedSchemas = { $ref: text, $defs: text, definitions: text, const: text };

			for (const keyword of ["properties", "patternProperties", "dependencies", "dependentSchemas"]) {
				expect(dereferenceJsonSchema({ ...schema, [keyword]: namedRefs })).toEqual({
					type: "object",
					[keyword]: namedSchemas,
				});
			}
			for (const keyword of ["anyOf", "oneOf", "allOf", "prefixItems", "items"]) {
				expect(dereferenceJsonSchema({ ...schema, [keyword]: [textRef, false] })).toEqual({
					type: "object",
					[keyword]: [text, false],
				});
			}
			for (const keyword of [
				"items",
				"additionalItems",
				"contains",
				"contentSchema",
				"propertyNames",
				"if",
				"then",
				"else",
				"not",
				"additionalProperties",
				"unevaluatedItems",
				"unevaluatedProperties",
			]) {
				expect(dereferenceJsonSchema({ ...schema, [keyword]: textRef })).toEqual({
					type: "object",
					[keyword]: text,
				});
			}
			expect(dereferenceJsonSchema({ ...schema, dependencies: { field: ["$ref", "$defs"] } })).toEqual({
				type: "object",
				dependencies: { field: ["$ref", "$defs"] },
			});
		});
	}

	it.each(["$defs", "definitions"])("inlines local references from %s and omits the definition table", store => {
		const anchor = object({ path: text, line });
		const schema = {
			...object({ first: ref("Anchor", store), second: ref("Anchor", store) }),
			[store]: { Anchor: anchor },
		};
		expect(dereferenceJsonSchema(schema)).toEqual(object({ first: anchor, second: anchor }));
	});

	it("follows references in nested arrays, unions, and other definitions", () => {
		const wrapper = object({ value: ref("Line") });
		const schema = {
			...object({
				anchors: { type: "array", items: ref("Wrapper") },
				value: { anyOf: [ref("Text"), { type: "null" }] },
			}),
			$defs: { Wrapper: wrapper, Line: line, Text: text },
		};
		expect(dereferenceJsonSchema(schema)).toEqual(
			object({
				anchors: { type: "array", items: object({ value: line }) },
				value: { anyOf: [text, { type: "null" }] },
			}),
		);
	});

	it("breaks a circular local reference without fetching external references", () => {
		const ext = { $ref: "https://example.com/schema.json#/Foo" };
		const tree = (items: object) => object({ name: text, children: { type: "array", items } });
		const schema = { ...object({ node: ref("TreeNode"), ext }), $defs: { TreeNode: tree(ref("TreeNode")) } };
		expect(dereferenceJsonSchema(schema)).toEqual(object({ node: tree({}), ext }));
	});

	it("keeps sibling keywords and lets them override the referenced definition", () => {
		const anchor = { type: "string", enum: ["file", "symbol"] };
		const field = { description: "Field-level description", default: "file" };
		const schema = {
			...object({ anchor: { ...ref("Anchor"), ...field } }),
			$defs: { Anchor: { ...anchor, description: "Type-level description" } },
		};
		expect(dereferenceJsonSchema(schema)).toEqual(object({ anchor: { ...anchor, ...field } }));
	});
});
