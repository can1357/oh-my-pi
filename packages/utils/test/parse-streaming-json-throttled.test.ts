import { expect, it } from "bun:test";
import { parseStreamingJsonThrottled } from "@oh-my-pi/pi-utils/json-parse";

function stream(size: number, step: number) {
	const payload = `{"q":"${"x".repeat(size)}"}`;
	let parsedLength = 0;
	let parses = 0;
	let maxLag = 0;
	for (let size = 1; size <= payload.length; size += step) {
		const result = parseStreamingJsonThrottled(payload.slice(0, size), parsedLength);
		if (result) {
			parses++;
			parsedLength = result.parsedLen;
		}
		if (size >= 32 * 1024) maxLag = Math.max(maxLag, (size - parsedLength) / size);
	}
	return { parses, maxLag };
}

it("parses the first nonempty buffer even below the growth threshold", () => {
	expect(parseStreamingJsonThrottled(undefined, 0, 256)).toBeNull();
	expect(parseStreamingJsonThrottled("", 0, 256)).toBeNull();
	expect(parseStreamingJsonThrottled('{"a":1', 0, 256)).toEqual({ parsedLen: 6, value: { a: 1 } });
});

it("keeps large streams fresh without reparsing every delta", () => {
	const { parses, maxLag } = stream(512 * 1024, 1024);
	expect(parses).toBeGreaterThan(0);
	expect(parses).toBeLessThan(200);
	expect(maxLag).toBeLessThan(1 / 16);
});

it("uses fixed cadence below the geometric threshold", () => {
	const { parses } = stream(5000, 1);
	expect(parses).toBeGreaterThan(15);
	expect(parses).toBeLessThanOrEqual(25);
});
