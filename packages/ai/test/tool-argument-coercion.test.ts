import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { Tool, ToolCall } from "@oh-my-pi/pi-ai/types";
import {
	type SpilledArg,
	type ValidateToolArgumentsOptions,
	validateToolArguments,
} from "@oh-my-pi/pi-ai/utils/validation";

type Props = Record<string, unknown>;
type Case = [title: string, schema: unknown, args: unknown, expected: unknown];

const str = { type: "string" };
const num = { type: "number" };
const bool = { type: "boolean" };
const nul = { type: "null" };
const nullableStr = { type: ["string", "null"] };
const open = (properties: Props, required = Object.keys(properties)) => ({ type: "object", properties, required });
const closed = (properties: Props, required = Object.keys(properties)) => ({
	...open(properties, required),
	additionalProperties: false,
});

function run(schema: unknown, args: unknown, options?: ValidateToolArgumentsOptions): unknown {
	return validateToolArguments(
		{ name: "t", description: "", parameters: schema as never },
		{ type: "toolCall", id: "call", name: "t", arguments: args as ToolCall["arguments"] },
		options,
	);
}

function errorOf(fn: () => unknown): string {
	try {
		fn();
	} catch (error) {
		return (error as Error).message;
	}
	throw new Error("expected a throw");
}

function passes(cases: Case[]): void {
	it.each(cases)("%s", (_title, schema, args, expected) => {
		expect(run(schema, args)).toEqual(expected);
	});
}

const keywords = ["anyOf", "oneOf"] as const;

const historySchema = (keyword: (typeof keywords)[number]) =>
	open({
		source_row_id: nullableStr,
		expected_source_revision: nullableStr,
		values: {
			[keyword]: [
				closed({ form: { const: "salary" }, amount: str, currency: { enum: ["COP", "USD"] }, effectiveFrom: str }),
				closed({
					form: { const: "work" },
					clientId: str,
					startDate: str,
					endDate: nullableStr,
					staffingDiscountUntil: nullableStr,
					staffingDiscountPercent: nullableStr,
				}),
			],
		},
	});

const workValues = (): Props => ({
	form: "work",
	clientId: "synthetic-client",
	startDate: "2026-09-14",
	endDate: null,
	staffingDiscountUntil: null,
	staffingDiscountPercent: null,
});
const historyArgs = (values: Props = workValues()): Props => ({
	source_row_id: null,
	expected_source_revision: null,
	values,
});

// Branch b is only selectable through its `op` default.
const defaultSelectedUnion = (keyword: (typeof keywords)[number]) => ({
	[keyword]: [closed({ op: { const: "a" } }), closed({ op: { const: "b", default: "b" }, enabled: bool })],
});

