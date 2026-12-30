import { describe, expect, it } from "bun:test";
import { formatLocalRefPointer, parseLocalRefPointer, type } from "@oh-my-pi/omptype";
import type { Tool } from "@oh-my-pi/pi-ai/types";
import {
	adaptSchemaForStrict,
	arkToWireSchema,
	dereferenceJsonSchema,
	enforceStrictSchema,
	findStrictToolSchemaViolation,
	isJsonSchemaValueValid,
	isValidJsonSchema,
	sanitizeSchemaForOpenAIResponses,
	sanitizeSchemaForStrictMode,
	toolWireSchema,
	tryEnforceStrictSchema,
} from "@oh-my-pi/pi-ai/utils/schema";
import { validateToolArguments } from "@oh-my-pi/pi-ai/utils/validation";

type Schema = Record<string, unknown>;
type Props = Record<string, Schema>;

const props = (schema: Schema) => schema.properties as Props;
const variants = (schema: Schema) => schema.anyOf as Schema[];
const byType = (schema: Schema, type: string) => variants(schema).find(variant => variant.type === type);
const closed = { additionalProperties: false };
const wireOf = (parameters: unknown) => toolWireSchema({ name: "t", description: "d", parameters } as Tool);

function circular(): Schema {
	const schema: Schema = { type: "object", properties: {} };
	props(schema).self = schema;
	return schema;
}

describe("URI-fragment definition references", () => {
	it.each(["$defs", "definitions"])(
		"resolves percent-encoded and pointer-escaped %s names across consumers",
		defsKey => {
			const schema = {
				type: "object",
				[defsKey]: {
					"a%2Fb /~1 空\n": { type: "string" },
					"a/b /~1 空\n": { type: "boolean" },
					"": { type: "integer" },
				},
				properties: {
					encoded: { $ref: `#/${defsKey}/a%252Fb%20~1~01%20%E7%A9%BA%0A`, description: "encoded" },
					raw: { $ref: `#/${defsKey}/a~1b%20~1~01%20%E7%A9%BA%0A`, description: "raw" },
					empty: { $ref: `#/${defsKey}/`, description: "empty" },
				},
				required: ["encoded", "raw", "empty"],
			};
			const properties = {
				encoded: { type: "string", description: "encoded" },
				raw: { type: "boolean", description: "raw" },
				empty: { type: "integer", description: "empty" },
			};
			expect(dereferenceJsonSchema(schema)).toEqual({ type: "object", properties, required: schema.required });
			expect(tryEnforceStrictSchema(schema)).toMatchObject({ strict: true, schema: { properties, ...closed } });
			const valid = { encoded: "valid", raw: false, empty: 2 };
			expect(isJsonSchemaValueValid(schema, valid)).toBe(true);
			for (const invalid of [{ encoded: false }, { raw: "invalid" }, { empty: 2.5 }]) {
				expect(isJsonSchemaValueValid(schema, { ...valid, ...invalid })).toBe(false);
			}
		},
	);

	it("rewrites fully encoded draft-07 definition fragments during the upgrade", () => {
		const strict = tryEnforceStrictSchema({
			$schema: "http://json-schema.org/draft-07/schema#",
			type: "object",
			definitions: { value: { type: "string" } },
			properties: { value: { $ref: "#%2Fdefinitions%2Fvalue" } },
			required: ["value"],
		});
		// The map rename comes with the encoded ref rewritten to the renamed target; a bare $ref stays.
		expect(strict).toMatchObject({
			strict: true,
			schema: { $defs: { value: { type: "string" } }, properties: { value: { $ref: "#/$defs/value" } } },
		});
	});

	it("normalizes enum whitespace through percent-encoded refs in tool arguments", () => {
		const tool: Tool = {
			name: "demo",
			description: "",
			parameters: {
				type: "object",
				$defs: { "a b": { type: "string", enum: ["x y"] } },
				properties: { v: { $ref: "#/$defs/a%20b" } },
				required: ["v"],
			},
		};
		const result = validateToolArguments(tool, {
			type: "toolCall",
			id: "call",
			name: "demo",
			arguments: { v: "x y\n" },
		});
		expect((result as { v: string }).v).toBe("x y");
	});

	it("round-trips the root fragment through the shared pointer helpers", () => {
		expect(formatLocalRefPointer([])).toBe("#");
		expect(parseLocalRefPointer("#")).toEqual([]);
	});

	it.each(["#/$defs/%E0%A4%A", "https://example.com/schema#/$defs/value"])(
		"preserves the malformed or external ref %s for sanitizers but rejects values",
		ref => {
			const schema = {
				type: "object",
				$defs: { "%": { type: "string" }, "%E0%A4%A": { type: "string" }, value: { type: "string" } },
				properties: { value: { $ref: ref, description: "unresolved" } },
				required: ["value"],
			};
			expect(dereferenceJsonSchema(schema)).toEqual({
				type: "object",
				properties: schema.properties,
				required: schema.required,
			});
			expect(sanitizeSchemaForStrictMode(schema).properties).toEqual(schema.properties);
			expect(isJsonSchemaValueValid(schema, { value: "valid" })).toBe(false);
		},
	);
});

