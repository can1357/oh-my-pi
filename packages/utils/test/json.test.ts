import { describe, expect, it } from "bun:test";
import { stableStringifyJson, stringifyJson, stringifyJsonLine } from "@oh-my-pi/pi-utils/json";

describe("stableStringifyJson", () => {
	it("canonicalizes nested object key order while preserving array order", () => {
		const left = { settings: { beta: 2, alpha: { z: true, a: false } }, args: ["--b", "--a"] };
		const right = { args: ["--b", "--a"], settings: { alpha: { a: false, z: true }, beta: 2 } };

		expect(stableStringifyJson(left)).toBe(stableStringifyJson(right));
		expect(stableStringifyJson({ args: ["--a", "--b"] })).not.toBe(stableStringifyJson({ args: ["--b", "--a"] }));
	});

	it("preserves __proto__ as an ordinary own JSON key", () => {
		const value: unknown = JSON.parse('{"__proto__":{"x":1}}');

		expect(stableStringifyJson(value)).toBe('{"__proto__":{"x":1}}');
		expect(stableStringifyJson(value)).not.toBe(stableStringifyJson({}));
	});

	it("rejects a top-level value JSON cannot serialize", () => {
		expect(() => stableStringifyJson(undefined)).toThrow("Value is not JSON-serializable");
	});
});

describe("stringifyJson", () => {
	it("serializes bigint values as decimal strings", () => {
		expect(stringifyJson({ n: 10n })).toBe('{"n":"10"}');
	});

	it("serializes bigints produced by toJSON", () => {
		expect(stringifyJson({ o: { toJSON: () => 5n } })).toBe('{"o":"5"}');
	});

	it("coerces bigints that follow a stateful serializer", () => {
		let calls = 0;
		const value = { a: { toJSON: () => ++calls }, b: 1n };
		expect(stringifyJson(value)).toBe('{"a":2,"b":"1"}');
	});

	it("still throws TypeError for non-serializable values", () => {
		const circular: Record<string, unknown> = {};
		circular.self = circular;
		expect(() => stringifyJson(circular)).toThrow(TypeError);
	});

	it("rethrows non-TypeError serializer failures without retrying", () => {
		let calls = 0;
		const failing = {
			toJSON: () => {
				calls++;
				throw new RangeError("boom");
			},
		};
		expect(() => stringifyJson({ x: failing })).toThrow(RangeError);
		expect(calls).toBe(1);
	});
});

describe("stringifyJsonLine", () => {
	it("keeps an event with U+0085/U+2028/U+2029 whole for splitlines readers and round-trips it", () => {
		const text = `N:"\u0085" L:\u2028 P:\u2029 escaped:\\\u0085 key`;
		const event = {
			type: "tool_execution_end",
			result: { content: [{ type: "text", text }] },
			[`k\u2028`]: "v",
		};
		const line = stringifyJsonLine(event);

		// Python `str.splitlines()` boundaries, as httpx `iter_lines` uses.
		expect(`${line}\n`.split(/\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/)).toEqual([line, ""]);
		expect(JSON.parse(line)).toEqual(event);
	});
});
