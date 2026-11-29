import { describe, expect, it, vi } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { cfgSpeechEnabled, cfgSpeechMode } from "@oh-my-pi/pi-coding-agent/tts/settings";
import { vocalizer } from "@oh-my-pi/pi-coding-agent/tts/vocalizer";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { assistant, sessionEvent, useEventControllerEnv } from "./helpers/t-coding-agen-1";

function messageUpdate(text: string) {
	return sessionEvent("message_update", {
		message: assistant(text),
		assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text, partial: assistant(text) },
	});
}

/** A streaming context whose controller is subscribed to the session, as in interactive mode. */
function createStreamingFixture() {
	const listeners: Array<(event: AgentSessionEvent) => void> = [];
	const ctx = createInteractiveModeContext({
		session: {
			isStreaming: true,
			subscribe: listener => {
				listeners.push(listener);
				return () => {};
			},
		},
	});
	ctx.streaming = ctx.presentAssistant();
	new EventController(ctx).subscribeToAgent();
	return {
		ctx,
		// One streaming rebuild per handled update.
		draws: vi.spyOn(ctx, "noteDisplayableThinkingContent"),
		emit: (...events: AgentSessionEvent[]) => {
			for (const event of events) for (const listener of listeners) void listener(event);
		},
		shownText: () => (ctx.streamingMessage as AssistantMessage | undefined)?.content,
	};
}

async function flushMicrotasks(): Promise<void> {
	for (let i = 0; i < 12; i++) await Promise.resolve();
}

describe("EventController message_update coalescing", () => {
	useEventControllerEnv({ fakeTimers: true });

	it("runs the streaming rebuild once per window instead of once per delta, applying the latest snapshot", async () => {
		const { draws, emit, shownText } = createStreamingFixture();

		emit(...["tok1", "tok1 tok2", "tok1 tok2 tok3"].map(messageUpdate));
		vi.advanceTimersByTime(32);
		expect(draws).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		await flushMicrotasks();

		expect(draws).toHaveBeenCalledTimes(1);
		expect(shownText()).toEqual([{ type: "text", text: "tok1 tok2 tok3" }]);

		emit(messageUpdate("tok1 tok2 tok3 tok4"), messageUpdate("tok1 tok2 tok3 tok4 tok5"));
		vi.advanceTimersByTime(33);
		await flushMicrotasks();

		expect(draws).toHaveBeenCalledTimes(2);
		expect(shownText()).toEqual([{ type: "text", text: "tok1 tok2 tok3 tok4 tok5" }]);
	});

	it("flushes the pending snapshot before a subsequent non-update event", () => {
		const { emit, shownText } = createStreamingFixture();

		emit(
			messageUpdate("tok1"),
			messageUpdate("tok1 tok2"),
			sessionEvent("message_end", { message: assistant("tok1 tok2") }),
		);

		expect(shownText()).toEqual([{ type: "text", text: "tok1 tok2" }]);
	});

	it("speaks every delta exactly once even when intermediate snapshots are coalesced away", async () => {
		const { emit } = createStreamingFixture();
		const pushDelta = vi.spyOn(vocalizer, "pushDelta");
		cfgSpeechEnabled.set(settings, true);
		cfgSpeechMode.set(settings, "assistant");

		emit(...["one ", "one two ", "one two three "].map(messageUpdate));
		vi.advanceTimersByTime(33);
		await flushMicrotasks();

		expect(pushDelta.mock.calls).toEqual([["one "], ["one two "], ["one two three "]]);
	});

	it("dispatches events queued behind an in-flight window flush strictly one after another", async () => {
		// The coalesced flush fires from a timer, outside AgentSession's dispatch, so events landing mid-flush must
		// chain onto the current tail: neither run alongside the flush nor resume in parallel once it settles.
		const { ctx, emit } = createStreamingFixture();
		ctx.isInitialized = false;
		const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		let initCalls = 0;
		ctx.init = vi.fn(async () => {
			initCalls += 1;
			await gates[initCalls - 1]?.promise;
		});

		emit(messageUpdate("tok1"));
		vi.advanceTimersByTime(33); // window fires; flush suspends on gate 1
		const end = sessionEvent("message_end", { message: assistant("tok1") });
		emit(end, end);
		await flushMicrotasks();
		expect(initCalls).toBe(1);

		gates[0]!.resolve();
		await flushMicrotasks();
		expect(initCalls).toBe(2);

		gates[1]!.resolve();
		await flushMicrotasks();
		expect(initCalls).toBe(3);
	});
});