describe("sanitizeSchemaForStrictMode", () => {
	it("infers object type, strips non-structural keywords, and converts const to enum", () => {
		const sanitized = sanitizeSchemaForStrictMode({
			properties: { token: { const: "abc", minLength: 3, format: "email" } },
			required: ["token"],
			format: "uuid",
			pattern: "[a-z]+",
		});
		expect(sanitized).toEqual({
			type: "object",
			properties: { token: { enum: ["abc"], type: "string" } },
			required: ["token"],
		});
	});

	it("strips unsupported object-key constraints like propertyNames", () => {
		const sanitized = sanitizeSchemaForStrictMode({
			type: "object",
			properties: {
				metadata: {
					type: "object",
					properties: { value: { type: "string" } },
					required: ["value"],
					propertyNames: { type: "string" },
					minProperties: 1,
				},
			},
			required: ["metadata"],
			propertyNames: { type: "string" },
		});
		expect(sanitized.propertyNames).toBeUndefined();
		expect(props(sanitized).metadata.propertyNames).toBeUndefined();
		expect(props(sanitized).metadata.minProperties).toBeUndefined();
	});

	it("normalizes type arrays into anyOf variants and cleans non-object branches", () => {
		const sanitized = sanitizeSchemaForStrictMode({
			type: ["object", "null"],
			properties: { data: { type: "string" } },
			required: ["data"],
			minLength: 1,
		});
		expect(byType(sanitized, "null")).toEqual({ type: "null" });
		expect(byType(sanitized, "object")).toMatchObject({
			required: ["data"],
			properties: { data: { type: "string" } },
		});
	});

	it.each([
		[
			"distributes enum values to matching nullable branches",
			{ type: ["string", "null"], enum: ["javascript", "python", null], description: "guide" },
			{
				anyOf: [
					{ enum: ["javascript", "python"], type: "string" },
					{ enum: [null], type: "null" },
				],
				description: "guide",
			},
		],
		[
			"drops type-array branches that cannot satisfy enum constraints",
			{ type: ["string", "null"], enum: ["javascript", "python"] },
			{ enum: ["javascript", "python"], type: "string" },
		],
		// Description (with the inlined default) lives on the wrapper, like enforceStrictSchema's optional wrap.
		[
			"hoists a shared description to the nullable type-array wrapper",
			{ type: ["number", "null"], description: "timeout", default: 60 },
			{ anyOf: [{ type: "number" }, { type: "null" }], description: "timeout (default: 60)" },
		],
	])("%s", (_label, input, expected) => {
		expect(sanitizeSchemaForStrictMode(input)).toEqual(expected);
	});

	it("keeps OpenAI Responses strict schemas valid for nullable MCP enum parameters", () => {
		const wired = toolWireSchema({
			name: "mcp__sentry_search_docs",
			description: "",
			parameters: {
				type: "object",
				properties: {
					guide: {
						anyOf: [{ type: "string", enum: ["javascript", "python"], description: "guide" }, { type: "null" }],
						default: null,
						description: "guide",
					},
				},
				required: ["guide"],
				additionalProperties: false,
			},
		});
		const strict = adaptSchemaForStrict(sanitizeSchemaForOpenAIResponses(wired), true);
		expect(strict.strict).toBe(true);
		expect(props(strict.schema).guide).toEqual({
			anyOf: [
				{ enum: ["javascript", "python"], type: "string" },
				{ enum: [null], type: "null" },
			],
			description: "guide (default: null)",
		});
	});

	it("keeps existing anyOf constraints inside each normalized type variant", () => {
		const sanitized = sanitizeSchemaForStrictMode({
			type: ["object", "null"],
			anyOf: [{ type: "object", properties: { kind: { const: "ok" } }, required: ["kind"] }],
		});
		expect(variants(sanitized)).toHaveLength(2);
		for (const type of ["object", "null"]) expect(byType(sanitized, type)?.anyOf).toHaveLength(1);
	});

	it.each([
		[0, "n", "n (default: 0)"],
		[true, "flag", "flag (default: true)"],
		["cwd", "path", "path (default: cwd)"],
		// Falsy and null defaults are inlined, not treated as absent.
		[false, "flag", "flag (default: false)"],
		["", "name", "name (default: )"],
		[null, "value", "value (default: null)"],
		// No double-inlining.
		[60, "Timeout in seconds (default: 60)", "Timeout in seconds (default: 60)"],
		// No description: the default is stripped, never synthesized into one.
		[60, undefined, undefined],
	])("inlines default %p into description %p", (value, description, expected) => {
		const sanitized = sanitizeSchemaForStrictMode({ type: "string", description, default: value });
		expect(sanitized.default).toBeUndefined();
		expect(sanitized.description).toBe(expected);
	});

	it("inlines defaults on nested object properties via recursion", () => {
		const sanitized = sanitizeSchemaForStrictMode({
			type: "object",
			properties: {
				outer: {
					type: "object",
					properties: { retries: { type: "number", description: "retry count", default: 3 } },
					required: ["retries"],
				},
			},
			required: ["outer"],
		});
		expect(props(props(sanitized).outer).retries).toEqual({
			type: "number",
			description: "retry count (default: 3)",
		});
	});

	const star = {
		type: "object",
		properties: { name: { type: "string", description: "The name of the star." } },
		required: ["name"],
	};

	// openai-python test_pydantic.py::test_nested_inline_ref_expansion: a $ref with siblings is
	// unraveled (def inlined, siblings win); a bare $ref (_pydantic.py:96-110) and an
	// unresolvable one stay as written.
	it.each([
		[
			"unravels a $ref with sibling keys, siblings winning",
			{ $ref: "#/$defs/Star", description: "The largest star in the galaxy." },
			{ ...star, description: "The largest star in the galaxy." },
		],
		["preserves a bare $ref", { $ref: "#/$defs/Foo" }, { $ref: "#/$defs/Foo" }],
		[
			"leaves an unresolvable $ref with siblings intact",
			{ $ref: "#/$defs/Missing", description: "x" },
			{ $ref: "#/$defs/Missing", description: "x" },
		],
		// _pydantic.py:79-88: a single-entry allOf is inlined; multiple entries recurse.
		[
			"inlines a single-element allOf",
			{ allOf: [{ type: "string", description: "from allOf" }] },
			{ type: "string", description: "from allOf" },
		],
	])("%s", (_label, property, expected) => {
		const sanitized = sanitizeSchemaForStrictMode({
			type: "object",
			$defs: { Star: star, Foo: { type: "string" } },
			properties: { value: property },
			required: ["value"],
		});
		expect(props(sanitized).value).toEqual(expected);
	});

	it("lets a single inlined allOf entry win over siblings and keeps multi-entry allOf", () => {
		expect(
			sanitizeSchemaForStrictMode({ type: "string", description: "outer", allOf: [{ description: "inner" }] }),
		).toEqual({
			type: "string",
			description: "inner",
		});
		const combo = sanitizeSchemaForStrictMode({
			allOf: [
				{ type: "object", properties: { a: { type: "string" } }, required: ["a"] },
				{ type: "object", properties: { b: { type: "number" } }, required: ["b"] },
			],
		});
		expect(combo.allOf).toHaveLength(2);
	});

	it("end-to-end: nested objects all get additionalProperties:false + full required (SDK parity)", () => {
		const { schema: strict, strict: isStrict } = tryEnforceStrictSchema({
			type: "object",
			$defs: { Star: star },
			properties: {
				name: { type: "string", description: "The name of the universe." },
				galaxy: {
					type: "object",
					properties: {
						name: { type: "string", description: "The name of the galaxy." },
						largest_star: { $ref: "#/$defs/Star", description: "The largest star." },
					},
					required: ["name", "largest_star"],
				},
			},
			required: ["name", "galaxy"],
		});
		expect(isStrict).toBe(true);
		expect(strict).toMatchObject({
			...closed,
			required: ["name", "galaxy"],
			$defs: { Star: { ...closed, required: ["name"] } },
		});
		const galaxy = props(strict).galaxy;
		expect(galaxy).toMatchObject({ ...closed, required: ["name", "largest_star"] });
		expect(props(galaxy).largest_star).toEqual({
			type: "object",
			properties: star.properties,
			required: ["name"],
			...closed,
			description: "The largest star.",
		});
	});
});