describe("union-aware repairs", () => {
	it.each([1, "1"])("does not delete unrecognized keys diagnosed inside a failed union branch (value=%s)", value => {
		const schema = closed({ op: { anyOf: [closed({ kind: str, value: num }), str] } });
		// `extra` fails the closed object variant; deleting it would silently drop payload data on a branch guess.
		expect(() => run(schema, { op: { kind: "set", value, extra: "keep me" } })).toThrow(/op/);
	});

	it.each(keywords)("preserves required nullable data while coercing an unresolved %s candidate", keyword => {
		const schema = open({
			payload: { [keyword]: [closed({ count: num }), closed({ count: num, keep: nul })] },
		});
		const args = { payload: { count: "1", keep: null } };
		expect(run(schema, args)).toEqual({ payload: { count: 1, keep: null } });
		expect(args).toEqual({ payload: { count: "1", keep: null } });
	});

	it("keeps nulls every overlapping union branch accepts", () => {
		const xy = { x: nullableStr, y: nullableStr };
		const schema = open({ payload: { anyOf: [{ ...closed(xy, []), minProperties: 1 }, closed(xy, ["x"])] } });
		const args = { payload: { x: null, y: null } };
		expect(run(schema, args)).toEqual({ payload: { x: null, y: null } });
		expect(args).toEqual({ payload: { x: null, y: null } });
	});

	it.each(keywords)("retains required nested nulls through %s normalization", keyword => {
		expect(run(historySchema(keyword), historyArgs())).toEqual(historyArgs());
	});

	it("keeps nested nulls while a later pass repairs the union discriminator, and keeps the salary branch intact", () => {
		const schema = historySchema("anyOf");
		expect(run(schema, historyArgs({ ...workValues(), form: " work " }))).toEqual(historyArgs());
		const salary = historyArgs({ form: "salary", amount: "100", currency: "USD", effectiveFrom: "2026-09-14" });
		expect(run(schema, salary)).toEqual(salary);
	});

	it("rejects missing, non-nullable, and wrong-branch values", () => {
		const missing = workValues();
		delete missing.endDate;
		const invalidValues = [
			missing,
			{ ...workValues(), clientId: null },
			{ ...workValues(), form: "salary" },
			{ form: "salary", amount: "100", currency: "EUR", effectiveFrom: "2026-09-14" },
		];
		for (const values of invalidValues) {
			expect(() => run(historySchema("anyOf"), historyArgs(values))).toThrow("Validation failed");
		}
	});

	it.each(keywords)("composes null cleanup and discriminator repair within a valid %s branch", keyword => {
		const schema = open({
			values: {
				[keyword]: ["a", "b"].map(op =>
					closed({ op: { const: op }, note: str, label: { type: "string", default: "untitled" } }, [
						"op",
						"label",
					]),
				),
			},
		});
		expect(run(schema, { values: { op: " a ", note: null, label: null } })).toEqual({
			values: { op: "a", label: "untitled" },
		});
		expect(() => run(schema, { values: { op: "unknown", note: null, label: null } })).toThrow("Validation failed");
	});

	it.each(keywords)("composes default discriminators and boolean coercion inside a %s candidate", keyword => {
		const schema = open({ values: defaultSelectedUnion(keyword) });
		// The default selects b, authorizing its existing unknown-key repair.
		const args = { values: { op: null, enabled: "true", extra: "discard only after selection" } };
		expect(run(schema, args)).toEqual({ values: { op: "b", enabled: true } });
		expect(args).toEqual({ values: { op: null, enabled: "true", extra: "discard only after selection" } });
		expect(() => run(schema, { values: { op: null, enabled: "unknown" } })).toThrow("Validation failed");
	});

	it.each(keywords)("reconsiders null cleanup after identifier repair makes a %s branch viable", keyword => {
		const schema = open({
			values: {
				[keyword]: ["a", "b"].map(op =>
					open({ op: { const: op }, path: { type: "string", maxLength: 7 }, note: str }, ["op", "path"]),
				),
			},
		});
		expect(run(schema, { values: { op: "a", path: "file.ts\n", note: null } })).toEqual({
			values: { op: "a", path: "file.ts" },
		});
	});

	it("preserves content whitespace while composing nested null and boolean repairs", () => {
		const schema = open({
			content: { anyOf: [open({ enabled: bool, path: str, note: str }, ["enabled", "path"]), nul] },
		});
		const args = { content: { enabled: "true", path: "literal\n", note: null } };
		expect(run(schema, args)).toEqual({ content: { enabled: true, path: "literal\n" } });
		expect(args).toEqual({ content: { enabled: "true", path: "literal\n", note: null } });
	});

	it.each(["wrapped", null])("allows nested default-selected repairs under a selected ancestor (kind=%s)", kind => {
		const schema = {
			anyOf: [
				open({ kind: { const: "none" } }),
				open({ kind: { const: "wrapped", default: "wrapped" }, nested: defaultSelectedUnion("anyOf") }),
			],
		};
		expect(run(schema, { kind, nested: { op: null, enabled: "true", extra: "discard after selection" } })).toEqual({
			kind: "wrapped",
			nested: { op: "b", enabled: true },
		});
	});

	it.each(keywords)("keeps root refs while composing null, enum, and type repairs in %s", keyword => {
		const schema = {
			...open({
				values: {
					[keyword]: [
						open(
							{
								name: { $ref: "#/$defs/Name" },
								op: { $ref: "#/$defs/Op" },
								enabled: { $ref: "#/$defs/Enabled" },
								note: str,
							},
							["name", "op", "enabled"],
						),
						nul,
					],
				},
			}),
			$defs: { Name: str, Op: { const: "a" }, Enabled: bool },
		};
		expect(run(schema, { values: { name: "Ada", op: " a ", enabled: "true", note: null } })).toEqual({
			values: { name: "Ada", op: "a", enabled: true },
		});
		expect(() => run(schema, { values: { name: null, op: "a", enabled: true } })).toThrow("Validation failed");
	});

	it("upgrades draft-07-shaped JSON Schema without $schema before validation", () => {
		const schema = {
			...open({
				item: { $ref: "#/definitions/Item" },
				name: { type: "string", nullable: true },
				pair: { type: "array", items: [str, { type: "integer" }], additionalItems: false },
			}),
			definitions: { Item: str },
		};
		expect(run(schema, { item: "ok", name: null, pair: ["a", 1] })).toEqual({
			item: "ok",
			name: null,
			pair: ["a", 1],
		});
		expect(() => run(schema, { item: "ok", name: null, pair: ["a", "not-an-integer"] })).toThrow("integer");
		expect(() => run(schema, { item: "ok", name: null, pair: ["a", 1, "extra"] })).toThrow("false schema");
	});
});

const pathsSchema = type({ paths: type("string").array() });
const opsSchema = type({ ops: type.array(type({ op: type.unit("init"), items: type("string").array() })) });
const initOp = { op: "init", items: ["capture"] };
const editsSchema = type({ edits: type.array(type({ target: type("string"), content: type("string") })) });
const edit = { target: "13#cf", content: "..." };
const noteTagsSchema = type({
	note: type.union([type("string"), type.unit(null)]),
	tags: type("string")
		.array()
		.default(() => []),
});
const boolForms: Record<string, boolean> = {
	TRUE: true,
	false: false,
	1: true,
	0: false,
	yes: true,
	NO: false,
	on: true,
	OFF: false,
};
const textSchema = type.union([type("string").array(), type("string")]);

