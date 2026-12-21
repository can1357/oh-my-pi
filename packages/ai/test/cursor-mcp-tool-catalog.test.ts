import { describe, expect, it } from "bun:test";
import { buildMcpToolDefinitions } from "@oh-my-pi/pi-ai/providers/cursor";
import type { Tool, TSchema } from "@oh-my-pi/pi-ai/types";
import { isJsonSchemaValueValid, sanitizeSchemaForCursor, toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { decodeJsonValue } from "@oh-my-pi/pi-catalog/discovery/protobuf";

const tool = (name: string, parameters: TSchema = { type: "object", properties: {} }): Tool => ({
	name,
	description: `${name} tool`,
	parameters,
});

const string = { type: "string" };
const number = { type: "number" };
const integer = { type: "integer" };
function object(properties: Record<string, object>, required?: string[], closed = false) {
	return { type: "object", properties, ...(required && { required }), ...(closed && { additionalProperties: false }) };
}
const token = { element_token: string };
const coordinates = { x: number, y: number };
const oneOf = (closed = false) => [object(token, ["element_token"], closed), object(coordinates, ["x", "y"], closed)];
const nestedCombiners = object({ where: { oneOf: oneOf() } }, ["where"]);

describe("cursor buildMcpToolDefinitions", () => {
	it("forwards routable bash when preview-staging tools need their previews resolved", () => {
		const names = ["read", "write", "bash", "todo", "ast_edit", "task"];
		const defs = buildMcpToolDefinitions(names.map(name => tool(name)));
		expect(defs.map(def => def.name).sort()).toEqual(["ast_edit", "bash", "task"]);
		expect(defs.find(def => def.name === "bash")).toMatchObject({ providerIdentifier: "pi-agent", toolName: "bash" });
	});

	it("keeps bash out when only native tools are advertised (no pi-agent tool needs resolution)", () => {
		const names = buildMcpToolDefinitions([tool("read"), tool("write"), tool("bash")]).map(def => def.name);
		expect(names).toEqual([]);
	});

	it.each(["lsp", "edit"])("advertises %s because there is no equivalent native tool", name => {
		const definitions = buildMcpToolDefinitions([tool("read"), tool("bash"), tool(name)]);
		expect(definitions.find(def => def.name === name)).toMatchObject({
			providerIdentifier: "pi-agent",
			toolName: name,
		});
		expect(definitions.map(def => def.name)).not.toContain("read");
	});

	it("only projects nested schema combiners when requested and never mutates the canonical schema", () => {
		const composed = tool("composed", nestedCombiners);
		const canonical = toolWireSchema(composed);
		const original = structuredClone(canonical);
		const decode = (projection?: boolean) =>
			decodeJsonValue(buildMcpToolDefinitions([composed], projection)[0]?.inputSchema);
		for (const projection of [undefined, false]) {
			const advertised = decode(projection);
			expect(hasCompositionKeyword(advertised)).toBe(true);
			expect(advertised).toEqual(canonical as typeof advertised);
		}
		expect(hasCompositionKeyword(decode(true))).toBe(false);
		expect(canonical).toEqual(original);
	});
});

/** True when `value` carries `anyOf`/`oneOf`/`allOf` in any schema position. */
function hasCompositionKeyword(value: unknown, insideProperties = false): boolean {
	if (Array.isArray(value)) return value.some(entry => hasCompositionKeyword(entry, false));
	if (typeof value !== "object" || value === null) return false;
	const record = value as Record<string, unknown>;
	if (!insideProperties && ("anyOf" in record || "oneOf" in record || "allOf" in record)) return true;
	for (const key in record) {
		const nowInsideProperties = key === "properties" || key === "patternProperties" || key === "$defs";
		if (hasCompositionKeyword(record[key], nowInsideProperties)) return true;
	}
	return false;
}

describe("sanitizeSchemaForCursor", () => {
	it("merges anyOf object branches with union properties and intersection required", () => {
		const schema = { anyOf: [object({ id: string, mode: string }, ["id", "mode"]), object({ id: string }, ["id"])] };
		expect(sanitizeSchemaForCursor(schema)).toEqual(object({ id: string, mode: {} }, ["id"]));
	});

	it("preserves property guidance from closed oneOf branches", () => {
		expect(sanitizeSchemaForCursor({ oneOf: oneOf(true) })).toEqual(object({ ...token, ...coordinates }));
	});

	it.each(["anyOf", "oneOf"])("widens properties omitted by a %s branch", combiner => {
		const schema = { [combiner]: [object({ x: string }, ["x"]), object({ y: number }, ["y"])] };
		const accepted = { x: 1, y: 2 };
		const projected = sanitizeSchemaForCursor(schema);
		expect(isJsonSchemaValueValid(schema, accepted)).toBe(true);
		expect(projected).toEqual(object({ x: {}, y: {} }));
		expect(isJsonSchemaValueValid(projected, accepted)).toBe(true);
	});

	it("merges allOf with the union of required fields", () => {
		const schema = { allOf: [object({ a: string }, ["a"]), object({ b: integer }, ["b"])] };
		expect(sanitizeSchemaForCursor(schema)).toEqual(object({ a: string, b: integer }, ["a", "b"]));
	});

	it("widens unrepresentable scalar and mixed unions to accept-all instead of narrowing", () => {
		expect(sanitizeSchemaForCursor({ anyOf: [{ type: "string" }, { type: "number" }] })).toEqual({});
		// The shape of the built-in task.outputSchema union (`object | boolean | string | null`).
		expect(
			sanitizeSchemaForCursor({
				anyOf: [{ type: "object" }, { type: "boolean" }, { type: "string" }, { type: "null" }],
			}),
		).toEqual({});
	});

	it("drops a negation whose constraint is a stripped combiner rather than emitting the all-rejecting not: {}", () => {
		const schema = {
			type: "object",
			properties: { choice: { enum: ["a", "b"], not: { anyOf: [{ const: null }] } } },
		};
		expect(sanitizeSchemaForCursor(schema)).toEqual({
			type: "object",
			properties: { choice: { enum: ["a", "b"] } },
		});
	});

	it("drops a negation whose local reference resolves to a stripped combiner", () => {
		const schema = {
			$defs: { bad: { anyOf: [{ const: "bad" }] } },
			not: { $ref: "#/$defs/bad" },
		};
		const projected = sanitizeSchemaForCursor(schema);

		expect(isJsonSchemaValueValid(schema, "ok")).toBe(true);
		expect(projected).toEqual({});
		expect(isJsonSchemaValueValid(projected, "ok")).toBe(true);
	});

	it("preserves a negation whose constraint is representable", () => {
		const schema = { type: "object", properties: { choice: { not: { type: "null" } } } };
		expect(sanitizeSchemaForCursor(schema)).toEqual(schema);
	});

	it("treats a property literally named like a combiner as data, not a keyword", () => {
		const schema = { type: "object", properties: { anyOf: { type: "string" }, oneOf: { type: "number" } } };
		expect(sanitizeSchemaForCursor(schema)).toEqual(schema);
	});

	it("removes every composition keyword recursively without mutating the input", () => {
		const schema = object({
			nested: {
				type: "array",
				items: {
					allOf: [object({ a: string }), object({ b: { oneOf: [number, integer] } })],
				},
			},
		});
		const original = structuredClone(schema);
		const projected = sanitizeSchemaForCursor(schema);
		expect(hasCompositionKeyword(projected)).toBe(false);
		expect(schema).toEqual(original);
	});
});
