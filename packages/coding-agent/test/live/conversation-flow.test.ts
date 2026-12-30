import { afterEach, describe, expect, test, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Message } from "@oh-my-pi/pi-ai";
import { kCursorExecResolved } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LiveSessionController, type LiveSessionControllerOptions } from "@oh-my-pi/pi-coding-agent/live/controller";
import { OUTPUT_RELEASE_MS } from "@oh-my-pi/pi-coding-agent/live/output-activity";
import { cfgLiveIdleStopMinutes } from "@oh-my-pi/pi-coding-agent/live/settings";
import type { LiveServerEvent } from "@oh-my-pi/pi-coding-agent/live/protocol";
import * as liveTransport from "@oh-my-pi/pi-coding-agent/live/transport";
import type { LiveTransportOptions } from "@oh-my-pi/pi-coding-agent/live/transport";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";

afterEach(() => {
	vi.restoreAllMocks();
});

let clock = 0;

function assistant(text: string, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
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
		timestamp: ++clock,
	};
}

function textOf(message: Message): string {
	if (typeof message.content === "string") return message.content;
	let text = "";
	for (const part of message.content) if (part.type === "text") text += part.text;
	return text;
}

interface SentMessage {
	type: string;
	delegation_item_id?: string;
	channel?: string;
	content?: { text: string }[];
	state?: string;
	call_id?: string;
	output?: string;
	text?: string;
}

/** A started call over a stubbed transport and session; `server` and `emit` feed realtime and session events. */
async function startCall(
	history: AgentMessage[] = [],
	options?: {
		endpoint?: string;
		settings?: Record<string, unknown>;
		/** Called on each transport connect; the call stays connecting until the promise settles. */
		connect?: () => Promise<void>;
		/** `host` runs the call on this machine's audio (which reports levels) instead of a caller-owned peer. */
		route?: "host";
	},
) {
	let onEvent: ((event: LiveServerEvent) => void) | undefined;
	let emit: ((event: AgentSessionEvent) => void) | undefined;
	const sent: SentMessage[] = [];
	const delegated: AgentMessage[] = [];
	const controlCalls: string[] = [];
	let busy = false;
	let runActive = false;
	let previewOpen = false;
	const awaitedSends: { done: () => boolean; resolve: () => void }[] = [];
	/** `graceful` of each transport close: a graceful one collects the call's final usage. */
	const closes: boolean[] = [];
	const ended = Promise.withResolvers<Error | undefined>();
	/** The stub's own `options` parameter would shadow `startCall`'s, so the gate is captured here. */
	const connectGate = options?.connect;
	const transportSpy = vi.spyOn(liveTransport, "LiveTransport") as unknown as {
		mockImplementation(implementation: (options: LiveTransportOptions) => object): void;
	};
	let transportOptions: LiveTransportOptions | undefined;
	transportSpy.mockImplementation(function (options: LiveTransportOptions) {
		transportOptions = options;
		onEvent = options.callbacks.onEvent;
		let connected = false;
		return {
			connect: async () => {
				await connectGate?.();
				connected = true;
			},
			setMuted: async () => {},
			send: async (message: SentMessage) => {
				if (!connected) throw new Error("Live transport is not connected");
				sent.push(message);
				for (const waiter of awaitedSends) if (waiter.done()) waiter.resolve();
			},
			close: async (graceful: boolean) => {
				closes.push(graceful);
			},
			sdpAnswer: "v=0 answer",
		};
	});
	const settings = Settings.isolated({
		...(options?.endpoint ? { "live.endpoint": options.endpoint } : {}),
		...options?.settings,
	});
	const session = {
		modelRegistry: { authStorage: { credentials: { hasOAuth: () => true } } },
		model: { provider: "openai-codex" },
		settings,
		sessionId: "s1",
		messages: history,
		get isStreaming() {
			return busy;
		},
		get isRunActive() {
			return runActive;
		},
		peekPendingInvoker: () => (previewOpen ? () => undefined : undefined),
		sessionManager: { appendCustomEntry: () => "" },
		subscribe: (listener: (event: AgentSessionEvent) => void) => {
			emit = listener;
			return () => {};
		},
		sendCustomMessage: async (message: { customType: string; content: string; details?: unknown }) => {
			delegated.push({
				role: "custom",
				customType: message.customType,
				content: message.content,
				details: message.details,
				display: true,
				attribution: "agent",
				timestamp: ++clock,
			});
		},
		abort: async () => {
			controlCalls.push("abort");
			busy = false;
		},
		steer: async (text: string) => {
			controlCalls.push(`steer:${text}`);
		},
		followUp: async (text: string) => {
			controlCalls.push(`follow_up:${text}`);
		},
	} as unknown as LiveSessionControllerOptions["session"];
	const controller = new LiveSessionController({
		session,
		extractAssistantText: message => textOf(message),
		sdpOffer: options?.route === "host" ? undefined : "v=0 offer",
		route: options?.route === "host" ? { kind: "host" } : undefined,
		hostDevices: () => ({ inputs: [], outputs: [] }),
		callbacks: { onPhase: () => {}, onLevels: () => {}, onTranscript: () => {}, onTerminal: ended.resolve },
	});
	/** With `connect`, the call is still connecting when this returns; await `started` after releasing it. */
	const started = controller.start();
	if (!options?.connect) await started;
	const server = (event: LiveServerEvent) => onEvent!(event);
	return {
		controller,
		closes,
		settings,
		started,
		/** Resolves with the call's terminal error (undefined for a clean end) once it has stopped. */
		ended: ended.promise,
		sent,
		controlCalls,
		server,
		/** What the coding agent's model reads for each delegated request, in order. */
		backendSees: () => convertToLlm(delegated).map(textOf),
		/** Resolves once `count` messages went out; `stop` drops sends still queued when it begins. */
		sends: (count: number) => {
			const { promise, resolve } = Promise.withResolvers<void>();
			if (sent.length >= count) resolve();
			else awaitedSends.push({ done: () => sent.length >= count, resolve });
			return promise;
		},
		/** The run answers whatever is pending with `text` and ends. */
		reply: (text: string) => {
			emit!({ type: "agent_start" });
			const message = assistant(text);
			emit!({ type: "message_start", message });
			emit!({ type: "message_end", message });
			emit!({ type: "agent_end", messages: [message] });
		},
		/** Queues an unclaimed update behind every final and resolves once it reached the transport. */
		flush: () => {
			const marker = "Unrelated background note.";
			const reached = () => sent.some(message => message.content?.some(part => part.text.includes(marker)));
			const { promise, resolve } = Promise.withResolvers<void>();
			awaitedSends.push({ done: reached, resolve });
			const message = assistant(marker);
			emit!({ type: "message_start", message });
			emit!({ type: "message_end", message });
			return promise;
		},
		emit: (event: AgentSessionEvent) => emit!(event),
		/** Options the call opened its transport with. */
		transportOptions: () => transportOptions,
		/** Whether a tool preview still awaits its resolve or reject. */
		setPreviewOpen: (value: boolean) => {
			previewOpen = value;
		},
		/** Whether the coding agent is mid-run when the next request arrives. */
		setBusy: (value: boolean) => {
			busy = value;
		},
		/** Whether a run is open, including one paused on background work. */
		setRunActive: (value: boolean) => {
			runActive = value;
		},
		/** Streams one complete assistant message. */
		answer: (message: AssistantMessage) => {
			emit!({ type: "message_start", message });
			emit!({ type: "message_end", message });
		},
		turn: (role: "user" | "assistant", transcript: string) =>
			server({ type: "turn.done", turn: { role, transcript } }),
		delegate: (id: string, text: string) =>
			server({
				type: "delegation.created",
				item: { type: "delegation", target: "client", id, content: [{ type: "input_text", text }] },
			}),
	};
}

