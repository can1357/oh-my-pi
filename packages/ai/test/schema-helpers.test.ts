import { describe, expect, it } from "bun:test";
import {
	adaptSchemaForStrict,
	areJsonValuesEqual,
	copySchemaWithout,
	isJsonObject,
	mergeCompatibleEnumSchemas,
	mergePropertySchemas,
} from "@oh-my-pi/pi-ai/utils/schema";

it.each([
	[{}, true],
	[[], false],
	[null, false],
	[undefined, false],
	[0, false],
	["", false],
	[false, false],
])("recognizes JSON object %j: %s", (value, expected) => {
	expect(isJsonObject(value)).toBe(expected);
});

it.each([
	["same primitive", 1, 1, true],
	["different primitives", "a", "b", false],
	["null versus undefined", null, undefined, false],
	["equal nested objects", { a: { b: 1 } }, { a: { b: 1 } }, true],
	["unequal nested objects", { a: { b: 1 } }, { a: { b: 2 } }, false],
	["equal arrays", [1, 2], [1, 2], true],
	["unequal array lengths", [1, 2], [1, 2, 3], false],
	["unequal array order", [1, 2], [2, 1], false],
	["array versus object", [], {}, false],
	["object versus array", {}, [], false],
	["number versus string", 1, "1", false],
	["empty objects", {}, {}, true],
	["empty arrays", [], [], true],
	["NaN", Number.NaN, Number.NaN, true],
	["signed zero", 0, -0, false],
] as const)("compares %s", (_case, lhs, rhs, expected) => {
	expect(areJsonValuesEqual(lhs, rhs)).toBe(expected);
});

const str = { type: "string" };
const num = { type: "number" };
const bool = { type: "boolean" };
const x = { ...str, enum: ["x"] };
const y = { ...str, enum: ["y"] };
const xy = { ...str, enum: ["x", "y"] };

it.each([
	["deduplicated compatible values", xy, y, xy],
	["different types", x, { ...num, enum: [1] }, null],
	["different non-enum keys", { ...x, description: "A" }, { ...y, description: "B" }, null],
	["missing enum", x, str, null],
	["non-objects", null, null, null],
] as const)("merges enum schemas: %s", (_case, a, b, expected) => {
	expect(mergeCompatibleEnumSchemas(a, b)).toEqual(expected);
});

const union = { anyOf: [str, num] };
it.each([
	["identical schemas", str, { ...str }, str],
	["compatible enums", x, y, xy],
	["incompatible schemas", str, num, union],
	["new variant of an existing union", union, bool, { anyOf: [str, num, bool] }],
	["existing variant of a union", union, str, union],
] as const)("merges property schemas: %s", (_case, a, b, expected) => {
	expect(mergePropertySchemas(a, b)).toEqual(expected);
});

it("copies without mutating the input whether or not the key exists", () => {
	const schema = { ...str, anyOf: [num] };
	expect(copySchemaWithout(schema, "anyOf")).toEqual(str);
	expect(schema.anyOf).toEqual([num]);
	const copy = copySchemaWithout(str, "anyOf");
	expect(copy).toEqual(str);
	expect(copy).not.toBe(str);
});

describe("adaptSchemaForStrict", () => {
	it("passes through when strict is false", () => {
		const schema = { type: "object", properties: { x: { type: "string" } } };
		const result = adaptSchemaForStrict(schema, false);
		expect(result.strict).toBe(false);
		expect(result.schema).toBe(schema);
	});

	it("degrades gracefully for schemas with patternProperties maps", () => {
		const schema = {
			type: "object",
			properties: {
				rewrites: {
					type: "object",
					patternProperties: {
						"^(.*)$": { type: "string" },
					},
				},
			},
			required: ["rewrites"],
		};
		const result = adaptSchemaForStrict(schema, true);
		expect(result.strict).toBe(false);
		expect(result.schema).toBe(schema);
	});
});