describe("type coercion", () => {
	passes([
		["numeric string → number", type({ timeout: type("number") }), { timeout: "300" }, { timeout: 300 }],
		[
			"double-encoded numeric string → number",
			type({ timeout: type("number") }),
			{ timeout: '"300"' },
			{ timeout: 300 },
		],
		[
			"numeric string → optional number",
			type({ tick_size: type("number").optional() }),
			{ tick_size: "1.0" },
			{ tick_size: 1 },
		],
		[
			"object → JSON string",
			type({ payload: type("string") }),
			{ payload: { a: 1, nested: ["x"] } },
			{ payload: '{"a":1,"nested":["x"]}' },
		],
		[
			"array → JSON string",
			type({ payload: type("string") }),
			{ payload: ["a", 2, true] },
			{ payload: '["a",2,true]' },
		],
		[
			"container → JSON string via a matching string union branch",
			closed({ payload: { anyOf: [str, num] } }),
			{ payload: { a: 1 } },
			{ payload: '{"a":1}' },
		],
		[
			"lossless repair inside a union",
			closed({ payload: { anyOf: [num, bool] } }),
			{ payload: "300" },
			{ payload: 300 },
		],
		[
			"numeric 0/1 → booleans",
			type({ enabled: type("boolean"), disabled: type("boolean") }),
			{ enabled: 1, disabled: 0 },
			{ enabled: true, disabled: false },
		],
		[
			"booleans → numeric 1/0",
			type({ enabled: type("number"), disabled: type("number.integer") }),
			{ enabled: true, disabled: false },
			{ enabled: 1, disabled: 0 },
		],
		[
			"common string boolean forms",
			open(Object.fromEntries(Object.keys(boolForms).map(key => [key, bool]))),
			Object.fromEntries(Object.keys(boolForms).map(key => [key, key])),
			boolForms,
		],
		...["src/**/*.ts", "[a-z]*.ts", "[0-9]*.ts", "{src,test}/**/*.ts"].map((path): Case => [
			`wraps plain/glob string ${path} into a string array`,
			pathsSchema,
			{ paths: path },
			{ paths: [path] },
		]),
		["wraps a singleton number", type({ values: type("number").array() }), { values: 7 }, { values: [7] }],
		["wraps a singleton object", opsSchema, { ops: initOp }, { ops: [initOp] }],
		["parses a JSON object string as a singleton", opsSchema, { ops: JSON.stringify(initOp) }, { ops: [initOp] }],
		[
			"does not wrap for an array expectation from a failed union branch",
			type.union([type.array(type({ id: type("number") })), type({ id: type("number") })]),
			{ id: "1" },
			{ id: 1 },
		],
		[
			"wraps nested arrays inside a tag-selected union branch",
			type.union([
				type({ type: type.unit("indices"), indices: type("number").array() }),
				type({ type: type.unit("all") }),
			]),
			{ type: "indices", indices: 1 },
			{ type: "indices", indices: [1] },
		],
		[
			"wraps nested arrays inside a tag-selected JSON Schema anyOf branch",
			{
				anyOf: [
					closed({ type: { const: "indices" }, indices: { type: "array", items: num } }),
					closed({ type: { const: "all" } }),
				],
			},
			{ type: "indices", indices: 1 },
			{ type: "indices", indices: [1] },
		],
		[
			"preserves unknown root fields so tools can reject disabled arguments",
			type({ command: type("string") }),
			{ command: "echo hi", async: true },
			{ command: "echo hi", async: true },
		],
		[
			"drops extra keys on a rejecting root schema",
			type({ "+": "reject", op: type("string") }),
			{ op: "fix", timeout: "300" },
			{ op: "fix" },
		],
		[
			"drops extra keys on nested rejecting schemas",
			type({ "+": "reject", config: type({ "+": "reject", host: type("string") }) }),
			{ config: { host: "example.com", port: 443 } },
			{ config: { host: "example.com" } },
		],
	]);

	it("rejects numeric booleans other than 0/1 and keeps raw in-band blocks out of the error", () => {
		const rawBlock = '<|start|>assistant<|channel|>commentary to=functions.edit <|message|>{"input":"x"}}<|call|>';
		expect(() => run(type({ enabled: type("boolean") }), { enabled: 2 })).toThrow('Validation failed for tool "t"');
		const message = errorOf(() =>
			validateToolArguments(
				{ name: "t", description: "", parameters: type({ input: type("string") }) },
				{ type: "toolCall", id: "call", name: "t", arguments: {}, rawBlock },
			),
		);
		expect(message).toContain('Validation failed for tool "t"');
		expect(message).not.toContain(rawBlock);
	});

	it("does not wrap malformed JSON array strings into object arrays", () => {
		const message = errorOf(() => run(opsSchema, { ops: '[{"op":"init","items":["capture"]}' }));
		expect(message).toContain("ops must be an array");
		expect(message).not.toContain("ops/0");
		expect(message).not.toContain('"normalized"');
	});

	it.each<[string, unknown, unknown]>([
		[
			// Wrapping `{ a: "true" }` to satisfy the failed array branch would coerce it into `[{ a: true }]`.
			"does not wrap singletons for a failed JSON Schema anyOf array branch",
			closed({ target: { anyOf: [{ type: "array", items: closed({ a: bool }) }, closed({ a: bool })] } }),
			{ target: { a: "true" } },
		],
		[
			"still rejects ambiguous oneOf matches",
			open({ values: { oneOf: [{ type: "object" }, { type: "object" }] } }),
			{ values: { endDate: null } },
		],
		[
			"does not authorize destructive nested repairs through an unselected ancestor union",
			open({
				op: {
					anyOf: [
						open({
							value: num,
							nested: {
								anyOf: [closed({ op: { const: "a" }, enabled: bool, note: str }, ["op", "enabled"]), nul],
							},
						}),
						str,
					],
				},
			}),
			{ op: { value: "1", nested: { op: "a", enabled: "true", note: null, extra: "keep me" } } },
		],
		["does not heal deeply broken JSON strings", editsSchema, { edits: '[{"target": invalid json here}]' }],
		[
			"does not remap when the schema has multiple fields",
			type({ input: type("string"), path: type("string") }),
			{ other: "hello", path: "file.ts" },
		],
		["does not remap when there is no string candidate", type({ input: type("string") }), { other: 123 }],
	])("%s", (_title, schema, args) => {
		expect(() => run(schema, args)).toThrow("Validation failed");
	});
});