describe("live delegation context", () => {
	test("the backend reads the spoken exchange a bare answer replies to, without the answer repeated", async () => {
		const call = await startCall();
		call.turn("assistant", "Keeping your custom kvd, then?");
		call.turn("user", "Yes.");
		call.delegate("d1", "Yes");

		const [request] = call.backendSees();
		expect(request).toContain("You (spoken): Keeping your custom kvd, then?");
		expect(request).not.toContain("User: Yes");
		expect(request?.endsWith("Yes")).toBe(true);
		await call.controller.stop();
	});

	test("a request turn finishing after its delegation stays out of the next request's context", async () => {
		const call = await startCall();
		call.delegate("d1", "Yes, ask");
		call.turn("user", "Yes, ask.");
		call.turn("assistant", "Sure, one moment.");
		call.turn("user", "Use the staging branch.");
		call.delegate("d2", "Use the staging branch");

		const [first, second] = call.backendSees();
		expect(first).not.toContain("You (spoken)");
		expect(second).toContain("You (spoken): Sure, one moment.");
		expect(second).not.toContain("User: Yes, ask");
		expect(second).not.toContain("User: Use the staging branch");
		await call.controller.stop();
	});
});

describe("live answer delivery", () => {
	test("two requests in one run: each gets its own answer, once", async () => {
		const call = await startCall();
		call.delegate("d1", "Yes, ask");
		call.emit({ type: "agent_start" });
		const first = assistant("Which port should it use?");
		call.emit({ type: "message_start", message: first });
		// The second request steers the same run while the first answer streams.
		call.delegate("d2", "Yes, I'm waiting for the message");
		call.emit({ type: "message_end", message: first });
		const second = assistant("Still here; which port?");
		call.emit({ type: "message_start", message: second });
		call.emit({ type: "message_end", message: second });
		call.emit({ type: "agent_end", messages: [first, second] });
		call.emit({ type: "agent_end", messages: [first, second] });
		await call.sends(2);
		await call.controller.stop();

		const finals = call.sent
			.filter(message => message.type === "delegation.context.append" && message.channel === undefined)
			.map(message => [message.delegation_item_id, message.content?.[0]?.text]);
		expect(finals).toEqual([
			["d1", expect.stringContaining("Which port should it use?")],
			["d2", expect.stringContaining("Still here; which port?")],
		]);
	});
});

