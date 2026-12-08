import { expect, it } from "bun:test";
import { envFlag } from "@oh-my-pi/pi-mnemopi/util/env";

it.each([
	[undefined, true, true],
	["  ", true, true],
	[undefined, false, false],
	["maybe", true, false],
	["0", true, false],
	[" Yes ", false, true],
	["1", false, true],
] as const)("env flag %s with default %s resolves to %s", (value, fallback, expected) => {
	expect(envFlag("MNEMOPI_LLM_ENABLED", fallback, { MNEMOPI_LLM_ENABLED: value })).toBe(expected);
});