describe("JSON string repair", () => {
	passes([
		[
			"JSON array string → number[]",
			type({ items: type("number").array() }),
			{ items: "[1, 2, 3]" },
			{ items: [1, 2, 3] },
		],
		[
			"nested JSON array string",
			type({ payload: type({ items: type("number").array() }) }),
			{ payload: { items: "[4, 5]" } },
			{ payload: { items: [4, 5] } },
		],
		[
			"JSON object string → object",
			type({ payload: type({ a: type("number") }) }),
			{ payload: '{"a": 1}' },
			{ payload: { a: 1 } },
		],
		[
			"JSON object string → record",
			type({ env: type.record(type("string"), type("string")) }),
			{ env: '{"FOO":"bar"}' },
			{ env: { FOO: "bar" } },
		],
		["JSON array string → object array", opsSchema, { ops: JSON.stringify([initOp]) }, { ops: [initOp] }],
		[
			"double-encoded JSON array string → object array",
			opsSchema,
			{ ops: JSON.stringify(JSON.stringify([initOp])) },
			{ ops: [initOp] },
		],
		[
			"nested JSON strings at multiple levels",
			type({ payload: type({ flags: type("boolean").array(), meta: type({ count: type("number") }) }) }),
			{ payload: JSON.stringify({ flags: JSON.stringify([true, false]), meta: JSON.stringify({ count: 3 }) }) },
			{ payload: { flags: [true, false], meta: { count: 3 } } },
		],
		[
			"JSON root string whose field is a JSON object-array string",
			editsSchema,
			JSON.stringify({ edits: JSON.stringify([edit]) }),
			{ edits: [edit] },
		],
		[
			"JSON root string with null and JSON array fields",
			noteTagsSchema,
			JSON.stringify({ note: null, tags: JSON.stringify(["a", "b"]) }),
			{ note: null, tags: ["a", "b"] },
		],
		[
			"JSON array of JSON-serialized objects",
			editsSchema,
			{ edits: JSON.stringify([JSON.stringify(edit)]) },
			{ edits: [edit] },
		],
		[
			"quoted edit arrays before stripping optional null fields",
			type({
				edits: type.array(
					type({
						loc: type("string"),
						set: textSchema.optional(),
						pre: textSchema.optional(),
						post: textSchema.optional(),
						sub: type.tuple([type("string"), type("string")]).optional(),
					}),
				),
			}),
			{ edits: '[{"loc":"276ka-282vu","pre":null,"set":["line"],"post":null,"sub":null}]' },
			{ edits: [{ loc: "276ka-282vu", set: ["line"] }] },
		],
		[
			"heals an extra ] before the closing brace",
			editsSchema,
			{ edits: '[{"target": "fn_foo#ABCD", "content": "code}"}]}]' },
			{ edits: [{ target: "fn_foo#ABCD", content: "code}" }] },
		],
		[
			"heals the wrong closing bracket type",
			editsSchema,
			{ edits: '[{"target": "fn_bar#1234", "content": "return 1}"}}' },
			{ edits: [{ target: "fn_bar#1234", content: "return 1}" }] },
		],
		[
			"heals literal backslash-n between tokens",
			editsSchema,
			{ edits: '[{"target": "fn_foo#ABCD~", "content": "return 1;\\n"}\\n]' },
			{ edits: [{ target: "fn_foo#ABCD~", content: "return 1;\n" }] },
		],
		[
			"heals trailing junk after a balanced container",
			editsSchema,
			{ edits: '[{"target": "fn_foo", "content": "replace"}]\n</invoke>' },
			{ edits: [{ target: "fn_foo", content: "replace" }] },
		],
		[
			"heals trailing wrapper braces from malformed nested JSON",
			editsSchema,
			{ edits: '[{"target":"38#BR","content":"line 1"}]}\n' },
			{ edits: [{ target: "38#BR", content: "line 1" }] },
		],
		[
			"parses JSON strings containing raw newlines inside string values",
			type({ phases: type.array(type({ name: type("string"), details: type("string").optional() })) }),
			{ phases: '[{"name":"Investigation","details":"line one\nline two"}]' },
			{ phases: [{ name: "Investigation", details: "line one\nline two" }] },
		],
	]);
});

