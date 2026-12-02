import { expect, it } from "bun:test";
import {
	adaptSchemaForStrict,
	normalizeSchemaForGoogle,
	validateSchemaCompatibility,
	validateStrictSchemaEnforcement,
} from "@oh-my-pi/pi-ai/utils/schema";

it.each([
	[
		"allows strict normalization",
		{ requiredText: { type: "string" }, optionalCount: { type: "number" } },
		["requiredText"],
		true,
	],
	["falls back for an untyped array item", { broken: { type: "array", items: {} } }, ["broken"], false],
] as const)("%s and validates the enforcement decision", (_label, properties, required, strict) => {
	const schema = { type: "object", properties, required: [...required] };
	const enforced = adaptSchemaForStrict(schema, true);
	expect(enforced.strict).toBe(strict);
	const result = strict
		? validateSchemaCompatibility(enforced.schema, "openai-strict")
		: validateStrictSchemaEnforcement(schema, enforced);
	expect(result).toMatchObject({ compatible: true, violations: [] });
});

it("accepts a Google schema after removing incompatibilities", () => {
	const normalized = normalizeSchemaForGoogle({
		type: "object",
		additionalProperties: false,
		required: ["status"],
		properties: {
			pattern: { type: "string", description: "property name that matches schema keyword" },
			status: { type: ["string", "null"], const: "active" },
		},
	});
	expect(validateSchemaCompatibility(normalized, "google")).toMatchObject({ compatible: true, violations: [] });
});

it.each([
	[
		"openai-strict",
		{ type: "object", properties: { name: { type: "string" } }, required: [] },
		["strict-object-required"],
	],
	["google", { type: ["string", "null"], additionalProperties: false }, ["google-type-array", "google-forbidden-key"]],
] as const)("reports unsupported %s schema features", (target, schema, rules) => {
	const result = validateSchemaCompatibility(schema, target);
	expect(result.compatible).toBe(false);
	expect(result.violations.map(failure => failure.rule)).toEqual(expect.arrayContaining([...rules]));
});