describe("live answers to input injected mid-run", () => {
	/** One entry per frame sent, in order: its kind, the delegation it belongs to, and its text. */
	const wire = (sent: SentMessage[]) =>
		sent
			.filter(message => message.type !== "session.close")
			.map(message => {
				const kind = message.type === "session.context.append" ? "update" : (message.channel ?? "final");
				return [kind, message.delegation_item_id ?? "-", message.content?.[0]?.text];
			});
	/** Lets frames still queued behind the awaited ones go out, so a negative assertion can fail. */
	const settle = () => Bun.sleep(0);
	/** What the session receives when another agent messages it. */
	const peerMessage = (text: string): AgentMessage => ({
		role: "custom",
		customType: "irc:incoming",
		content: text,
		display: true,
		attribution: "agent",
		timestamp: ++clock,
	});
	/** A prompt the user typed while the run was streaming. */
	const steer = (text: string): AgentMessage => {
		const message = { role: "user", content: text, attribution: "user", steering: true, timestamp: ++clock };
		return message as AgentMessage;
	};
	/** A prompt queued as a follow-up: independent input, not a steer of the running request. */
	const followUp = (text: string): AgentMessage => ({
		role: "user",
		content: text,
		attribution: "user",
		timestamp: ++clock,
	});
	const inject = (call: { emit: (event: AgentSessionEvent) => void }, message: AgentMessage) => {
		call.emit({ type: "message_start", message });
		call.emit({ type: "message_end", message });
	};
	const paused = (message: AssistantMessage): AssistantMessage => ({
		...message,
		stopDetails: { type: "pause_turn" },
	});

	test("a second final message after a peer's message is an update sent after the answer", async () => {
		const call = await startCall();
		call.delegate("d1", "Check the deploy status");
		call.emit({ type: "agent_start" });
		const answer = assistant("The deploy finished cleanly.");
		call.answer(answer);
		const peer = peerMessage("Worker B reports: cache warmed.");
		inject(call, peer);
		const status = assistant("Noted, the cache is warm.");
		call.answer(status);
		call.emit({ type: "agent_end", messages: [answer, peer, status] });
		await call.sends(2);
		await settle();
		await call.controller.stop();

		expect(wire(call.sent)).toEqual([
			["final", "d1", expect.stringContaining("The deploy finished cleanly.")],
			["update", "-", expect.stringContaining("Noted, the cache is warm.")],
		]);
	});

	test("a short status sentence after the answer does not replace it", async () => {
		const call = await startCall();
		call.delegate("d1", "Summarise the migration plan");
		call.emit({ type: "agent_start" });
		const answer = assistant("The plan has three steps: schema, backfill, cutover.");
		const status = assistant("Waiting on the other agents.");
		call.answer(answer);
		call.answer(status);
		call.emit({ type: "agent_end", messages: [answer, status] });
		await call.sends(2);
		await settle();
		await call.controller.stop();

		expect(wire(call.sent)).toEqual([
			["final", "d1", expect.stringContaining("three steps")],
			["update", "-", expect.stringContaining("Waiting on the other agents.")],
		]);
	});

	test("a reply to the user steering the run is an update; the first answer stays (accepted tradeoff)", async () => {
		const call = await startCall();
		call.delegate("d1", "Summarise the migration plan");
		call.emit({ type: "agent_start" });
		const answer = assistant("The plan has three steps.");
		call.answer(answer);
		const typed = steer("Only the first step, please.");
		inject(call, typed);
		const refined = assistant("Step one is the schema change.");
		call.answer(refined);
		call.emit({ type: "agent_end", messages: [answer, typed, refined] });
		await call.sends(2);
		await settle();
		await call.controller.stop();

		expect(wire(call.sent)).toEqual([
			["final", "d1", expect.stringContaining("The plan has three steps.")],
			["update", "-", expect.stringContaining("Step one is the schema change.")],
		]);
	});

	test("a queued follow-up reply is an update; the first answer stays", async () => {
		const call = await startCall();
		call.delegate("d1", "Summarise the migration plan");
		call.emit({ type: "agent_start" });
		const answer = assistant("The plan has three steps.");
		call.answer(answer);
		inject(call, followUp("Unrelated: what is the weather?"));
		const other = assistant("Sunny.");
		call.answer(other);
		call.emit({ type: "agent_end", messages: [answer, other] });
		await call.sends(2);
		await settle();
		await call.controller.stop();

		expect(wire(call.sent)).toEqual([
			["final", "d1", expect.stringContaining("The plan has three steps.")],
			["update", "-", expect.stringContaining("Sunny.")],
		]);
	});

	test("a progress message of a paused turn is not the answer or an update", async () => {
		const call = await startCall();
		call.delegate("d1", "Scan the repo");
		call.emit({ type: "agent_start" });
		const progress = paused(assistant("Scanning the repo first."));
		const done = assistant("All done, nothing found.");
		call.answer(progress);
		call.answer(done);
		call.emit({ type: "agent_end", messages: [progress, done] });
		await call.sends(2);
		await settle();
		await call.controller.stop();

		expect(wire(call.sent)).toEqual([
			["commentary", "d1", "Scanning the repo first."],
			["final", "d1", expect.stringContaining("All done, nothing found.")],
		]);
	});

	test("an answer the session redoes after a pause stays the answer, the redo follows as an update", async () => {
		const call = await startCall();
		call.delegate("d1", "Summarise the migration plan");
		call.emit({ type: "agent_start" });
		const first = assistant("The plan is cut o", "length");
		call.answer(first);
		call.emit({ type: "agent_pause", messages: [first], yielded: false, awaiting: false });
		const redo = assistant("The plan has three steps.");
		call.answer(redo);
		call.emit({ type: "agent_end", messages: [first, redo] });
		await call.sends(2);
		await settle();
		await call.controller.stop();

		expect(wire(call.sent)).toEqual([
			["final", "d1", expect.stringContaining("The plan is cut o")],
			["update", "-", expect.stringContaining("The plan has three steps.")],
		]);
	});

	test("an answer kept across a pause goes out when the next request's reply starts", async () => {
		const call = await startCall();
		call.delegate("d1", "Summarise the migration plan");
		call.emit({ type: "agent_start" });
		const first = assistant("The plan has three steps.");
		call.answer(first);
		call.emit({ type: "agent_pause", messages: [first], yielded: false, awaiting: false });
		call.setBusy(true);
		call.delegate("d2", "And the rollback plan?");
		const reply = assistant("Rollback is one command.");
		call.answer(reply);
		call.emit({ type: "agent_end", messages: [first, reply] });
		await call.sends(2);
		await settle();
		await call.controller.stop();

		expect(wire(call.sent)).toEqual([
			["final", "d1", expect.stringContaining("The plan has three steps.")],
			["final", "d2", expect.stringContaining("Rollback is one command.")],
		]);
	});

	test("a later message before a pause and the redo after it are both updates after the first answer", async () => {
		const call = await startCall();
		call.delegate("d1", "Check the deploy status");
		call.emit({ type: "agent_start" });
		const answer = assistant("The deploy finished cleanly.");
		call.answer(answer);
		const peer = peerMessage("Worker B reports: cache warmed.");
		inject(call, peer);
		const blocked = assistant("Draft status a stop hook blocks.");
		call.answer(blocked);
		call.emit({ type: "agent_pause", messages: [answer, peer, blocked], yielded: false, awaiting: false });
		const redo = assistant("Cache is warm.");
		call.answer(redo);
		call.emit({ type: "agent_end", messages: [answer, peer, blocked, redo] });
		await call.sends(3);
		await settle();
		await call.controller.stop();

		expect(wire(call.sent)).toEqual([
			["final", "d1", expect.stringContaining("The deploy finished cleanly.")],
			["update", "-", expect.stringContaining("Draft status a stop hook blocks.")],
			["update", "-", expect.stringContaining("Cache is warm.")],
		]);
	});

	test("an answer kept across a pause whose continuation never starts is delivered at the run's end", async () => {
		const call = await startCall();
		call.delegate("d1", "Summarise the migration plan");
		call.emit({ type: "agent_start" });
		const draft = assistant("The plan has three steps.");
		call.answer(draft);
		call.emit({ type: "agent_pause", messages: [draft], yielded: false, awaiting: false });
		call.emit({ type: "agent_end", messages: [draft] });
		call.delegate("d2", "Which port?");
		call.emit({ type: "agent_start" });
		const port = assistant("Port 8080.");
		call.answer(port);
		call.emit({ type: "agent_end", messages: [port] });
		await call.sends(2);
		await settle();
		await call.controller.stop();

		expect(wire(call.sent)).toEqual([
			["final", "d1", expect.stringContaining("The plan has three steps.")],
			["final", "d2", expect.stringContaining("Port 8080.")],
		]);
	});

	test("a failed attempt the loop retries is never an answer", async () => {
		const call = await startCall();
		call.delegate("d1", "Scan the repo");
		call.emit({ type: "agent_start" });
		const failed = assistant("<|channel|>garbled protocol text", "error");
		const clean = assistant("Nothing found.");
		call.answer(failed);
		call.answer(clean);
		call.emit({ type: "agent_end", messages: [clean] });
		await call.sends(1);
		await settle();
		await call.controller.stop();

		expect(wire(call.sent)).toEqual([["final", "d1", expect.stringContaining("Nothing found.")]]);
	});

	test("progress left at the end of a run is not repeated as the answer", async () => {
		const call = await startCall();
		call.delegate("d1", "Scan the repo");
		call.emit({ type: "agent_start" });
		const progress = paused(assistant("Still scanning."));
		call.answer(progress);
		call.emit({ type: "agent_end", messages: [progress] });
		call.delegate("d2", "Which port?");
		call.emit({ type: "agent_start" });
		const port = assistant("Port 8080.");
		call.answer(port);
		call.emit({ type: "agent_end", messages: [port] });
		await call.sends(2);
		await settle();
		await call.controller.stop();

		expect(wire(call.sent)).toEqual([
			["commentary", "d1", "Still scanning."],
			["final", "d2", expect.stringContaining("Port 8080.")],
		]);
	});

	test("a tool call Cursor already ran does not make the message progress", async () => {
		const call = await startCall();
		call.delegate("d1", "Which port?");
		call.emit({ type: "agent_start" });
		const part = { type: "toolCall", id: "c1", name: "read", arguments: {} };
		Object.defineProperty(part, kCursorExecResolved, { value: true });
		const answer = assistant("Port 8080.");
		answer.content.push(part as AssistantMessage["content"][number]);
		call.answer(answer);
		call.emit({ type: "agent_end", messages: [answer] });
		await call.sends(1);
		await settle();
		await call.controller.stop();

		expect(wire(call.sent)).toEqual([["final", "d1", expect.stringContaining("Port 8080.")]]);
	});

	test("a pause that retries an empty attempt leaves the held answer alone", async () => {
		const call = await startCall();
		call.delegate("d1", "Check the deploy status");
		call.emit({ type: "agent_start" });
		const answer = assistant("The deploy finished cleanly.");
		call.answer(answer);
		const typed = followUp("Anything else?");
		inject(call, typed);
		const empty = assistant("");
		call.answer(empty);
		call.emit({ type: "agent_pause", messages: [answer, typed, empty], yielded: false, awaiting: false });
		const retried = assistant("No, that is all.");
		call.answer(retried);
		call.emit({ type: "agent_end", messages: [answer, typed, empty, retried] });
		await call.sends(2);
		await settle();
		await call.controller.stop();

		expect(wire(call.sent)).toEqual([
			["final", "d1", expect.stringContaining("The deploy finished cleanly.")],
			["update", "-", expect.stringContaining("No, that is all.")],
		]);
	});

	test("without a request, a stalled stream's kept text and its continuation are both told", async () => {
		const call = await startCall();
		call.emit({ type: "agent_start" });
		const first = assistant("Here is the first half of the answ", "error");
		const rest = assistant("er, and the second half.");
		call.answer(first);
		call.answer(rest);
		call.emit({ type: "agent_end", messages: [first, rest] });
		await call.sends(2);
		await settle();
		await call.controller.stop();

		expect(wire(call.sent)).toEqual([
			["update", "-", expect.stringContaining("first half of the answ")],
			["update", "-", expect.stringContaining("second half.")],
		]);
	});

	test("text-only stop while a tool preview is open is progress; the answer comes after the forced resolve", async () => {
		const call = await startCall();
		call.delegate("d1", "Rename the helper");
		call.emit({ type: "agent_start" });
		call.setPreviewOpen(true);
		call.answer(assistant("I'll get to it later."));
		call.setPreviewOpen(false);
		const done = assistant("Renamed it.");
		call.answer(done);
		call.emit({ type: "agent_end", messages: [done] });
		await call.sends(2);
		await settle();
		await call.controller.stop();

		expect(wire(call.sent)).toEqual([
			["commentary", "d1", "I'll get to it later."],
			["final", "d1", expect.stringContaining("Renamed it.")],
		]);
	});

	test("text left over when the loop gives up on an open preview is still delivered", async () => {
		const call = await startCall();
		call.delegate("d1", "Rename the helper");
		call.emit({ type: "agent_start" });
		call.setPreviewOpen(true);
		const later = assistant("I'll get to it later.");
		call.answer(later);
		call.emit({ type: "agent_end", messages: [later] });
		await call.sends(2);
		await settle();
		await call.controller.stop();

		expect(wire(call.sent)).toEqual([
			["commentary", "d1", "I'll get to it later."],
			["final", "d1", expect.stringContaining("I'll get to it later.")],
		]);
	});

	test("a pause the model yields at still delivers the answer at once", async () => {
		const call = await startCall();
		call.delegate("d1", "Run the suite");
		call.emit({ type: "agent_start" });
		const answer = assistant("Started the suite.");
		call.answer(answer);
		call.emit({ type: "agent_pause", messages: [answer], yielded: true, awaiting: true });
		await call.sends(1);
		await call.controller.stop();

		expect(wire(call.sent)).toEqual([["final", "d1", expect.stringContaining("Started the suite.")]]);
	});

	test("a continuation for an unrelated notice or queued follow-up still delivers the answer", async () => {
		const call = await startCall();
		call.delegate("d1", "Run the suite");
		call.emit({ type: "agent_start" });
		const answer = assistant("The suite passed.");
		call.answer(answer);
		// The session reminds the model of leftover processes; the answer it gave stays valid.
		call.emit({ type: "agent_pause", messages: [answer], yielded: false, awaiting: false });
		const reply = assistant("Two dev servers are still running.");
		call.answer(reply);
		call.emit({ type: "agent_end", messages: [answer, reply] });
		await call.sends(2);
		await settle();
		await call.controller.stop();

		expect(wire(call.sent)).toEqual([
			["final", "d1", expect.stringContaining("The suite passed.")],
			["update", "-", expect.stringContaining("Two dev servers are still running.")],
		]);
	});

	test("a terminal failed attempt with partial text is never sent from the end snapshot", async () => {
		const call = await startCall();
		call.delegate("d1", "Scan the repo");
		call.emit({ type: "agent_start" });
		const failed = assistant("Half an answer before the provider", "error");
		call.emit({ type: "agent_end", messages: [failed] });
		call.delegate("d2", "Which port?");
		call.emit({ type: "agent_start" });
		const port = assistant("Port 8080.");
		call.answer(port);
		call.emit({ type: "agent_end", messages: [port] });
		await call.sends(1);
		await settle();
		await call.controller.stop();

		expect(wire(call.sent)).toEqual([["final", "d2", expect.stringContaining("Port 8080.")]]);
	});

	test("a busy run's commentary-only paused turn is progress, its next reply is the final", async () => {
		const call = await startCall();
		call.delegate("d1", "Fix the flaky login test");
		call.emit({ type: "agent_start" });
		call.setBusy(true);
		call.delegate("d2", "Which port does it use?");
		call.answer(paused(assistant("Scanning the repo.")));
		call.answer(assistant("It uses port 8080."));
		await call.sends(2);
		await settle();
		await call.controller.stop();

		expect(wire(call.sent)).toEqual([
			["commentary", "d2", "Scanning the repo."],
			["final", "d2", expect.stringContaining("It uses port 8080.")],
		]);
	});

	test("a new request arriving while the second message streams still gets the first answer", async () => {
		const call = await startCall();
		call.delegate("d1", "Check the deploy status");
		call.emit({ type: "agent_start" });
		const answer = assistant("The deploy finished cleanly.");
		call.answer(answer);
		const peer = peerMessage("Worker B reports: cache warmed.");
		inject(call, peer);
		const status = assistant("Noted, the cache is warm.");
		call.emit({ type: "message_start", message: status });
		call.setBusy(true);
		call.delegate("d2", "And the staging deploy?");
		call.emit({ type: "message_end", message: status });
		await call.sends(2);
		await settle();
		await call.controller.stop();

		expect(wire(call.sent)).toEqual([
			["final", "d1", expect.stringContaining("The deploy finished cleanly.")],
			["update", "-", expect.stringContaining("Noted, the cache is warm.")],
		]);
	});

	test("a single answer per run is delivered as before", async () => {
		const call = await startCall();
		call.delegate("d1", "Which port?");
		call.emit({ type: "agent_start" });
		const answer = assistant("Port 8080.");
		call.answer(answer);
		call.emit({ type: "agent_end", messages: [answer] });
		await call.sends(1);
		await settle();
		await call.controller.stop();

		expect(wire(call.sent)).toEqual([["final", "d1", expect.stringContaining("Port 8080.")]]);
	});

	test("a request nothing answered is retired with the newest request's answer", async () => {
		const call = await startCall();
		call.delegate("d1", "First question");
		call.delegate("d2", "Second question");
		call.emit({ type: "agent_start" });
		const answer = assistant("Both answered here.");
		call.answer(answer);
		call.emit({ type: "agent_end", messages: [answer] });
		// A later run's message has no pending request left: it is an update, not a second answer.
		const later = assistant("Unrelated follow-up.");
		call.emit({ type: "agent_start" });
		call.answer(later);
		call.emit({ type: "agent_end", messages: [later] });
		await call.sends(2);
		await settle();
		await call.controller.stop();

		expect(wire(call.sent)).toEqual([
			["final", "d2", expect.stringContaining("Both answered here.")],
			["update", "-", expect.stringContaining("Unrelated follow-up.")],
		]);
	});
});

