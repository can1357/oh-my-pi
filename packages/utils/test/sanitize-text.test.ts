import { describe, expect, it } from "bun:test";
import { sanitizeText, sanitizeTextDeep } from "@oh-my-pi/pi-utils/sanitize-text";
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";

it.each([
	["CSI and C0/C1 controls", "\x1b[31mred\x1b[0m\ra\u0000b\tline\ncarriage\r\u0001\u0085", "redab\tline\ncarriage"],
	["lone surrogates", "a\ud800b\udc00c", "abc"],
	["malformed replacement", "a\ud800�b", "ab"],
	["well-formed replacement", "a�b", "a�b"],
	["valid pair plus control", "a😀\u0000b", "a😀b"],
	["BEL-terminated OSC", "\x1b]0;title\x07hello", "hello"],
	["ST-terminated OSC", "\x1b]8;;https://x\x1b\\link\x1b]8;;\x1b\\!", "link!"],
	["DCS", "before\x1bPpayload\x1b\\after", "beforeafter"],
	["single-byte ESC final", "a\x1bcb", "ab"],
	["DEL and CR", "a\x7fb\rc", "abc"],
])("sanitizes %s", (_label, input, expected) => expect(sanitizeText(input)).toBe(expected));

describe("sanitizeTextDeep", () => {
	it("sanitizes nested strings into copies and leaves the input and clean branches untouched", () => {
		const clean = { path: "src/a.ts", lines: [1, 2] };
		const input = { clean, display: { text: "needle \x1b[?1049h" }, rows: ["ok", "\x1b]52;c;cHduZWQ=\x07x"] };
		const output = sanitizeTextDeep(input);
		expect(output).toEqual({ clean, display: { text: "needle " }, rows: ["ok", "x"] });
		expect(input.display.text).toBe("needle \x1b[?1049h");
		expect(input.rows[1]).toBe("\x1b]52;c;cHduZWQ=\x07x");
		expect(isRecord(output) && output.clean).toBe(clean);
	});

	it("terminates on cyclic values", () => {
		const input: Record<string, unknown> = { text: "a\x1b[2Jb" };
		input.self = input;
		const output = sanitizeTextDeep(input);
		expect(isRecord(output) && output.text).toBe("ab");
		expect(isRecord(output) && output.self).toBe(input);
	});

	it("handles deeply nested clean and unsafe details without overflowing", () => {
		const depth = 50_000;
		let clean: unknown = "safe";
		let unsafe: unknown = "needle \x1b[?1049h";
		for (let index = 0; index < depth; index++) {
			clean = [clean];
			unsafe = [unsafe];
		}
		expect(sanitizeTextDeep(clean)).toBe(clean);
		let result = sanitizeTextDeep(unsafe);
		for (let index = 0; index < depth; index++) {
			if (!Array.isArray(result)) throw new Error("Nested array lost");
			result = result[0];
		}
		expect(result).toBe("needle ");
	});

	it("sanitizes the leaf of a deeply nested object without mutating the source", () => {
		const depth = 50_000;
		let input: unknown = { text: "needle \x1b]52;c;cHduZWQ=\x07" };
		for (let index = 0; index < depth; index++) input = { child: input };
		let result = sanitizeTextDeep(input);
		expect(result).not.toBe(input);
		for (let index = 0; index < depth; index++) {
			if (!isRecord(result)) throw new Error("Nested record lost");
			result = result.child;
		}
		expect(isRecord(result) && result.text).toBe("needle ");
	});

	it("keeps an own __proto__ field when its value is sanitized", () => {
		const input: unknown = JSON.parse('{"__proto__":"needle \\u001b[?1049h"}');
		const output = sanitizeTextDeep(input);
		expect(isRecord(output) && Object.hasOwn(output, "__proto__")).toBe(true);
		expect(isRecord(output) && output.__proto__).toBe("needle ");
	});
});
