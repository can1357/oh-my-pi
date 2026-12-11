import { describe, expect, it } from "bun:test";
import { truncate } from "@oh-my-pi/pi-utils/format";

const hasLoneSurrogate = (s: string) =>
	/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

describe("truncate", () => {
	it("does not split a surrogate pair at the cut", () => {
		const out = truncate("ab😀cd", 4);
		expect(out).toBe("ab…");
		expect(hasLoneSurrogate(out)).toBe(false);
		expect(truncate("😀😀😀", 4)).toBe("😀…");
		expect(truncate("x𠮷yz", 3, "")).toBe("x𠮷");
	});

	it("keeps the existing behavior for plain text", () => {
		expect(truncate("hello", 10)).toBe("hello");
		expect(truncate("hello world", 6)).toBe("hello…");
		expect(truncate("hello world", 8, "...")).toBe("hello...");
		expect(truncate("hello", 0)).toBe("…");
	});
});