describe("enforceStrictSchema", () => {
	it("converts optional properties to nullable schemas and requires all object keys", () => {
		const strict = enforceStrictSchema(
			arkToWireSchema(type({ requiredText: type("string"), optionalCount: type("number").optional() })),
		);
		expect(strict.required).toEqual(["requiredText", "optionalCount"]);
		expect(props(strict).requiredText.type).toBe("string");
		expect(variants(props(strict).optionalCount).map(v => v.type)).toEqual(["number", "null"]);
	});

	it("flattens optional union schemas instead of nesting anyOf wrappers", () => {
		const strict = enforceStrictSchema(
			arkToWireSchema(type({ paths: type.union([type("string"), type("string").array()]).optional() })),
		);
		const branches = variants(props(strict).paths);
		expect(branches.map(branch => branch.type)).toEqual(["string", "array", "null"]);
		expect(branches.some(branch => Array.isArray(branch.anyOf))).toBe(false);
	});

	it("wraps constrained optional anyOf schemas so null is not blocked by sibling constraints", () => {
		const strict = enforceStrictSchema({
			type: "object",
			properties: { choice: { type: "string", anyOf: [{ enum: ["a"] }, { enum: ["b"] }] } },
		});
		const branches = variants(props(strict).choice);
		expect(branches).toHaveLength(2);
		expect(branches[0]).toMatchObject({ type: "string", anyOf: [{ enum: ["a"] }, { enum: ["b"] }] });
		expect(branches[1]).toEqual({ type: "null" });
	});

	it("splices natively nested pure unions into the parent anyOf", () => {
		const stringOrNumber = { anyOf: [{ type: "string" }, { type: "number" }] };
		const strict = enforceStrictSchema({
			type: "object",
			properties: {
				value: { anyOf: [{ ...stringOrNumber, description: "inner union" }, { type: "boolean" }] },
				optionalValue: { anyOf: [stringOrNumber, { type: "boolean" }] },
				// `anyOf` is conjunctive with siblings — spreading would drop `type: "string"`.
				constrained: { anyOf: [{ type: "string", anyOf: [{ enum: ["a"] }, { enum: ["b"] }] }, { type: "number" }] },
			},
			required: ["value", "constrained"],
		});
		const { value, optionalValue, constrained } = props(strict);
		expect(variants(value).map(branch => branch.type)).toEqual(["string", "number", "boolean"]);
		expect(value.description).toBe("inner union");
		// Optional property: splice first, then the nullable append stays flat.
		expect(variants(optionalValue)).toEqual([
			{ type: "string" },
			{ type: "number" },
			{ type: "boolean" },
			{ type: "null" },
		]);
		expect(variants(constrained)).toHaveLength(2);
		expect(variants(constrained)[0]).toMatchObject({ type: "string", anyOf: [{ enum: ["a"] }, { enum: ["b"] }] });
	});

	it("never emits undefined as a schema type", () => {
		const serialized = JSON.stringify(
			enforceStrictSchema(
				arkToWireSchema(
					type({ questions: type.array(type({ id: type("string"), recommended: type("number").optional() })) }),
				),
			),
		);
		expect(serialized).not.toContain('"undefined"');
		expect(serialized).toContain('"null"');
	});

	it("repairs malformed object nodes that declare required keys without properties, at root and under anyOf", () => {
		expect(enforceStrictSchema({ type: "object", required: ["data"] })).toEqual({
			type: "object",
			properties: {},
			required: [],
			...closed,
		});
		const strict = enforceStrictSchema({
			type: "object",
			properties: {
				result: {
					anyOf: [
						{ type: "object", required: ["data"] },
						{ type: "object", properties: { error: { type: "string" } }, required: ["error"] },
					],
				},
			},
			required: ["result"],
		});
		const [malformed, valid] = variants(props(strict).result);
		expect(malformed).toMatchObject({ properties: {}, required: [], ...closed });
		expect(valid).toMatchObject({ required: ["error"], ...closed });
	});

	it("reuses enforced object schemas across shared branches", () => {
		const shared = {
			type: "object",
			properties: { content: { type: "string" }, notes: { type: "string" } },
			required: ["content"],
		};
		const strict = enforceStrictSchema({
			type: "object",
			properties: {
				primary: { type: "array", items: shared },
				secondary: { anyOf: [{ type: "array", items: shared }, { type: "null" }] },
			},
			required: ["primary", "secondary"],
		});
		const primaryItems = props(strict).primary.items as Schema;
		const secondaryItems = variants(props(strict).secondary)[0].items as Schema;
		for (const items of [primaryItems, secondaryItems])
			expect(items).toMatchObject({ ...closed, required: ["content", "notes"] });
		expect(secondaryItems.properties).toEqual(primaryItems.properties);
	});

	it("infers a primitive type from enum/const when called directly, throwing on unrepresentable roots", () => {
		expect(enforceStrictSchema({ enum: ["draft", "published"] })).toEqual({
			type: "string",
			enum: ["draft", "published"],
		});
		expect(enforceStrictSchema({ const: 7 })).toEqual({ type: "number", const: 7 });
		expect(() => enforceStrictSchema({ enum: [1, "two"] })).toThrow();
		expect(() => enforceStrictSchema({ const: { a: 1 } })).toThrow();
	});
});

