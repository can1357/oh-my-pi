import { beforeEach, describe, expect, it } from "bun:test";
import type { Api, AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import { emptyUsage, useRetryFallbackHarness } from "../helpers/retry-fallback-harness";
import { type CapturedStdio, captureStdio } from "../helpers/ucodingagen17";

const PARTIAL_TEXT = "Now writing the interpreter.";

/** A stream that emits partial text, then dies with `errorMessage`. */
function textThenError(model: Model<Api>, errorMessage: string): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() => {
		const partial: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: PARTIAL_TEXT }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: emptyUsage(),
			stopReason: "stop",
			timestamp: Date.now(),
		};
		stream.push({ type: "start", partial });
		stream.push({ type: "text_start", contentIndex: 0, partial });
		stream.push({ type: "text_delta", contentIndex: 0, delta: PARTIAL_TEXT, partial });
		stream.push({ type: "error", reason: "error", error: { ...partial, stopReason: "error", errorMessage } });
	});
	return stream;
}

interface JsonEvent {
	type: string;
	success?: boolean;
	message?: { role: string; stopReason?: string };
}

/** Event types in order, assistant `message_end`s tagged with their stop reason. */
function eventTrail(stdout: string): string[] {
	return (Bun.JSONL.parse(stdout) as JsonEvent[]).flatMap(event => {
		if (event.type === "auto_retry_start") return [event.type];
		if (event.type === "auto_retry_end") return [`${event.type}:${event.success}`];
		if (event.type === "message_end" && event.message?.role === "assistant") {
			return [`message_end:${event.message.stopReason}`];
		}
		return [];
	});
}

describe("print mode JSON retry after streamed text", () => {
	const harness = useRetryFallbackHarness();
	let stdio: CapturedStdio;
	beforeEach(() => {
		stdio = captureStdio();
	});

	it("replays a transient error after partial text and marks the attempt discarded", async () => {
		const run = harness.fallback({
			settings: { "retry.maxRetries": 2, "retry.modelFallback": false },
			respond: (model, { attempt }) =>
				attempt === 0 ? textThenError(model, "504 Upstream idle timeout exceeded") : { content: ["done"] },
		});

		expect(await runPrintMode(run.session, { mode: "json", initialMessage: "Write it" })).toBe(0);
		expect(run.requested).toHaveLength(2);
		expect(eventTrail(stdio.out())).toEqual([
			"message_end:error",
			"auto_retry_start",
			"message_end:stop",
			"auto_retry_end:true",
		]);
	});

	it("continues a stalled stream from the partial text instead of replaying it", async () => {
		const run = harness.fallback({
			settings: { "retry.maxRetries": 0, "retry.modelFallback": false },
			respond: (model, { attempt }) =>
				attempt === 0
					? textThenError(model, "Anthropic stream stalled while waiting for the next event")
					: { content: ["the rest"] },
		});

		expect(await runPrintMode(run.session, { mode: "json", initialMessage: "Write it" })).toBe(0);
		expect(run.contexts[1].messages).toContainEqual(
			expect.objectContaining({ role: "assistant", content: [{ type: "text", text: PARTIAL_TEXT }] }),
		);
		expect(eventTrail(stdio.out())).toEqual(["message_end:error", "message_end:stop"]);
	});
});
