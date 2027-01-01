import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { Tool } from "@oh-my-pi/pi-ai/types";
import {
	adaptSchemaForStrict,
	comparableToolSchema,
	normalizeEmptySchemas,
	stripSchemaDescriptions,
	stripToolDescriptions,
	toolWireSchema,
} from "@oh-my-pi/pi-ai/utils/schema";

const object = (properties: Record<string, unknown>, extra = {}) => ({ type: "object", properties, ...extra });
const tool = (parameters: unknown): Tool => ({ name: "schema", description: "tool annotation", parameters }) as Tool;
const wire = (parameters: unknown) => toolWireSchema(tool(parameters));
const string = { type: "string" };

/** True when any `anyOf`/`oneOf`/`allOf` carries a `true` or `{}` branch. */
function hasPermissiveBranch(node: unknown): boolean {
	if (Array.isArray(node)) return node.some(hasPermissiveBranch);
	if (!node || typeof node !== "object") return false;
	const obj = node as Record<string, unknown>;
	for (const key of ["anyOf", "oneOf", "allOf"]) {
		const arr = obj[key];
		if (
			Array.isArray(arr) &&
			arr.some(
				b =>
					b === true || (b !== null && typeof b === "object" && !Array.isArray(b) && Object.keys(b).length === 0),
			)
		) {
			return true;
		}
	}
	return Object.values(obj).some(hasPermissiveBranch);
}

describe("comparableToolSchema", () => {
	const comparable = (parameters: unknown) => comparableToolSchema(tool(parameters));

	it("ignores the order of `required` in nested schemas and leaves the sent schema alone", () => {
		const listing = (required: string[]) => {
			const node = object({ a: string, b: string }, { required });
			return object({ list: { type: "array", items: node } }, { $defs: { node }, anyOf: [node] });
		};
		const sent = tool(listing(["b", "a"]));
		expect(comparableToolSchema(sent)).toBe(comparable(listing(["a", "b"])));
		expect(comparableToolSchema(sent)).not.toBe(comparable(listing(["a"])));
		expect(toolWireSchema(sent)).toHaveProperty("properties.list.items.required", ["b", "a"]);
	});

	it("keeps the order of `required` where it is a name or data", () => {
		const named = (order: string[]) => object({ required: { type: "string", enum: order } });
		expect(comparable(named(["b", "a"]))).not.toBe(comparable(named(["a", "b"])));
		const data = (order: string[]) => object({ a: { type: "object", default: { required: order } } });
		expect(comparable(data(["b", "a"]))).not.toBe(comparable(data(["a", "b"])));
	});
});

describe("tool schema normalization", () => {
	it("rewrites empty schemas only at schema positions", () => {
		const schema = object(
			{ meta: {}, list: { type: "array", items: {} }, data: { default: {} } },
			{
				additionalProperties: {},
				unevaluatedProperties: false,
				anyOf: [{}, string],
			},
		);
		normalizeEmptySchemas(schema);
		expect(schema).toEqual(
			object(
				{ meta: true, list: { type: "array", items: true }, data: { default: {} } },
				{
					additionalProperties: true,
					unevaluatedProperties: false,
					anyOf: [true, string],
				},
			),
		);
	});

	it("keeps the property map of a field named `properties` (#22536)", () => {
		const closed = object({}, { additionalProperties: false });
		const schema = object({ properties: closed, $defs: object({ properties: {} }) });
		normalizeEmptySchemas(schema);
		expect(schema).toEqual(
			object({ properties: object({}, { additionalProperties: false }), $defs: object({ properties: true }) }),
		);
	});

	it("normalizes raw schemas while retaining defaults and integer bounds (#1179)", () => {
		const range = { type: "integer", minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER };
		const required = ["limit", "skip"];
		expect(
			wire(
				object(
					{
						extra: object({}, { additionalProperties: {} }),
						mode: { ...string, default: "fast" },
						limit: range,
						skip: { anyOf: [{ type: "number", minimum: 0 }, { type: "null" }], description: "matches to skip" },
					},
					{ required },
				),
			),
		).toEqual(
			object(
				{
					extra: object({}, { additionalProperties: true }),
					mode: { ...string, default: "fast" },
					limit: range,
					skip: { type: ["number", "null"], minimum: 0, description: "matches to skip" },
				},
				{ required },
			),
		);
	});

	it("preserves exclusive-required unions both at the root and in a property", () => {
		const exclusive = { anyOf: [{ required: ["paths"] }, { required: ["scopes"] }] };
		const variants = object(
			{ paths: { type: "array", items: string }, scopes: { type: "array", items: string } },
			exclusive,
		);
		expect(wire(variants)).toEqual(variants);
		const nested = object({ outputSchema: variants }, { required: ["outputSchema"] });
		expect(wire(nested)).toEqual(nested);
	});

	it("retains a root union that constrains existing properties", () => {
		const anyOf = [{ properties: { kind: { const: "a" } } }, { properties: { kind: { const: "b" } } }];
		const schema = object({ kind: string }, { anyOf });
		expect(wire(schema)).toEqual(schema);
	});
});

