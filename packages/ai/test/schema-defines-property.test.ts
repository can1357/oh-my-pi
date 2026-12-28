import { expect, it } from "bun:test";
import { schemaDefinesProperty } from "@oh-my-pi/pi-ai/utils/schema/json-schema-validator";

// The answer is memoized per schema: a cache keyed by the property name alone (or one shared entry)
// would hand one schema's answer to another, or one property's answer to another, on repeated calls.
it("keeps each schema's and each property name's answer to itself across repeated calls, in any order", () => {
	const ownsIntent = { type: "object", properties: { i: { type: "string" } } };
	const ownsPath = { type: "object", properties: { path: { type: "string" } } };
	const both = { type: "object", properties: { i: { type: "string" }, path: { type: "string" } } };
	const calls: Array<[object, string, boolean]> = [
		[ownsIntent, "i", true],
		[ownsPath, "i", false],
		[ownsPath, "i", false],
		[ownsIntent, "i", true],
		[both, "i", true],
		[both, "path", true],
		[both, "missing", false],
		[both, "i", true],
		[both, "missing", false],
	];
	expect(calls.map(([schema, name]) => schemaDefinesProperty(schema, name))).toEqual(calls.map(([, , owns]) => owns));
});

// Ownership must agree with validation, which reads `\p{L}` as "any letter", not the characters `p{L}`.
it("matches patternProperties names in Unicode mode", () => {
	const schema = { type: "object", patternProperties: { "^[\\p{L}]+$": { type: "string" } } };
	expect(schemaDefinesProperty(schema, "имя")).toBe(true);
	expect(schemaDefinesProperty(schema, "{L}")).toBe(false);
});
