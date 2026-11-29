import { it } from "bun:test";
import { err, expectOutcome } from "../../helpers/tomptype1";

it.each([
	["string.numeric", "5.5", "5.5"],
	["string.numeric", "five", err('must be a well-formed numeric string (was "five")')],
	["string.numeric.parse", "5", 5],
	["string.numeric.parse", ".5", 0.5],
	["string.numeric.parse", "5.5", 5.5],
	["string.numeric.parse", "five", err('must be a well-formed numeric string (was "five")')],
	["string.integer", "5", "5"],
	// unsafe integers are allowed within strings as long as they are not parsed
	["string.integer", "9007199254740992", "9007199254740992"],
	["string.integer.parse", "5", 5],
	["string.integer.parse", "9007199254740992", err('must be a safe integer string (was "9007199254740992")')],
	...["string.integer", "string.integer.parse"].flatMap(def => [
		[def, "5.5", err('must be a well-formed integer string (was "5.5")')] as const,
		[def, "five", err('must be a well-formed integer string (was "five")')] as const,
		[def, 5, err("must be a string (was a number)")] as const,
	]),
] as const)("%s(%p)", expectOutcome);
