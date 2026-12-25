import { describe, expect, it } from "bun:test";
import {
	type AnthropicOptions,
	normalizeAnthropicToolSchema,
	streamAnthropic,
} from "@oh-my-pi/pi-ai/providers/anthropic";
import type { MessageCreateParams } from "@oh-my-pi/pi-ai/providers/anthropic-wire";
import type { Context, Tool } from "@oh-my-pi/pi-ai/types";
import { inspectPayload, modelFixture, userContext } from "./helpers/uai9";

function schemaTool(name: string, properties: Record<string, unknown>): Tool {
	return { name, description: name, parameters: { type: "object", properties } };
}

function captureTools(context: Context, toolChoice?: AnthropicOptions["toolChoice"]) {
	const model = modelFixture({
		id: "claude-sonnet-4-5",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		compat: { supportsMidConversationToolChanges: true },
	});
	return inspectPayload<MessageCreateParams>(observer =>
		streamAnthropic(model, context, { ...observer, apiKey: "sk-ant-api-test", isOAuth: false, toolChoice }),
	);
}

describe("Anthropic wire property names", () => {
	it("omits only tools whose top-level property names Anthropic refuses", async () => {
		const validKey = `name-._${"x".repeat(57)}`;
		const valid = schemaTool("mcp__odata_status", { [validKey]: { type: "string" } });
		const nested = schemaTool("mcp__odata_query", {
			filter: { type: "string" },
			where: { type: "object", properties: { $and: { type: "array", items: { type: "string" } } } },
		});
		const invalid = [
			schemaTool("mcp__odata_search", { $filter: { type: "string" }, top: { type: "integer" } }),
			schemaTool("too_long", { [`${validKey}x`]: { type: "string" } }),
			schemaTool("empty_key", { "": { type: "string" } }),
			// Root union variants fold into the top level, so their names are checked too.
			{
				name: "root_union",
				description: "root_union",
				parameters: { type: "object", anyOf: [{ type: "object", properties: { $top: { type: "integer" } } }] },
			},
		];
		const { payload } = await captureTools({ ...userContext("hello"), tools: [...invalid, valid, nested] });
		expect(payload.tools).toEqual([
			expect.objectContaining({ name: valid.name }),
			expect.objectContaining({
				name: nested.name,
				input_schema: expect.objectContaining({
					properties: {
						filter: { type: "string" },
						where: expect.objectContaining({
							properties: { $and: { type: "array", items: { type: "string" } } },
						}),
					},
				}),
			}),
		]);
	});

	it("keeps a quarantined tool out of deferred controls and clears a named choice for that tool", async () => {
		const read = schemaTool("read", { path: { type: "string" } });
		const search = schemaTool("mcp__odata_search", { $filter: { type: "string" } });
		const { payload, message } = await captureTools(
			{ ...userContext("hello"), tools: [read], inactiveTools: [search] },
			{ type: "tool", name: search.name },
		);
		expect(payload.tools?.map(tool => tool.name)).toEqual([read.name]);
		expect(payload.tool_choice).toEqual({ type: "auto" });
		expect(message.requestControls?.tools?.declared).toEqual([read.name]);
	});

	it("does not require a tool call when no tool can be declared", async () => {
		const search = schemaTool("mcp__odata_search", { $filter: { type: "string" } });
		const { payload } = await captureTools({ ...userContext("hello"), tools: [search] }, "any");
		expect(payload.tools).toEqual([]);
		expect(payload.tool_choice).toBeUndefined();
	});
});

