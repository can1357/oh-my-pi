import { describe, expect, test, vi } from "bun:test";
import { compact } from "@oh-my-pi/pi-agent-core/compaction";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { makePreparation, SPLIT_TURN, sonnet, textReply } from "./helpers/tagent2";

const textReplySummary = textReply("unreachable");

function abortedSignal(): { controller: AbortController; reason: Error } {
	const controller = new AbortController();
	const reason = new Error("caller cancelled compaction");
	controller.abort(reason);
	return { controller, reason };
}

describe("pre-aborted compaction fail-fast", () => {
	test("prefix-only split starts no summary request on an already-aborted signal", async () => {
		const { controller, reason } = abortedSignal();
		const completeImpl = vi.fn(async () => textReplySummary);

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
	});

	test("non-empty split starts no summary request on an already-aborted signal", async () => {
		const { controller } = abortedSignal();
		const completeImpl = vi.fn(async () => textReplySummary);

		const error = await compact(makePreparation(SPLIT_TURN), sonnet(), "key", undefined, controller.signal, {
			completeImpl,
			oneshotRetry: false,
		}).catch((caught: unknown) => caught);

		expect(error).toBeInstanceOf(AIError.AbortError);
		expect(completeImpl).not.toHaveBeenCalled();
	});

	test("cancelling as the history summary finishes starts no short-summary request", async () => {
		const controller = new AbortController();
		const reason = new Error("caller cancelled compaction");
		const completeImpl = vi.fn(async () => {
			controller.abort(reason);
			return textReply("history summary");
		});

		const error = await compact(makePreparation(), sonnet(), "key", undefined, controller.signal, {
			completeImpl,
			oneshotRetry: false,
		}).catch((caught: unknown) => caught);

		expect(error).toBeInstanceOf(AIError.AbortError);
		expect((error as Error & { cause?: unknown }).cause).toBe(reason);
		expect(completeImpl).toHaveBeenCalledTimes(1);
	});
});
