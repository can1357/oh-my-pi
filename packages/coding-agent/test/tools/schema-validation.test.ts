import { describe, expect, it } from "bun:test";
import { normalizeSchemaForGoogle } from "@oh-my-pi/pi-ai";
import { createTools, HIDDEN_TOOLS } from "@oh-my-pi/pi-coding-agent/tools";
import { toolSession } from "../helpers/Ucodingagen5";

const PROHIBITED_KEYS = new Set([
	"$schema",
	"$ref",
	"$defs",
	"$dynamicRef",
	"$dynamicAnchor",
	"prefixItems",
	"unevaluatedProperties",
	"unevaluatedItems",
	"const",
	"examples",
]);

function forbiddenPaths(schema: unknown, path: string): string[] {
	if (!schema || typeof schema !== "object") return [];
	return Object.entries(schema).flatMap(([key, value]) => {
		const child = `${path}.${key}`;
		return PROHIBITED_KEYS.has(key) ? [child] : forbiddenPaths(value, child);
	});
}

describe("normalizeSchemaForGoogle", () => {
	it.each([
		[undefined, ["active"]],
		[["inactive"], ["inactive", "active"]],
		[
			["active", "inactive"],
			["active", "inactive"],
		],
	])("moves const into enum without duplicate values (existing: %p)", (prior, values) => {
		const schema = { type: "string", const: "active", ...(prior && { enum: prior }) };
		expect(normalizeSchemaForGoogle(schema)).toEqual({ type: "string", enum: values });
	});

	it("collapses an all-const anyOf into an enum", () => {
		const anyOf = ["file", "dir"].map(value => ({ type: "string", const: value }));
		expect(normalizeSchemaForGoogle({ anyOf })).toEqual({ type: "string", enum: ["file", "dir"] });
	});

	it("descends into properties and array items", () => {
		const input = { type: "string", const: "only" };
		const output = { type: "string", enum: ["only"] };
		const nested = (items: object) => ({ type: "object", properties: { values: { type: "array", items } } });
		expect(normalizeSchemaForGoogle(nested(input))).toEqual(nested(output));
	});

	it("moves unsupported constraints into the description", () => {
		const schema = { type: "string", const: "value", description: "A description", minLength: 1 };
		expect(normalizeSchemaForGoogle(schema)).toEqual({
			type: "string",
			enum: ["value"],
			description: "A description\n\n{minLength: 1}",
		});
	});

	it("coerces a boolean schema to Google's object form", () => {
		expect(normalizeSchemaForGoogle(true)).toEqual({});
	});

	it("treats a keyword as a field name only inside the properties map", () => {
		const field = { type: "string", pattern: "^[a-z]+$", format: "email", minLength: 1 };
		const schema = {
			type: "object",
			properties: { pattern: field, format: { type: "string" } },
			required: ["pattern"],
		};
		const sanitized = normalizeSchemaForGoogle(schema) as typeof schema;
		expect(sanitized.required).toEqual(["pattern"]);
		expect(sanitized.properties.format).toEqual({ type: "string" });
		expect(sanitized.properties.pattern).toMatchObject({ type: "string" });
		for (const keyword of ["pattern", "format", "minLength"]) {
			expect(sanitized.properties.pattern).not.toHaveProperty(keyword);
		}
	});
});

it("all builtin and hidden tool schemas avoid prohibited Google keywords after sanitization", async () => {
	const session = toolSession("/tmp/test", { hasUI: true });
	const builtin = await createTools(session);
	const hidden = await Promise.all(
		Object.entries(HIDDEN_TOOLS).map(async ([name, factory]) => ({
			name,
			parameters: (await factory(session))?.parameters,
		})),
	);
	expect(
		[...builtin, ...hidden].flatMap(tool => forbiddenPaths(normalizeSchemaForGoogle(tool.parameters), tool.name)),
	).toEqual([]);
});
