import { afterEach, expect, test, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LiveSessionController, type LiveSessionControllerOptions } from "@oh-my-pi/pi-coding-agent/live/controller";
import type { LiveClientMessage, LiveServerEvent } from "@oh-my-pi/pi-coding-agent/live/protocol";
import { ASSISTANT_TURN_STALE_MS, ASSISTANT_TURN_TAIL_MS } from "@oh-my-pi/pi-coding-agent/live/output-activity";
import * as liveTransport from "@oh-my-pi/pi-coding-agent/live/transport";
import type { LiveTransportOptions } from "@oh-my-pi/pi-coding-agent/live/transport";
import {
	USER_TURN_HOLD_MS,
	USER_TURN_MAX_HOLD_MS,
	USER_TURN_STALE_MS,
} from "@oh-my-pi/pi-coding-agent/live/user-turn-gate";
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
async function startCall(settings: Record<string, unknown> = {}, options?: { host?: boolean }) {
	let onEvent: ((event: LiveServerEvent) => void) | undefined;
	let onSession: ((event: AgentSessionEvent) => void) | undefined;
	const sent: { type: string; text: string; channel?: string }[] = [];
	/** The request ids the voice received final answers against, in order. */
	const finalTargets: string[] = [];
	const controlResults: string[] = [];
	/** How many messages the voice had received each time the transport was closed. */
	const closedAfter: number[] = [];
	let abortedProgress = "";
	let abortedSpeech = "";
	let streaming = false;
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
				if (message.type === "control.result") controlResults.push(message.output);
				if (message.type === "response.speak") sent.push({ type: message.type, text: message.text });
				if (message.type !== "delegation.context.append" && message.type !== "session.context.append") return;
				if (message.type === "delegation.context.append" && message.channel !== "commentary") {
					finalTargets.push(message.delegation_item_id);
				}
				for (const content of message.content) {
					sent.push({ type: message.type, text: content.text, channel: message.channel });
				}
			},
			close: async () => {
				closedAfter.push(sent.length);
			},
			sdpAnswer: "v=0 answer",
		};
	});
	const session = {
		modelRegistry: { authStorage: { credentials: { hasOAuth: () => true } } },
		model: { provider: "openai-codex" },
		settings: Settings.isolated(settings),
		sessionId: "s1",
		messages: [],
		get isStreaming() {
			return streaming;
		},
		abort: async () => {
			streaming = false;
			if (abortedSpeech) {
				// Words streamed before the cancel: the abort ends that message as aborted, ahead of the run.
				const partial = assistant(abortedSpeech, "aborted");
				onSession?.({ type: "message_start", message: partial } as AgentSessionEvent);
				onSession?.({ type: "message_end", message: partial } as AgentSessionEvent);
			}
			// The aborted run ends before abort() resolves: its tool message, then an empty aborted assistant.
			onSession?.({
				type: "agent_end",
				messages: [assistant(abortedProgress, "toolUse"), assistant("", "aborted")],
			} as AgentSessionEvent);
		},
		peekPendingInvoker: () => undefined,
		sessionManager: { appendCustomEntry: () => "" },
		subscribe: (listener: (event: AgentSessionEvent) => void) => {
			onSession = listener;
			return () => {};
		},
		sendCustomMessage: async () => {},
	} as unknown as LiveSessionControllerOptions["session"];
	const controller = new LiveSessionController({
		session,
		extractAssistantText: message => message.content.map(part => (part.type === "text" ? part.text : "")).join(""),
		sdpOffer: options?.host ? undefined : "v=0 offer",
		route: options?.host ? { kind: "host" } : undefined,
		hostDevices: () => ({ inputs: [], outputs: [] }),
		callbacks: { onPhase: () => {}, onLevels: () => {}, onTranscript: () => {}, onTerminal: () => {} },
	});
	// A call that idles out needs the fake clock from the start; the others start it after connecting.
	if (options?.host) vi.useFakeTimers();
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
	if (!options?.host) vi.useFakeTimers();
	const streamMessage = (message: AssistantMessage) => {
		agent({ type: "message_start", message } as AgentSessionEvent);
		agent({ type: "message_end", message } as AgentSessionEvent);
	};
	// By default distinct per request: the same text with no caller input in between is a repeat.
	const delegate = (id: string, text = `check ${id}`) =>
		live({
			type: "delegation.created",
			item: { type: "delegation", target: "client", id, content: [{ type: "input_text", text }] },
		});
	delegate("d1");
	return {
		controller,
		sent,
		finalTargets,
		closedAfter,
		agent,
		controlResults,
		/** The progress text the aborted run still carries when it ends. */
		setAbortedProgress: (text: string) => {
			abortedProgress = text;
		},
		/** Whether the coding agent is mid-run; set after the request arrived so it is not answered as busy. */
		/** Visible words the cancelled assistant message still carries. */
		setAbortedSpeech: (text: string) => {
			abortedSpeech = text;
		},
		setStreaming: (value: boolean) => {
			streaming = value;
		},
		live,
		delegate,
		userSays: (text: string) => live({ type: "input_transcript.added", item: { text } }),
		userDone: (transcript: string) => live({ type: "turn.done", turn: { role: "user", transcript } }),
		/** The voice speaks: a transcript fragment, the only sign of it on a caller-owned audio peer. */
		assistantSays: (text: string) => live({ type: "output_transcript.added", item: { text } }),
		assistantDone: (transcript: string) => live({ type: "turn.done", turn: { role: "assistant", transcript } }),
		assistantInterrupted: (heard: string) => live({ type: "turn.interrupted", heard_text: heard }),
		streamMessage,
		progress: (text: string) => streamMessage(assistant(text, "toolUse")),
		answer: (text: string) =>
			agent({ type: "agent_end", messages: [assistant(text, "stop") as AgentMessage] } as AgentSessionEvent),
		/** An answer no request awaits: background work reporting back. */
		update: (text: string) => streamMessage(assistant(text, "stop")),
	};
}

