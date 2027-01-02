import { describe, expect, it } from "bun:test";
import { fromJsonSchema, OmpErrors, type } from "../src";
import { expectAllows } from "./helpers/tomptype1";

describe("fromJsonSchema", () => {
	it("resolves escaped, empty and externally supplied $ref targets", () => {
		expectAllows(
			fromJsonSchema({
				$defs: { "a%2Fb /~1 空\n": { type: "string" }, "a/b /~1 空\n": { type: "boolean" } },
				$ref: "#/$defs/a%252Fb%20~1~01%20%E7%A9%BA%0A",
			}),
			["valid"],
			[false],
		);
		expectAllows(fromJsonSchema({ definitions: { "": { type: "integer" } }, $ref: "#/definitions/" }), [2], [2.5]);
		const remote = "https://example.com/schema#/$defs/value";
		const schemas = { "https://example.com/schema": { $defs: { value: { type: "string" } } } };
		expectAllows(fromJsonSchema({ $ref: remote }, { schemas }), ["x"], [1]);
	});

	it("resolves boolean documents supplied as remote schemas", () => {
		const yes = "https://example.com/yes";
		const no = "https://example.com/no";
		const schemas = { [yes]: true, [no]: false };
		const values = [null, 0, "x", [], {}];
		expectAllows(fromJsonSchema({ $ref: yes }, { schemas }), values);
		expectAllows(fromJsonSchema({ $ref: `${yes}#` }, { schemas }), values);
		expectAllows(fromJsonSchema({ $ref: no }, { schemas }), [], values);
		expectAllows(fromJsonSchema({ $ref: `${no}#` }, { schemas }), [], values);
		expect(() => fromJsonSchema({ $ref: "https://example.com/missing" }, { schemas })).toThrow(
			"unresolved $ref: https://example.com/missing",
		);
	});

	it("rejects malformed fragments and references to documents it was not given", () => {
		const $defs = { "%E0%A4%A": { type: "string" }, value: { type: "string" } };
		expect(() => fromJsonSchema({ $defs, $ref: "#/$defs/%E0%A4%A" })).toThrow("invalid $ref: #/$defs/%E0%A4%A");
		const remote = "https://example.com/schema#/$defs/value";
		expect(() => fromJsonSchema({ $defs, $ref: remote })).toThrow(`unresolved $ref: ${remote}`);
	});

	it("round-trips schemas emitted by toJsonSchema", () => {
		const original = type({
			name: "1 <= string <= 32",
			"retries?": "number.integer >= 0",
			mode: "'read' | 'write'",
			tags: "string[]",
		});
		const imported = fromJsonSchema(original.toJsonSchema());
		const valid = { name: "job", mode: "read", tags: ["a"] };
		expect(imported(valid)).toEqual(valid);
		expectAllows(
			imported,
			[],
			[
				{ name: "job", mode: "delete", tags: [] },
				{ name: "", mode: "read", tags: [] },
				{ mode: "read", tags: [] },
				{ name: "job", mode: "read", tags: [1] },
			],
		);
	});

	it("treats defaulted properties as fillable, matching emitted required semantics", () => {
		const imported = fromJsonSchema({
			type: "object",
			properties: { level: { type: "string", default: "info" }, source: { type: "string" } },
			required: ["source"],
		});
		expect(imported({ source: "api" })).toEqual({ source: "api", level: "info" });
		expect(imported({})).toBeInstanceOf(OmpErrors);
	});

	it("supports enum, const, unions, intersections, and boolean schemas", () => {
		expectAllows(fromJsonSchema({ enum: ["a", "b"] }), ["a"], ["c"]);
		expectAllows(fromJsonSchema({ const: 5 }), [5], [6]);
		expectAllows(fromJsonSchema({ anyOf: [{ type: "string" }, { type: "null" }] }), [null], [1]);
		expectAllows(
			fromJsonSchema({
				allOf: [
					{ type: "number", minimum: 0 },
					{ type: "number", maximum: 3 },
				],
			}),
			[2],
			[4],
		);
		expectAllows(fromJsonSchema(true), ["anything"]);
		expectAllows(fromJsonSchema(false), [], ["anything"]);
	});

	it("asserts formats only when given a check, and always validates patterns", () => {
		const schema = { type: "string", format: "email" };
		expectAllows(fromJsonSchema(schema), ["nope"]);
		expectAllows(
			fromJsonSchema(schema, { formats: { email: value => value.includes("@") } }),
			["a@omp.sh"],
			["nope"],
		);
		expectAllows(fromJsonSchema({ format: "email" }, { formats: { email: () => false } }), [42]);
		expectAllows(fromJsonSchema({ type: "string", pattern: "^G-[A-Z0-9]+$", minLength: 3 }), ["G-X1"], ["bad", "G-"]);
	});

	it("resolves recursive $defs references", () => {
		const imported = fromJsonSchema({
			$defs: {
				node: {
					type: "object",
					properties: { value: { type: "number" }, next: { $ref: "#/$defs/node" } },
					required: ["value"],
				},
			},
			$ref: "#/$defs/node",
		});
		expect(imported({ value: 1, next: { value: 2 } })).toEqual({ value: 1, next: { value: 2 } });
		const invalid = imported({ value: 1, next: { value: "two" } });
		expect(invalid).toBeInstanceOf(OmpErrors);
		if (invalid instanceof OmpErrors) expect(invalid[0].path).toEqual(["next", "value"]);
	});

	it("imports tuples with variadic tails and rejects undeclared keys on closed objects", () => {
		const pair = fromJsonSchema({
			type: "array",
			prefixItems: [{ type: "string" }, { type: "number" }],
			minItems: 1,
			items: { type: "boolean" },
		});
		expectAllows(pair, [["x", 1, true], ["x"]], [[1]]);
		const closed = fromJsonSchema({
			type: "object",
			properties: { a: { type: "string" } },
			required: ["a"],
			additionalProperties: false,
		});
		expectAllows(closed, [{ a: "x" }], [{ a: "x", b: 1 }]);
	});

	it("emits recursive scopes as $defs/$ref and round-trips them", () => {
		const Node = type.scope({ Node: { value: "number", "next?": "Node" } }).export().Node;
		const emitted = Node.toJsonSchema({ target: "draft-2020-12" });
		expect(JSON.stringify(emitted)).toContain("#/$defs/");
		const imported = fromJsonSchema(emitted);
		const valid = { value: 1, next: { value: 2, next: { value: 3 } } };
		expect(imported(valid)).toEqual(valid);
		expect(imported({ value: 1, next: { value: "two" } })).toBeInstanceOf(OmpErrors);

		const draft7 = JSON.stringify(Node.toJsonSchema({ target: "draft-07" }));
		expect(draft7).toContain("#/definitions/");
		expect(draft7).not.toContain("$defs");
	});

	it("emits io-aware schemas: input keeps morph sources and optional defaults, output the reverse", () => {
		const S = type({ port: "number = 8080", raw: "string.integer.parse" });
		const input = S.toJsonSchema({ io: "input" });
		const inputProps = input.properties as Record<string, Record<string, unknown>>;
		expect(inputProps.raw.type).toBe("string");
		expect(inputProps.port.default).toBe(8080);
		expect(input.required).toEqual(["raw"]);

		const output = S.toJsonSchema({ io: "output" });
		expect((output.properties as Record<string, Record<string, unknown>>).raw.type).toBe("integer");
		expect(output.required).toEqual(["port", "raw"]);

		// the emitted input schema accepts what the source schema accepts
		const imported = fromJsonSchema(input);
		expect(imported({ raw: "42" })).toEqual({ raw: "42", port: 8080 });
		expect(imported({ raw: 42 })).toBeInstanceOf(OmpErrors);
	});

	it("io output uses the .to() target for piped schemas", () => {
		const Uid = type("number.integer > 0 | string.integer.parse | bigint")
			.pipe(value => (typeof value === "bigint" ? Number(value) : value))
			.to("number.integer > 0");
		expect(Uid.assert("42")).toBe(42);
		expect(Uid.assert(7n)).toBe(7);
		expect(Uid(0)).toBeInstanceOf(OmpErrors);
		const target = { type: "integer", exclusiveMinimum: 0 };
		expect(Uid.toJsonSchema({ io: "output" })).toEqual(target);
		expect(JSON.stringify(Uid.toJsonSchema({ io: "input" }))).toContain("anyOf");
		// a bare pipe after .to() makes output unknown again: never the stale .to target or the input union
		expect(Uid.pipe(value => String(value)).toJsonSchema({ io: "output" })).toEqual({});
		// structural-only schemas keep emitting their own IR for output io
		expect(type("string").toJsonSchema({ io: "output" })).toEqual({ type: "string" });
		// embedded in an object property, the .to target still drives output io
		const wrappedOut = type({ id: Uid }).toJsonSchema({ io: "output" });
		expect((wrappedOut.properties as Record<string, unknown>).id).toEqual(target);
	});
});
