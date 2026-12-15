import { describe, expect, it } from "bun:test";
import { sanitizeOpenAIResponsesHistoryItemsForReplay } from "@oh-my-pi/pi-ai/utils";
import {
	compactJsonWhitespaceOutsideStrings,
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

	it("compacts lexically, preserving number literals and duplicate keys verbatim", () => {
		const raw = `{${" ".repeat(CAP)}"big": 1e400, "precise": 12345678901234567890, "trailing": 1.50, "dup": 1, "dup": 2}`;

		const result = replayableToolCallArguments(raw, {});

		expect(result.length).toBeLessThanOrEqual(CAP);
		expect(result).toContain("1e400");
		expect(result).toContain("12345678901234567890");
		expect(result).toContain("1.50");
		expect(result.match(/"dup"/g)).toHaveLength(2);
	});

	it("preserves escaped quotes and backslashes inside strings when compacting", () => {
		const executed = { text: 'quote "here" and backslash \\ with   spaces' };
		const raw = oversizedRaw(executed);

		const result = replayableToolCallArguments(raw, executed);

		expect(JSON.parse(result)).toEqual(executed);
	});

	it("compactJsonWhitespaceOutsideStrings drops only whitespace outside strings", () => {
		expect(compactJsonWhitespaceOutsideStrings('{ "a" : "x  y\t\\"z" ,\n"b"\t:\r 1e400 }')).toBe(
			'{"a":"x  y\t\\"z","b":1e400}',
		);
	});
});

describe("persisted-history replay", () => {
	it("compacts a stored oversized-whitespace call under the cap and keeps its paired result intact", () => {
		const raw = `{\n\t"path" : "/tmp/file" ,\n"limit" : 1.50,${" ".repeat(CAP)}}`;
		const items: Array<Record<string, unknown>> = [
			{ type: "function_call", call_id: "call_1", name: "read", arguments: raw },
			{ type: "function_call_output", call_id: "call_1", output: "file contents\nwith  spaces" },
		];
		expect(raw.length).toBeGreaterThan(CAP);

		const replayed = sanitizeOpenAIResponsesHistoryItemsForReplay(items);

		const call = replayed.find(item => item.type === "function_call") as Record<string, unknown> | undefined;
		const args = String(call?.arguments ?? "");
		expect(args.length).toBeLessThanOrEqual(CAP);
		expect(args).toContain("1.50");
		expect(JSON.parse(args)).toEqual({ path: "/tmp/file", limit: 1.5 });
		const output = replayed.find(item => item.type === "function_call_output") as
			| Record<string, unknown>
			| undefined;
		expect(output?.call_id).toBe("call_1");
		expect(output?.output).toBe("file contents\nwith  spaces");
	});
});
