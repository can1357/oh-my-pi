/**
 * Contract: `/schedule` resolves its time argument, and the session's scheduler sends each prompt as a
 * user turn once due (behind a running turn), keeps it across a reopen of the session file, and never
 * sends a cancelled one.
 */
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { scheduler as eventLoop } from "node:timers/promises";
import type { UsageLimit } from "@oh-my-pi/pi-ai";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import {
	BUSY_RETRY_MS,
	PromptScheduler,
	RESET_GRACE_MS,
	type ScheduledPrompt,
	type ScheduledPromptDelivery,
	type ScheduledPromptsEntryData,
	SCHEDULED_PROMPTS_CUSTOM_TYPE,
	readScheduledPrompts,
	resolveRateLimitResetAt,
	resolveScheduleWhen,
} from "@oh-my-pi/pi-coding-agent/session/scheduled-prompts";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { createTestSession, disposeTestSessions, type TestSession } from "./helpers/t-agent-session-7";

afterEach(disposeTestSessions);

const MIN = 60_000;
const HOUR = 60 * MIN;
const noReset = async (): Promise<number | undefined> => undefined;

describe("resolveScheduleWhen", () => {
	const now = new Date(2026, 10, 30, 23, 50, 0, 0).getTime();

	it.each([
		{ when: "2h30m", dueAt: now + 2 * HOUR + 30 * MIN },
		{ when: "45m", dueAt: now + 45 * MIN },
		{ when: "1d2h", dueAt: now + 26 * HOUR },
		{ when: "23:55", dueAt: new Date(2026, 10, 30, 23, 55).getTime() },
		// Past today's time: the next occurrence is after midnight.
		{ when: "00:10", dueAt: new Date(2026, 11, 1, 0, 10).getTime() },
		{ when: "23:50", dueAt: new Date(2026, 11, 1, 23, 50).getTime() },
		{ when: "7:30am", dueAt: new Date(2026, 11, 1, 7, 30).getTime() },
		{ when: "12am", dueAt: new Date(2026, 11, 1, 0, 0).getTime() },
	])("$when resolves to its due time", async ({ when, dueAt }) => {
		expect(await resolveScheduleWhen(when, now, noReset)).toEqual({ dueAt });
	});

	it.each(["0m", "25:00", "13pm", "5", "soon"])("rejects %s", async when => {
		expect(await resolveScheduleWhen(when, now, noReset)).toMatchObject({ kind: "invalid" });
	});

	it("reset waits for the known reset time, plus a grace period", async () => {
		const resetAt = now + 3 * HOUR;
		expect(await resolveScheduleWhen("reset", now, async () => resetAt)).toEqual({
			dueAt: resetAt + RESET_GRACE_MS,
		});
		expect(await resolveScheduleWhen("limit", now, async () => resetAt)).toEqual({
			dueAt: resetAt + RESET_GRACE_MS,
		});
	});

	it("reset is refused when omp does not know the reset time", async () => {
		expect(await resolveScheduleWhen("reset", now, noReset)).toMatchObject({ kind: "unknown-reset" });
		// A reset already behind us is no answer either.
		expect(await resolveScheduleWhen("reset", now, async () => now - MIN)).toMatchObject({
			kind: "unknown-reset",
		});
	});
});

describe("resolveRateLimitResetAt", () => {
	const nowMs = 1_000_000_000;
	const limit = (windowId: string, usedFraction: number, resetsAt: number): UsageLimit => ({
		id: windowId,
		label: windowId,
		scope: { provider: "anthropic", windowId },
		window: { id: windowId, label: windowId, resetsAt },
		amount: { usedFraction, unit: "percent" },
	});

	it("waits for the latest of the exhausted windows and known blocks", () => {
		expect(
			resolveRateLimitResetAt({
				nowMs,
				blockedUntil: [nowMs + 2 * HOUR, undefined],
				limits: [limit("5h", 1, nowMs + HOUR), limit("7d", 1, nowMs + 50 * HOUR), limit("1h", 0.2, nowMs + MIN)],
			}),
		).toBe(nowMs + 50 * HOUR);
	});

	it("with nothing exhausted, is the soonest window reset", () => {
		expect(
			resolveRateLimitResetAt({
				nowMs,
				blockedUntil: [],
				limits: [limit("7d", 0.6, nowMs + 50 * HOUR), limit("5h", 0.4, nowMs + 2 * HOUR)],
			}),
		).toBe(nowMs + 2 * HOUR);
	});

	it("is unknown without blocks or future window resets", () => {
		expect(
			resolveRateLimitResetAt({ nowMs, blockedUntil: [nowMs - MIN], limits: [limit("5h", 1, nowMs - MIN)] }),
		).toBeUndefined();
	});
});