describe("tryEnforceStrictSchema", () => {
	it("treats type arrays containing object as object schemas", () => {
		const result = tryEnforceStrictSchema({
			type: ["object", "null"],
			properties: { value: { type: "string" } },
			required: ["value"],
		});
		expect(result.strict).toBe(true);
		expect(variants(result.schema)).toHaveLength(2);
		expect(byType(result.schema, "null")).toBeDefined();
		expect(byType(result.schema, "object")).toMatchObject({
			...closed,
			required: ["value"],
			properties: { value: { type: "string" } },
		});
	});

	it("stays strict after stripping format and propertyNames keywords", () => {
		const result = tryEnforceStrictSchema({
			type: "object",
			properties: {
				url: { type: "string", format: "uri" },
				tags: {
					type: "object",
					properties: { key: { type: "string" } },
					required: ["key"],
					propertyNames: { type: "string" },
				},
			},
			required: ["url", "tags"],
			format: "uuid",
			propertyNames: { type: "string" },
		});
		expect(result.strict).toBe(true);
		expect(result.schema.format).toBeUndefined();
		expect(result.schema.propertyNames).toBeUndefined();
		expect(props(result.schema).url).toEqual({ type: "string" });
		expect(props(result.schema).tags.propertyNames).toBeUndefined();
	});

	it("keeps strict mode enabled for valid schemas", () => {
		const result = tryEnforceStrictSchema({
			type: "object",
			properties: { value: { type: "string" } },
			required: ["value"],
		});
		expect(result).toMatchObject({ strict: true, schema: { ...closed, required: ["value"] } });
	});

	it.each([
		["a circular schema (enforcement throws)", circular()],
		[
			"an empty array items schema",
			{ type: "object", properties: { slides: { items: {}, type: "array" } }, required: ["slides"] },
		],
		// No single `type` keyword represents these roots.
		["a mixed-primitive enum root", { enum: [1, "two", null] }],
		["an object const root", { const: { a: 1 } }],
		["an array const root", { const: [1, 2, 3] }],
	])("downgrades to non-strict for %s, returning the input", (_label, schema) => {
		const result = tryEnforceStrictSchema(schema);
		expect(result.strict).toBe(false);
		expect(result.schema).toEqual(schema);
	});

	it("keeps shared object schemas strict-compatible after adaptation", () => {
		const task = type({
			content: type("string"),
			status: type("string").optional(),
			notes: type("string").optional(),
		});
		const result = tryEnforceStrictSchema(
			arkToWireSchema(
				type({
					ops: type.array(
						type.union([
							type({ op: type.unit("replace"), tasks: type.array(task) }),
							type({ op: type.unit("update"), tasks: type.array(task).optional() }),
						]),
					),
				}),
			),
		);
		const [replace, update] = variants(props(result.schema).ops.items as Schema);
		const replaceTasks = props(replace).tasks.items as Schema;
		const updateTasks = variants(props(update).tasks)[0].items as Schema;
		expect(result.strict).toBe(true);
		for (const tasks of [replaceTasks, updateTasks]) {
			expect(tasks).toMatchObject({ ...closed, required: ["content", "status", "notes"] });
		}
	});
});

