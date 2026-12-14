// Fireworks can abort mid-generation with an HTTP 400 shaped like a request-validation
// error that reports a model-side NaN fault; a replay succeeds, so the turn must surface
// as retryable. Drives the real HTTP -> APIError -> AssistantMessage path.
import { describe, expect, it } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { gpt4oMini, runStream, userContext } from "./helpers/tai8";

describe("Fireworks mid-generation NaN 400", () => {
	it.each([
		["Floating point NaN (not-a-number) is detected in generation. This is a model-side numerical error.", true],
		["Invalid value for 'temperature': must be <= 2.", false],
	])(
		"classifies %p as retryable=%p",
		async (message, retryable) => {
			const body = { error: { type: "invalid_request_error", message } };
			const { result } = await runStream(gpt4oMini, userContext(), [() => Response.json(body, { status: 400 })]);

			expect(result.stopReason).toBe("error");
			expect(AIError.retriable(result.errorId)).toBe(retryable);
			expect(AIError.is(result.errorId, AIError.Flag.Transient)).toBe(retryable);
			// Survives re-classification from the persisted message fields.
			const reId = AIError.classifyMessage({ errorId: result.errorId, errorMessage: result.errorMessage });
			expect(AIError.retriable(reId)).toBe(retryable);
		},
		10_000,
	);
});
