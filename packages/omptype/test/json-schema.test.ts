import { expect, it } from "bun:test";
import type { EmbeddableSchema, IR } from "../src/ir";
import { IR_BRAND, parseDef } from "../src/ir";
import { irToJsonSchema } from "../src/json-schema";
import { type } from "../src/type";

it("emits nested array items, optional bounds, and the reject policy", () => {
	const ir = parseDef({ items: [{ id: "string", "limit?": "1 <= number.integer <= 10", "+": "reject" }, "[]"] });
	expect(irToJsonSchema(ir)).toEqual({
		type: "object",
		properties: {
			items: {
				type: "array",
				items: {
					type: "object",
					properties: { id: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 10 } },
					required: ["id"],
					additionalProperties: false,
				},
			},
		},
		required: ["items"],
	});
});

it("collapses a described literal union to a typed enum", () => {
	const ir: IR = {
		k: "union",
		members: [
			{ k: "lit", v: "read" },
			{ k: "lit", v: "write" },
		],
		desc: "Access mode",
	};
	const expected = { enum: ["read", "write"], type: "string", description: "Access mode" };
	expect(irToJsonSchema(ir)).toEqual(expected);
});

it("flattens automatic union descriptions but preserves explicitly authored ones", () => {
	const auto = type(type.enumerated("read", "write"));
	const plain = { enum: ["read", "write"], type: "string" };
	expect(auto.or("number").toJsonSchema()).toEqual({ anyOf: [plain, { type: "number" }] });
	expect(type.or(auto, "number").toJsonSchema()).toEqual({ anyOf: [plain, { type: "number" }] });
	expect(auto.exclude("undefined").toJsonSchema()).toEqual(plain);
	for (const schema of [
		auto.describe("Access mode"),
		auto.configure({ description: "Access mode" }),
		type([auto, "@", "Access mode"]),
		type([auto, "@", { description: "Access mode" }]),
	]) {
		expect(schema.or("number").toJsonSchema()).toEqual({
			anyOf: [{ ...plain, description: "Access mode" }, { type: "number" }],
		});
	}
});

it("emits value and factory defaults and excludes them from required", () => {
	let factoryCalls = 0;
	const makeLabel = () => {
		factoryCalls++;
		return "generated";
	};
	const ir = parseDef({ count: "number = 5", label: ["string", "=", makeLabel], enabled: "boolean" });
	const expected = {
		type: "object",
		properties: {
			count: { type: "number", default: 5 },
			label: { type: "string", default: "generated" },
			enabled: { type: "boolean" },
		},
		required: ["enabled"],
	};
	expect(irToJsonSchema(ir)).toEqual(expected);
	expect(factoryCalls).toBe(1);
	expect(irToJsonSchema(parseDef({ count: "number = 5" }))).toEqual({
		type: "object",
		properties: { count: { type: "number", default: 5 } },
	});
});

it("emits a URL index as uri-formatted additionalProperties", () => {
	expect(irToJsonSchema(parseDef({ "[string]": "string.url" }))).toEqual({
		type: "object",
		properties: {},
		additionalProperties: { type: "string", format: "uri" },
	});
});

it("prunes undefined union members and unwraps the remaining schema", () => {
	expect(irToJsonSchema(parseDef("string | undefined"))).toEqual({ type: "string" });
	expect(irToJsonSchema({ k: "union", members: [{ k: "undefined" }, { k: "number" }, { k: "boolean" }] })).toEqual({
		anyOf: [{ type: "number" }, { type: "boolean" }],
	});
});

it("collapses the literal members of a mixed union into one enum branch", () => {
	expect(irToJsonSchema(parseDef("'a' | 'b' | number"))).toEqual({
		anyOf: [{ enum: ["a", "b"], type: "string" }, { type: "number" }],
	});
	expect(irToJsonSchema(parseDef("number | 'a'"))).toEqual({ anyOf: [{ type: "number" }, { const: "a" }] });
});

it("keeps a const branch for each described literal of a mixed union", () => {
	const ir: IR = {
		k: "union",
		members: [
			{ k: "lit", v: "a", desc: "first option" },
			{ k: "lit", v: "b", desc: "second option" },
			{ k: "number" },
		],
	};
	expect(irToJsonSchema(ir)).toEqual({
		anyOf: [
			{ const: "a", description: "first option" },
			{ const: "b", description: "second option" },
			{ type: "number" },
		],
	});
});