describe("null and empty-string handling", () => {
	passes([
		[
			"null on an optional property is treated as omitted",
			type({ requiredText: type("string"), optionalCount: type("number").optional() }),
			{ requiredText: "ok", optionalCount: null },
			{ requiredText: "ok" },
		],
		[
			"string 'null' and null on optional properties are stripped",
			type({ path: type("string"), move: type("string").optional(), optBool: type("boolean").optional() }),
			{ path: "file.ts", move: "null", optBool: "null" },
			{ path: "file.ts" },
		],
		[
			"string 'null' on a required string is kept",
			type({ path: type("string") }),
			{ path: "null" },
			{ path: "null" },
		],
		[
			"empty strings on optional properties are stripped when the schema rejects them",
			closed({ namespace: str, fieldSelector: { type: "string", pattern: "^.+$" }, limit: num }, ["namespace"]),
			{ namespace: "kube-system", fieldSelector: "", limit: "" },
			{ namespace: "kube-system" },
		],
		[
			"schema-valid empty strings on optional properties are kept",
			type({
				requiredText: type("string"),
				optionalText: type("string").optional(),
				optionalEnum: type.enumeration(["", "clear"]).optional(),
			}),
			{ requiredText: "ok", optionalText: "", optionalEnum: "" },
			{ requiredText: "ok", optionalText: "", optionalEnum: "" },
		],
		[
			"null optionals nested in array items are dropped",
			type({
				edits: type.array(
					type({ target: type("string"), pos: type("string").optional(), end: type("string").optional() }),
				),
			}),
			{ edits: [{ target: "a", pos: null, end: "e" }] },
			{ edits: [{ target: "a", end: "e" }] },
		],
		[
			"null dropped while valid empty strings kept in union object branches",
			type({
				ops: type.array(
					type.union([
						type({ op: type.unit("add_task"), content: type("string") }),
						type({
							op: type.unit("update"),
							content: type("string").optional(),
							notes: type("string").optional(),
						}),
					]),
				),
			}),
			{ ops: [{ op: "update", content: null, notes: "" }] },
			{ ops: [{ op: "update", notes: "" }] },
		],
		[
			"schema default substituted for a required null",
			noteTagsSchema,
			{ note: null, tags: null },
			{ note: null, tags: [] },
		],
		[
			"null kept where the property schema accepts it",
			open({ id: str, note: nullableStr, assignee: { anyOf: [str, nul] } }, ["id"]),
			{ id: "1", note: null, assignee: null },
			{ id: "1", note: null, assignee: null },
		],
		[
			"null dropped where the property schema rejects it",
			open({ id: str, note: nullableStr, label: str }, ["id"]),
			{ id: "1", label: null, note: "x" },
			{ id: "1", note: "x" },
		],
	]);

	it("clones the substituted default so per-call mutations stay local", () => {
		const first = run(noteTagsSchema, { note: null, tags: null }) as { tags: string[] };
		first.tags.push("leak");
		expect(run(noteTagsSchema, { note: null, tags: null })).toEqual({ note: null, tags: [] });
	});

	it("keeps unknown root keys a closed schema would drop only when keepUnknownRootKeys is set", () => {
		// Regression (#16317): a lenient tool (yield) lost root fields the model sent beside
		// `data` because the unrecognized-key repair deleted them and validation then passed.
		const schema = closed({ count: num, nested: closed({ inner: str }, []) }, []);
		const args = { count: "3", nested: { inner: "v", stray: 1 }, findings: ["a", "b"] };
		expect(run(schema, args)).toEqual({ count: 3, nested: { inner: "v" } });
		// Root extra survives; nested extras and type repairs still apply.
		expect(run(schema, args, { keepUnknownRootKeys: true })).toEqual({
			count: 3,
			nested: { inner: "v" },
			findings: ["a", "b"],
		});

		// Names that shadow Object.prototype come back as own fields, never as a prototype swap.
		const special = JSON.parse('{"count":1,"constructor":"c","__proto__":{"polluted":true}}');
		const kept = run(schema, special, { keepUnknownRootKeys: true }) as Props;
		expect(Object.getOwnPropertyDescriptor(kept, "constructor")?.value).toBe("c");
		expect(Object.hasOwn(kept, "__proto__")).toBe(true);
		expect(Object.getPrototypeOf(kept)).toBe(Object.prototype);
		expect("polluted" in kept).toBe(false);
	});
});

describe("string|array union (regression: #1788)", () => {
	// `search`/`gh` declare `paths` as union(string, array<string>). Some providers (Z.AI / GLM)
	// double-serialize arrays into JSON strings, which the union would accept as a literal path.
	const pathsUnion = type.union([type("string"), type("string").array().atLeastLength(1)]);
	const searchSchema = type({ pattern: type("string"), paths: pathsUnion });
	const search = (paths: unknown) => ({ pattern: "name", paths });

	passes([
		["parses a JSON single-element array", searchSchema, search('["package.json"]'), search(["package.json"])],
		[
			"parses a JSON multi-element array",
			searchSchema,
			search('["package.json","App.tsx"]'),
			search(["package.json", "App.tsx"]),
		],
		["keeps a plain string path", searchSchema, search("package.json"), search("package.json")],
		["keeps a bracket glob that is not JSON", searchSchema, search("[abc]"), search("[abc]")],
		["keeps JSON-array strings the array branch rejects", searchSchema, search("[1]"), search("[1]")],
		[
			"does not coerce JSON-shaped strings for string-only schemas",
			type({ value: type("string") }),
			{ value: '["not-a-list"]' },
			{ value: '["not-a-list"]' },
		],
		[
			"re-runs union coercion after the root arguments are JSON-parsed",
			searchSchema,
			JSON.stringify(search('["package.json"]')),
			search(["package.json"]),
		],
		[
			"re-runs union coercion after a nested object field is JSON-parsed",
			type({ payload: type({ paths: pathsUnion }) }),
			{ payload: JSON.stringify({ paths: '["package.json"]' }) },
			{ payload: { paths: ["package.json"] } },
		],
	]);
});

