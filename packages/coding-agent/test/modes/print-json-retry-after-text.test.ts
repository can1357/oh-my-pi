/**
 * `--mode json` after a turn has streamed text: a transient provider error replays the turn, and the event stream
 * marks the failed attempt as discarded (its `message_end` carries `stopReason: "error"`, then `auto_retry_start`,
 * the retried message, `auto_retry_end`). A stalled stream instead continues from the streamed text.
 */
import { beforeEach, describe, expect, it } from "bun:test";
import type { Api, AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import { isRecord } from "@oh-my-pi/pi-utils";
import { emptyUsage, useRetryFallbackHarness } from "../helpers/retry-fallback-harness";
import { type CapturedStdio, captureStdio } from "../helpers/ucodingagen17";

const PARTIAL_TEXT = "Small FP subset, delay-slot MIPS32r2. Now writing the interpreter.";
const GATEWAY_TIMEOUT = "504 Upstream idle timeout exceeded";
const STREAM_STALL = "Anthropic stream stalled while waiting for the next event";

/** A stream that emits thinking and partial text, then dies with `errorMessage`. */
function textThenError(model: Model<Api>, errorMessage: string): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() => {
		const partial: AssistantMessage = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "Plan the interpreter." },
				{ type: "text", text: PARTIAL_TEXT },
			],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: emptyUsage(),
			stopReason: "stop",
			timestamp: Date.now(),
		};
		stream.push({ type: "start", partial });
		stream.push({ type: "thinking_start", contentIndex: 0, partial });
		stream.push({ type: "thinking_delta", contentIndex: 0, delta: "Plan the interpreter.", partial });
		stream.push({ type: "thinking_end", contentIndex: 0, content: "Plan the interpreter.", partial });
		stream.push({ type: "text_start", contentIndex: 1, partial });
		stream.push({ type: "text_delta", contentIndex: 1, delta: PARTIAL_TEXT, partial });
		stream.push({ type: "error", reason: "error", error: { ...partial, stopReason: "error", errorMessage } });
	});
	return stream;
}

/** Parses the whole of stdout as JSON lines; fails on a truncated or non-object record. */
function parseEvents(stdout: string): Record<string, unknown>[] {
	const { values, error, done } = Bun.JSONL.parseChunk(stdout);
	expect(error).toBeNull();
	expect(done).toBe(true);
	const events = values.filter(isRecord);
	expect(events).toHaveLength(values.length);
	return events;
}

/** Indexes of the assistant `message_end` events. */
function assistantEnds(events: Record<string, unknown>[]): number[] {
	return events.flatMap((event, index) =>
		event.type === "message_end" && isRecord(event.message) && event.message.role === "assistant" ? [index] : [],
	);
}

const failedAttempt = (errorMessage: string) => ({
	message: {
		stopReason: "error",
		errorMessage,
		content: expect.arrayContaining([{ type: "text", text: PARTIAL_TEXT }]),
	},
});

describe("print mode JSON retry after streamed text", () => {
	const harness = useRetryFallbackHarness();
	let stdio: CapturedStdio;
	beforeEach(() => {
		stdio = captureStdio();
	});

	it("retries a 504 after partial text and marks the failed attempt as discarded", async () => {
		const run = harness.fallback({
			settings: { "retry.maxRetries": 2, "retry.modelFallback": false },
			respond: (model, { attempt }) =>
				attempt === 0 ? textThenError(model, GATEWAY_TIMEOUT) : { content: ["interpreter written"] },
		});

		expect(await runPrintMode(run.session, { mode: "json", initialMessage: "Write the interpreter" })).toBe(0);
		expect(run.requested).toHaveLength(2);

		const events = parseEvents(stdio.out());
		const ends = assistantEnds(events);
		expect(ends).toHaveLength(2);
		const [failed, retried] = ends;
		expect(events[failed]).toMatchObject(failedAttempt(GATEWAY_TIMEOUT));
		expect(events[retried]).toMatchObject({
			message: { stopReason: "stop", content: [{ type: "text", text: "interpreter written" }] },
		});

		const partialDelta = events.findIndex(
			event =>
				event.type === "message_update" &&
				isRecord(event.assistantMessageEvent) &&
				event.assistantMessageEvent.delta === PARTIAL_TEXT,
		);
		const retryStart = events.findIndex(event => event.type === "auto_retry_start");
		const retryEnd = events.findIndex(event => event.type === "auto_retry_end");
		// The partial text reached the stream, then the error end, then the retry announcement, before the retried message.
		expect(partialDelta).toBeGreaterThan(-1);
		expect(partialDelta).toBeLessThan(failed);
		expect(events[retryStart]).toMatchObject({ errorMessage: GATEWAY_TIMEOUT });
		expect(failed).toBeLessThan(retryStart);
		expect(retryStart).toBeLessThan(retried);
		expect(events[retryEnd]).toMatchObject({ success: true });
		expect(retried).toBeLessThan(retryEnd);
	});

	it("continues a stalled stream from the partial text instead of replaying it", async () => {
		const run = harness.fallback({
			settings: { "retry.maxRetries": 0, "retry.modelFallback": false },
			respond: (model, { attempt }) =>
				attempt === 0 ? textThenError(model, STREAM_STALL) : { content: ["the rest of the interpreter"] },
		});

		expect(await runPrintMode(run.session, { mode: "json", initialMessage: "Write the interpreter" })).toBe(0);
		expect(run.requested).toHaveLength(2);
		// The continuation request keeps the partial turn in context rather than dropping it.
		expect(run.contexts[1].messages).toContainEqual(
			expect.objectContaining({
				role: "assistant",
				content: expect.arrayContaining([{ type: "text", text: PARTIAL_TEXT }]),
			}),
		);

		const events = parseEvents(stdio.out());
		const ends = assistantEnds(events);
		expect(ends).toHaveLength(2);
		expect(events[ends[0]]).toMatchObject(failedAttempt(STREAM_STALL));
		expect(events[ends[1]]).toMatchObject({
			message: { stopReason: "stop", content: [{ type: "text", text: "the rest of the interpreter" }] },
		});
		// No replay announcement: the consumer keeps the streamed prefix.
		expect(events.some(event => event.type === "auto_retry_start")).toBe(false);
	});
});