describe("json-schema value validator", () => {
	const node = {
		type: "object",
		properties: { name: { type: "string" }, child: { $ref: "#/definitions/Node" } },
		required: ["name"],
		additionalProperties: false,
	};
	const refChain: Schema = {};
	for (let i = 0; i < 66; i += 1) refChain[`A${i}`] = { $ref: `#/definitions/A${i + 1}` };
	refChain.A66 = { type: "number" };

	it.each([
		[
			"propertyNames",
			{ type: "object", propertyNames: { type: "string", pattern: "^[a-z]+$" } },
			[{ abc: 1 }],
			[{ "BAD-KEY": 1 }],
		],
		[
			"patternProperties",
			{ type: "object", patternProperties: { "^id_": { type: "number" } } },
			[{ id_a: 1 }],
			[{ id_a: "not-a-number" }],
		],
		[
			"Unicode pattern round-tripped through JSON",
			JSON.parse(
				JSON.stringify({
					type: "string",
					minLength: 3,
					maxLength: 12,
					pattern: String.raw`^[\p{L}\p{N}][\p{L}\p{M}\p{N} -]*$`,
				}),
			),
			["Samsung", "MB-MK256T", "Cafe\u0301", "東京１"],
			["{L}", "ab", "abcdefghijklm"],
		],
		[
			"negated Unicode control class",
			{ type: "string", pattern: String.raw`^[^\p{Cc}]+$` },
			["Copy {this}"],
			["bell\u0007"],
		],
		// `\w-.` is a syntax error with the `u` flag.
		["legacy-only pattern", { type: "string", pattern: String.raw`^[\w-.]+$` }, ["a-b.c"], ["a b"]],
		[
			"Unicode patternProperties",
			{
				type: "object",
				patternProperties: { [String.raw`^[\p{L}]+$`]: { type: "number" } },
				additionalProperties: false,
			},
			[{ имя: 1 }],
			[{ имя: "x" }, { "{L}": 1 }],
		],
		[
			"dependentRequired",
			{ type: "object", dependentRequired: { credit_card: ["billing_address"] } },
			[{ credit_card: "x", billing_address: "y" }],
			[{ credit_card: "x" }],
		],
		[
			"if/then",
			{
				type: "object",
				properties: { kind: { type: "string" }, extra: { type: "string" } },
				if: { properties: { kind: { const: "a" } }, required: ["kind"] },
				// oxlint-disable-next-line unicorn/no-thenable -- JSON Schema if/then/else keyword
				then: { required: ["extra"] },
			},
			[{ kind: "b" }, { kind: "a", extra: "ok" }],
			[{ kind: "a" }],
		],
		["contains", { type: "array", contains: { type: "number" } }, [["a", 1]], [["a", "b"]]],
		["prefixItems", { type: "array", prefixItems: [{ type: "string" }, { type: "number" }] }, [["x", 1]], [[1, "x"]]],
		["obsolete tuple items", { type: "array", items: [{ type: "string" }] }, [], [["x"]]],
		// The second occurrence of a recursive $ref used to short-circuit to valid.
		[
			"self-referential $ref",
			{ $ref: "#/definitions/Node", definitions: { Node: node } },
			[{ name: "root", child: { name: "leaf" } }],
			[
				{ name: "root", child: { name: 123 } },
				{ name: "root", child: { child: { name: "x" } } },
			],
		],
		// A chain past the recursion cap fails instead of accepting invalid values.
		["over-deep primitive $ref chains", { $ref: "#/definitions/A0", definitions: refChain }, [], ["not-a-number"]],
	])("enforces %s", (_keyword, schema, valid, invalid) => {
		for (const value of valid) expect(isJsonSchemaValueValid(schema, value)).toBe(true);
		for (const value of invalid) expect(isJsonSchemaValueValid(schema, value)).toBe(false);
	});
});

