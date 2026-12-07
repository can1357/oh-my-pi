import { afterEach, describe, expect, test, vi } from "bun:test";
import { setImmediate } from "node:timers/promises";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Message, UserMessage } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LiveSessionController, type LiveSessionControllerOptions } from "@oh-my-pi/pi-coding-agent/live/controller";
import {
	type LiveClientMessage,
	type LiveServerEvent,
	parseLiveServerEvent,
} from "@oh-my-pi/pi-coding-agent/live/protocol";
import * as liveTransport from "@oh-my-pi/pi-coding-agent/live/transport";
import type { LiveTransportOptions } from "@oh-my-pi/pi-coding-agent/live/transport";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import {
	convertMessagesForContextView,
	convertToLlm,
	LIVE_DELEGATION_MESSAGE_TYPE,
	LIVE_ENDED_MESSAGE_TYPE,
	markDuringLiveCall,
	wrapSteeringForModel,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { prompt } from "@oh-my-pi/pi-utils";
import liveEndedTemplate from "../../src/live/prompts/live-ended.md" with { type: "text" };
import voiceRequestTemplate from "../../src/live/prompts/voice-request.md" with { type: "text" };

afterEach(() => {
	vi.restoreAllMocks();
});

const ENDED = prompt.render(liveEndedTemplate);
const VOICE_PREFIX = prompt.render(voiceRequestTemplate, { request: "\u0001" }).split("\u0001")[0];

let clock = 0;

function typed(text: string, extra?: Partial<UserMessage>): AgentMessage {
	return { role: "user", content: text, attribution: "user", timestamp: ++clock, ...extra };
}

function answer(text: string): AssistantMessage {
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
		stopReason: "stop",
		timestamp: ++clock,
	};
}

function custom(
	customType: string,
	content: string,
	display = true,
	attribution: "user" | "agent" = "agent",
): AgentMessage {
	return { role: "custom", customType, content, display, attribution, timestamp: ++clock };
}

function textOf(message: Message): string {
	if (typeof message.content === "string") return message.content;
	let text = "";
	for (const part of message.content) if (part.type === "text") text += part.text;
	return text;
}

/** What the model reads, one line per message: `voice: <request>`, `ended`, or `<role>: <text>`. */
function label(message: Message): string {
	const text = textOf(message);
	if (text === ENDED) return "ended";
	if (text.startsWith(VOICE_PREFIX)) return `voice: ${text.slice(VOICE_PREFIX.length)}`;
	return `${message.role}: ${text}`;
}

function seen(messages: AgentMessage[]): string[] {
	return convertToLlm(wrapSteeringForModel(messages)).map(label);
}

/**
 * An `AgentSession` stand-in holding one transcript per session id. Each spoken request stays in
 * dispatch until the test admits it, as `AgentSession` holds one through compaction or its turn.
 */