/** Lets the controller's send chain deliver what was queued. */
async function drain(): Promise<void> {
	for (let i = 0; i < 20; i += 1) await Promise.resolve();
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
		{ type: "delegation.context.append", text: "Reading the file.", channel: "commentary" },
		{ type: "delegation.context.append", text: expect.stringContaining("Done."), channel: undefined },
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
	call.update("Background news.");
	await drain();
	expect(texts(call.sent)).toEqual([expect.stringContaining("Done."), expect.stringContaining("Background news.")]);
	await call.controller.stop();
});

test("an update is spoken at once while the user and the voice are quiet", async () => {
	const call = await startCall();
	call.answer("Done.");
	call.update("Background news.");
	await drain();
	expect(call.sent).toEqual([
		{ type: "delegation.context.append", text: expect.stringContaining("Done."), channel: undefined },
		{ type: "session.context.append", text: expect.stringContaining("Background news."), channel: "speakable" },
	]);
	await call.controller.stop();
});

test("an update is held while the user speaks and sent after the quiet window", async () => {
	const call = await startCall();
	call.answer("Done.");
	await drain();
	call.sent.length = 0;
	call.userSays("so the plan is");
	call.update("Background news.");
	vi.advanceTimersByTime(500);
	call.userSays("so the plan is to ship");
	call.userDone("So the plan is to ship.");
	vi.advanceTimersByTime(USER_TURN_HOLD_MS - 1);
	await drain();
	expect(call.sent).toEqual([]);
	vi.advanceTimersByTime(1);
	await drain();
	expect(call.sent).toEqual([
		{ type: "session.context.append", text: expect.stringContaining("Background news."), channel: "speakable" },
	]);
	await call.controller.stop();
});

test("new words of a later turn open the gate again after an earlier turn finished", async () => {
	const call = await startCall();
	call.answer("Done.");
	await drain();
	call.sent.length = 0;
	call.userSays("first question");
	call.userDone("First question.");
	vi.advanceTimersByTime(USER_TURN_HOLD_MS);
	await drain();
	// The caller starts a second turn: its partial words hold the update again.
	call.userSays("and another");
	call.update("Background news.");
	vi.advanceTimersByTime(USER_TURN_HOLD_MS);
	await drain();
	expect(call.sent).toEqual([]);
	call.userDone("And another.");
	vi.advanceTimersByTime(USER_TURN_HOLD_MS);
	await drain();
	expect(texts(call.sent)).toEqual([expect.stringContaining("Background news.")]);
	await call.controller.stop();
});