describe("meta-validator keywords", () => {
	it.each([
		[
			{
				type: "object",
				if: { properties: { kind: { const: "a" } } },
				// oxlint-disable-next-line unicorn/no-thenable -- JSON Schema if/then/else keyword
				then: { required: ["extra"] },
				else: { required: ["other"] },
			},
			true,
		],
		[{ type: "object", if: [] }, false],
		// oxlint-disable-next-line unicorn/no-thenable -- JSON Schema if/then/else keyword
		[{ type: "object", then: "not-a-schema" }, false],
		[{ type: "object", dependentRequired: { a: ["b"] }, dependentSchemas: { c: { type: "object" } } }, true],
		[{ type: "object", dependentRequired: { a: [1] } }, false],
		[{ type: "object", dependentSchemas: { a: 1 } }, false],
		// Obsolete draft-07 tuple/dependency keywords.
		[{ type: "object", dependencies: { a: ["b"] } }, false],
		[{ type: "array", items: [{ type: "string" }] }, false],
		[{ type: "array", additionalItems: false }, false],
		// Parses only with the `u` flag, only without it, and not at all.
		[{ type: "string", pattern: String.raw`^[\u{1F600}-\u{1F64F}]+$` }, true],
		[{ type: "string", pattern: String.raw`^[\w-.]+$` }, true],
		[{ type: "string", pattern: "[" }, false],
	])("isValidJsonSchema(%p) → %p", (schema, expected) => {
		expect(isValidJsonSchema(schema)).toBe(expected);
	});
});

