/**
 * Contract: `/schedule` resolves its time argument, and the session's scheduler sends each prompt as a
 * user turn once due (behind a running turn), keeps it across a reopen of the session file, and never
 * sends a cancelled one.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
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
	resolveRateLimitResetAt,
	resolveScheduleWhen,
} from "@oh-my-pi/pi-coding-agent/session/scheduled-prompts";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createTestSession, disposeTestSessions } from "./helpers/t-agent-session-7";
import { refuseFirstPreparation, refusalDisplayRows } from "../../agent/test/helpers";
import { recordedUserMessages, requestsCarrying } from "./helpers/queued-message-fixtures";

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

// Failure mode: the scheduled prompt's timer firing counts as the person answering the refusal, so its run carries the
// input the refusal withheld; that input waits for the person's next prompt.
it("keeps a refused cohort for the person's next prompt when their scheduled prompt fires", async () => {
	const retained = "scheduled retained request";
	const scheduled = "scheduled explicit request";
	const delivered = Promise.withResolvers<void>();
	const { session, mock } = createTestSession({ mock: { handler: { content: ["answered"] } } });
	await session.prompt("seed");
	refuseFirstPreparation(session.agent, new RangeError("scheduled preparation refused"));
	await session.followUp(retained);
	await session.waitForIdle();
	session.subscribe(event => {
		if (
			event.type === "message_end" &&
			event.message.role === "user" &&
			JSON.stringify(event.message.content).includes(scheduled)
		) {
			delivered.resolve();
		}
	});
	session.scheduledPrompts.add(scheduled, Date.now() - 1);
	session.scheduledPrompts.start();
	await delivered.promise;
	await session.waitForIdle();

	expect(recordedUserMessages(session.messages, retained)).toBe(0);
	expect(recordedUserMessages(session.messages, scheduled)).toBe(1);
	const contexts = () => mock.calls.map(call => call.context);
	expect(requestsCarrying(contexts(), scheduled, true)).toBeGreaterThan(0);
	expect(requestsCarrying(contexts(), retained, true)).toBe(0);
	await session.prompt("later scheduled control", { origin: "outside" });
	await session.waitForIdle();
	expect(recordedUserMessages(session.messages, retained)).toBe(1);
	expect(recordedUserMessages(session.messages, scheduled)).toBe(1);
});

// Runs in a child: bun test fails the running test on an unhandled rejection, even one a process listener takes, and a
// delivery catch that throws rejects the scheduler's detached timer task.
const isolatedSchedulerProgram = `
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { refusalDisplayRows } from ${JSON.stringify(path.join(import.meta.dir, "../../agent/test/helpers.ts"))};
process.stdout.write("ready\\n");
await Bun.stdin.text();
const label = process.argv[1];
const cwd = process.argv[2];
const [, failure] = refusalDisplayRows().find(([name]) => name === label);
const auth = await AuthStorage.create(":memory:");
auth.keys.setRuntime("anthropic", "test-key");
const manager = SessionManager.inMemory(cwd);
const registry = new ModelRegistry(auth);
const runner = new ExtensionRunner([], new ExtensionRuntime(), cwd, manager, registry);
const done = Promise.withResolvers();
const dropped = [];
const session = new AgentSession({
  agent: new Agent({ initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5"), systemPrompt: ["Test"], tools: [] } }),
  sessionManager: manager, modelRegistry: registry, extensionRunner: runner,
  settings: Settings.isolated({ "compaction.enabled": false }),
  customCommands: [{ path: "scheduled-broken", resolvedPath: "scheduled-broken", source: "bundled",
    command: { name: "scheduled-broken", description: "Fails before prompt admission",
      execute: async () => { throw new Error("scheduled command failed"); } } }],
});
const unhandled = () => done.resolve();
process.on("unhandledRejection", unhandled);
session.setPromptDropped(prompt => dropped.push({ text: prompt.text, reasonIsText: typeof prompt.reason === "string" }));
runner.onError(() => { session.scheduledPrompts.stop(); throw failure; });
session.scheduledPrompts.subscribe(() => {
  if (session.scheduledPrompts.prompts.length === 0) done.resolve();
});
session.scheduledPrompts.add("/scheduled-broken", Date.now() - 1);
session.scheduledPrompts.start();
await done.promise;
const remaining = session.scheduledPrompts.prompts.length;
await session.dispose();
process.off("unhandledRejection", unhandled);
auth.close();
process.stdout.write(JSON.stringify({ dropped, remaining }));
`;

const READY = "ready\n";

interface WarmScheduler {
	run(): Promise<{ stdout: string; stderr: string; exitCode: number }>;
	stop(): Promise<void>;
}

/** Starts a child through its imports; it runs its scheduler once `run()` closes its stdin. */
async function startWarmScheduler(label: string): Promise<WarmScheduler> {
	const dir = TempDir.createSync("pi-scheduled-failure-");
	const child = Bun.spawn([process.execPath, "-e", isolatedSchedulerProgram, label, dir.path()], {
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	const stderr = new Response(child.stderr as ReadableStream<Uint8Array>).text();
	const reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
	const decoder = new TextDecoder();
	let stdout = "";
	const readChunk = async (): Promise<boolean> => {
		const { done, value } = await reader.read();
		if (!done) stdout += decoder.decode(value, { stream: true });
		return !done;
	};
	while (!stdout.includes(READY)) {
		if (!(await readChunk())) {
			const exitCode = await child.exited;
			dir.removeSync();
			throw new Error(`The scheduler child exited ${exitCode} before its imports finished: ${await stderr}`);
		}
	}
	stdout = stdout.slice(stdout.indexOf(READY) + READY.length);
	return {
		async run() {
			child.stdin.end();
			let more = true;
			while (more) more = await readChunk();
			return { stdout, stderr: await stderr, exitCode: await child.exited };
		},
		async stop() {
			child.kill();
			await child.exited;
			dir.removeSync();
		},
	};
}

// A child's cold start (the spawn and its module imports) is setup under the hook's own bound: on a loaded machine it
// alone can outlast a case's 5 s clock, which then times only the scheduler's work.
describe("scheduled prompt after an outside command failure", () => {
	const labels = refusalDisplayRows().map(([label]) => label);
	const children = new Map<string, WarmScheduler>();
	beforeAll(async () => {
		const started = await Promise.all(labels.map(async label => [label, await startWarmScheduler(label)] as const));
		for (const [label, warm] of started) children.set(label, warm);
	}, 60_000);
	afterAll(async () => {
		await Promise.all([...children.values()].map(warm => warm.stop()));
	});

	// Failure mode: an unprintable error-listener failure escapes the delivery catch, so the prompt is neither reported
	// dropped nor retired.
	it.each(labels)(
		"reports the scheduled prompt dropped and retires it after a %s outside command failure",
		async label => {
			const warm = children.get(label);
			if (!warm) throw new Error(`No warmed scheduler child for ${label}`);
			const { stdout, stderr, exitCode } = await warm.run();
			expect(exitCode, stderr).toBe(0);
			expect(JSON.parse(stdout)).toEqual({
				dropped: [{ text: "/scheduled-broken", reasonIsText: true }],
				remaining: 0,
			});
		},
	);
});