describe("live answers while work runs in the background", () => {
	const appends = (sent: SentMessage[]) =>
		sent.map(message => [message.type, message.delegation_item_id, message.channel, message.content?.[0]?.text]);

	test("background work reporting back after every request was answered is spoken as an update", async () => {
		const call = await startCall();
		call.delegate("d1", "Run the full test suite");
		const started = assistant("The suite is running in the background.");
		call.emit({ type: "agent_start" });
		call.answer(started);
		call.emit({ type: "agent_pause", messages: [started], yielded: true, awaiting: true });
		// The background job reports back: the run resumes and the model answers again, unasked.
		const finished = assistant("All 412 tests passed.");
		call.emit({ type: "agent_start" });
		call.answer(finished);
		call.emit({ type: "agent_pause", messages: [finished], yielded: true, awaiting: false });
		call.emit({ type: "agent_end", messages: [started, finished] });
		await call.sends(2);
		await call.controller.stop();

		expect(appends(call.sent).filter(([type]) => type !== "session.close")).toEqual([
			[
				"delegation.context.append",
				"d1",
				undefined,
				expect.stringContaining("The suite is running in the background."),
			],
			["session.context.append", undefined, "speakable", expect.stringContaining('"Agent Update":')],
		]);
		expect(call.sent[1]?.content?.map(part => part.text).join("")).toContain("All 412 tests passed.");
	});

	test("an update says it is a session notice, not the caller's words, and names the agent that messaged the session", async () => {
		const call = await startCall();
		call.emit({ type: "agent_start" });
		const incoming = {
			role: "custom",
			customType: "irc:incoming",
			content: "ping",
			details: { id: "m1", from: "peer-7", message: "ping" },
			display: false,
			attribution: "agent",
			timestamp: ++clock,
		} as AgentMessage;
		call.emit({ type: "message_start", message: incoming });
		call.emit({ type: "message_end", message: incoming });
		call.answer(assistant("The reviewer found two issues."));
		await call.sends(1);
		await call.controller.stop();

		const text = call.sent[0]?.content?.map(part => part.text).join("") ?? "";
		expect(text).toContain("after a message from peer-7");
		expect(text).toContain("not caller speech");
		expect(text).toContain("The reviewer found two issues.");
	});

	test("an update without a known source renders no dangling placeholder, and a caller turn clears an earlier source", async () => {
		const call = await startCall();
		call.emit({ type: "agent_start" });
		const incoming = {
			role: "custom",
			customType: "irc:incoming",
			content: "ping",
			details: { id: "m1", from: "peer-7", message: "ping" },
			display: false,
			attribution: "agent",
			timestamp: ++clock,
		} as AgentMessage;
		call.emit({ type: "message_end", message: incoming });
		call.emit({
			type: "message_end",
			message: { role: "user", content: "Check the build", attribution: "user", timestamp: ++clock } as AgentMessage,
		});
		call.answer(assistant("The build is green."));
		await call.sends(1);
		await call.controller.stop();

		const text = call.sent[0]?.content?.map(part => part.text).join("") ?? "";
		expect(text).toContain("Session notice:");
		expect(text).not.toContain("peer-7");
		expect(text).not.toContain("{{");
		expect(text).not.toContain("{%");
	});

	function incomingFrom(from: string, fromLabel?: string): AgentMessage {
		return {
			role: "custom",
			customType: "irc:incoming",
			content: "ping",
			details: { id: `m-${++clock}`, from, ...(fromLabel ? { fromLabel } : {}), message: "ping" },
			display: false,
			attribution: "agent",
			timestamp: ++clock,
		} as AgentMessage;
	}
	const arrive = (call: { emit(event: AgentSessionEvent): void }, message: AgentMessage) => {
		call.emit({ type: "message_start", message });
		call.emit({ type: "message_end", message });
	};
	const updateText = (call: { sent: SentMessage[] }, index: number) =>
		call.sent[index]?.content?.map(part => part.text).join("") ?? "";

	test("an update fed by several agents, or by an agent and a background job, names no single source", async () => {
		const call = await startCall();
		call.emit({ type: "agent_start" });
		arrive(call, incomingFrom("peer-a"));
		arrive(call, incomingFrom("peer-b"));
		call.answer(assistant("Both reviews are done."));
		arrive(call, incomingFrom("peer-a"));
		arrive(call, {
			role: "custom",
			customType: "async-result",
			content: "job finished",
			details: {},
			display: false,
			attribution: "agent",
			timestamp: ++clock,
		} as AgentMessage);
		call.answer(assistant("The review and the build are done."));
		await call.sends(2);
		await call.controller.stop();

		for (const index of [0, 1]) {
			expect(updateText(call, index)).toContain("Session notice:");
			expect(updateText(call, index)).not.toContain("peer-");
		}
	});

	test("repeated messages from one agent keep its label, keyed by id rather than title", async () => {
		const call = await startCall();
		call.emit({ type: "agent_start" });
		arrive(call, incomingFrom("peer-a", "Reviewer"));
		arrive(call, incomingFrom("peer-a", "Reviewer (renamed)"));
		call.answer(assistant("Still reviewing, two files left."));
		await call.sends(1);
		await call.controller.stop();

		expect(updateText(call, 0)).toContain("after a message from Reviewer (renamed)");
	});

	test("an agent's input answered for a delegation does not label a later unrelated update", async () => {
		const call = await startCall();
		call.delegate("d1", "Ask the reviewer about the build");
		call.emit({ type: "agent_start" });
		arrive(call, incomingFrom("peer-a"));
		call.answer(assistant("The reviewer says the build is fine."));
		call.emit({ type: "agent_end", messages: [] });
		const later = assistant("The test suite passed.");
		call.emit({ type: "agent_start" });
		call.answer(later);
		await call.sends(2);
		await call.controller.stop();

		expect(call.sent[0]?.type).toBe("delegation.context.append");
		expect(updateText(call, 1)).toContain("The test suite passed.");
		expect(updateText(call, 1)).not.toContain("peer-a");
	});

	test("a finished spoken caller turn clears an earlier agent source", async () => {
		const call = await startCall();
		call.emit({ type: "agent_start" });
		arrive(call, incomingFrom("peer-a"));
		call.turn("user", "Okay, thanks");
		call.answer(assistant("The build finished."));
		await call.sends(1);
		await call.controller.stop();

		expect(updateText(call, 0)).not.toContain("peer-a");
	});

	test("a service exit, or a typed steer arriving before the peer note, keeps the update from naming the peer", async () => {
		const call = await startCall();
		call.emit({ type: "agent_start" });
		arrive(call, incomingFrom("peer-a"));
		arrive(call, {
			role: "custom",
			customType: "launch-completion",
			content: "server exited",
			details: {},
			display: false,
			attribution: "agent",
			timestamp: ++clock,
		} as AgentMessage);
		call.answer(assistant("The server exited."));
		arrive(call, { role: "user", content: "Use port 9", attribution: "user", timestamp: ++clock } as AgentMessage);
		arrive(call, incomingFrom("peer-a"));
		call.answer(assistant("Switched to port 9."));
		await call.sends(2);
		await call.controller.stop();

		for (const index of [0, 1]) expect(updateText(call, index)).not.toContain("peer-a");
	});

	test("a run that ends without a visible answer does not leave its sender for the next run", async () => {
		const call = await startCall();
		call.emit({ type: "agent_start" });
		arrive(call, incomingFrom("peer-a"));
		call.answer(assistant(""));
		call.emit({ type: "agent_end", messages: [] });
		call.emit({ type: "agent_start" });
		arrive(call, incomingFrom("peer-b"));
		call.answer(assistant("Peer B finished."));
		await call.sends(1);
		await call.controller.stop();

		expect(updateText(call, 0)).toContain("after a message from peer-b");
	});

	test("a spoken turn during unfinished work does not leave a later peer as the only source", async () => {
		const call = await startCall();
		call.emit({ type: "agent_start" });
		arrive(call, incomingFrom("peer-a"));
		call.answer(assistant("Checking the test.", "toolUse"));
		call.turn("user", "Thanks");
		arrive(call, incomingFrom("peer-b"));
		call.answer(assistant("The test failed and the review is still running."));
		call.emit({ type: "agent_end", messages: [] });
		call.emit({ type: "agent_start" });
		arrive(call, incomingFrom("peer-c"));
		call.answer(assistant("Peer C finished."));
		await call.sends(2);
		await call.controller.stop();

		expect(updateText(call, 0)).toContain("Session notice:");
		expect(updateText(call, 0)).not.toContain("peer-");
		expect(updateText(call, 1)).toContain("after a message from peer-c");
	});

	test("a caller repeating the same words still resets the source", async () => {
		const call = await startCall();
		call.turn("user", "Okay.");
		call.emit({ type: "agent_start" });
		arrive(call, incomingFrom("peer-a"));
		call.turn("user", "Okay.");
		call.answer(assistant("The build finished."));
		await call.sends(1);
		await call.controller.stop();

		expect(updateText(call, 0)).not.toContain("peer-a");
	});

	test("a request arriving mid-run is answered by the run's next words, even from a tool-calling message", async () => {
		const call = await startCall();
		call.delegate("d1", "Fix the flaky login test");
		call.emit({ type: "agent_start" });
		call.answer(assistant("Looking at the login test.", "toolUse"));
		call.setBusy(true);
		call.delegate("d2", "Which port does it use?");
		call.answer(assistant("It uses port 8080; still fixing the test.", "toolUse"));
		call.setBusy(false);
		await call.sends(2);
		await call.controller.stop();

		expect(appends(call.sent).filter(([type]) => type !== "session.close")).toEqual([
			["delegation.context.append", "d1", "commentary", "Looking at the login test."],
			[
				"delegation.context.append",
				"d2",
				undefined,
				expect.stringContaining("It uses port 8080; still fixing the test."),
			],
		]);
	});

	test("only a request steered into a busy run asks the backend to reply in its next message", async () => {
		const call = await startCall();
		call.delegate("d1", "Fix the flaky login test");
		call.setBusy(true);
		call.delegate("d2", "Which port does it use?");
		await call.controller.stop();

		const [idle, busy] = call.backendSees();
		expect(idle).not.toContain("in the middle of other work");
		expect(busy).toContain("You were in the middle of other work when this arrived.");
	});
});

