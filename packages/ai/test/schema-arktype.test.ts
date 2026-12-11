import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { Tool } from "@oh-my-pi/pi-ai/types";
import { isArkSchema, toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { validateToolArguments } from "@oh-my-pi/pi-ai/utils/validation";

const plain: Tool = {
	name: "ark-plain",
	description: "",
	parameters: type({
		name: type("string").describe("the display name"),
		count: type("number").describe("how many items"),
		nested: type({ inner: type("string").describe("inner value") }).describe("a nested object"),
	}),
};
const closed: Tool = {
	name: "ark-reject",
	description: "",
	parameters: type({
		"+": "reject",
		name: "string",
		count: "number",
		nested: type({ "+": "reject", inner: "string" }),
	}),
};

it.each([
	[type({ a: "string" }), true],
	[type("string"), true],
	[{ type: "object", properties: {} }, false],
	[null, false],
	[undefined, false],
	["string", false],
	[42, false],
] as const)("distinguishes ArkType schemas from JSON Schema and primitive inputs: %#", (input, expected) => {
	expect(isArkSchema(input)).toBe(expected);
});

it("emits closed objects, required fields and descriptions without the $schema dialect annotation", () => {
	const wire = toolWireSchema(plain);
	expect(wire).toMatchObject({
		type: "object",
		additionalProperties: false,
		properties: {
			name: { type: "string", description: "the display name" },
			count: { type: "number", description: "how many items" },
			nested: {
				type: "object",
				description: "a nested object",
				additionalProperties: false,
				properties: {
					inner: { type: "string", description: "inner value" },
				},
			},
		},
	});
	expect([...(wire.required as string[])].sort()).toEqual(["count", "name", "nested"]);
	expect(wire.$schema).toBeUndefined();
	expect(toolWireSchema(closed).$schema).toBeUndefined();
});

function validate(tool: Tool, arguments_: Record<string, unknown>) {
	return validateToolArguments(tool, { type: "toolCall", id: "call", name: tool.name, arguments: arguments_ });
}

it.each([2, "2"])("preserves extras even when a plain-object count needs coercion: %j", count => {
	const args = { name: "n", count, nested: { inner: "v", extraNested: 9 }, extraRoot: 7 };
	expect(validate(plain, args)).toEqual({ ...args, count: 2 });
	expect(validate(closed, args)).toEqual({ name: "n", count: 2, nested: { inner: "v" } });
});

it("reports the tool name when a required field is missing", () => {
	expect(() => validate(plain, { count: 2, nested: { inner: "v" } })).toThrow(
		/Validation failed for tool "ark-plain"/,
	);
});