function fakeSession(endpoint: "codex" | "custom") {
	const requests: string[] = [];
	let listener: ((event: AgentSessionEvent) => void) | undefined;
	const transcripts = new Map<string, AgentMessage[]>();
	let current = "a";
	let disposed = false;
	let queueNext = false;
	let refuseNext = false;
	const pending: (() => void)[] = [];
	const inFlight: Promise<boolean>[] = [];
	const transcript = (id: string): AgentMessage[] => {
		let messages = transcripts.get(id);
		if (!messages) {
			messages = [];
			transcripts.set(id, messages);
		}
		return messages;
	};
	const session = {
		modelRegistry: { authStorage: {} },
		model: { provider: "openai-codex" },
		settings: Settings.isolated(endpoint === "custom" ? { "live.endpoint": "https://voice.example.invalid" } : {}),
		sessionId: "s1",
		subscribe: (fn: (event: AgentSessionEvent) => void) => {
			listener = fn;
			return () => {
				listener = undefined;
			};
		},
		sendCustomMessage: (
			message: {
				customType: string;
				content: string;
				display: boolean;
				attribution: "user" | "agent";
				details?: unknown;
			},
			options?: { triggerTurn?: boolean; onQueued?: () => void },
		) => {
			const target = current;
			const queued = queueNext;
			const refused = refuseNext;
			queueNext = false;
			refuseNext = false;
			const delivered = (async () => {
				if (message.customType === LIVE_DELEGATION_MESSAGE_TYPE) {
					if (options?.triggerTurn) requests.push(message.content);
					if (refused) return false;
					const { promise, resolve } = Promise.withResolvers<void>();
					pending.push(resolve);
					await promise;
					// AgentSession drops a request whose session was disposed while it waited.
					if (disposed) return false;
				}
				const entry: AgentMessage = { ...message, role: "custom", timestamp: ++clock };
				transcript(target).push(entry);
				if (options?.triggerTurn) listener?.({ type: "message_start", message: entry });
				return false;
			})();
			inFlight.push(delivered);
			if (queued) {
				options?.onQueued?.();
				return Promise.resolve(false);
			}
			return delivered;
		},
	} as unknown as LiveSessionControllerOptions["session"];
	return {
		session,
		requests,
		queueNext: () => {
			queueNext = true;
		},
		refuseNext: () => {
			refuseNext = true;
		},
		emit: (event: AgentSessionEvent) => listener?.(event),
		transcript,
		switchTo: (id: string) => {
			current = id;
		},
		dispose: () => {
			disposed = true;
		},
		admitNext: async () => {
			pending.shift()?.();
			await setImmediate();
		},
		admitAll: async () => {
			for (const resolve of pending.splice(0)) resolve();
			await Promise.all(inFlight.splice(0));
		},
	};
}

/** Feeds synthetic wire frames through the same parser and event callback the real transport uses. */
async function startCall(session: LiveSessionControllerOptions["session"]) {
	let onEvent: ((event: LiveServerEvent) => void) | undefined;
	const replies: Extract<LiveClientMessage, { type: "delegation.context.append" }>[] = [];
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
				if (message.type === "delegation.context.append") replies.push(message);
			},
			close: async () => {},
			sdpAnswer: "v=0 answer",
		};
	});
	const controller = new LiveSessionController({
		session,
		extractAssistantText: textOf,
		sdpOffer: "v=0 offer",
		callbacks: { onPhase: () => {}, onLevels: () => {}, onTranscript: () => {}, onTerminal: () => {} },
	});
	await controller.start();
	const wire = (frame: object) => {
		const event = parseLiveServerEvent(JSON.stringify(frame));
		if (!event || event.type === "unknown") throw new Error(`Unrecognized synthetic frame: ${JSON.stringify(frame)}`);
		if (!onEvent) throw new Error("live transport was not created");
		onEvent(event);
	};
	const delegate = (id: string, turnId: string | undefined, ...texts: string[]) =>
		wire({
			type: "delegation.created",
			item: {
				type: "delegation",
				target: "client",
				id,
				user_bidi_turn_id: turnId,
				content: texts.map(text => ({ type: "input_text", text })),
			},
		});
	return {
		controller,
		wire,
		replies,
		delegate,
		create: (id: string, role: "user" | "assistant") => wire({ type: "turn.created", turn: { id, role } }),
		delta: (id: string, text: string) => wire({ type: "turn.delta", turn_id: id, delta: text }),
		done: (id: string, role: "user" | "assistant", transcript: string) =>
			wire({ type: "turn.done", turn: { id, role, transcript } }),
		say: (text: string) => delegate(text, undefined, text),
	};
}

async function firstRequest({ admit = true, repeat = false } = {}) {
	// A custom endpoint supplies self-contained requests; these tests exercise their session lifetime.
	const fake = fakeSession("custom");
	const call = await startCall(fake.session);
	call.say("list the names");
	if (repeat) call.say("read them again");
	if (admit) await fake.admitAll();
	return { fake, ...call, transcript: fake.transcript("a") };
}

