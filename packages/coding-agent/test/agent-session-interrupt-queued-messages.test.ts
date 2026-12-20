/**
 * Contract: an editor-restoring interrupt (`clearQueue({ forInterrupt: true })` + user-interrupt abort)
 * hands back only what the person typed; visible messages others queued are recorded without starting
 * a turn and go to the model with the next turn; hidden queued context is discarded.
 */
import { afterEach, describe, expect, it } from "bun:test";
import type { AgentMessage, StreamFn } from "@oh-my-pi/pi-agent-core";
import type { Context } from "@oh-my-pi/pi-ai";
import type { MockModel, MockResponse, MockResponseSource } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { createTestSession, disposeTestSessions, holdApiKey } from "./helpers/t-agent-session-7";

const IMAGE = {
	type: "image" as const,
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jD3sAAAAASUVORK5CYII=",
};

/** The person's input as hosts send it. */
const PERSON = { origin: "outside" } as const;

afterEach(disposeTestSessions);

const createSession = (responses: MockResponseSource) => createTestSession({ responses, agent: { convertToLlm } });

/** The first turn stays open (a 60 s mock delay the abort cancels) so messages can queue behind it. */
async function startParked(tail: MockResponse[] = []) {
	const started = Promise.withResolvers<void>();
	const harness = createSession([
		() => {
			started.resolve();
			return { content: ["working"], delayMs: 60_000 };
		},
		...tail,
	]);
	const running = harness.session.prompt("first task");
	await started.promise;
	return { ...harness, running };
}

/**
 * A session whose first request reaches the provider, which starts its stream only when `start` is set and ends it
 * only when the run is aborted; every later request is answered. `written` resolves one macrotask after the first
 * request reaches the provider: by then the agent has taken the request's input events and the start, as it has by
 * the time a person interrupts. `requests` keeps each request as it was sent.
 */
function parkFirstRequest(start: boolean) {
	const written = Promise.withResolvers<void>();
	const requests: Context[] = [];
	const streamFn: StreamFn = (_model, context, options) => {
		const first = requests.length === 0;
		requests.push(context);
		const stream = new AssistantMessageEventStream();
		queueMicrotask(() => {
			if (!first) {
				const message = createAssistantMessage("answered");
				stream.push({ type: "start", partial: message });
				stream.push({ type: "done", reason: "stop", message });
				return;
			}
			if (start) stream.push({ type: "start", partial: createAssistantMessage("") });
			options?.signal?.addEventListener(
				"abort",
				() =>
					stream.push({
						type: "error",
						reason: "aborted",
						error: { ...createAssistantMessage(""), stopReason: "aborted" },
					}),
				{ once: true },
			);
			setImmediate(() => written.resolve());
		});
		return stream;
	};
	return { ...createTestSession({ agent: { streamFn, convertToLlm } }), written: written.promise, requests };
}

/**
 * Holds the session's first model call before its request is written, until the run is aborted; later calls pass.
 * Resolves once that call waits.
 */
function holdFirstModelCall(session: AgentSession) {
	const held = Promise.withResolvers<void>();
	let calls = 0;
	session.agent.addBeforeModelCallHook(async signal => {
		if (calls++ > 0) return;
		held.resolve();
		if (signal?.aborted) return;
		const aborted = Promise.withResolvers<void>();
		signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
		await aborted.promise;
	});
	return held.promise;
}

/** Interrupt the parked turn; nothing stays queued and no further model call starts. */
async function interrupt(session: AgentSession, mock: MockModel, running: Promise<unknown>) {
	const restored = session.clearQueue({ forInterrupt: true });
	await session.abort({ reason: USER_INTERRUPT_LABEL });
	await session.waitForIdle();
	await running.catch(() => {});
	expect(session.agent.hasQueuedMessages()).toBe(false);
	expect(mock.calls).toHaveLength(1);
	return restored;
}

/** Persisted transcript entries as `role[/customType]: text`. */
function transcript(sessionManager: SessionManager): string[] {
	return sessionManager.getBranch().flatMap(entry => {
		if (entry.type === "custom_message") {
			return [`custom/${entry.customType}: ${typeof entry.content === "string" ? entry.content : ""}`];
		}
		if (entry.type !== "message" || entry.message.role !== "user") return [];
		const { content } = entry.message;
		const text = typeof content === "string" ? content : content.map(p => (p.type === "text" ? p.text : "")).join("");
		return [`user: ${text}`];
	});
}