describe("live call started mid-session", () => {
	test("the voice model starts with the earlier conversation", async () => {
		const call = await startCall([
			{ role: "user", content: "Rename the kvd flag", attribution: "user", timestamp: ++clock },
			assistant("Renamed it to keyval. Should I update the docs too?"),
		]);
		await call.controller.stop();

		expect(call.transportOptions()?.initialItems).toEqual([
			{ type: "message", role: "user", content: [{ type: "input_text", text: "Rename the kvd flag" }] },
			{
				type: "message",
				role: "assistant",
				content: [{ type: "output_text", text: "Renamed it to keyval. Should I update the docs too?" }],
			},
		]);
	});

	test.each([
		["start", `${"a".repeat(297)}😀${"b".repeat(2000)}`, `${"a".repeat(297)} … ${"b".repeat(298)}`],
		["end", `${"a".repeat(2000)}😀${"b".repeat(297)}`, `${"a".repeat(298)} … ${"b".repeat(297)}`],
	])("a long message is shortened around an emoji at the %s cut", async (_cut, content, clipped) => {
		const call = await startCall([{ role: "user", content, attribution: "user", timestamp: ++clock }]);
		await call.controller.stop();

		expect(call.transportOptions()?.initialItems?.map(item => item.content[0].text)).toEqual([clipped]);
	});

	test("an empty session starts with no history", async () => {
		const call = await startCall();
		await call.controller.stop();

		expect(call.transportOptions()?.initialItems).toEqual([]);
	});
});