async function startVoicePeer(endpoint: "codex" | "custom" = "codex") {
	const fake = fakeSession(endpoint);
	return { ...fake, ...(await startCall(fake.session)) };
}

describe("delegation from the live wire to the working agent", () => {
	afterEach(() => vi.useRealTimers());

	test.each(["before", "after"] as const)(
		"Codex delegation %s turn.done uses the final referenced turn",
		async when => {
			const peer = await startVoicePeer();
			const goal = "Group the cedar files by age.";
			const suggestion = "The oldest files belong in the archive.";
			const current = "Move those files, but keep the index.";
			const stale = "Discard the index too.";
			const later = "Actually, compare the oak files.";
			const suffix = "keep it";
			peer.create("goal", "user");
			peer.wire({ type: "input_transcript.added", item: { text: goal } });
			peer.done("goal", "user", goal);
			peer.create("suggestion", "assistant");
			peer.wire({ type: "output_transcript.added", item: { text: suggestion } });
			peer.done("suggestion", "assistant", suggestion);
			peer.create("request", "user");
			peer.delta("request", `${current} ${stale}`);
			if (when === "after") peer.done("request", "user", current);
			peer.create("later", "user");
			peer.done("later", "user", later);
			peer.delegate("work", "request", suffix);
			if (when === "before") {
				expect(peer.requests).toEqual([]);
				peer.done("request", "user", current);
			}

			expect(peer.requests).toHaveLength(1);
			const request = peer.requests[0]!;
			for (const text of [goal, suggestion, current]) expect(request.split(text)).toHaveLength(2);
			const [intro, afterGoal] = request.split(goal);
			expect(intro).toMatch(/\buser\b/i);
			expect(afterGoal!.split(suggestion)[0]).toMatch(/\bassistant\b/i);
			expect(request.indexOf(goal)).toBeLessThan(request.indexOf(suggestion));
			expect(request.indexOf(suggestion)).toBeLessThan(request.indexOf(current));
			for (const text of [later, stale, suffix]) expect(request).not.toContain(text);
			await peer.controller.stop();
		},
	);

	test.each(["before delegation", "after delegation", "after next user"] as const)(
		"later handoffs omit delegated dialogue and acknowledgements finalized %s",
		async when => {
			const peer = await startVoicePeer();
			const first = "Let's do XYZ.";
			const next = "Awesome, now let's do ABC.";
			peer.create("first", "user");
			peer.done("first", "user", first);
			if (when === "before delegation") {
				peer.create("ack", "assistant");
				peer.done("ack", "assistant", "On it.");
			}
			peer.delegate("first-work", "first");
			if (when !== "before delegation") {
				peer.create("ack", "assistant");
				if (when === "after delegation") peer.done("ack", "assistant", "On it.");
			}
			await peer.admitAll();
			peer.emit({ type: "agent_end", messages: [answer("XYZ is done.")] });
			peer.create("result", "assistant");
			peer.done("result", "assistant", "XYZ is done.");
			peer.create("next", "user");
			peer.done("next", "user", next);
			if (when === "after next user") peer.done("ack", "assistant", "On it.");
			peer.delegate("next-work", "next");
			expect(peer.requests).toEqual([first, next]);
			await peer.controller.stop();
		},
	);

	test.each(["before discussion", "during discussion", "after delegation"] as const)(
		"both sides of new voice discussion survive worker completion %s without repeating earlier work",
		async completion => {
			const peer = await startVoicePeer();
			const first = "Let's do XYZ.";
			peer.create("first", "user");
			peer.done("first", "user", first);
			peer.delegate("first-work", "first");
			await peer.admitAll();
			if (completion === "before discussion") {
				peer.emit({ type: "agent_end", messages: [answer("XYZ is done.")] });
			}
			peer.create("ack", "assistant");
			peer.done("ack", "assistant", "I'll work on XYZ.");
			const dialogue = [
				["user", "Hello."],
				["assistant", "Hi. What's up?"],
				["user", "Not much. How are you?"],
				["assistant", "I'm good! Want to work on MNO?"],
			] as const;
			for (const [index, [role, text]] of dialogue.entries()) {
				peer.create(`chat-${index}`, role);
				if (completion === "during discussion" && index === 2) {
					peer.delta(`chat-${index}`, "Not much.");
					peer.emit({ type: "agent_end", messages: [answer("XYZ is done.")] });
					peer.delta(`chat-${index}`, " How are you?");
				}
				peer.done(`chat-${index}`, role, text);
			}
			const current = "Yeah, let's do that.";
			peer.create("next", "user");
			peer.done("next", "user", current);
			peer.delegate("next-work", "next");
			if (completion === "after delegation") {
				expect(peer.requests).toHaveLength(2);
				peer.emit({ type: "agent_end", messages: [answer("XYZ is done.")] });
			}
			expect(peer.requests).toHaveLength(2);
			const request = peer.requests[1]!;
			expect(peer.requests[0]).toBe(first);
			expect(request).not.toContain("XYZ");
			let previous = -1;
			for (const text of [...dialogue.map(([, text]) => text), current]) {
				expect(request.split(text)).toHaveLength(2);
				expect(request.indexOf(text)).toBeGreaterThan(previous);
				previous = request.indexOf(text);
			}
			await peer.controller.stop();
		},
	);

	test("multiple voice discussions during active work steer disjoint handoffs in conversation order", async () => {
		const peer = await startVoicePeer();
		const first = "List the cedar logs.";
		peer.create("first", "user");
		peer.done("first", "user", first);
		peer.delegate("first-work", "first");
		await peer.admitAll();
		const discussions = [
			[
				["user", "Group the logs by age afterwards."],
				["assistant", "Should I use creation time or modification time?"],
				["user", "Use modification time."],
			],
			[
				["user", "What should we do with empty logs?"],
				["assistant", "Keep them in a separate report."],
				["user", "Yes, do that too."],
			],
		] as const;
		for (const [index, dialogue] of discussions.entries()) {
			peer.create(`ack-${index}`, "assistant");
			peer.done(`ack-${index}`, "assistant", "I'll handle that.");
			for (const [turn, [role, text]] of dialogue.entries()) {
				peer.create(`discussion-${index}-${turn}`, role);
				peer.done(`discussion-${index}-${turn}`, role, text);
			}
			peer.queueNext();
			peer.delegate(`work-${index}`, `discussion-${index}-2`);
		}
		await setImmediate();
		expect(peer.requests).toHaveLength(3);
		expect(peer.replies).toEqual([]);
		for (const [index, dialogue] of discussions.entries()) {
			const request = peer.requests[index + 1]!;
			expect(request).not.toContain(first);
			expect(request).not.toContain("I'll handle that.");
			let previous = -1;
			for (const [, text] of dialogue) {
				expect(request.split(text)).toHaveLength(2);
				expect(request.indexOf(text)).toBeGreaterThan(previous);
				previous = request.indexOf(text);
			}
			for (const [other, otherDialogue] of discussions.entries()) {
				if (other === index) continue;
				for (const [, text] of otherDialogue) expect(request).not.toContain(text);
			}
		}
		await peer.admitAll();
		peer.emit({ type: "agent_end", messages: [answer("The grouped logs and empty-log report are ready.")] });
		await setImmediate();
		expect(
			peer.replies.map(reply => [reply.delegation_item_id, reply.content.map(part => part.text).join("")]),
		).toEqual([["work-1", expect.stringContaining("The grouped logs and empty-log report are ready.")]]);
		await peer.controller.stop();
	});

	test("long undelegated discussions retain every turn and full transcript through the referenced ID", async () => {
		const peer = await startVoicePeer();
		const discussion: string[] = [];
		for (let i = 0; i < 20; i++) {
			const role = i % 2 === 0 ? "user" : "assistant";
			const text = `Point ${i}: ${"full transcript ".repeat(100)}end of point ${i}.`;
			discussion.push(text);
			peer.create(`discussion-${i}`, role);
			peer.delta(`discussion-${i}`, text);
			peer.done(`discussion-${i}`, role, text);
			peer.done(`discussion-${i}`, role, text);
		}
		const current = "Apply the entire plan in that order.";
		const later = "Now commit the changes.";
		peer.create("request", "user");
		peer.done("request", "user", current);
		peer.create("later", "user");
		peer.done("later", "user", later);
		peer.delegate("work", "request");
		const request = peer.requests[0]!;
		let previous = -1;
		for (const text of [...discussion, current]) {
			expect(request.split(text)).toHaveLength(2);
			expect(request.indexOf(text)).toBeGreaterThan(previous);
			previous = request.indexOf(text);
		}
		expect(request).not.toContain(later);
		await peer.admitAll();
		peer.emit({ type: "agent_end", messages: [answer("Plan applied.")] });
		peer.delegate("later-work", "later");
		expect(peer.requests).toEqual([request, later]);
		await peer.controller.stop();
	});

	test("a missing turn.done uses the matching draft, including deltas during the 1500 ms grace period", async () => {
		const peer = await startVoicePeer();
		vi.useFakeTimers();
		peer.create("draft", "user");
		peer.delta("draft", "Open the cedar log");
		peer.delegate("work", "draft", "tail fragment");
		vi.advanceTimersByTime(1499);
		peer.delta("draft", " and count warnings.");
		expect(peer.requests).toEqual([]);
		vi.advanceTimersByTime(1);
		expect(peer.requests).toEqual([expect.stringContaining("Open the cedar log and count warnings.")]);
		peer.done("draft", "user", "Corrected much later.");
		expect(peer.requests).toHaveLength(1);
		await peer.controller.stop();
	});

	test.each(["missing", "supplied"] as const)(
		"an unkeyed Codex handoff with %s content never guesses from unrelated dialogue",
		async content => {
			const peer = await startVoicePeer();
			peer.create("old", "user");
			peer.done("old", "user", "An unrelated earlier task.");
			peer.create("old-reply", "assistant");
			peer.done("old-reply", "assistant", "Let's discuss that first.");
			peer.delegate("unkeyed", undefined, ...(content === "supplied" ? ["A possibly incomplete suffix."] : []));
			await setImmediate();
			expect(peer.requests).toEqual([]);
			expect(peer.replies).toHaveLength(1);
			expect(peer.replies[0]!.delegation_item_id).toBe("unkeyed");
			expect(peer.replies[0]!.content.map(part => part.text).join("")).toMatch(/repeat|again/i);
			// Refusing an uncorrelated handoff must not consume the dialogue needed by a later keyed one.
			peer.create("current", "user");
			peer.done("current", "user", "Now use the plan we discussed.");
			peer.delegate("keyed", "current");
			expect(peer.requests).toEqual([expect.stringContaining("An unrelated earlier task.")]);
			expect(peer.requests[0]).toContain("Let's discuss that first.");
			expect(peer.requests[0]).toContain("Now use the plan we discussed.");
			expect(peer.requests[0]).not.toContain("A possibly incomplete suffix.");
			await peer.controller.stop();
		},
	);

	test("a refused request reports non-execution and does not stall the next delegation", async () => {
		const peer = await startVoicePeer();
		peer.create("refused", "user");
		peer.done("refused", "user", "Inspect the cedar logs.");
		peer.refuseNext();
		peer.delegate("refused-work", "refused");
		await setImmediate();
		expect(peer.controller.phase).toBe("listening");
		expect(peer.replies).toHaveLength(1);
		expect(peer.replies[0]!.delegation_item_id).toBe("refused-work");
		expect(peer.replies[0]!.content.map(part => part.text).join("")).toMatch(/did not start/i);
		peer.create("retry", "user");
		peer.done("retry", "user", "Inspect the oak logs instead.");
		peer.delegate("retry-work", "retry");
		expect(peer.requests).toEqual(["Inspect the cedar logs.", "Inspect the oak logs instead."]);
		await peer.admitAll();
		peer.emit({ type: "agent_end", messages: [answer("The oak logs have no warnings.")] });
		await setImmediate();
		expect(
			peer.replies.map(reply => [reply.delegation_item_id, reply.content.map(part => part.text).join("")]),
		).toEqual([
			["refused-work", expect.stringMatching(/did not start/i)],
			["retry-work", expect.stringContaining("The oak logs have no warnings.")],
		]);
		await peer.controller.stop();
	});

	test.each(["missing turn", "content alone"])(
		"Codex reports %s to the caller instead of dispatching a suffix",
		async kind => {
			const peer = await startVoicePeer();
			vi.useFakeTimers();
			const id = kind === "missing turn" ? "absent" : undefined;
			if (id) {
				peer.create("other", "user");
				peer.done("other", "user", "An unrelated earlier task.");
			}
			peer.delegate("missing-work", id, "misleading content");
			vi.advanceTimersByTime(1500);
			await peer.admitAll();
			expect(peer.requests).toEqual([]);
			expect(peer.replies).toHaveLength(1);
			const reply = peer.replies[0]!;
			expect(reply.delegation_item_id).toBe("missing-work");
			expect(reply.channel).not.toBe("commentary");
			expect(reply.content.map(part => part.text).join("")).toMatch(/repeat|again|hear|transcri/i);
			await peer.controller.stop();
		},
	);

	test("stopping before turn.done cancels the pending Codex handoff", async () => {
		const peer = await startVoicePeer();
		vi.useFakeTimers();
		peer.create("pending", "user");
		peer.delta("pending", "A pending voice request.");
		peer.delegate("pending-work", "pending", "suffix");
		await peer.controller.stop();
		vi.advanceTimersByTime(1500);
		peer.done("pending", "user", "A late final request.");
		expect(peer.requests).toEqual([]);
		expect(peer.replies).toEqual([]);
	});

	test("overlapping Codex handoffs stay FIFO and replies keep their delegation IDs across a late end", async () => {
		const peer = await startVoicePeer();
		const firstRequest = "List the cedar logs.";
		const secondRequest = "Summarize the oak logs.";
		const firstAnswer = "Cedar has three logs.";
		const secondAnswer = "Oak has one warning.";
		peer.create("cedar", "user");
		peer.delegate("first-work", "cedar", "cedar suffix");
		peer.delegate("first-work", "cedar", "duplicate delivery");
		peer.create("oak", "user");
		peer.done("oak", "user", secondRequest);
		peer.delegate("second-work", "oak", "oak suffix");
		expect(peer.requests).toEqual([]);
		peer.done("cedar", "user", firstRequest);
		expect(peer.requests).toEqual([firstRequest, secondRequest]);
		// Dispatch is immediate, but each reply must follow the request actually consumed by the model.
		peer.emit({ type: "agent_end", messages: [answer("An earlier unrelated run ended.")] });
		await peer.admitNext();
		peer.emit({
			type: "message_end",
			message: { ...answer("Reading the cedar logs."), stopReason: "toolUse" },
		});
		peer.emit({ type: "agent_pause", messages: [answer(firstAnswer)], yielded: true, awaiting: true });
		// The first run ends after the next delegation is dispatched, but before it enters the model.
		peer.emit({ type: "agent_end", messages: [answer(firstAnswer)] });
		await peer.admitNext();
		peer.emit({ type: "agent_end", messages: [answer(secondAnswer)] });
		peer.delegate("first-work", "cedar", "replayed after completion");
		// All context sends are serialized promises; let them reach the transport before stopping it.
		await setImmediate();
		expect(peer.requests).toEqual([firstRequest, secondRequest]);
		const spoken = peer.replies.map(reply => [
			reply.delegation_item_id,
			reply.content.map(part => part.text).join(""),
		]);
		expect(spoken).toEqual([
			["first-work", expect.stringContaining("Reading the cedar logs.")],
			["first-work", expect.stringContaining(firstAnswer)],
			["second-work", expect.stringContaining(secondAnswer)],
		]);
		await peer.controller.stop();
	});

	test("a custom endpoint dispatches only its joined content immediately, never a transcript fallback", async () => {
		const peer = await startVoicePeer("custom");
		peer.create("custom-turn", "user");
		peer.delta("custom-turn", "Display transcript only.");
		peer.wire({ type: "input_transcript.added", item: { text: "Display transcript only." } });
		peer.delegate("from-endpoint", "custom-turn", "  Inspect the log.", "Return the first warning.  ");
		const expected = ["Inspect the log.\nReturn the first warning."];
		expect(peer.requests).toEqual(expected);
		await peer.admitAll();
		peer.emit({ type: "agent_end", messages: [answer("First warning.")] });
		peer.delegate("empty", "custom-turn");
		peer.done("custom-turn", "user", "Do not dispatch this transcript.");
		expect(peer.requests).toEqual(expected);
		await peer.controller.stop();
	});
});