test("results, progress and updates keep their arrival order across the hold", async () => {
	const call = await startCall();
	call.userSays("hold on");
	call.progress("Reading the file.");
	call.answer("Done.");
	call.update("Background news.");
	call.userDone("Hold on.");
	vi.advanceTimersByTime(USER_TURN_HOLD_MS);
	await drain();
	expect(call.sent.map(entry => [entry.type, entry.channel])).toEqual([
		["delegation.context.append", "commentary"],
		["delegation.context.append", undefined],
		["session.context.append", "speakable"],
	]);
	await call.controller.stop();
});

test("an update waits until the voice's turn has ended, with no output levels on the call", async () => {
	const call = await startCall();
	call.answer("Done.");
	await drain();
	call.sent.length = 0;
	call.assistantSays("Let me tell you");
	call.update("Background news.");
	vi.advanceTimersByTime(ASSISTANT_TURN_STALE_MS - 1);
	await drain();
	expect(call.sent).toEqual([]);
	call.assistantSays("what I found.");
	vi.advanceTimersByTime(ASSISTANT_TURN_STALE_MS - 1);
	call.assistantDone("Let me tell you what I found.");
	vi.advanceTimersByTime(ASSISTANT_TURN_TAIL_MS - 1);
	await drain();
	expect(call.sent).toEqual([]);
	vi.advanceTimersByTime(1);
	await drain();
	expect(texts(call.sent)).toEqual([expect.stringContaining("Background news.")]);
	await call.controller.stop();
});

test("a barge-in ends the voice's turn, even when nothing of it was heard", async () => {
	const call = await startCall();
	call.answer("Done.");
	await drain();
	call.sent.length = 0;
	call.assistantSays("Let me tell you");
	call.update("Background news.");
	call.assistantInterrupted("");
	vi.advanceTimersByTime(ASSISTANT_TURN_TAIL_MS);
	await drain();
	expect(texts(call.sent)).toEqual([expect.stringContaining("Background news.")]);
	await call.controller.stop();
});

test("a voice turn that never reports its end counts as over after the stale interval", async () => {
	const call = await startCall();
	call.answer("Done.");
	await drain();
	call.sent.length = 0;
	call.assistantSays("Let me tell you");
	call.update("Background news.");
	vi.advanceTimersByTime(ASSISTANT_TURN_STALE_MS - 1);
	await drain();
	expect(call.sent).toEqual([]);
	vi.advanceTimersByTime(1);
	await drain();
	expect(texts(call.sent)).toEqual([expect.stringContaining("Background news.")]);
	await call.controller.stop();
});

test("the voice falling quiet does not release an update through an open user turn", async () => {
	const call = await startCall();
	call.answer("Done.");
	await drain();
	call.sent.length = 0;
	call.assistantSays("Let me tell you");
	call.update("Background news.");
	call.userSays("sorry, wait");
	call.assistantInterrupted("Let me");
	vi.advanceTimersByTime(ASSISTANT_TURN_TAIL_MS);
	await drain();
	expect(call.sent).toEqual([]);
	vi.advanceTimersByTime(USER_TURN_STALE_MS);
	await drain();
	expect(texts(call.sent)).toEqual([expect.stringContaining("Background news.")]);
	await call.controller.stop();
});

test("an unchanged partial transcript does not extend the user's stale deadline", async () => {
	const call = await startCall();
	call.answer("Done.");
	await drain();
	call.sent.length = 0;
	call.userSays("one two");
	call.update("Background news.");
	vi.advanceTimersByTime(USER_TURN_STALE_MS - 100);
	call.userSays("one two");
	call.userSays("two");
	vi.advanceTimersByTime(100);
	await drain();
	expect(texts(call.sent)).toEqual([expect.stringContaining("Background news.")]);
	await call.controller.stop();
});

test("new words in a partial transcript do extend the user's stale deadline", async () => {
	const call = await startCall();
	call.answer("Done.");
	await drain();
	call.sent.length = 0;
	call.userSays("one two");
	call.update("Background news.");
	vi.advanceTimersByTime(USER_TURN_STALE_MS - 100);
	call.userSays("one two three");
	vi.advanceTimersByTime(100);
	await drain();
	expect(call.sent).toEqual([]);
	vi.advanceTimersByTime(USER_TURN_STALE_MS);
	await drain();
	expect(texts(call.sent)).toEqual([expect.stringContaining("Background news.")]);
	await call.controller.stop();
});

