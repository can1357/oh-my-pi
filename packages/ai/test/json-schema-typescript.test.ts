import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { jsonSchemaToTypeScript, toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema";

describe("jsonSchemaToTypeScript", () => {
	it("renders field descriptions, optionality, literals, collections and nullable values", () => {
		const rendered = jsonSchemaToTypeScript({
			type: "object",
			properties: {
				query: { type: "string", description: "search query" },
				limit: { type: "number", description: "max results" },
				recency: { type: "string", enum: ["day", "week", "month"] },
				kind: { const: "fixed" },
				tags: { type: "array", items: { type: "string" } },
				pair: { type: "array", prefixItems: [{ type: "string" }, { type: "number" }] },
				meta: { type: "object", additionalProperties: { type: "number" } },
				rows: {
					type: "array",
					items: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
				},
				a: { type: ["string", "null"] },
				b: { anyOf: [{ type: "number" }, { type: "null" }] },
			},
			required: ["query", "recency", "kind", "tags", "pair", "meta", "rows", "a", "b"],
		});
		for (const line of [
			"/** search query */",
			"query: string;",
			"/** max results */",
			"limit?: number;",
			'recency: "day" | "week" | "month";',
			'kind: "fixed";',
			"tags: string[];",
			"pair: [string, number];",
			"meta: Record<string, number>;",
			"rows: Array<{",
			"id: string;",
			"a: string | null;",
			"b: number | null;",
		])
			expect(rendered).toContain(line);
	});

	it("renders the harmony style with line comments, comma delimiters, and no indentation", () => {
		const ts = jsonSchemaToTypeScript(
			{
				type: "object",
				properties: {
					position: { type: "number", description: "keypad position, 1 through 5" },
					digit: { type: "number", description: "digit guess, 0 through 9" },
				},
				required: ["position", "digit"],
			},
			{ style: "harmony" },
		);
		expect(ts).toBe(
			"{\n// keypad position, 1 through 5\nposition: number,\n// digit guess, 0 through 9\ndigit: number,\n}",
		);
	});

	it("resolves a local $ref against $defs", () => {
		const ts = jsonSchemaToTypeScript({
			type: "object",
			properties: { node: { $ref: "#/$defs/Node" } },
			required: ["node"],
			$defs: { Node: { type: "object", properties: { value: { type: "number" } }, required: ["value"] } },
		});
		expect(ts).toContain("node: {");
		expect(ts).toContain("value: number;");
	});

	it("renders an empty object schema as {}", () => {
		expect(jsonSchemaToTypeScript({ type: "object", properties: {}, additionalProperties: false })).toBe("{}");
	});

	it("converts an ArkType schema through the wire pipeline", () => {
		const parameters = type({
			name: type("string").describe("the name"),
			count: type("number.integer").optional(),
		});
		const ts = jsonSchemaToTypeScript(toolWireSchema({ name: "t", description: "", parameters }));
		expect(ts).toContain("/** the name */");
		expect(ts).toContain("name: string;");
		expect(ts).toContain("count?: number;");
	});
});
