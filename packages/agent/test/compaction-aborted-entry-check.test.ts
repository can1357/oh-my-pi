import { describe, expect, test, vi } from "bun:test";
import { compact, type SummaryOptions } from "@oh-my-pi/pi-agent-core/compaction";
import type { Context, Model } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { makePreparation, SPLIT_TURN, sonnet, textReply } from "./helpers/tagent2";

const textReplySummary = textReply("unreachable");

/** Mock that records every summary request it is asked to run. */
function recordingCompleteImpl(calls: string[]): SummaryOptions["completeImpl"] {
	return vi.fn(async (_model: Model, ctx: Context) => {
		calls.push(JSON.stringify(ctx.messages).includes("turn prefix msg") ? "prefix" : "other");
		return textReplySummary;
	});
}

function abortedSignal(): { controller: AbortController; reason: Error } {
	const controller = new AbortController();
	const reason = new Error("caller cancelled compaction");
	controller.abort(reason);
	return { controller, reason };
}

describe("pre-aborted compaction fail-fast", () => {
	test("prefix-only split starts no summary request on an already-aborted signal", async () => {
		const { controller, reason } = abortedSignal();
		const calls: string[] = [];
		const completeImpl = recordingCompleteImpl(calls);

		const error = await compact(
			makePreparation({ ...SPLIT_TURN, messagesToSummarize: [] }),
			sonnet(),
			"key",
			undefined,
			controller.signal,
			{ completeImpl, oneshotRetry: false },
		).catch((caught: unknown) => caught);

		expect(error).toBeInstanceOf(AIError.AbortError);
		expect((error as Error & { cause?: unknown }).cause).toBe(reason);
		expect(completeImpl).not.toHaveBeenCalled();
		expect(calls).toEqual([]);
	});

	test("non-empty split starts no summary request on an already-aborted signal", async () => {
		const { controller } = abortedSignal();
		const calls: string[] = [];
		const completeImpl = recordingCompleteImpl(calls);

		const error = await compact(makePreparation(SPLIT_TURN), sonnet(), "key", undefined, controller.signal, {
			completeImpl,
			oneshotRetry: false,
		}).catch((caught: unknown) => caught);

		expect(error).toBeInstanceOf(AIError.AbortError);
		expect(completeImpl).not.toHaveBeenCalled();
		expect(calls).toEqual([]);
	});

	test("non-split compaction starts no summary request on an already-aborted signal", async () => {
		const { controller } = abortedSignal();
		const calls: string[] = [];
		const completeImpl = recordingCompleteImpl(calls);

		const error = await compact(makePreparation(), sonnet(), "key", undefined, controller.signal, {
			completeImpl,
			oneshotRetry: false,
		}).catch((caught: unknown) => caught);

		expect(error).toBeInstanceOf(AIError.AbortError);
		expect(completeImpl).not.toHaveBeenCalled();
		expect(calls).toEqual([]);
	});
});