test("a repeated request answered while the first answer is still held retargets that answer, once", async () => {
	const call = await startCall();
	call.answer("Done.");
	await drain();
	call.sent.length = 0;
	call.finalTargets.length = 0;
	call.assistantSays("Let me tell you");
	call.update("Background news.");
	call.delegate("d2", "Check the build");
	call.answer("The build is green.");
	// The same words, no caller input since: the voice's repeat, folded into the held answer.
	call.delegate("d3", "Check the build");
	await drain();
	expect(call.sent).toEqual([]);
	call.assistantDone("Let me tell you.");
	vi.advanceTimersByTime(ASSISTANT_TURN_TAIL_MS);
	await drain();
	expect(call.sent.map(entry => [entry.type, entry.text])).toEqual([
		["session.context.append", expect.stringContaining("Background news.")],
		["delegation.context.append", expect.stringContaining("The build is green.")],
	]);
	expect(call.finalTargets).toEqual(["d3"]);
	await call.controller.stop();
});

test("an abort keeps the update a finished run already produced for another agent's message", async () => {
	const call = await startCall();
	call.userSays("wait a moment");
	call.streamMessage(assistant("Fixed.", "stop"));
	call.agent({
		type: "message_end",
		message: {
			role: "custom",
			customType: "irc:incoming",
			content: "ping",
			display: true,
			attribution: "agent",
			details: { from: "peer-a", fromLabel: "Agent A" },
			timestamp: 1,
		},
	} as AgentSessionEvent);
	call.streamMessage(assistant("Reply to A.", "stop"));
	call.setStreaming(true);
	call.live({ type: "control.requested", call_id: "c1", control: { action: "abort" } });
	await drain();
	call.userDone("Wait a moment.");
	vi.advanceTimersByTime(USER_TURN_MAX_HOLD_MS);
	await drain();
	// The aborted request's own answer is dropped; A's reply, with its label, stays.
	expect(call.sent.map(entry => [entry.type, entry.text])).toEqual([
		["session.context.append", expect.stringContaining("after a message from Agent A")],
	]);
	expect(call.sent[0]?.text).toContain("Reply to A.");
	await call.controller.stop();
});

test("an abort never sends the answer it cancels, even when nothing holds it back", async () => {
	const call = await startCall();
	call.streamMessage(assistant("Fixed.", "stop"));
	call.agent({
		type: "message_end",
		message: {
			role: "custom",
			customType: "irc:incoming",
			content: "ping",
			display: true,
			attribution: "agent",
			details: { from: "peer-a", fromLabel: "Agent A" },
			timestamp: 1,
		},
	} as AgentSessionEvent);
	call.streamMessage(assistant("Reply to A.", "stop"));
	call.setStreaming(true);
	call.live({ type: "control.requested", call_id: "c1", control: { action: "abort" } });
	await drain();
	expect(call.finalTargets).toEqual([]);
	expect(call.sent.map(entry => entry.type)).toEqual(["session.context.append"]);
	expect(call.sent[0]?.text).toContain("Reply to A.");
	await call.controller.stop();
});

test("aborting foreign work keeps the answered request replayable for its repeat", async () => {
	const call = await startCall();
	call.answer("Done.");
	await drain();
	expect(call.finalTargets).toEqual(["d1"]);
	// An independent run (another agent's task) is cancelled; no request of the voice is involved.
	call.setStreaming(true);
	call.live({ type: "control.requested", call_id: "c1", control: { action: "abort" } });
	await drain();
	// The voice repeats d1's words with no caller input: answered again at once, no second agent job.
	call.delegate("d2", "check d1");
	await drain();
	expect(call.finalTargets).toEqual(["d1", "d2"]);
	await call.controller.stop();
});

test("a result arriving while an update waits for the voice does not overtake it", async () => {
	const call = await startCall();
	call.answer("Done.");
	await drain();
	call.sent.length = 0;
	call.assistantSays("Let me tell you");
	call.update("Background news.");
	call.delegate("d2");
	call.answer("Second result.");
	await drain();
	expect(call.sent).toEqual([]);
	call.assistantDone("Let me tell you.");
	vi.advanceTimersByTime(ASSISTANT_TURN_TAIL_MS);
	await drain();
	expect(call.sent.map(entry => [entry.type, entry.text])).toEqual([
		["session.context.append", expect.stringContaining("Background news.")],
		["delegation.context.append", expect.stringContaining("Second result.")],
	]);
	await call.controller.stop();
});