/** Scheduler over `manager` (an empty session) and a clock that moves only through `advance`. */
function fakeScheduler(
	deliver: (prompt: ScheduledPrompt) => ScheduledPromptDelivery | Promise<ScheduledPromptDelivery>,
	manager = SessionManager.inMemory(),
) {
	let now = 0;
	const timers = new Set<{ at: number; fire: () => void }>();
	const snapshots: ScheduledPromptsEntryData[] = [];
	const delivered: string[] = [];
	const scheduler = new PromptScheduler({
		sessionId: () => manager.getSessionId(),
		entries: () => manager.getEntriesView(),
		persist: data => {
			snapshots.push(data);
			manager.appendCustomEntry(SCHEDULED_PROMPTS_CUSTOM_TYPE, data);
		},
		deliver: async prompt => {
			const outcome = await deliver(prompt);
			if (outcome === "done") delivered.push(prompt.text);
			return outcome;
		},
		clock: {
			now: () => now,
			setTimer: (fire, delayMs) => {
				const timer = { at: now + delayMs, fire };
				timers.add(timer);
				return () => timers.delete(timer);
			},
		},
	});
	const advance = async (ms: number): Promise<void> => {
		now += ms;
		for (const timer of [...timers].sort((a, b) => a.at - b.at)) {
			if (timer.at > now || !timers.delete(timer)) continue;
			timer.fire();
			for (let i = 0; i < 10; i++) await eventLoop.yield();
		}
	};
	return { scheduler, delivered, advance, persisted: () => snapshots.at(-1), snapshots };
}

const pendingTexts = (manager: SessionManager): string[] =>
	readScheduledPrompts(manager.getEntriesView()).prompts.map(prompt => prompt.text);