describe("live call end as the coding agent sees it", () => {
	test("after an idle stop, the next typed prompt is preceded by one end notice", async () => {
		const { controller, transcript } = await firstRequest();
		transcript.push(answer("Ann and Bo."));
		await controller.stop();
		transcript.push(typed("show them as a table"));

		expect(seen(transcript)).toEqual([
			"voice: list the names",
			"assistant: Ann and Bo.",
			"ended",
			"user: show them as a table",
		]);
		// `/context` shows the notice as part of the typed prompt it precedes.
		const view = convertMessagesForContextView(transcript);
		expect(view.map(entry => [label(entry.message), entry.sourceIndex])).toEqual([
			["voice: list the names", 0],
			["assistant: Ann and Bo.", 1],
			["ended", 2],
			["user: show them as a table", 2],
		]);
	});

	test("a stop while the answer streams puts the notice before the typed prompt, not after it", async () => {
		const { controller, transcript } = await firstRequest();
		await controller.stop();
		transcript.push(typed("use a table", { steering: true }), answer("| name |"), typed("and their ages?"));

		expect(seen(transcript)).toEqual([
			"voice: list the names",
			"ended",
			expect.stringContaining("use a table"),
			"assistant: | name |",
			"user: and their ages?",
		]);
	});

	test("an in-call steer keeps the answer spoken, even when the steer is replayed after disconnect", async () => {
		const { fake, controller, transcript } = await firstRequest();
		const steer = typed("only the first two", { steering: true });
		expect(fake.session.activeVoiceCall).toBeDefined();
		markDuringLiveCall(steer);
		transcript.push(steer, answer("Ann and Bo."));
		expect(seen(transcript)).not.toContain("ended");
		await controller.stop();
		expect(fake.session.activeVoiceCall).toBeUndefined();
		transcript.push(typed("now as a table"));
		const replay = JSON.parse(JSON.stringify(transcript)) as AgentMessage[];
		expect(seen(replay)).toEqual([
			"voice: list the names",
			expect.stringContaining("only the first two"),
			"assistant: Ann and Bo.",
			"ended",
			"user: now as a table",
		]);
	});

	test("a later call's spoken request keeps its voice notice and no stale end notice", async () => {
		const { fake, controller, transcript } = await firstRequest();
		transcript.push(answer("Ann and Bo."));
		await controller.stop();
		const second = await startCall(fake.session);
		second.say("read them again");
		await fake.admitAll();
		transcript.push(answer("Ann and Bo, again."));

		expect(seen(transcript)).toEqual([
			"voice: list the names",
			"assistant: Ann and Bo.",
			"voice: read them again",
			"assistant: Ann and Bo, again.",
		]);

		await second.controller.stop();
		transcript.push(typed("now as a table"));
		expect(seen(transcript).slice(-2)).toEqual(["ended", "user: now as a table"]);
	});

	test("a transcript resumed after a crash mid-call hears the end once, before the first typed prompt", async () => {
		const { transcript } = await firstRequest({ repeat: true });
		transcript.push(answer("Ann and Bo."));
		// The process dies here: no stop, so nothing past the spoken requests is saved.
		const sentBeforeCrash = seen([...transcript]);
		const resumed = [...transcript, typed("show them as a table"), answer("| name |"), typed("add ages")];

		const afterResume = seen(resumed);
		expect(afterResume).toEqual([
			"voice: list the names",
			"voice: read them again",
			"assistant: Ann and Bo.",
			"ended",
			"user: show them as a table",
			"assistant: | name |",
			"user: add ages",
		]);
		expect(afterResume.slice(0, sentBeforeCrash.length)).toEqual(sentBeforeCrash);
	});

	test("both transcripts of a call switched mid-way hear the end before their next typed prompt", async () => {
		const { fake, controller, say } = await firstRequest();
		fake.switchTo("b");
		say("read them again");
		await fake.admitAll();
		await controller.stop();

		const b = [...fake.transcript("b"), typed("as a table")];
		expect(seen(b)).toEqual(["voice: read them again", "ended", "user: as a table"]);
		// Later the user returns to the first transcript and types there.
		const a = [...fake.transcript("a"), typed("and their ages?")];
		expect(seen(a)).toEqual(["voice: list the names", "ended", "user: and their ages?"]);
	});

	test("a call whose spoken request never reached the transcript adds no end notice", async () => {
		const { fake, controller } = await firstRequest({ admit: false });
		await controller.stop();
		fake.dispose();
		await fake.admitAll();

		expect(fake.transcript("a")).toEqual([]);
		expect(seen([typed("hello"), answer("Hi."), typed("list the names")])).toEqual([
			"user: hello",
			"assistant: Hi.",
			"user: list the names",
		]);
	});

	test("turns already sent render the same on every request as the history grows", () => {
		const history: AgentMessage[] = [typed("hello"), answer("Hi.")];
		history.push(custom(LIVE_DELEGATION_MESSAGE_TYPE, "list the names"));
		const requests: Message[][] = [];
		for (const next of [answer("Ann and Bo."), typed("as a table"), answer("| name |"), typed("add ages")]) {
			history.push(next);
			requests.push(convertToLlm(history));
		}
		for (let index = 1; index < requests.length; index++) {
			expect(requests[index].slice(0, requests[index - 1].length)).toEqual(requests[index - 1]);
		}
		expect(requests.at(-1)?.map(label)).toEqual([
			"user: hello",
			"assistant: Hi.",
			"voice: list the names",
			"assistant: Ann and Bo.",
			"ended",
			"user: as a table",
			"assistant: | name |",
			"user: add ages",
		]);
		expect(requests.at(-1)).toEqual(convertToLlm([...history]));
	});

	test("an end notice saved in the transcript is neither repeated nor left dangling", () => {
		const delegation = custom(LIVE_DELEGATION_MESSAGE_TYPE, "list the names");
		const saved = () => custom(LIVE_ENDED_MESSAGE_TYPE, ENDED, false);

		expect(seen([delegation, answer("Ann and Bo."), saved(), typed("as a table")])).toEqual([
			"voice: list the names",
			"assistant: Ann and Bo.",
			"ended",
			"user: as a table",
		]);
		expect(seen([delegation, typed("as a table"), answer("| name |"), saved(), typed("add ages")])).toEqual([
			"voice: list the names",
			"ended",
			"user: as a table",
			"assistant: | name |",
			"user: add ages",
		]);
	});
});
