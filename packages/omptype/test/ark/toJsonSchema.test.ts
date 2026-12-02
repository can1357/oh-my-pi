import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype/ark";

const draft2020 = "https://json-schema.org/draft/2020-12/schema";
const draft07 = "http://json-schema.org/draft-07/schema#";

it("omits the dialect until a target is requested", () => {
	expect(type({ foo: "string" }).toJsonSchema()).toEqual({
		type: "object",
		properties: { foo: { type: "string" } },
		required: ["foo"],
	});
});

it.each([
	[
		"draft-2020-12 tuple",
		["string", "number"],
		"draft-2020-12",
		{ $schema: draft2020, prefixItems: [{ type: "string" }, { type: "number" }], items: false, minItems: 2 },
	],
	[
		"draft-07 tuple",
		["string", "number"],
		"draft-07",
		{ $schema: draft07, items: [{ type: "string" }, { type: "number" }], additionalItems: false, minItems: 2 },
	],
	[
		"draft-2020-12 variadic tuple",
		["string", "...", "number[]"],
		"draft-2020-12",
		{ $schema: draft2020, prefixItems: [{ type: "string" }], items: { type: "number" }, minItems: 1 },
	],
	[
		"draft-07 variadic tuple",
		["string", "...", "number[]"],
		"draft-07",
		{ $schema: draft07, items: [{ type: "string" }], additionalItems: { type: "number" }, minItems: 1 },
	],
] as const)("%s", (_, def, target, expected) => {
	expect(type(def).toJsonSchema({ target })).toEqual({ type: "array", ...expected });
});

it.each([
	["draft-2020-12", "$defs", "definitions"],
	["draft-07", "definitions", "$defs"],
] as const)("%s uses %s for references", (target, used, unused) => {
	const schema = type.module({ user: { name: "string", friend: "user?" } }).user.toJsonSchema({ target }) as Record<
		string,
		unknown
	>;
	expect(unused in schema).toBe(false);
	expect(Object.keys(schema[used] as object).length).toBeGreaterThan(0);
});