describe("PromptScheduler", () => {
	it("sends each prompt once due, soonest first, and only once started", async () => {
		const { scheduler, delivered, advance, persisted } = fakeScheduler(() => "done");
		scheduler.add("later", 10 * MIN);
		scheduler.add("sooner", 5 * MIN);
		await advance(20 * MIN);
		expect(delivered).toEqual([]);

		scheduler.start();
		await advance(0);
		expect(delivered).toEqual(["sooner", "later"]);
		expect(scheduler.prompts).toEqual([]);
		expect(persisted()?.prompts).toEqual([]);
	});

	it("waits for its due time", async () => {
		const { scheduler, delivered, advance } = fakeScheduler(() => "done");
		scheduler.start();
		scheduler.add("hello", 5 * MIN);
		await advance(5 * MIN - 1);
		expect(delivered).toEqual([]);
		await advance(1);
		expect(delivered).toEqual(["hello"]);
	});

	it("keeps a due prompt while the session is busy and offers it again", async () => {
		let busy = true;
		const { scheduler, delivered, advance } = fakeScheduler(() => (busy ? "busy" : "done"));
		scheduler.start();
		scheduler.add("hello", MIN);
		await advance(MIN);
		expect(delivered).toEqual([]);
		expect(scheduler.prompts.map(prompt => prompt.text)).toEqual(["hello"]);
		busy = false;
		await advance(BUSY_RETRY_MS);
		expect(delivered).toEqual(["hello"]);
	});

	it("never sends a cancelled prompt", async () => {
		const { scheduler, delivered, advance, persisted } = fakeScheduler(() => "done");
		scheduler.start();
		const cancelled = scheduler.add("cancel me", MIN);
		scheduler.add("keep me", 2 * MIN);
		expect(scheduler.cancel(cancelled.id)).toBe(true);
		expect(scheduler.cancel(cancelled.id)).toBe(false);
		expect(persisted()?.prompts.map(prompt => prompt.text)).toEqual(["keep me"]);
		await advance(2 * MIN);
		expect(delivered).toEqual(["keep me"]);
	});

	it.each([
		{ outcome: "done", settles: "during", offered: 1, pending: [] },
		{ outcome: "done", settles: "after", offered: 1, pending: [] },
		{ outcome: "busy", settles: "during", offered: 2, pending: ["in flight"] },
		{ outcome: "busy", settles: "after", offered: 2, pending: ["in flight"] },
	] as const)(
		"a delivery that ends $outcome $settles a move is offered $offered time(s)",
		async ({ outcome, settles, offered, pending }) => {
			const manager = SessionManager.inMemory();
			const gate = Promise.withResolvers<ScheduledPromptDelivery>();
			let offers = 0;
			const { scheduler, advance } = fakeScheduler(() => {
				offers++;
				return gate.promise;
			}, manager);
			const settle = async (): Promise<void> => {
				gate.resolve(outcome);
				await advance(0);
				for (let i = 0; i < 10; i++) await eventLoop.yield();
			};
			scheduler.start();
			scheduler.add("in flight", MIN);
			const leaf = manager.appendMessage({ role: "user", content: "kept", timestamp: 1 });
			await advance(MIN);

			scheduler.beginMove();
			expect(pendingTexts(manager)).toEqual([]);
			manager.createBranchedSession(leaf);
			if (settles === "during") await settle();
			scheduler.endMove();
			if (settles === "after") await settle();
			await advance(BUSY_RETRY_MS);

			expect(offers).toBe(offered);
			expect(scheduler.prompts.map(prompt => prompt.text)).toEqual([...pending]);
			expect(pendingTexts(manager)).toEqual([...pending]);
		},
	);

	it("sends nothing during a move and carries the changes made meanwhile", async () => {
		const manager = SessionManager.inMemory();
		const { scheduler, delivered, advance } = fakeScheduler(() => "done", manager);
		scheduler.start();
		const cancelled = scheduler.add("cancelled meanwhile", MIN);
		const leaf = manager.appendMessage({ role: "user", content: "kept", timestamp: 1 });

		scheduler.beginMove();
		scheduler.add("added meanwhile", MIN);
		scheduler.cancel(cancelled.id);
		await advance(MIN);
		expect(delivered).toEqual([]);
		manager.createBranchedSession(leaf);
		scheduler.endMove();
		expect(pendingTexts(manager)).toEqual(["added meanwhile"]);
		await advance(0);
		expect(delivered).toEqual(["added meanwhile"]);
	});

	it("writes nothing for a failed move of a scheduler that never started, or a repeated end", () => {
		const { scheduler, snapshots } = fakeScheduler(() => "done");
		scheduler.add("source's", MIN);
		scheduler.beginMove();
		scheduler.endMove();
		scheduler.endMove();
		expect(snapshots).toHaveLength(1);
		expect(scheduler.prompts.map(prompt => prompt.text)).toEqual(["source's"]);
	});
});

/** Prompt texts pending in the session file at `file`. */
async function storedPrompts(file: string | undefined): Promise<string[]> {
	if (!file) throw new Error("Expected a session file");
	const manager = await SessionManager.open(file);
	try {
		return pendingTexts(manager);
	} finally {
		await manager.close();
	}
}

interface MoveCase {
	flow: string;
	move: (harness: TestSession, requestId: string, answerId: string) => Promise<unknown>;
}

/** Ways into a new session that keep the conversation through `answerId`, or up to `requestId` before it. */
const MOVES: MoveCase[] = [
	{ flow: "branch", move: ({ session }, requestId) => session.branch(requestId) },
	{ flow: "entry fork", move: ({ session }, _requestId, answerId) => session.fork(answerId) },
	{
		flow: "/btw",
		move: ({ session, sessionManager }, _requestId, answerId) => {
			sessionManager.branch(answerId);
			const answer = createAssistantMessage("side answer");
			return session.branchFromBtw("side question", answer, answerId, sessionManager.getSessionId());
		},
	},
];

/** A persisted session holding one turn, then whatever `beforeSecond` records, then a second turn. */
function twoTurnSession(beforeSecond?: (session: TestSession["session"]) => void) {
	const harness = createTestSession({ sessionManager: "persisted", responses: [{ content: ["scheduled answer"] }] });
	const { session, sessionManager } = harness;
	sessionManager.appendMessage({ role: "user", content: "first", timestamp: 1 });
	sessionManager.appendMessage(createAssistantMessage("first answer"));
	beforeSecond?.(session);
	const requestId = sessionManager.appendMessage({ role: "user", content: "second", timestamp: 2 });
	const answerId = sessionManager.appendMessage(createAssistantMessage("second answer"));
	return { harness, requestId, answerId };
}

