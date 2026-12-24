/**
 * Contract: steer and follow-up messages still queued when a session closes are recorded in its transcript, as an
 * interrupt records the ones it withdraws, so the next prompt carries them; a message queued after that is refused
 * instead of acknowledged and then lost with the session.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { MockHandler } from "@oh-my-pi/pi-ai/providers/mock";
import { PromptDroppedError } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	continuingFromLastBatch,
	hasRestorableTurn,
	lastBatchStarted,
	SAVED_QUEUE_CUSTOM_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as imageLoading from "../src/utils/image-loading";
import { createTestSession, disposeTestSessions } from "./helpers/t-agent-session-7";

afterEach(async () => {
	await disposeTestSessions();
	vi.restoreAllMocks();
});

type MockResponseFn = Extract<MockHandler, (...args: never[]) => unknown>;
const probeSchema = type({});
const probeTool: AgentTool<typeof probeSchema, Record<string, never>> = {
	name: "probe",
	label: "Probe",
	description: "Probe tool",
	parameters: probeSchema,
	async execute() {
		return { content: [{ type: "text", text: "ok" }], details: {} };
	},
};
const held: MockResponseFn = () => ({ content: ["never streamed"], delayMs: 60_000 });

/** A persisted session whose first turn is parked at the provider (`provider` answers it), so messages queue behind it. */
async function parkTurn(provider: MockResponseFn = held, agentKind?: "sub") {
	const started = Promise.withResolvers<void>();
	const harness = createTestSession({
		sessionManager: "persisted",
		agent: { convertToLlm },
		...(agentKind && { config: { agentKind } }),
		responses: [
			(context, options) => {
				started.resolve();
				return provider(context, options);
			},
		],
	});
	const running = harness.session.prompt("first task").catch(() => {});
	await started.promise;
	return { ...harness, running };
}

