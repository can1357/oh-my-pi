import { describe, expect, it } from "bun:test";
import {
	REPLAYABLE_TOOL_CALL_ARGUMENTS_MAX_LENGTH,
	replayableToolCallArguments,
} from "@oh-my-pi/pi-ai/utils/tool-call-arguments";

const CAP = REPLAYABLE_TOOL_CALL_ARGUMENTS_MAX_LENGTH;

function oversizedRaw(executed: Record<string, unknown>): string {
	const entries = Object.entries(executed)
		.map(([key, value]) => `${JSON.stringify(key)}: ${JSON.stringify(value)}`)
		.join(",");
	const padding = " ".repeat(CAP);
	return `{${padding}${entries}}`;
}

describe("replayableToolCallArguments", () => {
	it("compacts valid JSON whose whitespace exceeds the replay cap, preserving values", () => {
		const executed = { path: "/tmp/file", limit: 42, nested: { flags: [true, false] } };
		const raw = oversizedRaw(executed);
		expect(raw.length).toBeGreaterThan(CAP);

		const result = replayableToolCallArguments(raw, executed);

		expect(result.length).toBeLessThanOrEqual(CAP);
		expect(result).toBe(JSON.stringify(executed));
		expect(JSON.parse(result)).toEqual(executed);
	});

	it("preserves whitespace inside string values when compacting", () => {
		const executed = { text: "keep  these   spaces\tand\ttabs" };
		const raw = oversizedRaw(executed);

		const result = replayableToolCallArguments(raw, executed);

		expect(JSON.parse(result)).toEqual(executed);
		expect(JSON.parse(result).text).toBe("keep  these   spaces\tand\ttabs");
	});

	it("returns small valid JSON verbatim", () => {
		const raw = '{  "path" : "/tmp/file" , "limit" : 42 }';

		expect(replayableToolCallArguments(raw, { path: "/other" })).toBe(raw);
	});

	it("returns invalid JSON verbatim, even when oversized", () => {
		const raw = `{${" ".repeat(CAP)}not json`;
		const executed = { __parseError: "Unexpected token", __rawJson: raw };

		expect(replayableToolCallArguments(raw, executed)).toBe(raw);
	});

	it("does not truncate genuinely oversized content that stays over the cap after compaction", () => {
		const executed = { text: "x".repeat(CAP + 16) };
		const raw = oversizedRaw(executed);

		const result = replayableToolCallArguments(raw, executed);

		expect(result).toBe(JSON.stringify(executed));
		expect(result.length).toBeGreaterThan(CAP);
		expect(JSON.parse(result)).toEqual(executed);
	});
});