describe("AgentSession scheduled prompts moving to a new session", () => {
	it.each(MOVES)("$flow from before a cancel does not bring the prompt back", async ({ move }) => {
		const { harness, requestId, answerId } = twoTurnSession(session => {
			session.scheduledPrompts.add("cancelled", Date.now() + HOUR);
		});
		const { session, sessionManager } = harness;
		session.scheduledPrompts.start();
		session.scheduledPrompts.cancelAll();
		const source = session.sessionFile;

		await move(harness, requestId, answerId);
		await sessionManager.flush();
		expect(session.sessionFile).not.toBe(source);
		expect(session.scheduledPrompts.prompts).toEqual([]);
		expect(await storedPrompts(session.sessionFile)).toEqual([]);
	});

	it.each(MOVES)("$flow from before a delivery does not send the prompt again", async ({ move }) => {
		const { harness, requestId, answerId } = twoTurnSession(session => {
			session.scheduledPrompts.add("delivered", Date.now() - 1);
		});
		const { session, sessionManager, mock } = harness;
		session.scheduledPrompts.start();
		while (session.scheduledPrompts.prompts.length > 0 || mock.calls.length === 0) await eventLoop.yield();
		await session.waitForIdle();

		await move(harness, requestId, answerId);
		await sessionManager.flush();
		expect(session.scheduledPrompts.prompts).toEqual([]);
		expect(await storedPrompts(session.sessionFile)).toEqual([]);
		expect(mock.calls).toHaveLength(1);
	});

	it.each<MoveCase>([
		...MOVES,
		{ flow: "whole-session fork", move: ({ session }) => session.fork() },
		{
			flow: "branch before the first request",
			move: ({ session, sessionManager }) => {
				const first = sessionManager.getEntriesView().find(entry => entry.type === "message");
				if (!first) throw new Error("Expected a request");
				return session.branch(first.id);
			},
		},
	])("$flow moves a pending prompt out of the source", async ({ move }) => {
		const { harness, requestId, answerId } = twoTurnSession();
		const { session, sessionManager } = harness;
		session.scheduledPrompts.start();
		session.scheduledPrompts.add("pending", Date.now() + HOUR);
		const source = session.sessionFile;

		await move(harness, requestId, answerId);
		await sessionManager.flush();
		expect(session.sessionFile).not.toBe(source);
		expect(session.scheduledPrompts.prompts.map(prompt => prompt.text)).toEqual(["pending"]);
		expect(await storedPrompts(session.sessionFile)).toEqual(["pending"]);
		expect(await storedPrompts(source)).toEqual([]);
	});

	it.each(MOVES)(
		"a deferred $flow saves the emptied source and drops a prompt admitted during flush",
		async ({ move }) => {
			const { harness, requestId, answerId } = twoTurnSession();
			const { session, sessionManager, mock, modelRegistry } = harness;
			session.scheduledPrompts.start();
			session.scheduledPrompts.add("pending", Date.now() + HOUR);
			const source = session.sessionFile;
			await sessionManager.flush();

			// Exercise the deferred-publish branch against a persisted session we can reopen.
			const storage = sessionManager.getStorage();
			const getStorage = spyOn(sessionManager, "getStorage").mockReturnValue(
				Object.assign(Object.create(storage), { defersSyncPublish: true }),
			);
			const flush = sessionManager.flush.bind(sessionManager);
			const admitted = Promise.withResolvers<void>();
			const branchFinished = Promise.withResolvers<void>();
			const getApiKey = modelRegistry.getApiKey.bind(modelRegistry);
			const apiKeySpy = spyOn(modelRegistry, "getApiKey").mockImplementation(async (...args) => {
				await branchFinished.promise;
				return getApiKey(...args);
			});
			let latePrompt: Promise<boolean> | undefined;
			let flushCount = 0;
			const flushSpy = spyOn(sessionManager, "flush").mockImplementation(async () => {
				if (++flushCount === 2) {
					await flush();
					latePrompt = session.prompt("late prompt", { onPromptAdmitted: () => admitted.resolve() });
					await admitted.promise;
					return;
				}
				await flush();
			});
			try {
				await move(harness, requestId, answerId);
			} finally {
				flushSpy.mockRestore();
				getStorage.mockRestore();
				branchFinished.resolve();
				apiKeySpy.mockRestore();
			}

			expect(latePrompt).toBeDefined();
			await latePrompt;
			expect(mock.calls).toHaveLength(0);
			await sessionManager.flush();
			expect(session.sessionFile).not.toBe(source);
			expect(await storedPrompts(source)).toEqual([]);
			expect(await storedPrompts(session.sessionFile)).toEqual(["pending"]);
		},
	);

	it.each(["createBranchedSession", "fork"] as const)(
		"a failed %s gives the prompt back to the source",
		async step => {
			const { harness, answerId } = twoTurnSession();
			const { session, sessionManager } = harness;
			session.scheduledPrompts.start();
			session.scheduledPrompts.add("pending", Date.now() + HOUR);
			const source = session.sessionFile;
			let duringMove: string[] | undefined;
			const failing = spyOn(sessionManager, step).mockImplementation(() => {
				duringMove = pendingTexts(sessionManager);
				throw new Error("disk full");
			});
			try {
				await expect(session.fork(step === "fork" ? undefined : answerId)).rejects.toThrow("disk full");
			} finally {
				failing.mockRestore();
			}

			await sessionManager.flush();
			expect(duringMove).toEqual([]);
			expect(session.sessionFile).toBe(source);
			expect(session.scheduledPrompts.prompts.map(prompt => prompt.text)).toEqual(["pending"]);
			expect(await storedPrompts(source)).toEqual(["pending"]);
		},
	);

	it("a host that never sends prompts leaves them with the source it forks", async () => {
		const { harness } = twoTurnSession();
		const { session, sessionManager } = harness;
		session.scheduledPrompts.add("source's", Date.now() + HOUR);
		const source = session.sessionFile;

		expect(await session.fork()).toBe(true);
		await sessionManager.flush();
		expect(session.scheduledPrompts.prompts).toEqual([]);
		expect(await storedPrompts(session.sessionFile)).toEqual([]);
		expect(await storedPrompts(source)).toEqual(["source's"]);
	});
});