test("an update is sent after the cap when the voice never falls quiet", async () => {
	const call = await startCall();
	call.answer("Done.");
	await drain();
	call.sent.length = 0;
	call.assistantSays("word 0");
	call.update("Background news.");
	for (let elapsed = 0; elapsed < USER_TURN_MAX_HOLD_MS; elapsed += 1000) {
		await drain();
		expect(call.sent).toEqual([]);
		vi.advanceTimersByTime(1000);
		call.assistantSays(`word ${elapsed}`);
	}
	await drain();
	expect(texts(call.sent)).toEqual([expect.stringContaining("Background news.")]);
	await call.controller.stop();
});

test("progress held for an aborted request is dropped, the abort confirmation goes out at once", async () => {
	const call = await startCall();
	call.setStreaming(true);
	call.userSays("wait a moment");
	call.progress("Reading the file.");
	call.live({ type: "control.requested", call_id: "c1", control: { action: "abort" } });
	await drain();
	expect(call.controlResults).toEqual(["Aborted the running agent task."]);
	call.userDone("Wait a moment.");
	vi.advanceTimersByTime(USER_TURN_MAX_HOLD_MS);
	await drain();
	expect(call.sent).toEqual([]);
	await call.controller.stop();
});

test("an update after the abort is still sent while the aborted progress stays out", async () => {
	const call = await startCall();
	call.setStreaming(true);
	call.userSays("wait a moment");
	call.progress("Reading the file.");
	call.live({ type: "control.requested", call_id: "c1", control: { action: "abort" } });
	await drain();
	call.update("Background news.");
	call.userDone("Wait a moment.");
	vi.advanceTimersByTime(USER_TURN_HOLD_MS);
	await drain();
	expect(call.sent.map(entry => [entry.type, entry.text])).toEqual([
		["session.context.append", expect.stringContaining("Background news.")],
	]);
	await call.controller.stop();
});

test("an abort ending the run does not speak held progress as a final answer", async () => {
	const call = await startCall({ "live.endpoint": "http://127.0.0.1:1/v1" });
	call.setStreaming(true);
	call.setAbortedProgress("Reading the file.");
	call.userSays("wait a moment");
	call.progress("Reading the file.");
	call.live({ type: "control.requested", call_id: "c1", control: { action: "abort" } });
	await drain();
	expect(call.controlResults).toEqual(["Aborted the running agent task."]);
	call.userDone("Wait a moment.");
	vi.advanceTimersByTime(USER_TURN_MAX_HOLD_MS);
	await drain();
	expect(call.sent).toEqual([]);
	await call.controller.stop();
});

test("words cut off by an abort are not announced as an update, a later real update still is", async () => {
	const call = await startCall({ "live.endpoint": "http://127.0.0.1:1/v1" });
	call.setStreaming(true);
	call.setAbortedSpeech("I will delete the");
	call.userSays("stop");
	call.live({ type: "control.requested", call_id: "c1", control: { action: "abort" } });
	await drain();
	expect(call.controlResults).toEqual(["Aborted the running agent task."]);
	call.update("Real news.");
	call.userDone("Stop.");
	vi.advanceTimersByTime(USER_TURN_HOLD_MS);
	await drain();
	expect(texts(call.sent)).toEqual([expect.stringContaining("Real news.")]);
	await call.controller.stop();
});

test("an idle stop waits for held context instead of dropping it", async () => {
	const call = await startCall({ "live.idleStopMinutes": 1 }, { host: true });
	call.answer("Done.");
	await drain();
	call.sent.length = 0;
	vi.advanceTimersByTime(59_500);
	// An empty user turn is no sign of use, but it opens the gate; the update arrives while it is open.
	call.userDone("");
	vi.advanceTimersByTime(100);
	call.update("Background news.");
	// The idle deadline passes with the update still held.
	vi.advanceTimersByTime(400);
	await drain();
	expect(call.controller.endedIdleAfterMinutes).toBeUndefined();
	vi.advanceTimersByTime(300);
	await drain();
	expect(call.controller.endedIdleAfterMinutes).toBeUndefined();
	expect(call.sent).toEqual([
		{ type: "session.context.append", text: expect.stringContaining("Background news."), channel: "speakable" },
	]);
	await call.controller.stop();
});