describe("normalizeAnthropicToolSchema — SDK whitelist", () => {
	it("demotes unsupported property constraints while preserving supported keywords", () => {
		const properties = {
			temperature: {
				type: "number",
				minimum: 0,
				maximum: 1,
				exclusiveMinimum: 0,
				exclusiveMaximum: 1,
				multipleOf: 0.1,
			},
			value: { type: ["number", "null"], minimum: 0, maximum: 10 },
			name: { type: "string", pattern: "^[a-z]+$", minLength: 1, maxLength: 32 },
			email: { type: "string", format: "email" },
			weird: { type: "string", format: "color-hex" },
			ratio: { type: "number", description: "A ratio", minimum: 0, maximum: 1 },
		};
		expect(normalizeAnthropicToolSchema({ type: "object", properties })).toEqual({
			type: "object",
			additionalProperties: false,
			properties: {
				temperature: {
					type: "number",
					description: "{minimum: 0, maximum: 1, exclusiveMinimum: 0, exclusiveMaximum: 1, multipleOf: 0.1}",
				},
				value: { type: ["number", "null"], description: "{minimum: 0, maximum: 10}" },
				name: { type: "string", description: '{pattern: "^[a-z]+$", minLength: 1, maxLength: 32}' },
				email: { type: "string", format: "email" },
				weird: { type: "string", description: '{format: "color-hex"}' },
				ratio: { type: "number", description: "A ratio\n\n{minimum: 0, maximum: 1}" },
			},
		});
	});

	it("keeps supported minItems and recursively demotes constraints in array elements", () => {
		const type = "array";
		const items = { type: "number", minimum: 0 };
		const prefixItems = [{ type: "string", minLength: 1 }];
		const expected = {
			type,
			items: { type: "number", description: "{minimum: 0}" },
			prefixItems: [{ type: "string", description: "{minLength: 1}" }],
		};
		expect(normalizeAnthropicToolSchema({ type, items, prefixItems, minItems: 1 })).toEqual({
			...expected,
			minItems: 1,
		});
		expect(
			normalizeAnthropicToolSchema({ type, items, prefixItems, minItems: 5, maxItems: 10, uniqueItems: true }),
		).toEqual({
			...expected,
			description: "{maxItems: 10, uniqueItems: true, minItems: 5}",
		});
	});

	it("preserves open maps and recursively normalizes typed maps", () => {
		const type = "object";
		expect(normalizeAnthropicToolSchema({ type, additionalProperties: true })).toHaveProperty(
			"additionalProperties",
			true,
		);
		expect(
			normalizeAnthropicToolSchema({ type, additionalProperties: { type: "number", minimum: 0 } }),
		).toHaveProperty("additionalProperties", { type: "number", description: "{minimum: 0}" });
	});

	it("demotes object constraints and retains refs, definitions and defaults", () => {
		const schema = {
			type: "object",
			title: "Sample",
			$defs: { Color: { type: "string", enum: ["r", "g", "b"] } },
			properties: {
				ref: { $ref: "#/$defs/Color" },
				union: { anyOf: [{ type: "string" }, { type: "number" }] },
				choice: { const: "x" },
				hint: { type: "string", default: "anon" },
			},
		};
		const out = normalizeAnthropicToolSchema({
			...schema,
			patternProperties: { "^x-": { type: "string" } },
			propertyNames: { pattern: "^[a-z]+$" },
			minItems: 1,
		});
		expect(out).toEqual({
			...schema,
			additionalProperties: false,
			description: expect.stringMatching(/(?=.*patternProperties)(?=.*propertyNames)(?=.*minItems)/),
		});
	});
});