describe("AgentSession scheduled prompts", () => {
	it("survive reopening the session file, and ids keep counting", async () => {
		const first = createTestSession({ sessionManager: "persisted" });
		const dueAt = Date.now() + HOUR;
		first.session.scheduledPrompts.add("one", dueAt);
		first.session.scheduledPrompts.add("two", dueAt + MIN);
		expect(first.session.scheduledPrompts.cancel(1)).toBe(true);
		await first.sessionManager.flush();
		const file = first.sessionManager.getSessionFile();
		if (!file) throw new Error("Expected a session file");

		const reopened = await SessionManager.open(file);
		const second = createTestSession({ sessionManager: reopened });
		expect(second.session.scheduledPrompts.prompts.map(({ id, text, dueAt }) => ({ id, text, dueAt }))).toEqual([
			{ id: 2, text: "two", dueAt: dueAt + MIN },
		]);
		expect(second.session.scheduledPrompts.add("three", dueAt).id).toBe(3);
	});

	it("queues a due prompt behind the running turn as the user's next turn", async () => {
		const reached = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const held = async (): Promise<MockResponse> => {
			reached.resolve();
			await gate.promise;
			return { content: ["first answer"] };
		};
		const { session } = createTestSession({ responses: [held, { content: ["second answer"] }] });
		const running = session.prompt("first");
		await reached.promise;

		session.scheduledPrompts.add("scheduled hello", Date.now() - 1);
		session.scheduledPrompts.start();
		while (session.scheduledPrompts.prompts.length > 0) await eventLoop.yield();
		expect(session.getQueuedMessages().followUp).toEqual(["scheduled hello"]);

		gate.resolve();
		await running;
		while (session.isStreaming) await eventLoop.yield();
		const turns = session.messages
			.filter(message => message.role === "user" || message.role === "assistant")
			.map(message => {
				const content = message.content;
				return typeof content === "string"
					? content
					: content.map(part => ("text" in part ? part.text : "")).join("");
			});
		expect(turns).toEqual(["first", "first answer", "scheduled hello", "second answer"]);
	});
});
