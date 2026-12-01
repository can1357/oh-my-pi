import { describe, expect, it } from "bun:test";
import { generateSummary, type SummaryOptions } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { sonnet, textReply, userMessage } from "./helpers/tagent2";

// `SummaryOptions.oneshotRetry`: manual /compact retries a transient blip itself, while
// auto-compaction owns an outer retry loop and must not nest another (10 outer × 3 inner).
// A transient failure arrives as a resolved `stopReason: "error"` message, not a throw.

const overloaded = (): AssistantMessage => ({
	...textReply("", "error"),
	errorMessage: "overloaded_error: Overloaded",
	errorStatus: 529,
});

/** Runs a summary whose first request is overloaded and later ones answer; returns the outcome and call count. */
async function summarizeAfterBlip(options: SummaryOptions) {
	let calls = 0;
	const attempt = generateSummary(
		[userMessage("summarize this session", 0)],
		sonnet(),
		10_000,
		"k",
		undefined,
		undefined,
		undefined,
		{
			...options,
			completeImpl: async () => (++calls === 1 ? overloaded() : textReply("recovered summary")),
		},
	);
	const outcome = await attempt.catch((error: unknown) => error);
	return { outcome, calls };
}

describe("SummaryOptions.oneshotRetry", () => {
	it("retries a transient failure by default, so manual /compact survives a blip", async () => {
		// Asserting the default costs one real backoff wait.
		const { outcome, calls } = await summarizeAfterBlip({});
		expect(calls).toBe(2);
		expect(outcome).toContain("recovered summary");
	});

	it("makes exactly one attempt when the caller owns the retry loop", async () => {
		const { outcome, calls } = await summarizeAfterBlip({ oneshotRetry: false });
		// The failure surfaces for the outer loop to classify and retry.
		expect(outcome).toBeInstanceOf(Error);
		expect(calls).toBe(1);
	});
});