/** Each needle appears in the serialized `value`, after the previous one. */
function expectInOrder(value: unknown, ...needles: string[]) {
	const text = JSON.stringify(value);
	let at = -1;
	for (const needle of needles) {
		const next = text.indexOf(needle, at + 1);
		expect(next).toBeGreaterThan(at);
		at = next;
	}
}

/** How many times `text` appears in the serialized `value`. */
const copies = (value: unknown, text: string) => JSON.stringify(value).split(text).length - 1;

const peerCard = (content: string) => ({ customType: "peer-card", content, display: true });

describe("AgentSession editor-restoring interrupt", () => {
	it("records queued extension messages without resuming, and sends them with the next turn", async () => {
		const { session, sessionManager, mock, running } = await startParked([{ content: ["answered"] }]);
		await session.sendCustomMessage(peerCard("first peer card"), { deliverAs: "steer", triggerTurn: true });
		await session.sendCustomMessage(peerCard("second peer card"), { deliverAs: "followUp" });

		expect(await interrupt(session, mock, running)).toEqual({ steering: [], followUp: [] });
		expect(transcript(sessionManager)).toEqual([
			"user: first task",
			"custom/peer-card: first peer card",
			"custom/peer-card: second peer card",
		]);

		await session.prompt("next prompt");
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(2);
		expectInOrder(mock.calls[1]!.context.messages, "first peer card", "second peer card", "next prompt");
	});

	it("records the messages ahead of a prompt that another source started while the interrupt settled", async () => {
		const { session, sessionManager, mock, running } = await startParked([
			{ content: ["answered"] },
			{ content: ["never seen"] },
		]);
		await session.sendCustomMessage(peerCard("withdrawn peer card"), { deliverAs: "followUp" });

		// After the stopped run settles, and before the abort records what it withdrew, a new prompt
		// is admitted and held in setup (agent not yet streaming).
		const setup = holdApiKey(session.modelRegistry);
		const agentWaitForIdle = session.agent.waitForIdle.bind(session.agent);
		let next: Promise<boolean> | undefined;
		session.agent.waitForIdle = async () => {
			session.agent.waitForIdle = agentWaitForIdle;
			await agentWaitForIdle();
			await running.catch(() => {});
			expect(session.isStreaming).toBe(false);
			next = session.prompt("next prompt");
			await setup.reached;
			expect(session.isStreaming).toBe(true);
			expect(session.agent.state.isStreaming).toBe(false);
		};

		session.clearQueue({ forInterrupt: true });
		await session.abort({ reason: USER_INTERRUPT_LABEL });

		expect(session.agent.state.isStreaming).toBe(false);
		expect(session.agent.hasQueuedMessages()).toBe(false);
		expect(transcript(sessionManager)).toEqual(["user: first task", "custom/peer-card: withdrawn peer card"]);

		setup.release();
		expect(await next).toBe(true);
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(2);
		expectInOrder(mock.calls[1]!.context.messages, "withdrawn peer card", "next prompt");
		expect(transcript(sessionManager)).toEqual([
			"user: first task",
			"custom/peer-card: withdrawn peer card",
			"user: next prompt",
		]);
	});

	it("hands back each typed message separately and keeps an agent-attributed prompt as its own message", async () => {
		const { session, sessionManager, mock, running } = await startParked();
		await session.prompt("typed steer", { streamingBehavior: "steer", images: [IMAGE] });
		await session.sendUserMessage("notice from a bridge", { deliverAs: "steer", attribution: "agent" });
		await session.prompt("typed follow-up", { streamingBehavior: "followUp" });

		const restored = await interrupt(session, mock, running);

		expect(restored.steering).toHaveLength(1);
		expect(restored.steering[0]!.text).toBe("typed steer");
		expect(restored.steering[0]!.images).toHaveLength(1);
		expect(restored.followUp).toEqual([
			{ text: "typed follow-up", images: undefined, richText: ["typed follow-up"] },
		]);
		const recorded = session.agent.state.messages.filter(
			message => message.role === "user" && JSON.stringify(message.content).includes("notice from a bridge"),
		);
		expect(recorded).toHaveLength(1);
		expect(recorded[0]).toMatchObject({ role: "user", attribution: "agent" });
		expect(transcript(sessionManager)).toEqual(["user: first task", "user: notice from a bridge"]);
	});

	it("records an agent prompt with the hidden companion queued for it, and drops a restored prompt's companion", async () => {
		const { session, sessionManager, mock, running } = await startParked();
		// The queue shape #queueUserMessage publishes: each prompt's hidden companion right before it.
		for (const attribution of ["user", "agent"] as const) {
			const label = attribution === "user" ? "typed" : "agent";
			session.agent.steer({
				role: "custom",
				customType: "ultrathink-notice",
				content: `notice for the ${label} prompt`,
				display: false,
				attribution: "user",
				timestamp: Date.now(),
			});
			session.agent.steer({
				role: "user",
				content: [{ type: "text", text: `${label} prompt` }],
				steering: true,
				attribution,
				timestamp: Date.now(),
			});
		}

		const restored = await interrupt(session, mock, running);

		expect(restored.steering).toEqual([{ text: "typed prompt", images: undefined, richText: ["typed prompt"] }]);
		expect(transcript(sessionManager)).toEqual([
			"user: first task",
			"custom/ultrathink-notice: notice for the agent prompt",
			"user: agent prompt",
		]);
	});

	it("records an extension message the run already took for its next model call exactly once", async () => {
		const { session, sessionManager, mock } = createSession([
			{ content: ["first reply"] },
			{ content: ["never seen"] },
		]);
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let calls = 0;
		// Queued during the first call; the loop dequeues it for the second call, held here before recording.
		const removeGate = session.agent.addBeforeModelCallHook(async () => {
			if (calls++ === 0) {
				await session.sendCustomMessage(peerCard("withdrawn peer card"), { deliverAs: "steer" });
				return;
			}
			reached.resolve();
			await release.promise;
		});
		const ends: AgentMessage[][] = [];
		session.subscribe(event => {
			if (event.type === "agent_end") ends.push(event.messages);
		});
		const running = session.prompt("first task");
		await reached.promise;
		expect(session.agent.hasQueuedMessages()).toBe(false);

		const restored = session.clearQueue({ forInterrupt: true });
		const aborting = session.abort({ reason: USER_INTERRUPT_LABEL });
		release.resolve();
		await aborting;
		await running.catch(() => {});
		removeGate();

		expect(restored).toEqual({ steering: [], followUp: [] });
		expect(transcript(sessionManager).filter(line => line.includes("withdrawn peer card"))).toEqual([
			"custom/peer-card: withdrawn peer card",
		]);
		expect(ends.flat().filter(message => JSON.stringify(message).includes("withdrawn peer card"))).toEqual([]);
		expect(mock.calls).toHaveLength(1);
	});

	it("discards hidden queued context instead of recording it", async () => {
		const { session, sessionManager, mock, running } = await startParked();
		await session.sendCustomMessage(
			{ customType: "hidden-context", content: "hidden context", display: false },
			{ deliverAs: "steer" },
		);
		await session.followUp("hidden directive", undefined, { synthetic: true });

		await interrupt(session, mock, running);

		expect(transcript(sessionManager)).toEqual(["user: first task"]);
		expect(JSON.stringify(session.agent.state.messages)).not.toMatch(/hidden (context|directive)/);
	});

	// Failure mode: the interrupt hands the follow-up back to the editor while the provider may already hold its request,
	// and the stopped run drops it: the model can have seen input the transcript lacks, and resubmitting the restored text
	// sends it twice.
	it("keeps a follow-up whose request was written with its stopped run: recorded once, not handed back, not sent again", async () => {
		const { session, sessionManager, written, requests } = parkFirstRequest(false);
		await session.followUp("typed follow-up", undefined, PERSON);
		await written;

		const restored = session.clearQueue({ forInterrupt: true });
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		await session.waitForIdle();
		await session.prompt("next prompt");
		await session.waitForIdle();

		expect({
			restored: restored.followUp.map(message => message.text),
			recorded: transcript(sessionManager),
			copiesSentAfterInterrupt: requests.slice(1).map(request => copies(request, "typed follow-up")),
		}).toEqual({
			restored: [],
			recorded: ["user: typed follow-up", "user: next prompt"],
			copiesSentAfterInterrupt: [1],
		});
	});

	// Failure mode: a follow-up the interrupt hands back still goes out with a later request, or stays in history, so
	// resubmitting the restored text sends it twice.
	it("hands back a follow-up dequeued for a request not yet written, and neither records nor sends it", async () => {
		const { session, sessionManager, mock } = createSession([{ content: ["answered"] }]);
		const held = holdFirstModelCall(session);
		await session.followUp("typed follow-up", undefined, PERSON);
		await held;

		const restored = session.clearQueue({ forInterrupt: true });
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		await session.waitForIdle();
		await session.prompt("next prompt");
		await session.waitForIdle();

		expect({
			restored: restored.followUp.map(message => message.text),
			recorded: transcript(sessionManager),
			copiesSent: mock.calls.map(call => copies(call.context, "typed follow-up")),
		}).toEqual({ restored: ["typed follow-up"], recorded: ["user: next prompt"], copiesSent: [0] });
	});

	// Failure mode: a follow-up the provider already took is handed back to the editor as unsent, or dropped from the
	// transcript of the run that sent it.
	it("records a follow-up whose request the provider accepted, and hands nothing back", async () => {
		const { session, sessionManager, written } = parkFirstRequest(true);
		await session.followUp("typed follow-up", undefined, PERSON);
		await written;

		const restored = session.clearQueue({ forInterrupt: true });
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		await session.waitForIdle();

		expect({ restored, recorded: transcript(sessionManager) }).toEqual({
			restored: { steering: [], followUp: [] },
			recorded: ["user: typed follow-up"],
		});
	});

	// Failure mode: a peer's IRC message that arrives while the follow-up waits for its request wakes a run after the
	// interrupt, and that run sends the follow-up the interrupt handed back to the editor.
	it("keeps a follow-up it hands back out of the run an IRC message wakes after the interrupt", async () => {
		const { session, mock } = createSession([{ content: ["answered"] }]);
		const held = holdFirstModelCall(session);
		await session.followUp("typed follow-up", undefined, PERSON);
		await held;
		await session.deliverIrcMessage({ id: "peer-1", from: "peer", to: "main", body: "peer message", ts: Date.now() });

		const restored = session.clearQueue({ forInterrupt: true });
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		await session.waitForIdle();

		const woken = mock.calls.map(call => call.context);
		expect({
			restored: restored.followUp.map(message => message.text),
			wakes: woken.filter(request => JSON.stringify(request).includes("peer message")).length,
			wakesSendingFollowUp: woken.filter(request => JSON.stringify(request).includes("typed follow-up")).length,
		}).toEqual({ restored: ["typed follow-up"], wakes: 1, wakesSendingFollowUp: 0 });
	});

	// Failure mode: the interrupt hands back a follow-up whose written request the provider may hold, and the run the IRC
	// message wakes sends a history that lacks it.
	it("keeps a written follow-up with its stopped run, and the run an IRC message wakes carries it once as history", async () => {
		const { session, sessionManager, written, requests } = parkFirstRequest(false);
		await session.followUp("typed follow-up", undefined, PERSON);
		await written;
		await session.deliverIrcMessage({ id: "peer-1", from: "peer", to: "main", body: "peer message", ts: Date.now() });

		const restored = session.clearQueue({ forInterrupt: true });
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		await session.waitForIdle();

		const woken = requests.slice(1);
		expect({
			restored: restored.followUp.map(message => message.text),
			recorded: transcript(sessionManager).filter(line => line.includes("typed follow-up")),
			wakes: woken.filter(request => JSON.stringify(request).includes("peer message")).length,
			followUpCopiesPerWake: woken.map(request => copies(request, "typed follow-up")),
		}).toEqual({ restored: [], recorded: ["user: typed follow-up"], wakes: 1, followUpCopiesPerWake: [1] });
	});
});
