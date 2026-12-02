import { it } from "bun:test";
import { err, expectOutcome } from "../../helpers/tomptype1";

it.each([
	["string.json", '{"a": "hello"}', '{"a": "hello"}'],
	["string.json.parse", '{"a": "hello"}', { a: "hello" }],
	...["string.json", "string.json.parse"].flatMap(def => [
		[def, 123, err("must be a string (was a number)")] as const,
		[def, "{", err('must be a JSON string (was "{")')] as const,
	]),
] as const)("%s(%p)", expectOutcome);
