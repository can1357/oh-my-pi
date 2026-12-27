import { describe, expect, it } from "bun:test";
import { jscDescribe } from "bun:jsc";
import { materializeString } from "@oh-my-pi/pi-utils/materialize-string";

describe("materializeString", () => {
	it("keeps ASCII and Latin-1 text 8-bit instead of doubling it to UTF-16", () => {
		for (const text of [`tool output ${"x".repeat(64)}`, `café ${"é".repeat(64)}`]) {
			const copy = materializeString(text.slice(0, 50));
			expect(copy).toBe(text.slice(0, 50));
			expect(jscDescribe(copy)).toContain("8Bit:(1)");
		}
	});

	it("copies text outside Latin-1 losslessly, including a split surrogate pair", () => {
		for (const text of ["příliš žluťoučký kůň", "emoji 😀".slice(0, -1)]) {
			expect(materializeString(text)).toBe(text);
		}
	});
});
