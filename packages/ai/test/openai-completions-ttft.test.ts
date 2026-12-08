// Regression: firstTokenTime was only stamped by text/thinking deltas, so a turn whose
// first content delta is a structured tool call left `ttft` undefined.
import { describe, expect, it } from "bun:test";
import { deltaChunk, deltaStream, gpt4oMini, runStream, userContext } from "./helpers/tai8";

describe("openai-completions ttft stamping", () => {
	it("stamps ttft on a pure tool-call stream (no text deltas)", async () => {
		const { result } = await runStream(gpt4oMini, userContext(), [
			deltaStream(
				[
					{
						role: "assistant",
						tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "ls", arguments: '{"p":"' } }],
					},
					{ tool_calls: [{ index: 0, function: { arguments: '."}' } }] },
				],
				"tool_calls",
			),
		]);

		expect(result.stopReason).toBe("toolUse");
		expect(result.ttft).toBeGreaterThanOrEqual(0);
		expect(result.ttft).toBeLessThanOrEqual(result.duration ?? Number.POSITIVE_INFINITY);
	}, 10_000);

	it("leaves ttft undefined when the stream carries no content at all", async () => {
		const { result } = await runStream(gpt4oMini, userContext(), [
			[deltaChunk({ role: "assistant" }, null), deltaChunk({}, "length")],
		]);

		expect(result.ttft).toBeUndefined();
	}, 10_000);
});