describe("normalizeAnthropicToolSchema — parity with anthropic-sdk-python transform_schema", () => {
	it("recurses into nested anyOf variants and spills per-variant constraints", () => {
		const out = normalizeAnthropicToolSchema({
			type: "object",
			properties: {
				value: { anyOf: [{ type: "string" }, { type: "integer", minimum: 1 }] },
			},
		});
		expect(out).toEqual({
			type: "object",
			properties: {
				value: { anyOf: [{ type: "string" }, { type: "integer", description: "{minimum: 1}" }] },
			},
			additionalProperties: false,
		});
	});

	it("spills top-level anyOf variants into description for the Messages API root-combinator boundary", () => {
		const out = normalizeAnthropicToolSchema({
			type: "object",
			properties: { id: { type: "string" } },
			anyOf: [{ required: ["id"] }, { required: ["name"] }],
		});
		expect(out).toEqual({
			type: "object",
			properties: { id: { type: "string" } },
			additionalProperties: false,
			description: '{anyOf: [{"required":["id"]},{"required":["name"]}]}',
		});
	});

	// Divergence: SDK preserves allOf at the schema root, but the live Anthropic Messages
	// validator rejects root combinators in tool input_schema. Fold the branches into the
	// root and spill the original so the model still sees the constraints.
	it("folds top-level allOf branches into the root instead of sending an unsupported root keyword", () => {
		const out = normalizeAnthropicToolSchema({
			type: "object",
			properties: { id: { type: "string" } },
			allOf: [
				{ type: "object", properties: { name: { type: "string" } }, required: ["name"] },
				{ type: "object", properties: { age: { type: "integer", minimum: 0 } }, required: ["age"] },
			],
		});
		expect(out).toEqual({
			type: "object",
			properties: {
				id: { type: "string" },
				name: { type: "string" },
				age: { type: "integer", description: "{minimum: 0}" },
			},
			required: ["name", "age"],
			additionalProperties: false,
			description:
				'{allOf: [{"type":"object","properties":{"name":{"type":"string"}},"required":["name"]},{"type":"object","properties":{"age":{"type":"integer","minimum":0}},"required":["age"]}]}',
		});
	});

	// Regression (#16630): a pure root union used to become `{properties: {}, additionalProperties: false}`,
	// which admits only `{}`.
	it("folds a pure top-level anyOf of objects into a root that admits every variant", () => {
		const out = normalizeAnthropicToolSchema({
			anyOf: [
				{
					type: "object",
					properties: { kind: { const: "finish" }, summary: { type: "string" } },
					required: ["kind", "summary"],
				},
				{
					type: "object",
					properties: { kind: { const: "verdict" }, ok: { type: "boolean" } },
					required: ["kind", "ok"],
				},
			],
		}) as Record<string, unknown>;
		expect(out.properties).toEqual({
			kind: { anyOf: [{ const: "finish" }, { const: "verdict" }] },
			summary: { type: "string" },
			ok: { type: "boolean" },
		});
		expect(out.required).toEqual(["kind"]);
		expect(out.additionalProperties).toBe(false);
		expect(out).not.toHaveProperty("anyOf");
	});

	it("opens the root when top-level union variants cannot be folded", () => {
		const out = normalizeAnthropicToolSchema({
			type: "object",
			properties: {},
			$defs: { Finish: { type: "object", properties: { summary: { type: "string" } } } },
			oneOf: [{ $ref: "#/$defs/Finish" }, { type: "object", properties: { ok: { type: "boolean" } } }],
		}) as Record<string, unknown>;
		expect(out.properties).toEqual({});
		expect(out.additionalProperties).toBe(true);
		expect(out).not.toHaveProperty("oneOf");
	});

	it("spills oneOf variants at root and nested positions for the same Messages API compatibility boundary", () => {
		const root = normalizeAnthropicToolSchema({
			oneOf: [{ type: "string" }, { type: "integer", minimum: 1 }],
		});
		expect(root).toEqual({
			description: '{oneOf: [{"type":"string"},{"type":"integer","minimum":1}]}',
		});

		const nested = normalizeAnthropicToolSchema({
			type: "object",
			properties: {
				value: { oneOf: [{ type: "string" }, { type: "integer", minimum: 1 }] },
			},
		});
		expect(nested).toEqual({
			type: "object",
			properties: {
				value: { description: '{oneOf: [{"type":"string"},{"type":"integer","minimum":1}]}' },
			},
			additionalProperties: false,
		});
	});

	// Divergence: SDK spills `default` into the property description; we preserve it.
	it("preserves object description / required / additionalProperties=false and spills per-property constraints", () => {
		const original = {
			type: "object",
			properties: {
				name: { type: "string", default: "John" },
				age: { type: "integer", minimum: 0 },
			},
			required: ["name"],
			description: "Person object",
		};
		const snapshot = JSON.stringify(original);
		const out = normalizeAnthropicToolSchema(original);
		expect(JSON.stringify(original)).toBe(snapshot);
		expect(out).toEqual({
			type: "object",
			description: "Person object",
			properties: {
				name: { type: "string", default: "John" }, // SDK would emit description: "{default: John}"
				age: { type: "integer", description: "{minimum: 0}" },
			},
			additionalProperties: false,
			required: ["name"],
		});
	});

	it("spills integer min/max/exclusive keywords in source order under description", () => {
		const out = normalizeAnthropicToolSchema({
			type: "integer",
			minimum: 1,
			maximum: 10,
			exclusiveMinimum: 0,
			exclusiveMaximum: 20,
			description: "A number",
		});
		expect(out).toEqual({
			type: "integer",
			description: "A number\n\n{minimum: 1, maximum: 10, exclusiveMinimum: 0, exclusiveMaximum: 20}",
		});
	});

	// Cycle safety: not in the SDK suite (Python deepcopies and Pydantic resolves refs),
	// but our normalizer pre-stamps to break cycles. Worth pinning as a regression test.
	it("resolves self-referential schemas without infinite recursion", () => {
		const node: Record<string, unknown> = { type: "object", properties: {} };
		(node.properties as Record<string, unknown>).self = node;
		const out = normalizeAnthropicToolSchema(node) as Record<string, unknown>;
		expect(out.type).toBe("object");
		const props = out.properties as Record<string, unknown>;
		expect(props.self).toBe(out); // memoized → same reference
	});
});