describe("double-JSON-encoded object keys", () => {
	const todoSchema = type({ ops: type.array(type({ op: type("string"), task: type("string").optional() })) });
	const labelSchema = type({ label: type("string") });
	const done = { op: "done", task: "Resolve failures" };

	passes([
		[
			"unwraps keys in array items",
			todoSchema,
			{ ops: [{ '"op"': "done", '"task"': "Resolve failures" }] },
			{ ops: [done] },
		],
		["unwraps a key at the root", labelSchema, { '"label"': "hi" }, { label: "hi" }],
		[
			"peels multiple encoding layers off a key",
			labelSchema,
			{ [JSON.stringify(JSON.stringify("label"))]: "hi" },
			{ label: "hi" },
		],
		[
			"does not clobber an existing decoded sibling",
			type({ value: type("string") }),
			{ value: "real", '"value"': "encoded" },
			{ value: "real", '"value"': "encoded" },
		],
		[
			"unwraps keys exposed after a JSON-string field is parsed",
			type({ payload: type({ op: type("string") }) }),
			{ payload: JSON.stringify({ '"op"': "done" }) },
			{ payload: { op: "done" } },
		],
		[
			"unwraps keys when the entire payload is a JSON string",
			todoSchema,
			JSON.stringify({ ops: [{ '"op"': "done", '"task"': "Resolve failures" }] }),
			{ ops: [done] },
		],
		[
			"unwraps keys inside a JSON-array string on a string|array union",
			type({ items: type.union([type("string"), type.array(type({ op: type("string") }))]) }),
			{ items: JSON.stringify([{ '"op"': "done" }]) },
			{ items: [{ op: "done" }] },
		],
	]);
});

describe("single-string-field coercion", () => {
	passes([
		[
			"remaps a lone string to the single required string field",
			type({ input: type("string") }),
			{ _input: "hello payload" },
			{ input: "hello payload" },
		],
		[
			"does not remap when the target is present with the wrong type",
			type({ input: type("string") }),
			{ input: 123, _input: "hello" },
			{ input: "123" },
		],
	]);

	it("rejects an ambiguous two-string payload identically in either key order", () => {
		const schema = type({ path: type("string") });
		const [first, second] = [
			{ alpha: "A.txt", beta: "B.txt" },
			{ beta: "B.txt", alpha: "A.txt" },
		].map(args => errorOf(() => run(schema, args)).split("Received arguments:")[0]);
		// Only the echoed payload may differ, since that is the model's own arguments verbatim.
		expect(second).toBe(first);
		expect(first).toContain('Validation failed for tool "t"');
		expect(first).toContain("path must be a string (was missing)");
	});
});

describe("Missing-argument errors", () => {
	it("lists every parameter with its requirement when a call misses a required argument", () => {
		const message = errorOf(() =>
			run(open({ path: str, old_string: str, replace_all: bool }, ["path", "old_string"]), {
				file_path: "a.ts",
				old_string: "x",
			}),
		);
		expect(message).toContain("Expected parameters: path (required), old_string (required), replace_all (optional)");
	});

	it("leaves unlisted parameters unlabelled when a composed keyword can require them", () => {
		const schema = { ...open({ path: str, content: str }, ["path"]), anyOf: [{ required: ["content"] }] };
		expect(errorOf(() => run(schema, { file: "a.ts" }))).toContain("Expected parameters: path (required), content\n");
	});

	it("adds no parameter list when every argument is present but mistyped", () => {
		expect(errorOf(() => run(open({ count: num }), { count: { n: 1 } }))).not.toContain("Expected parameters");
	});
});

