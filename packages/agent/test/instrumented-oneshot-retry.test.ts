import { describe, expect, it } from "bun:test";
import { instrumentedCompleteSimple } from "@oh-my-pi/pi-agent-core/telemetry";
import type { OneshotRetryOptions } from "@oh-my-pi/pi-ai/oneshot-retry";
import type { Api, AssistantMessage, Context, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai/types";
import { createAssistantMessage } from "./helpers";

// `instrumentedCompleteSimple` funnels every oneshot LLM call. A transient Anthropic failure resolves as a
// `stopReason: "error"` message, so retry is decided here, and only on opt-in: callers' requests are not
// provably replay-safe. Omitted `retry` means one attempt; `{}` re-issues the failure.

const model = {
	id: "claude-sonnet-4-6",
	provider: "anthropic",
	api: "anthropic-messages",
	baseUrl: "https://api.anthropic.com",
} as unknown as Model<Api>;

const ok = createAssistantMessage([]);
const overloaded: AssistantMessage = {
	...ok,
	stopReason: "error",
	errorStatus: 529,
	errorMessage: "Anthropic stream error (overloaded_error): Overloaded",
};

/** Runs one oneshot whose attempt `n` resolves to `replies[n - 1]`. */
async function run(
	replies: AssistantMessage[],
	retry?: OneshotRetryOptions,
	onAttempt?: (attempt: number, options: SimpleStreamOptions) => void,
) {
	let calls = 0;
	const result = await instrumentedCompleteSimple(
		model,
		{ systemPrompt: "s", messages: [] } as unknown as Context,
		{},
		{
			telemetry: undefined,
			oneshotKind: "test",
			retry,
			completeImpl: (_model, _ctx, options) => {
				calls += 1;
				onAttempt?.(calls, options);
				return Promise.resolve(replies[calls - 1]);
			},
		},
	);
	return { result, calls };
}

describe("instrumentedCompleteSimple transient retry", () => {
	it.each<[string, OneshotRetryOptions | undefined, AssistantMessage[]]>([
		["does not retry when `retry` is omitted", undefined, [overloaded]],
		["re-issues a transient failure when `retry: {}` is set", { baseDelayMs: 1 }, [overloaded, ok]],
		["keeps the failure once attempts are exhausted", { baseDelayMs: 1, maxAttempts: 2 }, [overloaded, overloaded]],
	])("%s", async (_name, retry, replies) => {
		const { result, calls } = await run(replies, retry);
		expect(calls).toBe(replies.length);
		expect(result.stopReason).toBe(replies[calls - 1].stopReason);
		expect(result.errorMessage).toBe(replies[calls - 1].errorMessage);
	});

	it("does not reuse a previous attempt's retry-after header", async () => {
		// Only attempt 1 carries retry-after; a stale hint would stretch attempt 2's ~1ms backoff to 300ms.
		const waits: number[] = [];
		const { calls } = await run(
			[overloaded, overloaded, ok],
			{ baseDelayMs: 1, maxAttempts: 3, onRetry: info => waits.push(info.delayMs) },
			(attempt, options) => {
				if (attempt === 1)
					options.onResponse?.({ status: 429, headers: { "retry-after-ms": "300" } }, undefined as never);
			},
		);
		expect(calls).toBe(3);
		expect(waits).toHaveLength(2);
		expect(waits[0]).toBe(300);
		expect(waits[1]).toBeLessThan(50);
	});
});
