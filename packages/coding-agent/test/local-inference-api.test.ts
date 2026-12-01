import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { type AssistantMessage, type AssistantMessageEvent, type Context, streamSimple } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	buildLocalInferenceMessages,
	registerLocalInferenceApi,
} from "@oh-my-pi/pi-coding-agent/tiny/local-inference-api";
import { tinyModelClient } from "@oh-my-pi/pi-coding-agent/tiny/title-client";

const SOURCE_ID = "omp/local-inference";
const model = getBundledModel("local", "lfm2.5-230m")!;

const zeroUsage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const question = { messages: [{ role: "user", content: "question", timestamp: 1 }] } satisfies Context;

function assistantMessage(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "local-inference",
		provider: "local",
		model: model.id,
		usage: zeroUsage,
		stopReason: "stop",
		timestamp: 2,
	};
}

async function collectEvents(stream: AsyncIterable<AssistantMessageEvent>): Promise<AssistantMessageEvent[]> {
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	return events;
}

describe("local inference API", () => {
	beforeEach(() => registerLocalInferenceApi());

	afterEach(() => {
		vi.restoreAllMocks();
		unregisterCustomApis(SOURCE_ID);
	});

	it("flattens the chat for the worker and emits the complete assistant text event sequence", async () => {
		const chat = vi.spyOn(tinyModelClient, "chat").mockResolvedValue("local answer");
		const stream = streamSimple(
			model,
			{
				systemPrompt: ["first system", "second system"],
				messages: [
					{ role: "user", content: "first user", timestamp: 1 },
					assistantMessage("assistant context"),
					{ role: "user", content: "next user", timestamp: 3 },
					assistantMessage("trailing assistant"),
				],
			},
			{ maxTokens: 37 },
		);
		const events = await collectEvents(stream);
		expect(chat).toHaveBeenCalledWith(
			"lfm2.5-230m",
			[
				{ role: "system", content: "first system" },
				{ role: "system", content: "second system" },
				{ role: "user", content: "first user" },
				{ role: "user", content: "assistant context\n\nnext user" },
				{ role: "user", content: "trailing assistant" },
			],
			expect.objectContaining({ maxTokens: 37 }),
		);
		expect(events.map(event => event.type)).toEqual(["start", "text_start", "text_delta", "text_end", "done"]);
		expect(events[2]).toMatchObject({ type: "text_delta", contentIndex: 0, delta: "local answer" });
		expect(await stream.result()).toMatchObject({
			content: [{ type: "text", text: "local answer" }],
			stopReason: "stop",
			usage: zeroUsage,
		});
	});

	it.each([false, true])("reports empty worker output as failure or cancellation (aborted: %s)", async cancelled => {
		vi.spyOn(tinyModelClient, "chat").mockImplementation(async (_key, _messages, { signal } = {}) => {
			if (cancelled && signal && !signal.aborted) {
				const { promise, resolve } = Promise.withResolvers<void>();
				signal.addEventListener("abort", () => resolve(), { once: true });
				await promise;
			}
			return null;
		});
		const controller = new AbortController();
		const stream = streamSimple(model, question, { signal: controller.signal });
		if (cancelled) controller.abort(new Error("cancelled locally"));
		const events = await collectEvents(stream);
		const reason = cancelled ? "aborted" : "error";
		const errorMessage = cancelled ? "cancelled locally" : "Local inference returned no output.";
		expect(events.map(event => event.type)).toEqual(["start", "error"]);
		expect(events.at(-1)).toMatchObject({ type: "error", reason, error: { stopReason: reason, errorMessage } });
		expect(await stream.result()).toMatchObject({ stopReason: reason, content: [], usage: zeroUsage });
	});

	it("rejects non-tiny local models before invoking the worker client", async () => {
		const chat = vi.spyOn(tinyModelClient, "chat").mockResolvedValue("should not run");
		const nonTinyModel = getBundledModel("local", "phonon-31m")!;
		const stream = streamSimple(nonTinyModel, question);
		const result = await stream.result();

		expect(chat).not.toHaveBeenCalled();
		expect(result).toMatchObject({ stopReason: "error", content: [] });
	});

	it("builds worker messages without dropping text-only structured content", () => {
		expect(
			buildLocalInferenceMessages({
				messages: [
					{ role: "developer", content: [{ type: "text", text: "developer instruction" }], timestamp: 1 },
					{ role: "user", content: [{ type: "text", text: "structured user" }], timestamp: 2 },
				],
			}),
		).toEqual([
			{ role: "system", content: "developer instruction" },
			{ role: "user", content: "structured user" },
		]);
	});
});