describe("In-band arg spill healing", () => {
	const todoSchema = type({
		op: type.enumeration(["append", "done", "drop", "init", "rm", "start", "view"]),
		task: type("string").optional(),
		phase: type("string").optional(),
	});
	const content = "docs: emit </arg_key>\n<arg_key>path</arg_key>\n<arg_value>src/a.ts</arg_value> pairs";

	passes([
		[
			// Observed in the wild: closing the value with </arg_key> made the parser swallow the next pair into `op`.
			"heals the wrong-closer spill delivered via native tool calling",
			todoSchema,
			{ op: "done</arg_key>\n<arg_key>task</arg_key>\n<arg_value>Unify history column property" },
			{ op: "done", task: "Unify history column property" },
		],
		[
			"heals a missing closer before the next inlined pair",
			todoSchema,
			{ op: "done\n<arg_key>task</arg_key>\n<arg_value>Unify history column property</arg_value>" },
			{ op: "done", task: "Unify history column property" },
		],
		[
			"strips a stray wrong closer with a trailing </tool_call>",
			todoSchema,
			{ op: "view</arg_key>\n</tool_call>" },
			{ op: "view" },
		],
		[
			"coerces recovered pair values against the schema",
			type({ op: type.enumeration(["read"]), count: type("number").optional() }),
			{ op: "read</arg_key>\n<arg_key>count</arg_key>\n<arg_value>3" },
			{ op: "read", count: 3 },
		],
		[
			"never overwrites an existing argument with a spilled pair",
			todoSchema,
			{ op: "done</arg_key>\n<arg_key>task</arg_key>\n<arg_value>spilled", task: "original" },
			{ op: "done", task: "original" },
		],
		[
			// Observed in the wild (task tool): the model dropped `</arg_value><arg_key>` between pairs, so
			// `tasks` and the pair after it ran into `context` and the call failed with "Missing `tasks`".
			"heals pairs whose <arg_key> opener is missing",
			type({
				context: type("string"),
				tasks: type({ task: type("string") }).array(),
				summary: type("string").optional(),
			}),
			{
				context:
					'Make surgical edits to three files.\n\ntasks</arg_key><arg_value>[{"task": "Edit config.go"}]\n\nsummary</arg_key><arg_value>Edit three files',
			},
			{
				context: "Make surgical edits to three files.",
				tasks: [{ task: "Edit config.go" }],
				summary: "Edit three files",
			},
		],
		[
			"leaves valid calls with tag-like string content untouched",
			type({ content: type("string") }),
			{ content },
			{ content },
		],
	]);

	it.each([
		["a name that does not open a line", "done task</arg_key><arg_value>Unify history column property"],
		// Opener-less names are split only at a line start; a preceding closer keeps main's behaviour.
		["a name delimited only by a preceding closer", "done</arg_key>task</arg_key><arg_value>Unify history"],
	])("leaves %s in the value, where it has no <arg_key> opener", (_label, op) => {
		expect(() => run(todoSchema, { op })).toThrow('Validation failed for tool "t"');
	});
});

describe("invalid schema regexes", () => {
	it("blames the schema, not the value", () => {
		expect(errorOf(() => run(open({ q: { type: "string", pattern: "[" } }), { q: "x" }))).toContain(
			"q: schema pattern is invalid",
		);
		expect(errorOf(() => run({ type: "object", patternProperties: { "[": str } }, { q: "x" }))).toContain(
			"invalid patternProperties regex [",
		);
	});
});

// Object.prototype members (`toString`, `constructor`, `valueOf`) are absent unless the call sends them.
describe("property names shadowing Object.prototype", () => {
	passes([
		[
			"an omitted optional toString is not validated",
			open({ to: str, toString: str }, ["to"]),
			{ to: "now" },
			{ to: "now" },
		],
		[
			"an absent inherited key does not trigger dependentRequired or dependentSchemas",
			{
				...open({ valueOf: str, to: str }, []),
				dependentRequired: { valueOf: ["to"] },
				dependentSchemas: { valueOf: { required: ["to"] } },
			},
			{},
			{},
		],
	]);

	it("rejects a missing required constructor", () => {
		expect(errorOf(() => run(open({ constructor: str }), {}))).toContain("constructor: is required");
	});

	it("rejects a present key whose dependency is an absent inherited name", () => {
		const schema = { ...open({ to: str }, []), dependentRequired: { to: ["toString"] } };
		expect(errorOf(() => run(schema, { to: "now" }))).toContain('toString: is required when "to" is present');
	});
});

it("does not change the arguments it is given when it rebuilds a flattened path", () => {
	const args = { list: [{ a: "1" }], "list[0]": { a: "2" }, "list[0].b": "3" };
	const sent = structuredClone(args);
	const item = open({ a: str, b: str }, []);
	expect(run(open({ list: { type: "array", items: item } }), args)).toEqual({ list: [{ a: "2", b: "3" }] });
	expect(args).toEqual(sent);
});

