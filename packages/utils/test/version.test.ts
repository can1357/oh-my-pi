import { expect, it } from "bun:test";
import { compareVersions } from "../src/version";

it.each([
	[" v1.2.3 ", "1.2.3", 0],
	["V1.2.3", "1.2.3", 0],
	["1.2", "1.2.0", 0],
	["1.2", "1.2.1", -1],
	["1.2.3.4", "1.2.3.5", -1],
	["1.0.0.1", "1.0.0", 1],
	["1.0.0-beta", "1.0.0", -1],
	["1.0.0", "1.0.0-rc.1", 1],
	["1.1.0-alpha", "1.0.0-beta", 1],
	["1.0.0-alpha", "1.0.0-beta", -1],
	["1.0.0-rc.9", "1.0.0-rc.10", -1],
	["1.0.0-alpha", "1.0.0-alpha.1", -1],
	["1.0.0-1", "1.0.0-alpha", -1],
	["1.0.0-beta.2", "1.0.0-beta.1", 1],
	["1.0.1+linux", "1.0.0", 1],
	["1.0.0-rc.1+abc", "1.0.0-rc.1+xyz", 0],
	["v1.2.3+meta", "1.2.3", 0],
	["1.2.x", "1.2.0", 0],
	["not_a_version", "0", 0],
	["", "", 0],
	["not-a-version", "1.0.0", -1],
	["1.2.99999999999999999999", "1.2.100000000000000000000", -1],
] as const)("compareVersions(%j, %j) = %d", (left, right, expected) => {
	expect(compareVersions(left, right)).toBe(expected);
});
