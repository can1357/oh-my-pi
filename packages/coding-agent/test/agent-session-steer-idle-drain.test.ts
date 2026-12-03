import { describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { assistantMessage, useSessionHarness, userMessage } from "./helpers/agent-session-8";

/**
 * Regression: a steer can land on an idle session (the submit path checks `isStreaming` before `#queueSteer`'s
 * slow image normalization). Steering an idle session must schedule `agent.continue()` from any tail; while a
 * turn still streams the steer stays queued.
 */
describe("AgentSession steer idle drain", () => {
	const harness = useSessionHarness();

	async function steerIdle(messages: AgentMessage[], steers: string[]): Promise<number> {
		vi.useFakeTimers();
		try {
			const { session } = harness.create({ messages });
			const continueSpy = vi.spyOn(session.agent, "continue").mockImplementation(async () => {
				session.agent.clearAllQueues();
			});
			for (const text of steers) {
				await session.steer(text);
				vi.advanceTimersByTime(200);
				await session.waitForIdle();
			}
			return continueSpy.mock.calls.length;
		} finally {
			vi.useRealTimers();
		}
	}

	it("delivers each steer queued on an idle session via continue()", async () => {
		expect(await steerIdle([userMessage("hello"), assistantMessage()], ["first", "second"])).toBe(2);
	});

	it("delivers a steer queued after an interrupted tool result", async () => {
		const interrupted: AgentMessage = {
			role: "toolResult",
			toolCallId: "call_1",
			toolName: "read",
			content: [{ type: "text", text: "Interrupted" }],
			isError: true,
			timestamp: Date.now(),
		};
		expect(await steerIdle([userMessage("hello"), assistantMessage(), interrupted], ["after interrupt"])).toBe(1);
	});

	it("keeps a mid-stream steer queued and round-trips its images through clearQueue", async () => {
		const started = Promise.withResolvers<void>();
		const { session } = harness.create({
			mock: {
				responses: [
					() => {
						started.resolve();
						return { content: ["working"], delayMs: 60_000 };
					},
				],
			},
		});
		const running = session.prompt("do the thing");
		await started.promise;
		expect(session.isStreaming).toBe(true);

		const image = { type: "image" as const, data: "abc", mimeType: "image/png" };
		await session.steer("with image", [image]);

		expect(session.clearQueue().steering).toEqual([
			{ text: "with image", images: [image], richText: ["with image"] },
		]);
		expect(session.agent.hasQueuedMessages()).toBe(false);
		await session.abort();
		await running.catch(() => {});
	});

	it("keeps a next-run steer for the next prompt's request instead of starting a turn, and emits it when that run takes it", async () => {
		vi.useFakeTimers();
		try {
			const { session, mock } = harness.create({
				mock: { handler: { content: ["Done."] } },
				messages: [userMessage("hello"), assistantMessage()],
			});
			const continueSpy = vi.spyOn(session.agent, "continue").mockImplementation(async () => {
				session.agent.clearAllQueues();
			});
			const emitted: unknown[] = [];
			session.subscribe(event => {
				if (event.type === "message_end") emitted.push(event.message);
			});
			let queued: readonly unknown[] = [];

			await session.prompt("Also check the README.", {
				streamingBehavior: "steer",
				idleSteer: { queueId: "readme", onTaken: () => {}, onHeld: () => {} },
				onPromptQueued: messages => {
					queued = messages;
				},
			});
			vi.advanceTimersByTime(200);
			await session.waitForIdle();
			expect(continueSpy).not.toHaveBeenCalled();
			expect(mock.calls).toHaveLength(0);
			expect(queued).toHaveLength(1);
			expect(emitted.includes(queued[0])).toBe(false);

			// Real timers: the prompt path awaits timers the fake clock would gate.
			vi.useRealTimers();
			await session.prompt("Submit your result.");
			await session.waitForIdle();
			expect(mock.calls).toHaveLength(1);
			const request = mock.calls[0]!.context.messages.map(message =>
				typeof message.content === "string"
					? message.content
					: message.content.map(part => (part.type === "text" ? part.text : "")).join(""),
			);
			expect(request.some(text => text.includes("Submit your result."))).toBe(true);
			expect(request.some(text => text.includes("Also check the README."))).toBe(true);
			// The run reports the queued message object itself as it takes it.
			expect(emitted.includes(queued[0])).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it("starts no turn for a next-run steer when the session aborts", async () => {
		vi.useFakeTimers();
		try {
			const { session } = harness.create({ messages: [userMessage("hello"), assistantMessage()] });
			const continueSpy = vi.spyOn(session.agent, "continue").mockImplementation(async () => {
				session.agent.clearAllQueues();
			});

			await session.prompt("Also check the README.", {
				streamingBehavior: "steer",
				idleSteer: { queueId: "readme", onTaken: () => {}, onHeld: () => {} },
			});
			await session.abort();
			vi.advanceTimersByTime(200);
			await session.waitForIdle();

			expect(continueSpy).not.toHaveBeenCalled();
			// Still waiting for the next run, and its sender can take it back.
			expect(session.removeQueuedMessage("Also check the README.", "steering")).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});
});