describe("Zod root extras preserved through normalize", () => {
	it("retains a null-valued unknown root key after tool-argument validation so downstream rejection still triggers", () => {
		const tool: Tool = { name: "simple_tool", description: "", parameters: type({ assignment: type("string") }) };
		const result = validateToolArguments(tool, {
			type: "toolCall",
			id: "call-zod-null-root",
			name: "simple_tool",
			arguments: { assignment: "do thing", schema: null },
		}) as Schema;
		expect(result).toEqual({ assignment: "do thing", schema: null });
	});
});

describe("adaptSchemaForStrict — unrepresentable open branches fall back to non-strict", () => {
	const strictObject = (properties: Schema) => ({
		type: "object",
		properties,
		required: Object.keys(properties),
		...closed,
	});
	const bareArgs = () => wireOf(type({ path: type("string"), "args?": type("object") }));

	it("falls back when a property is an open `true` (z.unknown(), #1179)", () => {
		const wire = wireOf(type({ a: type("string"), meta: type("unknown") }));
		expect((wire.properties as Schema).meta).toBe(true);
		expect(adaptSchemaForStrict(wire, true).strict).toBe(false);
	});

	it.each([
		["a combiner branch is a boolean schema", strictObject({ a: { anyOf: [true, { type: "string" }] } })],
		["array items are unconstrained", strictObject({ xs: { type: "array", items: true } })],
		// OpenAI Responses adds `properties: {}` placeholders; they must not make a bare object look declared-empty.
		[
			"a bare object is sanitized for OpenAI Responses",
			sanitizeSchemaForOpenAIResponses(bareArgs(), { repairArrayItems: true }),
		],
	])("falls back when %s", (_label, schema) => {
		expect(adaptSchemaForStrict(schema, true).strict).toBe(false);
	});

	it('falls back instead of closing a bare `type("object")` property to `{}`', () => {
		const adapted = adaptSchemaForStrict(bareArgs(), true);
		expect(adapted.strict).toBe(false);
		expect(props(adapted.schema).args).toEqual({ type: "object" });
	});

	it("keeps declared-closed objects strict", () => {
		const schema = strictObject({
			empty: { type: "object", properties: {} },
			explicitlyClosed: { type: "object", ...closed },
		});
		expect(adaptSchemaForStrict(schema, true).strict).toBe(true);
	});

	it("keeps an object whose shape comes from `allOf` or `$ref` strict", () => {
		const shape = { type: "object", properties: { a: { type: "string" } }, required: ["a"], ...closed };
		const schema = {
			...strictObject({
				merged: { type: "object", allOf: [shape] },
				referenced: { type: "object", $ref: "#/$defs/Shape" },
			}),
			$defs: { Shape: shape },
		};
		const adapted = adaptSchemaForStrict(schema, true);
		expect(adapted.strict).toBe(true);
		expect(props(adapted.schema).merged.properties).toEqual(shape.properties);
		expect(props(adapted.schema).referenced.properties).toEqual(shape.properties);
		expect(
			adaptSchemaForStrict(sanitizeSchemaForOpenAIResponses(schema, { repairArrayItems: true }), true).strict,
		).toBe(true);
	});
});

