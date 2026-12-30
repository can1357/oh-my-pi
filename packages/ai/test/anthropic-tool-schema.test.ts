import { describe, expect, it } from "bun:test";
import { buildAnswerSchema, type Questions } from "@oh-my-pi/pi-ai";
import { normalizeAnthropicToolSchema, streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import type { MessageCreateParams } from "@oh-my-pi/pi-ai/providers/anthropic-wire";
import type { Context, Tool } from "@oh-my-pi/pi-ai/types";
import { captureFetch, inspectPayload, modelFixture, userContext } from "./helpers/uai9";

// One refused name fails the whole request, so Claude gets the other tools; hosts with other rules get them all.
it.each([
	["claude-sonnet-4-5", ["nested", "longest"]],
	["glm-5.3", ["odata", "variant", "nested", "longest", "too_long"]],
])("sends %s only the tools whose top-level parameter names it accepts", async (id, sent) => {
	const text = { type: "string" };
	const tool = (name: string, parameters: Record<string, unknown>): Tool => ({
		name,
		description: name,
		parameters: { type: "object", ...parameters },
	});
	const tools = [
		tool("odata", { properties: { $filter: text } }),
		tool("variant", { anyOf: [{ type: "object", properties: { $top: text } }] }),
		tool("nested", { properties: { where: { type: "object", properties: { $and: text } } } }),
		tool("longest", { properties: { ["x".repeat(64)]: text } }),
		tool("too_long", { properties: { ["x".repeat(65)]: text } }),
	];
	const model = modelFixture({ id, api: "anthropic-messages", provider: "proxy", baseUrl: "https://proxy.test" });
	const { payload } = await inspectPayload<MessageCreateParams>(observer =>
		streamAnthropic(model, { ...userContext("hi"), tools }, { ...observer, apiKey: "key" }),
	);
	expect(payload.tools?.map(sentTool => "name" in sentTool && sentTool.name)).toEqual(sent);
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

describe("normalizeAnthropicToolSchema — judgment question ids as property names", () => {
	it("keeps a `__proto__` question id as an own required property beside a normal one", () => {
		const questions = JSON.parse(
			'{"__proto__":{"type":"noul","instructions":"Ok?"},"normal":{"type":"noul","instructions":"Fine?"}}',
		) as Questions;
		const out = normalizeAnthropicToolSchema(buildAnswerSchema(questions)) as {
			properties: Record<string, unknown>;
			required: string[];
		};
		expect(Object.keys(out.properties)).toEqual(["__proto__", "normal"]);
		expect(out.required).toEqual(["__proto__", "normal"]);
	});

	it("normalizes a normal question batch on the wire instead of passing it through", async () => {
		const questions = JSON.parse(
			'{"alpha":{"type":"noul","instructions":"Ok?"},"beta":{"type":"noul","instructions":"Fine?"}}',
		) as Questions;
		// A batch that needs normalization: `minLength` is not an Anthropic-supported
		// string keyword, and the root does not yet pin `additionalProperties`.
		// Identity normalization would send both through unchanged.
		const parameters = buildAnswerSchema(questions) as unknown as Record<string, unknown>;
		const properties = parameters.properties as Record<string, Record<string, unknown>>;
		properties.alpha = { ...properties.alpha, minLength: 2 };
		delete parameters.additionalProperties;
		const context: Context = {
			...userContext("Hi"),
			tools: [{ name: "submit_judgment_answers", description: "answer", parameters }],
		};
		const model = modelFixture({
			id: "claude-sonnet-5",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
		});
		const { fetch, requests } = captureFetch(
			() =>
				new Response('{"type":"error","error":{"type":"invalid_request_error","message":"stop"}}', {
					status: 400,
					headers: { "content-type": "application/json" },
				}),
		);
		await streamAnthropic(model, context, { apiKey: "sk-ant-api-test", isOAuth: false, fetch }).result();
		const body = requests[0]?.body as {
			tools: Array<{
				name: string;
				strict?: boolean;
				input_schema: Record<string, unknown>;
			}>;
		};
		const tool = body.tools.find(entry => entry.name === "submit_judgment_answers");
		if (!tool) throw new Error("No submit_judgment_answers tool sent on the wire");
		expect(tool.strict).toBe(true);
		expect(tool.input_schema).toEqual({
			type: "object",
			properties: {
				alpha: { type: "string", enum: ["yes", "no"], description: "{minLength: 2}" },
				beta: { type: "string", enum: ["yes", "no"] },
			},
			required: ["alpha", "beta"],
			additionalProperties: false,
		});
	});
});

describe("strict tool schema — prototype-safe question ids", () => {
	it("keeps a `__proto__` question id as an own property and lists it in required", async () => {
		const parameters = JSON.parse(
			'{"type":"object","properties":{"__proto__":{"type":"string"}},"required":["__proto__"]}',
		) as Record<string, unknown>;
		const context: Context = {
			...userContext("Hi"),
			tools: [{ name: "submit_judgment_answers", description: "answer", parameters }],
		};
		const model = modelFixture({
			id: "claude-sonnet-5",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
		});
		const { payload } = await inspectPayload<{
			tools: Array<{
				name: string;
				strict?: boolean;
				input_schema: { properties: Record<string, unknown>; required: string[] };
			}>;
		}>(observer => streamAnthropic(model, context, { ...observer, apiKey: "sk-ant-api-test", isOAuth: false }));
		const tool = payload.tools.find(entry => entry.name === "submit_judgment_answers");
		if (!tool) throw new Error("No submit_judgment_answers tool sent");
		expect(tool.strict).toBe(true);
		expect(Object.hasOwn(tool.input_schema.properties, "__proto__")).toBe(true);
		expect(Object.getPrototypeOf(tool.input_schema.properties)).toBe(Object.prototype);
		expect(tool.input_schema.required).toEqual(["__proto__"]);
	});

	it.each([
		[
			"drops the tool when a question id holds `$`, which Claude refuses as a parameter name",
			'{"type":"object","properties":{"allOf":{"type":"string"},"$ref":{"type":"string"}},"required":["allOf","$ref"]}',
			"dropped",
		],
		[
			"drops strict mode when a property schema uses `allOf`",
			'{"type":"object","properties":{"allOf":{"allOf":[{"type":"string"}]}},"required":["allOf"]}',
			undefined,
		],
		[
			"drops strict mode when a `$defs` entry uses `$ref`",
			'{"type":"object","properties":{"a":{"type":"string"}},"required":["a"],"$defs":{"b":{"$ref":"#/$defs/c"},"c":{"type":"string"}}}',
			undefined,
		],
	])("%s", async (_name, schema, strict) => {
		const context: Context = {
			...userContext("Hi"),
			tools: [{ name: "submit_judgment_answers", description: "answer", parameters: JSON.parse(schema) }],
		};
		const model = modelFixture({
			id: "claude-sonnet-5",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
		});
		const { payload } = await inspectPayload<{ tools: Array<{ name: string; strict?: boolean }> }>(observer =>
			streamAnthropic(model, context, { ...observer, apiKey: "sk-ant-api-test", isOAuth: false }),
		);
		const tool = payload.tools.find(entry => entry.name === "submit_judgment_answers");
		if (strict === "dropped") {
			expect(tool).toBeUndefined();
			return;
		}
		if (!tool) throw new Error("No submit_judgment_answers tool sent");
		expect(tool.strict).toBe(strict);
	});

	it("keeps a `__proto__` question id in the body sent on the wire when a sibling string is repaired", async () => {
		const parameters = JSON.parse(
			'{"type":"object","properties":{"__proto__":{"type":"string"},"normal":{"type":"string","description":"lone \\ud800 surrogate"}},"required":["__proto__","normal"]}',
		) as Record<string, unknown>;
		const context: Context = {
			...userContext("Hi"),
			tools: [{ name: "submit_judgment_answers", description: "answer", parameters }],
		};
		const model = modelFixture({
			id: "claude-sonnet-5",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
		});
		const { fetch, requests } = captureFetch(
			() =>
				new Response('{"type":"error","error":{"type":"invalid_request_error","message":"stop"}}', {
					status: 400,
					headers: { "content-type": "application/json" },
				}),
		);
		await streamAnthropic(model, context, { apiKey: "sk-ant-api-test", isOAuth: false, fetch }).result();
		const body = requests[0]?.body as {
			tools: Array<{ name: string; input_schema: { properties: Record<string, unknown>; required: string[] } }>;
		};
		const tool = body.tools.find(entry => entry.name === "submit_judgment_answers");
		if (!tool) throw new Error("No submit_judgment_answers tool sent on the wire");
		expect(Object.hasOwn(tool.input_schema.properties, "__proto__")).toBe(true);
		expect(tool.input_schema.required).toEqual(["__proto__", "normal"]);
	});
});