describe("ArkType wire schemas", () => {
	it("prunes undefined unions without making required-present keys optional or breaking strict mode", () => {
		const value = type({ id: "string | undefined", assignment: "string" });
		const schema = wire(type({ id: "string | undefined", tasks: value.array(), xs: "(string | undefined)[]" }));
		expect(schema).toMatchObject({
			required: ["id", "tasks", "xs"],
			properties: { id: string, tasks: { items: { properties: { id: string } } }, xs: { items: string } },
		});
		expect(hasPermissiveBranch(schema)).toBe(false);
		const adapted = adaptSchemaForStrict(schema, true);
		expect(adapted.strict).toBe(true);
		expect(hasPermissiveBranch(adapted.schema)).toBe(false);
	});

	it("groups required before optional properties without sorting either group", () => {
		const schema = wire(type({ pattern: "string", "paths?": "string", i: "boolean", "args?": "number" }));
		expect(Object.keys(schema.properties as Record<string, unknown>)).toEqual(["pattern", "i", "paths", "args"]);
	});

	it("emits a single described enum for an ArkType literal union", () => {
		const schema = wire(type({ size: type.enumerated("a", "b", "c").describe("label") }));
		expect(schema).toHaveProperty("properties.size", { type: "string", enum: ["a", "b", "c"], description: "label" });
	});
});

describe("const union normalization", () => {
	const variants = (a: string, b: string) => [
		{ const: "a", description: a },
		{ const: "b", description: b },
	];
	it("lifts a shared description when collapsing a literal union", () => {
		const schema = wire(object({ x: { anyOf: variants("label", "label") } }));
		expect(schema).toHaveProperty("properties.x", { type: "string", enum: ["a", "b"], description: "label" });
	});

	it.each([
		[
			"non-literal variants",
			{
				anyOf: [
					{ ...string, description: "string" },
					{ type: "number", description: "number" },
				],
			},
		],
		["distinct literal descriptions", { anyOf: variants("first", "second") }],
		["a conflicting root description", { anyOf: variants("branch", "branch"), description: "root" }],
	])("retains a union with %s", (_label, x) => {
		expect(wire(object({ x }))).toHaveProperty("properties.x", x);
	});
});

describe("stripping schema and tool annotations", () => {
	it("strips recursively without deleting fields named description or recursing into data", () => {
		const data = { description: "payload" };
		const annotated = { ...string, description: "annotation" };
		const schema = object(
			{
				description: { ...annotated, default: data, examples: [data] },
				choice: { anyOf: [annotated, { type: "number", description: "number annotation" }] },
			},
			{
				description: "root annotation",
				dependentSchemas: { choice: { type: "object", description: "dependent annotation" } },
			},
		);
		const before = JSON.stringify(schema);
		expect(stripSchemaDescriptions(schema)).toEqual(
			object(
				{
					description: { ...string, default: data, examples: [data] },
					choice: { anyOf: [string, { type: "number" }] },
				},
				{ dependentSchemas: { choice: { type: "object" } } },
			),
		);
		expect(JSON.stringify(schema)).toBe(before);
	});

	it("clears tool and parameter annotations without touching the original or cached schema", () => {
		const original = tool(object({ path: { ...string, description: "where to read" } }, { required: ["path"] }));
		const cached = toolWireSchema(original);
		const [stripped] = stripToolDescriptions([original]);
		expect(stripped.description).toBe("");
		expect(toolWireSchema(stripped)).toEqual(object({ path: string }, { required: ["path"] }));
		expect(original.description).toBe("tool annotation");
		expect(cached).toHaveProperty("properties.path.description", "where to read");
		expect(toolWireSchema(original)).toBe(cached);
	});
});
