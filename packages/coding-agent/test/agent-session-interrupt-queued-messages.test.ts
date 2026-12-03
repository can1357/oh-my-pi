/**
 * Contract: an editor-restoring interrupt (`clearQueue({ forInterrupt: true })` + user-interrupt abort)
 * hands back only what the person typed; visible messages others queued are recorded without starting
 * a turn and go to the model with the next turn; hidden queued context is discarded.
 */
import { afterEach, describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { MockModel, MockResponse, MockResponseSource } from "@oh-my-pi/pi-ai/providers/mock";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	convertToLlm,
	SKILL_PROMPT_MESSAGE_TYPE,
	USER_INTERRUPT_LABEL,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createTestSession, disposeTestSessions, holdApiKey } from "./helpers/t-agent-session-7";

const IMAGE = {
	type: "image" as const,
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jD3sAAAAASUVORK5CYII=",
};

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
		expect(restored.followUp).toEqual([{ text: "typed follow-up", images: undefined }]);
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

		expect(restored.steering).toEqual([{ text: "typed prompt", images: undefined }]);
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

	it("records input an extension forwarded with a tag intact instead of merging it into the editor", async () => {
		const { session, sessionManager, mock, running } = await startParked();

		// What an extension's `sendUserMessage(…, { expand: true, tag })` queues while the agent
		// streams: a user turn carrying the bridge's tag.
		await session.prompt("forwarded message", { streamingBehavior: "steer", tag: "bridge-msg-1" });
		await session.prompt("typed here", { streamingBehavior: "steer" });

		// The stopped run does not resume on it: interrupt() checks nothing stays queued and no second call starts.
		const restored = await interrupt(session, mock, running);

		// Only the person's own typing goes back to the editor ...
		expect(restored).toEqual({
			steering: [{ text: "typed here", images: undefined, richText: ["typed here"] }],
			followUp: [],
		});
		// ... and the forwarded input is recorded once with its tag, live and persisted, so the bridge finds it.
		expect(
			session.agent.state.messages.filter(message => message.role === "user" && message.tag === "bridge-msg-1"),
		).toMatchObject([{ content: [{ type: "text", text: "forwarded message" }] }]);
		expect(
			sessionManager
				.getBranch()
				.filter(
					entry =>
						entry.type === "message" && entry.message.role === "user" && entry.message.tag === "bridge-msg-1",
				),
		).toHaveLength(1);
		expect(transcript(sessionManager)).toEqual(["user: first task", "user: forwarded message"]);
	});

	it("records a tagged skill prompt an extension forwarded instead of handing it to the editor", async () => {
		const { session, sessionManager, mock, running } = await startParked();

		// What `sendUserMessage("/skill:demo …", { expand: true, tag })` queues while the agent streams.
		await session.promptCustomMessage(
			{
				customType: SKILL_PROMPT_MESSAGE_TYPE,
				content: "skill body",
				display: true,
				attribution: "user",
				tag: "bridge-msg-2",
			},
			{ streamingBehavior: "steer", queueChipText: "/skill:demo" },
		);

		const restored = await interrupt(session, mock, running);

		expect(restored).toEqual({ steering: [], followUp: [] });
		expect(
			sessionManager.getBranch().filter(entry => entry.type === "custom_message" && entry.tag === "bridge-msg-2"),
		).toMatchObject([{ customType: SKILL_PROMPT_MESSAGE_TYPE }]);
	});

	it("never hands tagged input back as text: Alt+Up, RPC take and a plain clear leave it queued with its tag", async () => {
		const { session, mock, running } = await startParked([{ content: ["answered"] }]);

		await session.prompt("typed here", { streamingBehavior: "steer" });
		// Tagged input as #queueUserMessage publishes it: its hidden companion right before it.
		session.agent.steer({
			role: "custom",
			customType: "ultrathink-notice",
			content: "notice for the forwarded message",
			display: false,
			attribution: "user",
			timestamp: Date.now(),
		});
		await session.prompt("forwarded message", { streamingBehavior: "steer", tag: "bridge-msg-3" });

		// The chip stays visible ...
		expect(session.getQueuedMessages().steering).toEqual(["typed here", "forwarded message"]);
		// ... but Alt+Up steps over it to the typed message, then finds nothing else to restore,
		expect(session.popLastQueuedMessage()).toEqual({
			text: "typed here",
			images: undefined,
			richText: ["typed here"],
			queue: "steering",
		});
		expect(session.popLastQueuedMessage()).toBeUndefined();
		// RPC take/remove does not match it,
		expect(session.takeQueuedMessage("forwarded message", "steering")).toBeUndefined();
		// and a plain clear restores nothing of it and keeps it, tag intact, with its companion.
		await session.prompt("typed again", { streamingBehavior: "steer" });
		expect(session.clearQueue()).toEqual({
			steering: [{ text: "typed again", images: undefined, richText: ["typed again"] }],
			followUp: [],
		});
		expect(session.agent.peekSteeringQueue()).toMatchObject([
			{ role: "custom", customType: "ultrathink-notice" },
			{ role: "user", tag: "bridge-msg-3" },
		]);

		// The run goes on and delivers it with its tag and companion (an internal abort hands the
		// stranded queue to a fresh turn).
		await session.abort();
		await session.waitForIdle();
		await running.catch(() => {});
		const delivered = session.agent.state.messages;
		const taggedIndex = delivered.findIndex(message => message.role === "user" && message.tag === "bridge-msg-3");
		expect(taggedIndex).toBeGreaterThan(0);
		expect(delivered[taggedIndex - 1]).toMatchObject({ role: "custom", customType: "ultrathink-notice" });
		expect(mock.calls).toHaveLength(2);
	});
});
