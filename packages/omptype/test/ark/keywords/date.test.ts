import { it } from "bun:test";
import { err, expectOutcome } from "../../helpers/tomptype1";

const iso = new Date().toISOString();

it.each([
	["string.date", "2023-01-01", "2023-01-01"],
	["string.date", "foo", err('must be a parsable date (was "foo")')],
	["string.date", new Date(0), err("must be a string (was Date)")],
	["string.date.parse", "5/21/1993", new Date("5/21/1993")],
	["string.date.parse", "foo", err('must be a parsable date (was "foo")')],
	["string.date.parse", 5, err("must be a string (was a number)")],
	["string.date.iso", iso, iso],
	["string.date.iso", "05-21-1993", err('must be an ISO 8601 date (was "05-21-1993")')],
] as const)("%s(%p)", expectOutcome);