it("collapses only the undescribed literals of a mixed union", () => {
	const ir: IR = {
		k: "union",
		members: [
			{ k: "lit", v: "a" },
			{ k: "lit", v: "b", desc: "second option" },
			{ k: "lit", v: "c" },
			{ k: "lit", v: "d", desc: "derived", descAuto: true },
			{ k: "number" },
		],
	};
	expect(irToJsonSchema(ir)).toEqual({
		anyOf: [
			{ enum: ["a", "c", "d"], type: "string" },
			{ const: "b", description: "second option" },
			{ type: "number" },
		],
	});
});

it("keeps a const branch for each described literal of an all-literal union", () => {
	const allDescribed: IR = {
		k: "union",
		members: [
			{ k: "lit", v: "a", desc: "first option" },
			{ k: "lit", v: "b", desc: "second option" },
		],
	};
	expect(irToJsonSchema(allDescribed)).toEqual({
		anyOf: [
			{ const: "a", description: "first option" },
			{ const: "b", description: "second option" },
		],
	});
	const oneUndescribed: IR = {
		k: "union",
		members: [
			{ k: "lit", v: "a", desc: "first option" },
			{ k: "lit", v: "b" },
		],
	};
	expect(irToJsonSchema(oneUndescribed)).toEqual({
		anyOf: [{ const: "a", description: "first option" }, { const: "b" }],
	});
	const partlyDescribed: IR = {
		k: "union",
		members: [
			{ k: "lit", v: "a", desc: "first option" },
			{ k: "lit", v: "b" },
			{ k: "lit", v: 1 },
			{ k: "lit", v: "c", desc: "derived", descAuto: true },
		],
	};
	expect(irToJsonSchema(partlyDescribed)).toEqual({
		anyOf: [{ const: "a", description: "first option" }, { enum: ["b", 1, "c"] }],
	});
	expect(irToJsonSchema(parseDef("'a' | 'b' | 'c'"))).toEqual({ enum: ["a", "b", "c"], type: "string" });
});

it("falls back through sub nodes and merges the embedded description", () => {
	const schema: EmbeddableSchema = {
		[IR_BRAND]: true,
		ir: { k: "array", el: { k: "number", int: true }, min: 1 },
		hasSteps: true,
		hasDefault: false,
		description: "Non-empty identifiers",
		run: value => value,
	};
	expect(irToJsonSchema({ k: "sub", schema })).toEqual({
		type: "array",
		items: { type: "integer" },
		minItems: 1,
		description: "Non-empty identifiers",
	});
});

it("preserves draft-07 property names that match schema keywords while converting nested tuple schemas", () => {
	const schema = type({ prefixItems: "string", items: "number", tuple: ["string", "number"] });
	expect(schema.toJsonSchema({ target: "draft-07" })).toEqual({
		$schema: "http://json-schema.org/draft-07/schema#",
		type: "object",
		properties: {
			prefixItems: { type: "string" },
			items: { type: "number" },
			tuple: { type: "array", items: [{ type: "string" }, { type: "number" }], additionalItems: false, minItems: 2 },
		},
		required: ["prefixItems", "items", "tuple"],
	});
});

it("leaves schema-like keys in JSON defaults untouched during draft-07 export", () => {
	const schema = type({ value: ["unknown", "=", () => ({ prefixItems: ["keep"], items: false })] });
	expect(schema.toJsonSchema({ target: "draft-07" }).properties).toEqual({
		value: { default: { prefixItems: ["keep"], items: false } },
	});
});

it("honors draft targets, root overrides, and unsupported-node fallbacks", () => {
	// A fixed tuple is closed by `additionalItems: false`; ArkType emits no `maxItems`.
	expect(irToJsonSchema(parseDef(["string", "number"]), { target: "draft-07" })).toEqual({
		type: "array",
		items: [{ type: "string" }, { type: "number" }],
		minItems: 2,
		additionalItems: false,
		$schema: "http://json-schema.org/draft-07/schema#",
	});
	expect(
		irToJsonSchema({ k: "string", desc: "inner" }, { dialect: "https://example.test/schema", description: "root" }),
	).toEqual({
		type: "string",
		description: "root",
		$schema: "https://example.test/schema",
	});
	expect(
		irToJsonSchema(parseDef("symbol"), {
			fallback: ({ base }) => ({ ...base, type: "string", description: "symbol token" }),
		}),
	).toEqual({ type: "string", description: "symbol token" });
});