test("an idle stop is deferred once to deliver held context, then the call ends even if more is held", async () => {
	const call = await startCall({ "live.idleStopMinutes": 1 }, { host: true });
	call.answer("Done.");
	await drain();
	call.sent.length = 0;
	vi.advanceTimersByTime(59_500);
	call.userDone("");
	vi.advanceTimersByTime(100);
	call.update("First news.");
	// The deadline passes: the held update is flushed at once, the stop waits one short step.
	vi.advanceTimersByTime(400);
	await drain();
	expect(call.controller.endedIdleAfterMinutes).toBeUndefined();
	expect(texts(call.sent)).toEqual([expect.stringContaining("First news.")]);
	// More context keeps arriving behind an open gate, none of it a sign of use.
	call.userDone("");
	call.update("Second news.");
	vi.advanceTimersByTime(USER_TURN_HOLD_MS);
	await drain();
	// The second wake delivers what is held and only then ends the call; it is not deferred again.
	expect(call.controller.endedIdleAfterMinutes).toBe(1);
	expect(texts(call.sent)).toEqual([expect.stringContaining("First news."), expect.stringContaining("Second news.")]);
	expect(call.closedAfter).toEqual([2]);
});

test("the run's end alone moves the idle deadline, so a held final does not meet the original one", async () => {
	const call = await startCall({ "live.idleStopMinutes": 1 }, { host: true });
	// d1 has been pending since the start (a sign of use at 0 s); nothing else counts as use before the run ends.
	vi.advanceTimersByTime(59_500);
	call.userDone("");
	vi.advanceTimersByTime(100);
	// Only `agent_end` is a sign of use now: without it the call would end at 60 s, with it at 119.6 s.
	call.answer("Done.");
	vi.advanceTimersByTime(USER_TURN_HOLD_MS);
	await drain();
	expect(texts(call.sent)).toEqual([expect.stringContaining("Done.")]);
	vi.advanceTimersByTime(119_500 - 60_300);
	await drain();
	expect(call.controller.endedIdleAfterMinutes).toBeUndefined();
	vi.advanceTimersByTime(100);
	await drain();
	expect(call.controller.endedIdleAfterMinutes).toBe(1);
	expect(call.closedAfter).toEqual([1]);
});

test("a busy run's held final is sent before the idle stop, then held context at the second wake", async () => {
	const call = await startCall({ "live.idleStopMinutes": 1 }, { host: true });
	call.answer("Done.");
	await drain();
	call.sent.length = 0;
	// A request arrives mid-run (a sign of use at 0.1 s). The running agent holds the call for three idle
	// periods, until 180.1 s; the reply is sent without the run ending, so it is no sign of use.
	vi.advanceTimersByTime(100);
	call.setStreaming(true);
	call.live({
		type: "delegation.created",
		item: {
			type: "delegation",
			target: "client",
			id: "d2",
			content: [{ type: "input_text", text: "second request" }],
		},
	});
	vi.advanceTimersByTime(179_400);
	call.userDone("");
	vi.advanceTimersByTime(100);
	// The final of the still running request is held behind the open gate when the hold ends.
	call.update("Busy reply.");
	vi.advanceTimersByTime(500);
	await drain();
	expect(texts(call.sent)).toEqual([expect.stringContaining("Busy reply.")]);
	expect(call.finalTargets).toEqual(["d1", "d2"]);
	expect(call.controller.endedIdleAfterMinutes).toBeUndefined();
	// The single deferral is used up; context held at the second wake is still sent before the call closes.
	call.userDone("");
	vi.advanceTimersByTime(100);
	call.update("Later news.");
	vi.advanceTimersByTime(600);
	await drain();
	expect(call.controller.endedIdleAfterMinutes).toBe(1);
	expect(texts(call.sent)).toEqual([expect.stringContaining("Busy reply."), expect.stringContaining("Later news.")]);
	expect(call.closedAfter).toEqual([2]);
});

test("held updates are dropped when the call ends", async () => {
	const call = await startCall();
	call.answer("Done.");
	await drain();
	call.sent.length = 0;
	call.userSays("wait");
	call.update("Background news.");
	await call.controller.stop();
	vi.advanceTimersByTime(USER_TURN_MAX_HOLD_MS);
	await drain();
	expect(call.sent).toEqual([]);
});
