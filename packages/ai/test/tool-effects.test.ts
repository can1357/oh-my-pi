import { describe, expect, it } from "bun:test";
import { effectWaitsFor, type ToolEffect } from "@oh-my-pi/pi-ai/tool-effects";

describe("effectWaitsFor", () => {
	it.each<[later: ToolEffect, earlier: ToolEffect, waits: boolean]>([
		["read", "read", false],
		["read", "write", true],
		["read", "exec", true],
		["write", "read", true],
		["write", "write", true],
		["write", "exec", true],
		["exec", "read", false],
		["exec", "write", true],
		["exec", "exec", false],
	])("a %s call after a %s call waits: %p", (later, earlier, waits) => {
		expect(effectWaitsFor(later, earlier)).toBe(waits);
	});
});
