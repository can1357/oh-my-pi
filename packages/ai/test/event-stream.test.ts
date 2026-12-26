import { describe, expect, it, spyOn } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";
import type { AssistantMessage } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream, EventStream } from "@oh-my-pi/pi-ai/utils/event-stream";

function createPartial(text = ""): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-responses",
		provider: "openai",
		model: "test-model",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 1,
	};
}

describe("AssistantMessageEventStream", () => {
	it("queues adjacent delta events immediately without throttling or merging", () => {
		const stream = new AssistantMessageEventStream();

		stream.push({ type: "text_delta", contentIndex: 0, delta: "a", partial: createPartial("a") });
		stream.push({ type: "text_delta", contentIndex: 0, delta: "b", partial: createPartial("ab") });

		expect(stream.queue).toHaveLength(2);
		expect(stream.queue[0]).toMatchObject({ type: "text_delta", delta: "a" });
		expect(stream.queue[1]).toMatchObject({ type: "text_delta", delta: "b" });
	});

	it("stamps each ended thinking block's duration, on the final message's fresh blocks too", async () => {
		let now = 1_000;
		const clock = spyOn(performance, "now").mockImplementation(() => now);
		try {
			const stream = new AssistantMessageEventStream();
			const partial = createPartial();
			partial.content = [
				{ type: "thinking", thinking: "" },
				{ type: "thinking", thinking: "" },
			];
			stream.push({ type: "thinking_start", contentIndex: 0, partial });
			now = 3_500;
			stream.push({ type: "thinking_end", contentIndex: 0, content: "plan", partial });
			expect(partial.content[0]).toMatchObject({ duration: 2_500 });
			// The second is cut off before it ends: no time.
			stream.push({ type: "thinking_start", contentIndex: 1, partial });
			now = 9_000;
			// A provider that builds its final message from fresh blocks still gets the stamps.
			const final: AssistantMessage = {
				...partial,
				content: [
					{ type: "thinking", thinking: "plan" },
					{ type: "thinking", thinking: "more" },
				],
			};
			stream.push({ type: "done", reason: "stop", message: final });
			const result = await stream.result();
			expect(result.content.map(block => (block.type === "thinking" ? block.duration : null))).toEqual([
				2_500,
				undefined,
			]);
		} finally {
			clock.mockRestore();
		}
	});

	it("rejects result() when ended without a terminal value", async () => {
		const stream = new AssistantMessageEventStream();
		stream.end();
		await expect(stream.result()).rejects.toThrow(/ended without a final result/);
	});

	it("keeps the pushed terminal result when end() follows a done event", async () => {
		const stream = new AssistantMessageEventStream();
		const message = createPartial("final");
		stream.push({ type: "done", reason: "stop", message });
		stream.end();
		const result = await stream.result();
		expect(result).toBe(message);
		expect(result.errorId).toBeUndefined();
	});

	it("stamps terminal error events with a classified errorId", async () => {
		const stream = new AssistantMessageEventStream();
		const message = createPartial();
		message.stopReason = "error";
		message.errorMessage = "usage limit reached";

		stream.push({ type: "error", reason: "error", error: message });

		const result = await stream.result();
		expect(AIError.is(result.errorId, AIError.Flag.UsageLimit)).toBe(true);
	});

	it("upgrades raw status fallback ids after final terminal text is available", async () => {
		const stream = new AssistantMessageEventStream();
		const message = createPartial();
		message.stopReason = "error";
		message.errorId = 503;
		message.errorStatus = 503;
		message.errorMessage = "stream stall";

		stream.push({ type: "error", reason: "error", error: message });

		const result = await stream.result();
		expect(AIError.is(result.errorId, AIError.Flag.Class)).toBe(true);
		expect(AIError.is(result.errorId, AIError.Flag.Timeout)).toBe(true);
		expect(AIError.is(result.errorId, AIError.Flag.Transient)).toBe(true);
	});
});

describe("EventStream.delivered", () => {
	const numbers = () =>
		new EventStream<number, void>(
			() => false,
			() => {},
		);

	it("resolves once the events pushed before the call are handled, whatever follows them", async () => {
		const stream = numbers();
		stream.push(1);
		const first = stream.delivered();
		stream.push(2);
		const second = stream.delivered();
		const done: string[] = [];
		void first?.then(() => done.push("first"));
		void second?.then(() => done.push("second"));

		const reader = stream[Symbol.asyncIterator]();
		expect((await reader.next()).value).toBe(1);
		await Bun.sleep(0);
		expect(done).toEqual([]);
		expect((await reader.next()).value).toBe(2);
		await Bun.sleep(0);
		expect(done).toEqual(["first"]);
		void reader.next();
		await Bun.sleep(0);
		expect(done).toEqual(["first", "second"]);
		expect(stream.delivered()).toBeUndefined();
	});

	it("resolves when the consumer stops reading", async () => {
		const stream = numbers();
		stream.push(1);
		stream.push(2);
		const delivered = stream.delivered();
		for await (const _ of stream) break;
		await delivered;
		stream.push(3);
		expect(stream.delivered()).toBeUndefined();
	});
});