/** The user messages and custom messages of the saved session file, as `role: text`. */
async function savedTranscript(sessionManager: SessionManager): Promise<string[]> {
	const saved = await SessionManager.open(sessionManager.getSessionFile()!);
	return saved.getBranch().flatMap(entry => {
		if (entry.type === "custom_message") {
			return [`custom/${entry.customType}: ${typeof entry.content === "string" ? entry.content : ""}`];
		}
		if (entry.type !== "message") return [];
		const { message } = entry;
		if (message.role === "assistant") return [`assistant: ${message.stopReason}`];
		if (message.role !== "user") return [];
		const { content } = message;
		return [
			`user: ${typeof content === "string" ? content : content.map(p => (p.type === "text" ? p.text : "")).join("")}`,
		];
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

describe("AgentSession close with queued messages", () => {
	it("records what the queues still hold, steering first, and drops hidden context and directives", async () => {
		const { session, sessionManager, running } = await parkTurn();
		await session.sendUserMessage("then run the tests", { deliverAs: "followUp" });
		await session.sendUserMessage("use the new API instead", { deliverAs: "steer" });
		await session.sendCustomMessage(
			{ customType: "peer-card", content: "a peer's card", display: true },
			{ deliverAs: "followUp" },
		);
		await session.sendCustomMessage(
			{ customType: "hidden-context", content: "hidden context", display: false },
			{ deliverAs: "followUp" },
		);
		await session.followUp("hidden directive", undefined, { synthetic: true });

		await session.dispose();
		await running;

		const saved = await savedTranscript(sessionManager);
		expect(saved).toEqual([
			"user: first task",
			"assistant: aborted",
			"user: use the new API instead",
			"user: then run the tests",
			"custom/peer-card: a peer's card",
		]);
		expect(await Bun.file(sessionManager.getSessionFile()!).text()).not.toMatch(/hidden (context|directive)/);
		const savedEntries = (await SessionManager.open(sessionManager.getSessionFile()!)).getEntries();
		const marker = savedEntries.find(
			entry => entry.type === "custom" && entry.customType === SAVED_QUEUE_CUSTOM_TYPE,
		);
		expect(marker?.type === "custom" ? marker.data : undefined).toEqual({ count: 2 });
	});

	it("records a steer the provider had already taken into its response, once", async () => {
		const taken = Promise.withResolvers<void>();
		const { session, sessionManager, running } = await parkTurn(async (context, options) => {
			const { liveSteering, signal } = options ?? {};
			if (!liveSteering || !signal) throw new Error("Expected a live steering channel");
			await liveSteering.wait(signal);
			(await liveSteering.claim(signal))?.accept();
			taken.resolve();
			return held(context, options);
		});
		await session.sendUserMessage("steered into the response", { deliverAs: "steer" });
		await taken.promise;

		await session.dispose();
		await running;

		expect((await savedTranscript(sessionManager)).filter(entry => entry.startsWith("user: steered"))).toEqual([
			"user: steered into the response",
		]);
	});

	it("sends them to the model with the next prompt once the session is resumed", async () => {
		const { session, sessionManager, running } = await parkTurn();
		await session.sendUserMessage("use the new API instead", { deliverAs: "steer" });
		await session.followUp("then run the tests");
		await session.dispose();
		await running;

		const resumed = createTestSession({
			sessionManager: await SessionManager.open(sessionManager.getSessionFile()!),
			agent: { convertToLlm },
			responses: [{ content: ["noted"], stopReason: "stop" }],
		});
		await resumed.session.prompt("where were we?");

		expect(resumed.mock.calls).toHaveLength(1);
		expectInOrder(
			resumed.mock.calls[0]!.context.messages,
			"first task",
			"use the new API instead",
			"then run the tests",
			"where were we?",
		);
	});

	it("saves a queued steer of a subagent the close cut off mid-run", async () => {
		const { session, sessionManager, running } = await parkTurn(held, "sub");
		await session.followUp("budget left: wrap up", undefined, { attribution: "agent" });

		await session.dispose();
		await running;

		const saved = await SessionManager.open(sessionManager.getSessionFile()!);
		expect(await savedTranscript(sessionManager)).toContain("user: budget left: wrap up");
		expect(hasRestorableTurn(saved.getBranch())).toBe(true);
	});

	it("saves nothing for a finished subagent, so a restore does not revive it", async () => {
		const { session, sessionManager } = createTestSession({
			sessionManager: "persisted",
			agent: { convertToLlm },
			config: { agentKind: "sub" },
			responses: [{ content: ["done"], stopReason: "stop" }],
		});
		await session.prompt("first task");
		// The async budget steer a finished subagent can still receive; the queue drain is held so it stays queued.
		await session.withQueueDrainPaused(async () => {
			await session.followUp("budget notice", undefined, { attribution: "agent" });
			await session.dispose();
		});

		const saved = await SessionManager.open(sessionManager.getSessionFile()!);
		expect(await savedTranscript(sessionManager)).toEqual(["user: first task", "assistant: stop"]);
		expect(hasRestorableTurn(saved.getBranch())).toBe(false);
	});

	it("keeps a branch cut through saved messages self-consistent", async () => {
		const started = Promise.withResolvers<void>();
		const { session, sessionManager } = createTestSession({
			sessionManager: "persisted",
			agent: { convertToLlm },
			tools: [probeTool],
			responses: [
				{ content: [{ type: "toolCall", id: "call_1", name: "probe", arguments: {} }] },
				() => {
					started.resolve();
					return { content: ["never streamed"], delayMs: 60_000 };
				},
			],
		});
		const runningPrompt = session.prompt("first task").catch(() => {});
		await started.promise;
		await session.sendUserMessage("use the new API instead", { deliverAs: "steer" });
		await session.followUp("then run the tests");
		await session.dispose();
		await runningPrompt;
		const file = sessionManager.getSessionFile()!;
		const saved = await SessionManager.open(file);
		const entries = saved.getEntries();
		const marker = entries.find(entry => entry.type === "custom" && entry.customType === SAVED_QUEUE_CUSTOM_TYPE);
		const savedTexts = entries.filter(entry => entry.type === "message" && entry.message.role === "user").slice(1);
		expect(savedTexts).toHaveLength(2);
		expect(marker?.type === "custom" ? marker.data : undefined).toEqual({ count: 2 });
		for (const cut of ["first saved message", "second saved message", "marker"] as const) {
			const leaf = cut === "marker" ? marker! : savedTexts[cut === "first saved message" ? 0 : 1]!;
			const branchFile = (await SessionManager.open(file)).createBranchedSession(leaf.id);
			expect(branchFile).toBeDefined();
			const branch = await SessionManager.open(branchFile!);
			branch.appendMessage({ role: "user", content: "a genuine later prompt", timestamp: Date.now() });
			const branchEntries = branch.getBranch();
			expect({ cut, continuing: continuingFromLastBatch(branchEntries, { call_1: ["Cut"] }) }).toEqual({
				cut,
				continuing: [],
			});
			expect({ cut, started: lastBatchStarted(branchEntries) }).toEqual({ cut, started: false });
		}
	});

	it("writes the session file when the saved messages are all the session has", async () => {
		// No turn was ever answered, so there is no file yet; the held queue is all there is to save.
		const { session, sessionManager } = createTestSession({ sessionManager: "persisted", agent: { convertToLlm } });
		await session.withQueueDrainPaused(async () => {
			await session.followUp("typed while the queue was held");
			await session.dispose();
		});

		expect(sessionManager.isSessionOnDisk()).toBe(true);
		expect(await savedTranscript(sessionManager)).toEqual(["user: typed while the queue was held"]);
	});

	it("drops a prompt submitted while closing even when preparation outlives dispose()", async () => {
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
			entered.resolve();
			await gate.promise;
			return images;
		});
		const reachedClose = Promise.withResolvers<void>();
		const releaseClose = Promise.withResolvers<void>();
		const { session, sessionManager } = createTestSession({
			sessionManager: "persisted",
			agent: { convertToLlm },
			responses: [{ content: ["answered"], stopReason: "stop" }],
		});
		const close = sessionManager.close.bind(sessionManager);
		vi.spyOn(sessionManager, "close").mockImplementation(async () => {
			reachedClose.resolve();
			await releaseClose.promise;
			return close();
		});
		const closing = session.dispose();
		await reachedClose.promise;
		const prompting = session.prompt("late prompt", { followUps: ["a follow-up"], throwOnDrop: true });
		await entered.promise;
		releaseClose.resolve();
		await closing;
		gate.resolve();
		await expect(prompting).rejects.toBeInstanceOf(PromptDroppedError);
	});

	it("drops a prompt submitted before closing when preparation finishes during close", async () => {
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
			entered.resolve();
			await gate.promise;
			return images;
		});
		const reachedClose = Promise.withResolvers<void>();
		const releaseClose = Promise.withResolvers<void>();
		const { session, sessionManager, mock } = createTestSession({
			sessionManager: "persisted",
			agent: { convertToLlm },
			responses: [{ content: ["must not run"], stopReason: "stop" }],
		});
		const dropped: string[] = [];
		session.setPromptDropped(prompt => dropped.push(prompt.text));
		const close = sessionManager.close.bind(sessionManager);
		vi.spyOn(sessionManager, "close").mockImplementation(async () => {
			reachedClose.resolve();
			await releaseClose.promise;
			return close();
		});
		const prompting = session.prompt("submitted before close", { throwOnDrop: true });
		await entered.promise;
		const closing = session.dispose();
		await reachedClose.promise;
		try {
			gate.resolve();
			await expect(prompting).rejects.toBeInstanceOf(PromptDroppedError);
			expect(dropped).toEqual(["submitted before close"]);
			expect(mock.calls).toHaveLength(0);
		} finally {
			gate.resolve();
			releaseClose.resolve();
			await closing;
		}
	});

	it("stops refusing prompt() once dispose() settles, even when it rejected", async () => {
		const { session, sessionManager } = createTestSession({
			sessionManager: "persisted",
			agent: { convertToLlm },
			responses: [{ content: ["answered"], stopReason: "stop" }],
		});
		vi.spyOn(sessionManager, "close").mockRejectedValue(new Error("close failed"));

		await expect(session.dispose()).rejects.toThrow("close failed");
		await expect(session.prompt("after failed dispose", { throwOnDrop: true })).resolves.toBe(true);
		// The memoized dispose promise stays rejected: let the harness cleanup settle without awaiting it.
		vi.spyOn(session, "dispose").mockResolvedValue(undefined);
	});

	it("refuses a message queued after the queues were recorded, and saves nothing of it", async () => {
		const { session, sessionManager, running } = await parkTurn();
		await session.sendUserMessage("queued before the close", { deliverAs: "steer" });
		// Hold the close right after the queues were recorded: the transcript is sealed and closed next.
		const reachedClose = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const close = sessionManager.close.bind(sessionManager);
		vi.spyOn(sessionManager, "close").mockImplementation(async () => {
			reachedClose.resolve();
			await release.promise;
			return close();
		});
		const closing = session.dispose();
		try {
			await reachedClose.promise;
			await expect(session.steer("steered too late")).rejects.toBeInstanceOf(PromptDroppedError);
			await expect(session.followUp("followed up too late")).rejects.toBeInstanceOf(PromptDroppedError);
			await expect(session.sendUserMessage("relayed too late", { deliverAs: "steer" })).rejects.toBeInstanceOf(
				PromptDroppedError,
			);
			await expect(session.sendUserMessage("relayed too late")).rejects.toBeInstanceOf(PromptDroppedError);
			await expect(
				session.prompt("queued too late", { streamingBehavior: "steer", throwOnDrop: true }),
			).rejects.toBeInstanceOf(PromptDroppedError);
			await expect(session.prompt("started too late", { throwOnDrop: true })).rejects.toBeInstanceOf(
				PromptDroppedError,
			);
			expect(session.queuedMessageCount).toBe(0);
		} finally {
			release.resolve();
		}
		await closing;
		await running;

		expect((await savedTranscript(sessionManager)).slice(2)).toEqual(["user: queued before the close"]);
	});
});
