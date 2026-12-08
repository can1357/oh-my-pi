import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype/ark";

const objectSchema = (foo: object) => ({ type: "object", properties: { foo }, required: ["foo"] });
const draft2020 = "https://json-schema.org/draft/2020-12/schema";

it("validation conforms to spec", () => {
	const standard = type({ foo: "string" })["~standard"];
	expect(standard.validate({ foo: "bar" })).toEqual({ value: { foo: "bar" } });
	const bad = standard.validate({ foo: 5 }) as { issues: unknown };
	expect(bad.issues).toBeInstanceOf(type.errors);
	expect(String(bad.issues)).toEqual("foo must be a string (was a number)");
});

describe("~standard.jsonSchema", () => {
	it.each([
		[{ target: "draft-2020-12" }, { $schema: draft2020, ...objectSchema({ type: "string" }) }],
		[
			{ target: "draft-07" },
			{ $schema: "http://json-schema.org/draft-07/schema#", ...objectSchema({ type: "string" }) },
		],
		// libraryOptions are forwarded to toJsonSchema
		[{ target: "draft-2020-12", libraryOptions: { dialect: null } }, objectSchema({ type: "string" })],
	] as const)("input %j", (options, expected) => {
		expect(type({ foo: "string" })["~standard"].jsonSchema.input(options)).toEqual(expected);
	});

	it("throws for unsupported target", () => {
		expect(() => type({ foo: "string" })["~standard"].jsonSchema.input({ target: "openapi-3.0" })).toThrow(
			'JSONSchema target \'openapi-3.0\' is not supported (must be "draft-2020-12" or "draft-07")',
		);
	});

	it("generates different input/output schemas for morphs", () => {
		const { jsonSchema } = type({ foo: "string.numeric.parse" })["~standard"];
		expect(jsonSchema.input({ target: "draft-2020-12" })).toEqual({
			$schema: draft2020,
			...objectSchema({
				type: "string",
				pattern: "^(?:(?!^-0\\.?0*$)(?:-?(?:(?:0|[1-9]\\d*)(?:\\.\\d+)?)|\\.\\d+?))$",
			}),
		});
		expect(jsonSchema.output({ target: "draft-2020-12" })).toEqual({
			$schema: draft2020,
			...objectSchema({ type: "number" }),
		});
	});
});