describe("custom-endpoint Thinker controls, live state, direct TTS, and barge-in", () => {
	test("pushes replaceable live state on tool events and uses response.speak for concise final answers", async () => {
		const call = await startCall([], { endpoint: "http://127.0.0.1:8765/v1" });
		call.server({ type: "session.started", session: { id: "rtc_custom" } });
		call.delegate("d1", "Run the unit tests");
		call.setBusy(true);
		call.emit({
			type: "tool_execution_start",
			toolCallId: "t1",
			toolName: "bash",
			args: { command: "bun test" },
			intent: "run tests",
		});
		call.emit({ type: "tool_execution_end", toolCallId: "t1", toolName: "bash", result: {}, isError: false });
		call.setBusy(false);
		call.answer(assistant("All twelve tests passed."));
		call.emit({ type: "agent_end", messages: [] });
		await call.sends(5);
		await call.controller.stop();

		const stateUpdates = call.sent.filter(m => m.type === "session.state.update").map(m => m.state);
		expect(stateUpdates.some(s => s?.includes("running_tools: bash(run tests)"))).toBe(true);
		expect(stateUpdates.some(s => s?.includes("recent_tools: bash(run tests):ok"))).toBe(true);
		expect(call.sent.find(m => m.type === "response.speak")).toEqual({
			type: "response.speak",
			text: "All twelve tests passed.",
			delegation_item_id: "d1",
		});
	});

	test("executes abort, steer, follow_up, and status control actions directly on the session", async () => {
		const call = await startCall([], { endpoint: "http://127.0.0.1:8765/v1" });
		call.setBusy(true);
		call.server({ type: "control.requested", call_id: "c_steer", control: { action: "steer", text: "skip lint" } });
		call.server({
			type: "control.requested",
			call_id: "c_follow",
			control: { action: "follow_up", text: "check git status" },
		});
		call.server({ type: "control.requested", call_id: "c_status", control: { action: "status" } });
		call.server({ type: "control.requested", call_id: "c_abort", control: { action: "abort" } });
		// 4 control.result messages plus 2 session.state.update transitions (busy -> idle).
		await call.sends(6);
		await call.controller.stop();

		expect(call.controlCalls).toEqual(["steer:skip lint", "follow_up:check git status", "abort"]);
		const results = call.sent.filter(m => m.type === "control.result");
		expect(results.map(r => r.call_id).sort()).toEqual(["c_abort", "c_follow", "c_status", "c_steer"]);
		expect(results.find(r => r.call_id === "c_abort")?.output).toContain("Aborted");
	});

	test("records exact heard text on barge-in for subsequent delegation context", async () => {
		const call = await startCall([], { endpoint: "http://127.0.0.1:8765/v1" });
		call.server({
			type: "turn.interrupted",
			heard_text: "I found two failing tests",
			full_text: "I found two failing tests in auth and billing.",
		});
		call.delegate("d2", "Fix only the first one");
		await call.controller.stop();

		const [promptText] = call.backendSees();
		expect(promptText).toContain("I found two failing tests [interrupted]");
		expect(promptText).not.toContain("in auth and billing");
	});

	test("tells the server of a call moved to another route the current state, changed or not", async () => {
		const call = await startCall([], { endpoint: "http://127.0.0.1:8765/v1", route: "host" });
		const state = { type: "session.state.update", state: "agent: idle" };
		call.server({ type: "session.started", session: { id: "rtc_first" } });
		await call.sends(1);
		await call.controller.switchRoute({ kind: "host", inputDevice: "usb-mic" });
		call.server({ type: "session.started", session: { id: "rtc_second" } });
		await call.sends(2);
		expect(call.sent).toEqual([state, state]);
		await call.controller.stop();
	});

	test("defers live-state pushes while the initial transport is still connecting", async () => {
		const gate = Promise.withResolvers<void>();
		const call = await startCall([], {
			endpoint: "http://127.0.0.1:8765/v1",
			connect: () => gate.promise,
		});
		// Wait until start() has subscribed and entered transport.connect().
		for (let tick = 0; tick < 10; tick++) await Promise.resolve();

		call.emit({
			type: "tool_execution_start",
			toolCallId: "t1",
			toolName: "bash",
			args: { command: "bun test" },
			intent: "run tests",
		});
		call.server({ type: "session.started", session: { id: "rtc_custom" } });
		expect(call.sent).toEqual([]);

		gate.resolve();
		await call.started;
		await call.sends(1);
		expect(call.sent).toEqual([
			{ type: "session.state.update", state: "agent: idle\nrunning_tools: bash(run tests)" },
		]);
		await call.controller.stop();
		expect(await call.ended).toBeUndefined();
	});
});

