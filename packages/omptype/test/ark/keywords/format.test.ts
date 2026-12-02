import { it } from "bun:test";
import { err, expectOutcome } from "../../helpers/tomptype1";

it.each([
	["string.trim", "  foo  ", "foo"],
	["string.lower", "FOO", "foo"],
	["string.upper", "foo", "FOO"],
	["string.capitalize", "foo", "Foo"],
	["string.normalize", "\u00F1", "ñ"],
	["string.normalize", "\u006E\u0303", "ñ"],
	...["string.trim", "string.lower", "string.upper", "string.capitalize", "string.normalize"].map(
		def => [def, 5, err("must be a string (was a number)")] as const,
	),
	["string.lower.preformatted", "var", "var"],
	["string.lower.preformatted", "newVar", err('must be only lowercase letters (was "newVar")')],
	["string.upper.preformatted", "VAR", "VAR"],
	["string.upper.preformatted", "CONST_VAR", err('must be only uppercase letters (was "CONST_VAR")')],
	["string.upper.preformatted", "myVar", err('must be only uppercase letters (was "myVar")')],
	["string.capitalize.preformatted", "Foo", "Foo"],
	["string.capitalize.preformatted", "bar", err('must be capitalized (was "bar")')],
] as const)("%s(%p)", expectOutcome);
