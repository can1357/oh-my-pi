import { afterEach, describe, expect, it, vi } from "bun:test";
import { compact, generateSummary, type SummaryOptions } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import {
	HISTORY_TEXT,
	makePreparation,
	SPLIT_TURN,
	sonnet,
	TURN_PREFIX_TEXT,
	textReply,
	userMessage,
} from "./helpers/tagent2";

// `SummaryOptions.oneshotRetry`: manual /compact retries a transient blip itself; a caller
// can supply a longer policy or pass `false` when it owns the whole-attempt retry loop.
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

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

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

	it("recovers a split prefix after 12 seconds without repeating its successful history sibling", async () => {
		vi.useFakeTimers();
		vi.spyOn(Math, "random").mockReturnValue(0);
		const startedAt = Date.now();
		const started = { history: 0, prefix: 0, short: 0 };
		const outcome = compact(makePreparation(SPLIT_TURN), sonnet(), "key", undefined, undefined, {
			oneshotRetry: { maxAttempts: 4, baseDelayMs: 5_000, maxDelayMs: 30_000 },
			completeImpl: async (_model, ctx) => {
				const messages = JSON.stringify(ctx.messages);
				const kind = messages.includes(TURN_PREFIX_TEXT)
					? "prefix"
					: messages.includes(HISTORY_TEXT)
						? "history"
						: "short";
				started[kind]++;
				if (kind === "prefix" && Date.now() - startedAt < 12_000) return overloaded();
				return textReply(`${kind} summary`);
			},
		}).catch((error: unknown) => error as Error);

		const flush = async () => {
			for (let turn = 0; turn < 20; turn++) await Promise.resolve();
		};
		await flush();
		for (const delayMs of [3_750, 6_000, 6_000]) {
			vi.advanceTimersByTime(delayMs);
			await flush();
		}
		const result = await outcome;

		expect(result).not.toBeInstanceOf(Error);
		if (result instanceof Error) throw result;
		expect(result.summary).toContain("history summary");
		expect(result.summary).toContain("prefix summary");
		expect(started).toEqual({ history: 1, prefix: 4, short: 1 });
		expect(Date.now() - startedAt).toBeGreaterThanOrEqual(12_000);
	});

	/** Compacts with an admission that refuses, in transient-looking words, every request after the first `admitted`. */
	async function compactRefusedAfter(admitted: number) {
		const refusal = new RangeError("network error ECONNRESET: publication withdrawn");
		let admissions = 0;
		let sent = 0;
		let retried = false;
		const outcome = await compact(makePreparation(), sonnet(), "key", undefined, undefined, {
			oneshotRetry: {
				baseDelayMs: 0,
				onRetry: () => {
					retried = true;
				},
			},
			beforeDispatch: () => {
				if (admissions++ >= admitted) throw refusal;
			},
			completeImpl: async (_model, _ctx, options) => {
				options?.beforeDispatch?.();
				sent++;
				return textReply("summary");
			},
		}).catch((error: unknown) => error);
		return { refusal, outcome, sent, retried };
	}

	// Failure mode: a history summary refused by the caller's admission with transient-looking text is retried by
	// the oneshot retry, and sent once the admission passes again.
	it("never retries a history summary its caller refused and fails the compaction with the refusal", async () => {
		const { refusal, outcome, sent, retried } = await compactRefusedAfter(0);
		expect(sent).toBe(0);
		expect(retried).toBe(false);
		expect(outcome).toBe(refusal);
	});

	// Failure mode: a refused short summary is retried by the oneshot retry, or its refusal fails a compaction whose
	// history summary was admitted.
	it("never retries a short summary its caller refused and compacts without it", async () => {
		const { outcome, sent, retried } = await compactRefusedAfter(1);
		expect(sent).toBe(1);
		expect(retried).toBe(false);
		expect(outcome).toMatchObject({ summary: expect.stringContaining("summary") });
		expect(outcome).not.toHaveProperty("shortSummary");
	});
});