describe("spilledArgs", () => {
	const unclosed = "</arg_key>\n<arg_key>dryRun</arg_key>\n<arg_value>true";
	const spill = `${unclosed}</arg_value>`;
	const emptyCopy = "\n<arg_key>dryRun</arg_key>\n<arg_value></arg_value>";
	const inUnion = (opts: Props, required: string[]) => ({
		type: "object",
		properties: { opts, n: { type: "number" }, kind: { type: "string" } },
		required,
	});
	const schema = {
		type: "object",
		properties: {
			list: { type: "array", items: { type: "string" } },
			record: {
				type: "object",
				properties: { note: { type: "string" }, tags: { type: "array", items: { type: "string" } } },
			},
			either: { type: ["string", "array"], items: { type: "string" } },
			count: { type: "number" },
			edits: { type: "array", items: { type: "object", properties: { old: { type: "string" } } } },
			parsed: { anyOf: [inUnion({ type: "object" }, []), { type: "number" }] },
			// Repair tries the first branch, which stays invalid, and then takes the second.
			kept: { anyOf: [inUnion({ type: "object" }, ["kind"]), inUnion({ type: "string" }, [])] },
		},
		additionalProperties: false,
	};
	const validated = (args: Record<string, unknown>) => {
		const tool = { name: "t", description: "", parameters: schema } as Tool;
		const call: ToolCall = { type: "toolCall", id: "c", name: "t", arguments: args };
		const spilledArgs: SpilledArg[] = [];
		const value = validateToolArguments(tool, call, { spilledArgs });
		expect(validateToolArguments(tool, call)).toEqual(value);
		return { value, spilledArgs };
	};

	it.each([
		["an array", { list: `["a"]${spill}` }, { list: ["a"] }],
		["an object", { record: `{"note":"b"}${spill}` }, { record: { note: "b" } }],
		["an array, without its opener", { list: '["a"]\n\ndryRun</arg_key><arg_value>true' }, { list: ["a"] }],
		["an array that holds a closing tag", { list: `["</arg_key>"]${spill}` }, { list: ["</arg_key>"] }],
		[
			"an object that holds a whole pair",
			{ record: `{"note":"<arg_key>a</arg_key><arg_value>1"}${spill}` },
			{ record: { note: "<arg_key>a</arg_key><arg_value>1" } },
		],
		[
			"an array beside an argument recovered later",
			{ list: `["a"]${spill}`, count: "3</arg_key>" },
			{ list: ["a"], count: 3 },
		],
		["an item under a flattened key", { "edits[0]": `{"old":"a"}${spill}` }, { edits: [{ old: "a" }] }],
		["a later item", { edits: [{ old: "b" }, `{"old":"a"}${spill}`] }, { edits: [{ old: "b" }, { old: "a" }] }],
		["a lone item sent for an array", { edits: `{"old":"a"}${spill}` }, { edits: [{ old: "a" }] }],
		["an array encoded twice", { list: JSON.stringify(`["a"]${spill}`) }, { list: ["a"] }],
		["an object in a union", { parsed: { opts: `{"x":1}${spill}`, n: null } }, { parsed: { opts: { x: 1 } } }],
		[
			"an array in an argument that was itself recovered",
			{
				count: `3</arg_key>\n<arg_key>record</arg_key>\n<arg_value>${JSON.stringify({ tags: `["a"]${unclosed}` })}`,
			},
			{ count: 3, record: { tags: ["a"] } },
		],
		["an array, when an empty copy follows", { list: `["a"]${spill}${emptyCopy}` }, { list: ["a"] }],
	])("reports pairs that JSON repair cuts off after %s", (_name, args, value) => {
		const result = validated(args);
		expect(result.value).toEqual(value);
		expect(result.spilledArgs).toContainEqual(["dryRun", "true"]);
	});

	const key = "<arg_key>dryRun</arg_key>";
	it.each<[string, string, string | undefined]>([
		["next to a bracketed name", `${spill}\n<arg_key>page[size]</arg_key>\n<arg_value>10`, "true"],
		["before other text", `${spill}\n</tool_call></tool_call> }`, "true"],
		["after other text", ` and <b>more</b>, ${key}<arg_value>true</arg_value>`, "true"],
		["without a closing tag for its name", "\n<arg_key>dryRun\n<arg_value>true</arg_value>", "true"],
		["without a closing tag for its value", `${key}<arg_value>true`, "true"],
		["without a value", `${key}\n<arg_key>x</arg_key>`, undefined],
		["cut short in its closing tag", "\n<arg_key>dryRun</arg_k", undefined],
		["cut short before its value", `${key}<arg_value>`, undefined],
		["sent as whitespace", `${key}<arg_value>\n</arg_value>`, ""],
		["cut short after whitespace", `${key}<arg_value>\n`, undefined],
		["sent empty", `${key}<arg_value></arg_value>`, ""],
		["with a value that holds tags", `${key}<arg_value>{"a":"</arg_value>"}</arg_value>`, '{"a":"</arg_value>"}'],
		["with an array before other text", `${key}<arg_value>[] x</arg_value>`, "[] x"],
		["in the JSON text of another one", `<arg_key>o</arg_key><arg_value>${JSON.stringify({ a: spill })}`, "true"],
	])("reports a pair in discarded text %s", (_name, text, value) => {
		const names = (args: Props) => validated(args).spilledArgs.filter(([name]) => name === "dryRun");
		expect(names({ list: `["a"]${text}` })).toEqual([["dryRun", value]]);
		// The value of a field that a closed schema drops is discarded as well.
		expect(names({ list: ["a"], other: text })).toEqual([["dryRun", value]]);
		expect(names({ list: ["a"], other: [{ deep: text }] })).toEqual([["dryRun", value]]);
	});

	it("reports every copy and any name in discarded text", () => {
		const names = ["a b", "filter:status", "edits[0].old", "a b"];
		const text = names.map((name, at) => `<arg_key>${name}</arg_key><arg_value>${at}</arg_value>`).join("?");
		expect(validated({ list: `["a"]${text}` }).spilledArgs).toEqual(names.map((name, at) => [name, `${at}`]));
	});

	it("reports a recovered pair that an argument sent on its own replaces", () => {
		const result = validated({ count: "3</arg_key>\n<arg_key>either</arg_key>\n<arg_value>b", either: "a" });
		expect(result).toEqual({ value: { count: 3, either: "a" }, spilledArgs: [["either", "b"]] });
	});

	it.each([
		["inside a JSON string", { record: JSON.stringify({ note: `b${spill}` }) }],
		[
			"inside a JSON string, unclosed",
			{ record: '{"note":"b</arg_key><arg_key>dryRun</arg_key><arg_value>true"} x' },
		],
		["in an argument that stays text", { either: `["a"]${spill}` }],
		["in text kept as the only item", { list: `[a]${spill}` }],
		["in discarded text that names none", { list: '["a"] dryRun: true</arg_value></arg_key>' }],
		["cut only in a union branch that was not taken", { kept: { opts: `{"x":1}${spill}`, n: null } }],
	])("reports nothing for pairs %s", (_name, args) => {
		expect(validated(args).spilledArgs).toEqual([]);
	});
});