describe("idle stop (live.idleStopMinutes)", () => {
	const MINUTE = 60_000;

	afterEach(() => {
		vi.useRealTimers();
	});

	/** Lets a started route switch run up to its gated reconnect. */
	async function settle(): Promise<void> {
		for (let tick = 0; tick < 20; tick++) await Promise.resolve();
	}

	test("an unused call hangs up after the configured minutes and ends cleanly", async () => {
		vi.useFakeTimers();
		const call = await startCall([], { route: "host", settings: { "live.idleStopMinutes": 2 } });

		vi.advanceTimersByTime(2 * MINUTE - 1);
		expect(call.controller.endedIdleAfterMinutes).toBeUndefined();
		vi.advanceTimersByTime(1);
		expect(call.controller.endedIdleAfterMinutes).toBe(2);
		expect(await call.ended).toBeUndefined();
		expect(call.closes).toEqual([true]);
	});

	test("a muted call still hangs up, one period after the mute", async () => {
		vi.useFakeTimers();
		const call = await startCall([], { route: "host", settings: { "live.idleStopMinutes": 2 } });
		vi.advanceTimersByTime(MINUTE);
		call.controller.toggleMute();

		vi.advanceTimersByTime(2 * MINUTE - 1);
		expect(call.controller.endedIdleAfterMinutes).toBeUndefined();
		vi.advanceTimersByTime(1);
		expect(call.controller.endedIdleAfterMinutes).toBe(2);
	});

	test("speech from either side restarts the countdown", async () => {
		vi.useFakeTimers();
		const call = await startCall([], { route: "host", settings: { "live.idleStopMinutes": 1 } });

		vi.advanceTimersByTime(MINUTE - 1_000);
		call.turn("user", "Are the tests done?");
		vi.advanceTimersByTime(MINUTE - 1_000);
		call.server({ type: "output_transcript.added", item: { text: "Still running." } });
		vi.advanceTimersByTime(MINUTE - 1);
		expect(call.controller.endedIdleAfterMinutes).toBeUndefined();
		vi.advanceTimersByTime(1);
		expect(call.controller.endedIdleAfterMinutes).toBe(1);
	});

	test("empty transcripts and turns do not restart the countdown", async () => {
		vi.useFakeTimers();
		const call = await startCall([], { route: "host", settings: { "live.idleStopMinutes": 1 } });

		vi.advanceTimersByTime(MINUTE - 1_000);
		call.server({ type: "input_transcript.added", item: { text: "" } });
		call.turn("user", " ");
		vi.advanceTimersByTime(999);
		expect(call.controller.endedIdleAfterMinutes).toBeUndefined();
		vi.advanceTimersByTime(1);
		expect(call.controller.endedIdleAfterMinutes).toBe(1);
	});

	test("an agent run holds the call until one period after it ends", async () => {
		vi.useFakeTimers();
		const call = await startCall([], { route: "host", settings: { "live.idleStopMinutes": 1 } });
		call.setBusy(true);

		// Mid-period, so the end of the run, not the hold's own re-check, sets the deadline.
		vi.advanceTimersByTime(2 * MINUTE + 30_000);
		expect(call.controller.endedIdleAfterMinutes).toBeUndefined();
		call.setBusy(false);
		call.emit({ type: "agent_end", messages: [] });
		vi.advanceTimersByTime(MINUTE - 1);
		expect(call.controller.endedIdleAfterMinutes).toBeUndefined();
		vi.advanceTimersByTime(1);
		expect(call.controller.endedIdleAfterMinutes).toBe(1);
	});

	test("a spoken request holds the call until its answer is delivered", async () => {
		vi.useFakeTimers();
		const call = await startCall([], { route: "host", settings: { "live.idleStopMinutes": 1 } });
		call.delegate("d1", "Run the full test suite");

		vi.advanceTimersByTime(2 * MINUTE + 30_000);
		expect(call.controller.endedIdleAfterMinutes).toBeUndefined();
		const answer = assistant("All tests pass.");
		call.answer(answer);
		call.emit({ type: "agent_end", messages: [answer] });
		vi.advanceTimersByTime(MINUTE - 1);
		expect(call.controller.endedIdleAfterMinutes).toBeUndefined();
		vi.advanceTimersByTime(1);
		expect(call.controller.endedIdleAfterMinutes).toBe(1);
	});

	test("a run paused on background work holds the call until the run ends", async () => {
		vi.useFakeTimers();
		const call = await startCall([], { route: "host", settings: { "live.idleStopMinutes": 1 } });
		call.delegate("d1", "Run the suite in the background");
		const reply = assistant("The suite is running in the background.");
		call.answer(reply);
		// The model has answered and yielded; only the background job keeps the run open.
		call.setRunActive(true);
		call.emit({ type: "agent_pause", messages: [reply], yielded: true, awaiting: true });

		vi.advanceTimersByTime(2 * MINUTE + 30_000);
		expect(call.controller.endedIdleAfterMinutes).toBeUndefined();
		call.setRunActive(false);
		call.emit({ type: "agent_end", messages: [reply] });
		vi.advanceTimersByTime(MINUTE - 1);
		expect(call.controller.endedIdleAfterMinutes).toBeUndefined();
		vi.advanceTimersByTime(1);
		expect(call.controller.endedIdleAfterMinutes).toBe(1);
	});

	test("a run that never ends holds a quiet call for three periods, then the call ends", async () => {
		vi.useFakeTimers();
		const call = await startCall([], { route: "host", settings: { "live.idleStopMinutes": 1 } });
		// A run blocked on a prompt nobody answers.
		call.setBusy(true);

		vi.advanceTimersByTime(3 * MINUTE - 1);
		expect(call.controller.endedIdleAfterMinutes).toBeUndefined();
		vi.advanceTimersByTime(1);
		expect(call.controller.endedIdleAfterMinutes).toBe(1);
	});

	test("sound the microphone hears as a run's hold runs out holds the call only for the grace", async () => {
		vi.useFakeTimers();
		const call = await startCall([], { route: "host", settings: { "live.idleStopMinutes": 1 } });
		// A run blocked on a prompt nobody answers, and someone starting to talk just before its hold runs out.
		call.setBusy(true);
		const levels = call.transportOptions()!.callbacks.onLevels;
		let now = 3 * MINUTE - 1_000;
		vi.advanceTimersByTime(now);
		for (; now < 3 * MINUTE + 14_000; now += 100) {
			levels(0.5, 0);
			vi.advanceTimersByTime(100);
		}
		expect(call.controller.endedIdleAfterMinutes).toBeUndefined();
		for (; now < 3 * MINUTE + 16_000; now += 100) {
			levels(0.5, 0);
			vi.advanceTimersByTime(100);
		}
		expect(call.controller.endedIdleAfterMinutes).toBe(1);
	});

	test("assistant audio still playing holds the call, which hangs up one period after playback ends", async () => {
		vi.useFakeTimers();
		const call = await startCall([], { route: "host", settings: { "live.idleStopMinutes": 1 } });
		const levels = call.transportOptions()!.callbacks.onLevels;
		let now = 50_000;
		vi.advanceTimersByTime(now);
		let lastLoud = now;
		for (; now < 90_000; now += 100) {
			levels(0, 0.5);
			lastLoud = now;
			vi.advanceTimersByTime(100);
		}
		expect(call.controller.endedIdleAfterMinutes).toBeUndefined();

		const deadline = lastLoud + OUTPUT_RELEASE_MS + MINUTE;
		vi.advanceTimersByTime(deadline - now - 1);
		expect(call.controller.endedIdleAfterMinutes).toBeUndefined();
		vi.advanceTimersByTime(1);
		expect(call.controller.endedIdleAfterMinutes).toBe(1);
	});

	test("speech the microphone hears as the countdown runs out holds the call until its transcript arrives", async () => {
		vi.useFakeTimers();
		const call = await startCall([], { route: "host", settings: { "live.idleStopMinutes": 1 } });
		const levels = call.transportOptions()!.callbacks.onLevels;
		// Words start just before the deadline; their transcript lands 800 ms after it.
		let now = MINUTE - 300;
		vi.advanceTimersByTime(now);
		for (; now < MINUTE + 800; now += 100) {
			levels(0.5, 0);
			vi.advanceTimersByTime(100);
			if (now === MINUTE + 400) expect(call.controller.endedIdleAfterMinutes).toBeUndefined();
		}
		call.server({ type: "input_transcript.added", item: { text: "wait, one more thing" } });

		vi.advanceTimersByTime(MINUTE - 1);
		expect(call.controller.endedIdleAfterMinutes).toBeUndefined();
		vi.advanceTimersByTime(1);
		expect(call.controller.endedIdleAfterMinutes).toBe(1);
	});

	test("sound the microphone keeps hearing without a transcript holds the call only for the grace", async () => {
		vi.useFakeTimers();
		const call = await startCall([], { route: "host", settings: { "live.idleStopMinutes": 1 } });
		const levels = call.transportOptions()!.callbacks.onLevels;
		// A fan loud enough to register, from before the deadline until well past the 15 s grace.
		let now = MINUTE - 1_000;
		vi.advanceTimersByTime(now);
		for (; now < MINUTE + 14_000; now += 100) {
			levels(0.5, 0);
			vi.advanceTimersByTime(100);
		}
		expect(call.controller.endedIdleAfterMinutes).toBeUndefined();
		for (; now < MINUTE + 16_000; now += 100) {
			levels(0.5, 0);
			vi.advanceTimersByTime(100);
		}
		expect(call.controller.endedIdleAfterMinutes).toBe(1);
	});

	test("a route switch holds the call, which then gets a full new countdown", async () => {
		vi.useFakeTimers();
		const released = Promise.withResolvers<void>();
		let connects = 0;
		const call = await startCall([], {
			route: "host",
			settings: { "live.idleStopMinutes": 1 },
			// The first connect goes through; the switch's reconnect waits for `released`.
			connect: () => (++connects === 1 ? Promise.resolve() : released.promise),
		});
		await call.started;
		vi.advanceTimersByTime(30_000);
		const switching = call.controller.switchRoute({ kind: "host", inputDevice: "usb-mic" });
		await settle();

		// Past the old deadline while the new connection is still being made, ending mid-period.
		vi.advanceTimersByTime(2 * MINUTE + 45_000);
		expect(call.controller.endedIdleAfterMinutes).toBeUndefined();
		released.resolve();
		await switching;
		vi.advanceTimersByTime(MINUTE - 1);
		expect(call.controller.endedIdleAfterMinutes).toBeUndefined();
		vi.advanceTimersByTime(1);
		expect(call.controller.endedIdleAfterMinutes).toBe(1);
	});

	test("a mute while the call connects does not start the countdown", async () => {
		vi.useFakeTimers();
		const connected = Promise.withResolvers<void>();
		const call = await startCall([], {
			route: "host",
			settings: { "live.idleStopMinutes": 1 },
			connect: () => connected.promise,
		});
		call.controller.toggleMute();
		vi.advanceTimersByTime(5 * MINUTE);
		expect(call.controller.endedIdleAfterMinutes).toBeUndefined();

		connected.resolve();
		await call.started;
		vi.advanceTimersByTime(MINUTE - 1);
		expect(call.controller.endedIdleAfterMinutes).toBeUndefined();
		vi.advanceTimersByTime(1);
		expect(call.controller.endedIdleAfterMinutes).toBe(1);
	});

	test("setting 0 mid-call keeps the call open", async () => {
		vi.useFakeTimers();
		const call = await startCall([], { route: "host", settings: { "live.idleStopMinutes": 2 } });
		vi.advanceTimersByTime(MINUTE);
		// `Settings.isolated` seeds its values as overrides, so the change goes there too.
		cfgLiveIdleStopMinutes.override(call.settings, 0);
		// Setting listeners run in a microtask.
		await Promise.resolve();

		vi.advanceTimersByTime(24 * 60 * MINUTE);
		expect(call.controller.endedIdleAfterMinutes).toBeUndefined();
		await call.controller.stop();
	});

	test("a wait longer than setTimeout can hold ends the call exactly when it runs out", async () => {
		vi.useFakeTimers();
		// About 27.8 days, past setTimeout's limit of about 24.9 days.
		const minutes = 40_000;
		const call = await startCall([], { route: "host", settings: { "live.idleStopMinutes": minutes } });
		vi.advanceTimersByTime(minutes * MINUTE - 1);
		expect(call.controller.endedIdleAfterMinutes).toBeUndefined();
		vi.advanceTimersByTime(1);
		expect(call.controller.endedIdleAfterMinutes).toBe(minutes);
	});

	test("a call on a caller-owned peer never idles out, because omp cannot hear its playback", async () => {
		vi.useFakeTimers();
		const call = await startCall([], { settings: { "live.idleStopMinutes": 1 } });
		vi.advanceTimersByTime(60 * MINUTE);
		expect(call.controller.endedIdleAfterMinutes).toBeUndefined();
		await call.controller.stop();
	});
});

