import { expect, it } from "bun:test";
import { scope, type } from "@oh-my-pi/omptype/ark";

it("alias resolves in scope", () => {
	expect(scope({ a: "string" }).type("a").expression).toBe("string");
});

it.each([
	["4", 4],
	["3.14159", 3.14159],
	["0.5", 0.5],
	["-12", -12],
	["-1.618", -1.618],
	["-0.001", -0.001],
	["0", 0],
	["12345678910987654321n", 12345678910987654321n],
	["-9801n", -9801n],
	["0n", 0n],
] as const)("number literal %s", (def, unit) => {
	expect(type(def).json).toEqual(type.unit(unit).json);
});

it.each([
	["HUH", ""],
	["constructor[]", 'unknown keyword "constructor"'],
	["127.0.0.1", ""],
	["13three7", ""],
	["010", "Malformed number literal '010'"],
	["4.0", "Malformed number literal '4.0'"],
	["-0", "Malformed number literal '-0'"],
	["999.1n", ""],
	["007n", "Malformed number literal '007n'"],
	["-0n", "Malformed number literal '-0n'"],
])("rejects %s", (def, message) => {
	expect(() => type(def)).toThrow(message);
});
