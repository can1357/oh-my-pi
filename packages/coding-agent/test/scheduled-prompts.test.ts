/**
 * Contract: `/schedule` resolves its time argument, and the session's scheduler sends each prompt as a
 * user turn once due (behind a running turn), keeps it across a reopen of the session file, and never
 * sends a cancelled one.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { scheduler as eventLoop } from "node:timers/promises";
import type { UsageLimit } from "@oh-my-pi/pi-ai";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import {
	BUSY_RETRY_MS,
	formatScheduledList,
	formatScheduledStatus,
	PromptScheduler,
	RESET_GRACE_MS,
	type ScheduledPrompt,
	type ScheduledPromptDelivery,
	type ScheduledPromptsEntryData,
	resolveRateLimitResetAt,
	resolveScheduleWhen,
	scheduledStatusRefreshMs,
} from "@oh-my-pi/pi-coding-agent/session/scheduled-prompts";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createTestSession, disposeTestSessions } from "./helpers/t-agent-session-7";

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

/** Scheduler over an empty session and a clock that moves only through `advance`. */
function fakeScheduler(deliver: (prompt: ScheduledPrompt) => ScheduledPromptDelivery) {
	let now = 0;
	const timers = new Set<{ at: number; fire: () => void }>();
	const snapshots: ScheduledPromptsEntryData[] = [];
	const delivered: string[] = [];
	const scheduler = new PromptScheduler({
		entries: () => [],
		persist: data => {
			snapshots.push(data);
		},
		deliver: async prompt => {
			const outcome = deliver(prompt);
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
	return { scheduler, delivered, advance, persisted: () => snapshots.at(-1) };
}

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

	it("keeps a prompt another process holds without delaying others, looking again ever less often up to a minute", async () => {
		let held = true;
		let looks = 0;
		const { scheduler, delivered, advance } = fakeScheduler(prompt => {
			if (prompt.text !== "held") return "done";
			looks++;
			return held ? "held" : "done";
		});
		scheduler.start();
		scheduler.add("held", MIN);
		scheduler.add("other", MIN);
		await advance(MIN);
		expect(delivered).toEqual(["other"]);
		expect(scheduler.prompts.map(prompt => prompt.text)).toEqual(["held"]);

		for (const [index, seconds] of [2, 4, 8, 16, 32, 60, 60].entries()) {
			await advance(seconds * 1000 - 1);
			expect(looks).toBe(index + 1);
			await advance(1);
			expect(looks).toBe(index + 2);
		}
		held = false;
		await advance(MIN);
		expect(delivered).toEqual(["other", "held"]);
	});

	it("shows a held prompt as waiting while the status line counts down to the next one", async () => {
		const { scheduler, advance } = fakeScheduler(() => "held");
		const isHeld = (prompt: ScheduledPrompt): boolean => scheduler.isHeld(prompt);
		scheduler.start();
		scheduler.add("held", MIN);
		const later = scheduler.add("later", 5 * MIN + 500);
		let redraws = 0;
		scheduler.subscribe(() => redraws++);
		await advance(MIN);
		expect(redraws).toBe(1);

		const status = formatScheduledStatus(scheduler.prompts, MIN, isHeld);
		const laterAlone = formatScheduledStatus([later], MIN, isHeld)!;
		expect(status).toContain("2 scheduled");
		expect(status).toContain(laterAlone.slice("scheduled ".length));
		expect(scheduledStatusRefreshMs(scheduler.prompts, MIN, isHeld)).toBe(500);
		const waiting = formatScheduledList(scheduler.prompts, MIN, isHeld)
			.split("\n")
			.filter(row => row.includes("waiting"));
		expect(waiting).toEqual([expect.stringMatching(/^#1 /)]);

		scheduler.cancel(later.id);
		expect(formatScheduledStatus(scheduler.prompts, MIN, isHeld)).toContain("waiting");
		expect(scheduledStatusRefreshMs(scheduler.prompts, MIN, isHeld)).toBeUndefined();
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
