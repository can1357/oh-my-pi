/**
 * Contract: an editor-restoring interrupt (`clearQueue({ forInterrupt: true })` + user-interrupt abort)
 * hands back only what the person typed; visible messages others queued are recorded without starting
 * a turn and go to the model with the next turn; hidden queued context is discarded.
 * A follow-up queued while an interrupt still unwinds runs once it settles when the user set it off,
 * typed or as a command's hidden kickoff; any other hidden follow-up waits for the user.
 */
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import {
	createMockModel,
	type MockModel,
	type MockResponse,
	type MockResponseSource,
} from "@oh-my-pi/pi-ai/providers/mock";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { executeBuiltinSlashCommand } from "../src/slash-commands/builtin-registry";
import { createTestSession, disposeTestSessions, holdApiKey } from "./helpers/t-agent-session-7";
import { useModeHarness } from "./helpers/tcodingagen19";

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
});

/** Interrupt the running turn and run `submit` while the abort still unwinds. */
async function submitDuringInterrupt(session: AgentSession, submit: () => Promise<unknown>) {
	const agentWaitForIdle = session.agent.waitForIdle.bind(session.agent);
	session.agent.waitForIdle = async () => {
		session.agent.waitForIdle = agentWaitForIdle;
		expect(session.isStreaming).toBe(true);
		await submit();
		expect(session.agent.peekFollowUpQueue()).toHaveLength(1);
		await agentWaitForIdle();
	};
	await session.abort({ reason: USER_INTERRUPT_LABEL });
	await session.waitForIdle();
}

describe("AgentSession follow-up queued while an interrupt unwinds", () => {
	it.each([
		["runs a typed one", undefined, 2],
		["runs a hidden one the user set off", { synthetic: true, userInitiated: true }, 2],
		["holds a hidden one the user did not set off", { synthetic: true }, 1],
	])("%s", async (_case, options, calls) => {
		const { session, mock, running } = await startParked([{ content: ["answered"] }]);
		await submitDuringInterrupt(session, () => session.followUp("queued work", undefined, options));
		await running.catch(() => {});

		expect(mock.calls).toHaveLength(calls);
		expect(session.agent.peekFollowUpQueue()).toHaveLength(2 - calls);
	});
});

describe("command kickoff queued while an interrupt unwinds", () => {
	let mock: MockModel;
	const h = useModeHarness({
		setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
		agent: { getApiKey: () => "test-key", convertToLlm, streamFn: (...args) => mock.stream(...args) },
	});

	it.each(["/guided-goal ship the release", "/ratchet speed up the parser"])("runs %s", async command => {
		await h.mode.init({ suppressWelcomeIntro: true });
		// What `/ratchet` asks of the session before it sends its kickoff.
		const enabled = h.session.getEnabledToolNames();
		spyOn(h.session, "getEnabledToolNames").mockReturnValue([...enabled, "eval", "task"]);
		spyOn(h.session, "getEvalPreludes").mockReturnValue([{ name: "ratchet", documentation: "hillclimb" }] as never);
		const started = Promise.withResolvers<void>();
		mock = createMockModel({
			responses: [
				() => {
					started.resolve();
					return { content: ["working"], delayMs: 60_000 };
				},
				{ content: ["on it"] },
			],
		});
		const running = h.session.prompt("first task");
		await started.promise;
		await submitDuringInterrupt(h.session, () => executeBuiltinSlashCommand(command, { ctx: h.mode }));
		await running.catch(() => {});

		expect(mock.calls).toHaveLength(2);
		expectInOrder(mock.calls[1]!.context.messages, "first task", command.slice(command.indexOf(" ") + 1));
		expect(h.session.agent.hasQueuedMessages()).toBe(false);
	});
});