describe("live duplicate delegations", () => {
	const finals = (sent: SentMessage[]) =>
		sent
			.filter(message => message.type === "delegation.context.append" && message.channel === undefined)
			.map(message => [message.delegation_item_id, message.content?.[0]?.text]);

	test("a repeat with no caller input in between starts no second agent turn and is answered once, on the newest id", async () => {
		const call = await startCall();
		call.delegate("d1", "Check the build status");
		call.delegate("d2", "Check the build status");
		call.reply("The build is green.");
		await call.flush();
		await call.controller.stop();

		expect(call.backendSees()).toHaveLength(1);
		expect(finals(call.sent)).toEqual([["d2", expect.stringContaining("The build is green.")]]);
	});

	test("a repeat after the first was answered is closed on its own id without a second readout", async () => {
		const call = await startCall();
		call.delegate("d1", "Check the build status");
		call.reply("The build is green.");
		call.delegate("d2", "Check the build status");
		await call.flush();
		await call.controller.stop();

		expect(call.backendSees()).toHaveLength(1);
		expect(finals(call.sent)).toEqual([
			["d1", expect.stringContaining("The build is green.")],
			["d2", expect.stringContaining("Nothing new to report")],
		]);
	});

	test("a repeat a minute after the answer runs instead of being closed from it", async () => {
		const call = await startCall();
		call.delegate("d1", "Check the build status");
		call.reply("The build is green.");
		const now = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(now + 61_000);
		call.delegate("d2", "Check the build status");
		clock.mockRestore();
		await call.controller.stop();

		expect(call.backendSees()).toHaveLength(2);
	});

	test("a repeat after an agent update arrived runs, since the answer may be stale", async () => {
		const call = await startCall();
		call.delegate("d1", "Check the build status");
		call.reply("The build is green.");
		await call.flush();
		call.delegate("d2", "Check the build status");
		await call.controller.stop();

		expect(call.backendSees()).toHaveLength(2);
	});

	test("the request's own turn finishing after its delegation counts as caller input and the repeat runs", async () => {
		const call = await startCall();
		call.delegate("d1", "Check the build status");
		call.turn("user", "Check the build status.");
		call.delegate("d2", "Check the build status");

		expect(call.backendSees()).toHaveLength(2);
		await call.controller.stop();
	});

	test("a repeat after the caller spoke again runs as its own request", async () => {
		const call = await startCall();
		call.delegate("d1", "Check the build status");
		call.turn("user", "Check the build status.");
		call.turn("assistant", "Looking.");
		call.turn("user", "Please check again.");
		call.delegate("d2", "Check the build status");

		expect(call.backendSees()).toHaveLength(2);
		await call.controller.stop();
	});

	test("bare answers to consecutive questions each reach the agent, even with identical transcripts", async () => {
		const call = await startCall();
		call.turn("assistant", "Keep the old config?");
		call.turn("user", "Yes.");
		call.delegate("d1", "Yes");
		call.reply("Delete the cache?");
		call.turn("assistant", "Delete the cache?");
		call.server({ type: "input_transcript.added", item: { text: "Yes." } });
		call.turn("user", "Yes.");
		call.delegate("d2", "Yes");
		call.reply("Restart the service?");
		call.turn("assistant", "Restart the service?");
		call.server({ type: "input_transcript.added", item: { text: "Yes!" } });
		call.turn("user", "Yes!");
		call.delegate("d3", "Yes");

		expect(call.backendSees()).toHaveLength(3);
		expect(call.backendSees()[2]).toContain("Restart the service?");
		await call.controller.stop();
	});

	test("a partial that repeats the stored words is no new caller input", async () => {
		const call = await startCall();
		call.server({ type: "input_transcript.added", item: { text: "check the build" } });
		call.delegate("d1", "Check the build status");
		call.server({ type: "input_transcript.added", item: { text: "check the build" } });
		call.delegate("d2", "Check the build status");

		expect(call.backendSees()).toHaveLength(1);
		await call.controller.stop();
	});

	test("a new partial turn with the same short words as the finished one is new caller input", async () => {
		const call = await startCall();
		call.turn("user", "Yes");
		call.delegate("d1", "Yes");
		call.server({ type: "input_transcript.added", item: { text: "Yes" } });
		call.delegate("d2", "Yes");

		expect(call.backendSees()).toHaveLength(2);
		await call.controller.stop();
	});

	test("a growing partial caller transcript is new input at every step", async () => {
		const call = await startCall();
		call.server({ type: "input_transcript.added", item: { text: "check" } });
		call.delegate("d1", "Check the build status");
		call.server({ type: "input_transcript.added", item: { text: "check the build" } });
		call.delegate("d2", "Check the build status");

		expect(call.backendSees()).toHaveLength(2);
		await call.controller.stop();
	});

	test("a partial caller transcript alone reopens the request", async () => {
		const call = await startCall();
		call.delegate("d1", "Check the build status");
		call.reply("The build is green.");
		call.server({ type: "input_transcript.added", item: { text: "check it" } });
		call.delegate("d2", "Check the build status");

		expect(call.backendSees()).toHaveLength(2);
		await call.controller.stop();
	});

	test.each(["", "   "])(
		"a finished caller turn with no words (%j) reopens a pending and an answered request",
		async blank => {
			const call = await startCall();
			call.delegate("d1", "Check the build status");
			call.turn("user", blank);
			call.delegate("d2", "Check the build status");
			call.reply("The build is green.");
			call.turn("user", blank);
			call.delegate("d3", "Check the build status");

			expect(call.backendSees()).toHaveLength(3);
			await call.controller.stop();
		},
	);

	test("requests differing in code symbols are not duplicates", async () => {
		const call = await startCall();
		call.delegate("d1", "Check C++ support");
		call.delegate("d2", "Check C# support");

		expect(call.backendSees()).toHaveLength(2);
		await call.controller.stop();
	});

	test.each([
		["Run git grep -l TODO", "Run git grep -L TODO"],
		["Explain Ruby Array#sort", "Explain Ruby Array#sort!"],
		["Check the build status", "check the build status."],
	])("requests that differ at all (%j, %j) are not duplicates", async (first, second) => {
		const call = await startCall();
		call.delegate("d1", first);
		call.delegate("d2", second);

		expect(call.backendSees()).toHaveLength(2);
		await call.controller.stop();
	});

	test("a caller barge-in counts as input even before any transcript arrives", async () => {
		const call = await startCall();
		call.delegate("d1", "Yes");
		call.reply("Delete the cache?");
		call.server({ type: "turn.interrupted", heard_text: "Delete the", full_text: "Delete the cache?" });
		call.delegate("d2", "Yes");

		expect(call.backendSees()).toHaveLength(2);
		await call.controller.stop();
	});

	test("a repeat is not folded into an older request when another request came in between", async () => {
		const call = await startCall();
		call.delegate("d1", "Check the build status");
		call.delegate("d2", "Which port is it on");
		call.delegate("d3", "Check the build status");

		expect(call.backendSees()).toHaveLength(3);
		await call.controller.stop();
	});

	test("an answer given to another request is never replayed for an earlier one", async () => {
		const call = await startCall();
		call.delegate("d1", "Fix the login");
		call.emit({ type: "agent_start" });
		call.setBusy(true);
		call.delegate("d2", "Which port");
		call.answer(assistant("Port 8080."));
		call.delegate("d3", "Fix the login");
		call.answer(assistant("Login fixed."));
		await call.flush();
		await call.controller.stop();

		expect(call.backendSees()).toHaveLength(3);
		expect(finals(call.sent)).toEqual([
			["d2", expect.stringContaining("Port 8080.")],
			["d3", expect.stringContaining("Login fixed.")],
		]);
	});
});
