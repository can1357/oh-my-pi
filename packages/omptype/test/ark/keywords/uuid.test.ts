import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype/ark";
import { err, expectOutcome } from "../../helpers/tomptype1";

const v4 = "f70b8242-dd57-4e6b-b0b7-649d997140a0";
const v5 = "f70b8242-dd57-5e6b-b0b7-649d997140a0";
const base = "dbb1e8e0-40fc-4c14-87eb-61b25d166a1b";

it.each([
	["string.uuid", v4, v4],
	["string.uuid", "1234", err('must be a UUID (was "1234")')],
	// partial matches are rejected
	["string.uuid", `${base} extra`, err("must be a UUID (was a string (length 42))")],
	["string.uuid", `prefix ${base}`, err("must be a UUID (was a string (length 43))")],
	["string.uuid.v4", v4, v4],
	["string.uuid.v4", "1234", err('must be a UUIDv4 (was "1234")')],
	["string.uuid.v4", v5, err(`must be a UUIDv4 (was "${v5}")`)],
] as const)("%s(%p)", expectOutcome);

it("version accessor", () => {
	expect(type.string.uuid.v5(v5)).toEqual(v5);
});
