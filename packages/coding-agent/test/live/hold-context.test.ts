import { afterEach, expect, test, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LiveSessionController, type LiveSessionControllerOptions } from "@oh-my-pi/pi-coding-agent/live/controller";
import type { LiveClientMessage, LiveServerEvent } from "@oh-my-pi/pi-coding-agent/live/protocol";
import * as liveTransport from "@oh-my-pi/pi-coding-agent/live/transport";
import type { LiveTransportOptions } from "@oh-my-pi/pi-coding-agent/live/transport";
import { USER_TURN_HOLD_MS, USER_TURN_MAX_HOLD_MS } from "@oh-my-pi/pi-coding-agent/live/user-turn-gate";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

function assistant(text: string, stopReason: AssistantMessage["stopReason"]): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-codex-responses",
		provider: "openai-codex",
		model: "gpt-5.5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: 0,
	};
}

/** A live call whose realtime events and agent events the test drives; `sent` lists context the voice received. */
async function startCall(settings: Record<string, unknown> = {}) {
	let onEvent: ((event: LiveServerEvent) => void) | undefined;
	let onSession: ((event: AgentSessionEvent) => void) | undefined;
	const sent: { text: string; channel?: string }[] = [];
	// bun's spyOn types a class export's implementation as `never`; a plain constructible function suffices.
	const transportSpy = vi.spyOn(liveTransport, "LiveTransport") as unknown as {
		mockImplementation(implementation: (options: LiveTransportOptions) => object): void;
	};
	transportSpy.mockImplementation(function (options: LiveTransportOptions) {
		onEvent = options.callbacks.onEvent;
		return {
			connect: async () => {},
			setMuted: async () => {},
			send: async (message: LiveClientMessage) => {
				if (message.type !== "delegation.context.append") return;
				for (const content of message.content) sent.push({ text: content.text, channel: message.channel });
			},
			close: async () => {},
			sdpAnswer: "v=0 answer",
		};
	});
	const session = {
		modelRegistry: { authStorage: {} },
		model: { provider: "openai-codex" },
		settings: Settings.isolated(settings),
		sessionId: "s1",
		subscribe: (listener: (event: AgentSessionEvent) => void) => {
			onSession = listener;
			return () => {};
		},
		sendCustomMessage: async () => {},
	} as unknown as LiveSessionControllerOptions["session"];
	const controller = new LiveSessionController({
		session,
		extractAssistantText: message => message.content.map(part => (part.type === "text" ? part.text : "")).join(""),
		sdpOffer: "v=0 offer",
		callbacks: { onPhase: () => {}, onLevels: () => {}, onTranscript: () => {}, onTerminal: () => {} },
	});
	await controller.start();
	const live = (event: LiveServerEvent) => {
		if (!onEvent) throw new Error("live transport was not created");
		onEvent(event);
	};
	const agent = (event: AgentSessionEvent) => {
		if (!onSession) throw new Error("session was not subscribed");
		onSession(event);
	};
	// The fake clock starts after connecting: startup awaits real I/O.
	vi.useFakeTimers();
	live({
		type: "delegation.created",
		item: { type: "delegation", target: "client", id: "d1", content: [{ type: "input_text", text: "check it" }] },
	});
	return {
		controller,
		sent,
		live,
		userSays: (text: string) => live({ type: "input_transcript.added", item: { text } }),
		userDone: (transcript: string) => live({ type: "turn.done", turn: { role: "user", transcript } }),
		progress: (text: string) =>
			agent({ type: "message_end", message: assistant(text, "toolUse") } as AgentSessionEvent),
		answer: (text: string) =>
			agent({ type: "agent_end", messages: [assistant(text, "stop") as AgentMessage] } as AgentSessionEvent),
	};
}

/** Lets the controller's send chain deliver what was queued. */
async function drain(): Promise<void> {
	for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

const texts = (sent: { text: string }[]) => sent.map(entry => entry.text);

test("sends the result at once while the user is quiet", async () => {
	const call = await startCall();
	call.answer("Done.");
	await drain();
	expect(texts(call.sent)).toEqual([expect.stringContaining("Done.")]);
	await call.controller.stop();
});

test("holds progress and result while the user speaks and sends them in order after the turn", async () => {
	const call = await startCall();
	call.userSays("Also, about the");
	call.progress("Reading the file.");
	call.userSays("Also, about the server");
	call.answer("Done.");
	call.userDone("Also, about the server.");
	vi.advanceTimersByTime(USER_TURN_HOLD_MS - 1);
	await drain();
	expect(call.sent).toEqual([]);
	vi.advanceTimersByTime(1);
	await drain();
	expect(call.sent).toEqual([
		{ text: "Reading the file.", channel: "commentary" },
		{ text: expect.stringContaining("Done."), channel: undefined },
	]);
	await call.controller.stop();
});

test("sends after the cap when the user never stops speaking", async () => {
	const call = await startCall();
	call.userSays("one");
	call.answer("Done.");
	for (let elapsed = 0; elapsed < USER_TURN_MAX_HOLD_MS; elapsed += 1000) {
		await drain();
		expect(call.sent).toEqual([]);
		vi.advanceTimersByTime(1000);
		call.userSays(`one ${elapsed}`);
	}
	await drain();
	expect(texts(call.sent)).toEqual([expect.stringContaining("Done.")]);
	await call.controller.stop();
});

test("drops held context when the call ends", async () => {
	const call = await startCall();
	call.userSays("wait");
	call.answer("Done.");
	await call.controller.stop();
	vi.advanceTimersByTime(USER_TURN_MAX_HOLD_MS);
	await drain();
	expect(call.sent).toEqual([]);
});

test("the voice's own speech and a repeated final user transcript do not hold context", async () => {
	const call = await startCall();
	call.live({ type: "output_transcript.added", item: { text: "Let me check." } });
	call.live({ type: "turn.done", turn: { role: "assistant", transcript: "Let me check." } });
	call.progress("First.");
	call.userSays("hello");
	call.userDone("hello");
	vi.advanceTimersByTime(USER_TURN_HOLD_MS);
	call.userSays("hello");
	call.progress("Second.");
	await drain();
	expect(texts(call.sent)).toEqual(["First.", "Second."]);
	await call.controller.stop();
});

test("live.holdContextWhileUserSpeaks off sends at once as before", async () => {
	const call = await startCall({ "live.holdContextWhileUserSpeaks": false });
	call.userSays("still talking");
	call.answer("Done.");
	await drain();
	expect(texts(call.sent)).toEqual([expect.stringContaining("Done.")]);
	await call.controller.stop();
});
