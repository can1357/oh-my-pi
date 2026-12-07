/**
 * `--mode json` retries a transient provider error that arrives after streamed text, and the event stream marks
 * the failed attempt as discarded: its `message_end` carries `stopReason: "error"`, then `auto_retry_start`, then
 * the retried message, then `auto_retry_end`.
 */
import { beforeEach, describe, expect, it } from "bun:test";
import type { Api, AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import { type CapturedStdio, captureStdio } from "../helpers/ucodingagen17";
import { emptyUsage, useRetryFallbackHarness } from "../helpers/retry-fallback-harness";

const PARTIAL_TEXT = "Small FP subset, delay-slot MIPS32r2. Now writing the interpreter.";

/** A stream that emits thinking and partial text, then dies with a gateway idle timeout. */
function textThenGatewayTimeout(model: Model<Api>): AssistantMessageEventStream {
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
		stream.push({
			type: "error",
			reason: "error",
			error: { ...partial, stopReason: "error", errorMessage: "504 Upstream idle timeout exceeded" },
		});
	});
	return stream;
}

interface JsonEvent {
	type: string;
	message?: AssistantMessage;
	assistantMessageEvent?: { type: string; delta?: string };
	success?: boolean;
	errorMessage?: string;
}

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
				attempt === 0 ? textThenGatewayTimeout(model) : { content: ["interpreter written"] },
		});

		expect(await runPrintMode(run.session, { mode: "json", initialMessage: "Write the interpreter" })).toBe(0);
		expect(run.requested).toHaveLength(2);

		const events = stdio
			.out()
			.split("\n")
			.filter(line => line.length > 0)
			.map(line => JSON.parse(line) as JsonEvent);
		const assistantEnds = events.flatMap((event, index) =>
			event.type === "message_end" && event.message?.role === "assistant" ? [{ index, message: event.message }] : [],
		);
		expect(assistantEnds.map(({ message }) => [message.stopReason, message.errorMessage])).toEqual([
			["error", "504 Upstream idle timeout exceeded"],
			["stop", undefined],
		]);
		const [failed, retried] = assistantEnds;
		expect(failed.message.content).toContainEqual({ type: "text", text: PARTIAL_TEXT });
		expect(retried.message.content).toEqual([{ type: "text", text: "interpreter written" }]);

		const partialDelta = events.findIndex(
			event => event.type === "message_update" && event.assistantMessageEvent?.delta === PARTIAL_TEXT,
		);
		const retryStart = events.findIndex(event => event.type === "auto_retry_start");
		const retryEnd = events.findIndex(event => event.type === "auto_retry_end");
		// The partial text reached the stream, then the error end, then the retry announcement, before the retried message.
		expect(partialDelta).toBeGreaterThan(-1);
		expect(partialDelta).toBeLessThan(failed.index);
		expect(events[retryStart]).toMatchObject({ errorMessage: "504 Upstream idle timeout exceeded" });
		expect(failed.index).toBeLessThan(retryStart);
		expect(retryStart).toBeLessThan(retried.index);
		expect(events[retryEnd]).toMatchObject({ success: true });
		expect(retried.index).toBeLessThan(retryEnd);
	});
});