describe("findStrictToolSchemaViolation and strict-mode enum narrowing", () => {
	it("rejects non-finite numbers in number-typed enum constraints", () => {
		const schema = {
			type: "object",
			properties: {
				ratio: { type: "number", enum: [1, Number.NaN, Number.POSITIVE_INFINITY] },
			},
			required: ["ratio"],
			additionalProperties: false,
		};
		expect(findStrictToolSchemaViolation(schema)).not.toBeNull();
		const finiteSchema = {
			type: "object",
			properties: {
				ratio: { type: "number", enum: [1, 2.5] },
			},
			required: ["ratio"],
			additionalProperties: false,
		};
		expect(findStrictToolSchemaViolation(finiteSchema)).toBeNull();
	});

	it("drops non-finite numbers when narrowing multi-type enums in sanitizeSchemaForStrictMode", () => {
		const schema = {
			type: "object",
			properties: {
				ratio: {
					type: ["number", "string"],
					enum: [1, Number.NaN, Number.POSITIVE_INFINITY, "auto"],
				},
			},
			required: ["ratio"],
			additionalProperties: false,
		};
		const sanitized = sanitizeSchemaForStrictMode(schema);
		const ratio = props(sanitized).ratio as { anyOf?: Array<{ type?: string; enum?: unknown[] }> };
		const numberVariant = ratio.anyOf?.find(v => v.type === "number");
		expect(numberVariant?.enum).toEqual([1]);
	});
});
