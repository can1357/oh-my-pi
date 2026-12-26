import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import {
	type Agent,
	type AgentMessage,
	type AgentToolContext,
	type AgentToolResult,
	TOOL_INTERRUPT_ABORT_REASON,
} from "@oh-my-pi/pi-agent-core";
import { buildJobResult, leftWave } from "@oh-my-pi/pi-coding-agent/async/job-control";
import { type AsyncJob, type AsyncJobFilter, AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { LineJournal, runJobOutputs } from "@oh-my-pi/pi-coding-agent/async/job-output";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as daemonClient from "@oh-my-pi/pi-coding-agent/daemon/client";
import type { DaemonClient } from "@oh-my-pi/pi-coding-agent/daemon/protocol";
import { runEvalWait } from "@oh-my-pi/pi-coding-agent/eval/handle-bridge";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { USER_AWAIT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-awaits";
import { AgentRegistry, type AgentRegistryApi } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { IrcBridge, type IrcBridgeHost } from "@oh-my-pi/pi-coding-agent/session/irc-bridge";
import { computeOwnerWake } from "@oh-my-pi/pi-coding-agent/session/owner-wake";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { cfgWaitIdleTimeout } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";
import type { IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import { type CoordinationDetails, isWaitingPollDetails } from "@oh-my-pi/pi-coding-agent/tools/details/wait";
import { withTimeout } from "@oh-my-pi/pi-utils";

type WaitResult = AgentToolResult<CoordinationDetails>;

function session(
	manager?: AsyncJobManager,
	agentId = "Main",
	launch = false,
	extra: Partial<ToolSession> = {},
): ToolSession {
	return {
		cwd: process.cwd(),
		settings: Settings.isolated({ "launch.enabled": launch }),
		agentRegistry: AgentRegistry.global(),
		asyncJobManager: manager,
		getAgentId: () => agentId,
		...extra,
	} as unknown as ToolSession;
}

const quietManager = () => new AsyncJobManager({ onJobComplete: () => {} });

/** Registers a running `bash` job owned by `Main`; `resolve` settles it. */
function runningJob(manager: AsyncJobManager, name = "build") {
	const run = Promise.withResolvers<string>();
	const id = manager.register("bash", name, async () => run.promise, { ownerId: "Main" });
	return { id, resolve: run.resolve };
}

/** Registers a running `task` job owned by `Main` in the `wake: "all"` wave `wave:1`; `resolve` settles it. */
function waveJob(manager: AsyncJobManager, name: string) {
	const run = Promise.withResolvers<string>();
	const id = manager.register("task", name, async () => run.promise, { ownerId: "Main", deliveryGroup: "wave:1" });
	return { id, resolve: run.resolve };
}

/** Serves copies of the job rows, as a worker's remote manager does: a copy keeps the status it was read with. */
function snapshotRows(manager: AsyncJobManager): AsyncJobManager {
	const copy = (job: AsyncJob): AsyncJob => ({ ...job });
	return new Proxy(manager, {
		get(target, key) {
			if (key === "getJob") return (id: string) => target.getJob(id) && copy(target.getJob(id)!);
			if (key === "getRunningJobs" || key === "getAllJobs") {
				return (filter?: AsyncJobFilter) => target[key](filter).map(copy);
			}
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

/** Fake timers plus a manager holding one running job owned by `Main`. */
function idleJob(promoted = false) {
	vi.useFakeTimers();
	const manager = quietManager();
	const job = runningJob(manager);
	if (promoted) manager.getJob(job.id)!.foregroundWindowSpent = true;
	return { manager, job };
}

/** A wait session whose prompt cache entry lives `ttlMs`. */
function cached(manager: AsyncJobManager, agentId: string, ttlMs: number, extra: Partial<ToolSession> = {}) {
	const tier = ttlMs > 300_000 ? "long" : "short";
	return new WaitTool(
		session(manager, agentId, false, {
			...extra,
			getPromptCacheEntry: () => ({ touchedAt: Date.now(), tier, ttlMs }),
		}),
	);
}

/** Parks `Main`'s deliveries like a yield-queue receipt awaiting injection. */
function parkDeliveries(manager: AsyncJobManager) {
	const injected = Promise.withResolvers<void>();
	const entered = Promise.withResolvers<void>();
	manager.registerDeliverySink("Main", async () => {
		entered.resolve();
		await injected.promise;
	});
	return { entered: entered.promise, release: () => injected.resolve() };
}

function mockBroker(request: (operation: unknown, signal?: AbortSignal) => Promise<unknown>) {
	const broker = { request, onCompletion: () => () => {}, onNotify: () => () => {}, onReconnect: () => () => {} };
	vi.spyOn(daemonClient, "daemonClient").mockResolvedValue(broker as unknown as DaemonClient);
}

// Lets every pending continuation run, so the wait reaches its next block before the test acts.
async function flushMicrotasks(): Promise<void> {
	for (let i = 0; i < 100; i++) await Promise.resolve();
}

/** Runs one wait that elapses with nothing new, asserting it blocks exactly `windowMs` under fake timers. */
async function elapse(tool: WaitTool, windowMs: number) {
	let settled = false;
	const waiting = tool.execute("idle-wait", {}).finally(() => {
		settled = true;
	});
	await flushMicrotasks();
	vi.advanceTimersByTime(windowMs - 1);
	await flushMicrotasks();
	expect(settled).toBe(false);
	vi.advanceTimersByTime(1);
	await flushMicrotasks();
	expect(settled).toBe(true);
	return waiting;
}

/** Session overrides setting `wait.idleTimeout`. */
function idleTimeout(value: string): Partial<ToolSession> {
	return { settings: Settings.isolated({ "launch.enabled": false, "wait.idleTimeout": value }) };
}

/** The progress reminder an elapsed wait appends after its own report, if any. */
function notice(result: WaitResult): string | undefined {
	return result.content.slice(1).find(block => block.type === "text")?.text;
}

/** A wait's own report: the snapshot and, if elapsed, its timeout line. */
function report(result: WaitResult): string | undefined {
	return result.content.find(block => block.type === "text")?.text;
}

/** Whether `promise` is still pending once already-queued work has run. */
async function stillPending(promise: Promise<unknown>): Promise<boolean> {
	let settled = false;
	const mark = () => {
		settled = true;
	};
	void promise.then(mark, mark);
	const checked = Promise.withResolvers<void>();
	setImmediate(checked.resolve);
	await checked.promise;
	return !settled;
}

const send = (from: string, to: string, body: string, extra: Partial<IrcMessage> = {}) =>
	IrcBus.global().send({ from, to, body, ...extra });

/** A live session that records IRC deliveries and can end its turn on demand. */
class LiveSession {
	isStreaming = true;
	hasPendingWake = true;
	runStartedAt = 0;
	holdsQuestion = false;
	readonly delivered: IrcMessage[] = [];
	readonly #listeners = new Set<(state: "running" | "idle") => void>();

	get session(): AgentSession {
		return this as unknown as AgentSession;
	}
	async deliverIrcMessage(msg: IrcMessage) {
		this.delivered.push(msg);
		return "injected";
	}
	hasIrcInterrupts() {
		return false;
	}
	async waitForIrcReplies() {}
	hasQueuedIrcFrom() {
		return this.holdsQuestion;
	}
	subscribeRunState(listener: (state: "running" | "idle") => void) {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}
	/** Ends the turn; `wake` leaves something queued to start the next one. */
	endTurn(wake = false) {
		this.isStreaming = false;
		this.hasPendingWake = wake;
		for (const listener of this.#listeners) listener("idle");
	}
}

/**
 * Registers `Main` and `Child`. `Child` is `Main`'s subagent only with
 * `subagent`: a live parent may message its subagent at any time, so it
 * keeps every jobless wait of the child blocking.
 */
function registerParentAndChild({ subagent = false } = {}) {
	const registry = AgentRegistry.global();
	const main = new LiveSession();
	const child = new LiveSession();
	registry.register({ id: "Main", displayName: "Main", kind: "main", session: main.session, status: "running" });
	registry.register({
		id: "Child",
		displayName: "Child",
		kind: "sub",
		...(subagent ? { parentId: "Main" } : {}),
		session: child.session,
		status: "running",
	});
	return { registry, main, child };
}

/** `Child`'s run as a task job owned by `Main`, sharing the process job manager. */
function registerChildJob(manager: AsyncJobManager) {
	const run = Promise.withResolvers<string>();
	manager.register("task", "Child", async () => run.promise, { id: "Child", agentId: "Child", ownerId: "Main" });
	return run;
}

const ask = () => send("Child", "Main", "which codeword?");
const answer = (body = "heliotrope", extra: Partial<IrcMessage> = {}) => send("Main", "Child", body, extra);
const waitAs = (agentId: string, manager = new AsyncJobManager({})) =>
	new WaitTool(session(manager, agentId)).execute(`${agentId}-wait`, {});
const childWait = (manager?: AsyncJobManager) => waitAs("Child", manager);

/** What reached the caller's session once a message ended its wait; the wait's own result carries none. */
async function received(waiting: Promise<WaitResult>, caller: { delivered: IrcMessage[] }) {
	expect((await waiting).details).toMatchObject({ op: "wait", interrupted: true });
	return caller.delivered;
}

/** Asserts `waiting` blocks, then answers the child and returns what reached it. */
async function blocksUntilAnswer(waiting: Promise<WaitResult>, child: { delivered: IrcMessage[] }, body?: string) {
	expect(await stillPending(waiting)).toBe(true);
	await answer(body);
	return received(waiting, child);
}

/** Text of a wait that returned at once instead of blocking; never an error. */
async function idleText(waiting: Promise<WaitResult>) {
	const result = await waiting;
	expect(result.isError).toBeUndefined();
	return report(result) ?? "";
}

const OWES_NONE = "no agent you messaged this run owes a reply";

/** Both positions matter: a leading wait has no earlierSettled promise. */
function batch(index: 0 | 1, earlier?: Promise<void>): AgentToolContext {
	const names = index === 0 ? ["wait", "read"] : ["bash", "wait"];
	const toolCalls = names.map(name => ({ id: name[0], name }));
	const context: Pick<AgentToolContext, "toolCall"> = {
		toolCall: { batchId: "batch", index, total: toolCalls.length, toolCalls, earlierSettled: () => earlier },
	};
	return context as AgentToolContext;
}

describe("wait", () => {
	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		AgentRegistry.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
	});

	test("a job settling mid-wait is delivered by it once, suppressing its async duplicate", async () => {
		const manager = quietManager();
		const job = runningJob(manager);
		const waiting = new WaitTool(session(manager)).execute("wait", {});
		job.resolve("build complete");
		const result = await waiting;
		expect(result.details?.jobs?.[0]).toMatchObject({
			id: job.id,
			status: "completed",
			resultText: "build complete",
		});
		expect(manager.isJobResultConsumed(job.id)).toBe(true);
		expect(manager.isDeliverySuppressed(job.id)).toBe(true);
		// #16052: the old "not auto-delivered" wording read as a lost completion push.
		expect(report(result)).toContain("Delivery: delivered by this wait — it finished while you were waiting.");
		expect(report(result)).not.toContain("with the rest of its wave");
		expect(report(result)).not.toContain("not auto-delivered");
	});

	test("a wait issued from inside a job neither waits on nor watches it, so the job keeps holding the run", async () => {
		const manager = quietManager();
		const cell = Promise.withResolvers<string>();
		const cellId = manager.register("eval", "cell", async () => cell.promise, {
			ownerId: "Main",
			toolCallId: "eval-call",
		});
		const subagent = runningJob(manager, "subagent");
		// A backgrounded cell's bridged `tool.wait({})`.
		const bridged = { parentToolCallId: "eval-call" } as AgentToolContext;
		const waiting = new WaitTool(session(manager)).execute("bridged-wait", {}, undefined, undefined, bridged);
		await flushMicrotasks();
		// Watched, the cell would stop holding Main's run: once the subagent settled,
		// `-p --wait-async` would end the run and cancel the cell.
		expect(computeOwnerWake(manager, undefined, "Main").jobs).toContain(cellId);
		subagent.resolve("found it");
		const result = await waiting;
		expect(result.details?.jobs?.map(job => job.id)).toEqual([subagent.id]);
		expect(computeOwnerWake(manager, undefined, "Main")).toMatchObject({ jobs: [cellId], jobsWake: true });
		// The cell's next wait has nothing left instead of blocking on the cell itself.
		const again = new WaitTool(session(manager)).execute("bridged-wait-2", {}, undefined, undefined, bridged);
		expect(report(await again)).toContain("Nothing to wait for");
		cell.resolve("done");
	});

	test("a wait on a wave ends only once its last job settles, reporting the result held before the wait", async () => {
		vi.useFakeTimers();
		const manager = quietManager();
		const [early, mid, last] = [waveJob(manager, "early"), waveJob(manager, "mid"), waveJob(manager, "last")];
		early.resolve("early done");
		await manager.getJob(early.id)?.promise;

		let returned = false;
		const waiting = new WaitTool(session(manager)).execute("wait", {}).finally(() => {
			returned = true;
		});
		mid.resolve("mid done");
		await flushMicrotasks();
		// Past the settle window that would otherwise end a wait one job after another settled.
		vi.advanceTimersByTime(2_000);
		await flushMicrotasks();
		expect(returned).toBe(false);

		last.resolve("last done");
		const result = await waiting;
		expect(result.details?.jobs?.map(job => [job.id, job.status])).toEqual([
			[early.id, "completed"],
			[mid.id, "completed"],
			[last.id, "completed"],
		]);
		expect(manager.isJobResultConsumed(early.id)).toBe(true);
	});

	test("a wait wakes when a job it watches settles and its row is evicted at once", async () => {
		const manager = new AsyncJobManager({ onJobComplete: () => {}, retentionMs: 0 });
		const job = runningJob(manager);
		const waiting = new WaitTool(session(manager)).execute("wait", {});
		await flushMicrotasks();
		job.resolve("built");
		await withTimeout(waiting, 3_000, "the wait missed a job whose row was evicted as it settled");
		expect(manager.getJob(job.id)).toBeUndefined();
	});

	test("a wait on a wave returns its held member once the hold window ends, while a sibling still runs", async () => {
		vi.useFakeTimers();
		const manager = quietManager();
		const [early, late] = [waveJob(manager, "early"), waveJob(manager, "late")];
		let returned = false;
		const waiting = new WaitTool(session(manager)).execute("wait", {}).finally(() => {
			returned = true;
		});
		early.resolve("early done");
		await flushMicrotasks();
		// Past the settle window, inside the 5s minimum hold of an instant run.
		vi.advanceTimersByTime(4_000);
		await flushMicrotasks();
		expect(returned).toBe(false);

		vi.advanceTimersByTime(2_000);
		await flushMicrotasks();
		vi.advanceTimersByTime(2_000);
		const result = await waiting;
		expect(result.details?.jobs?.map(job => [job.id, job.status])).toEqual([
			[early.id, "completed"],
			[late.id, "running"],
		]);
		expect(manager.isJobResultConsumed(early.id)).toBe(true);
	});

	test("repeated waits on a running wave member share one abort listener, detached once its run settles", async () => {
		const manager = quietManager();
		const member = waveJob(manager, "member");
		const job = manager.getJob(member.id)!;
		const add = vi.spyOn(job.abortController.signal, "addEventListener");
		const remove = vi.spyOn(job.abortController.signal, "removeEventListener");
		// Each wait that times out or ends on another event abandons its leg; the next wait asks again.
		for (let poll = 0; poll < 3; poll++) void leftWave(job);
		const listeners = add.mock.calls.filter(([type]) => type === "abort").map(([, listener]) => listener);
		expect(listeners).toHaveLength(1);

		member.resolve("done");
		await job.promise;
		await flushMicrotasks();
		expect(remove.mock.calls.some(([type, listener]) => type === "abort" && listener === listeners[0])).toBe(true);
	});

	test("a wait watches a wave's settled members too, so the wave's release pushes none of them mid-wait", async () => {
		vi.useFakeTimers();
		const manager = quietManager();
		const pushed: string[] = [];
		manager.registerDeliverySink("Main", jobId => {
			pushed.push(jobId);
		});
		const [early, late] = [waveJob(manager, "early"), waveJob(manager, "late")];
		const other = runningJob(manager, "other");
		early.resolve("early done");
		await manager.getJob(early.id)?.promise;

		const waiting = new WaitTool(session(manager)).execute("wait", {});
		late.resolve("late done");
		await flushMicrotasks();
		expect(pushed).toEqual([]);
		vi.advanceTimersByTime(2_000);
		const result = await waiting;
		expect(result.details?.jobs?.map(job => [job.id, job.status])).toEqual([
			[early.id, "completed"],
			[late.id, "completed"],
			[other.id, "running"],
		]);
		expect(report(result)).toContain("Delivery: delivered by this wait with the rest of its wave.");
		// Only `early` was held at entry; `late` settled mid-wait.
		expect(report(result)).toContain("Delivery: delivered by this wait — it finished while you were waiting.");
		expect(pushed).toEqual([]);
	});

	test("a wait an unrelated job ends leaves a settled wave member held, reading worker-style row snapshots", async () => {
		vi.useFakeTimers();
		const manager = quietManager();
		const [first, last] = [waveJob(manager, "first"), waveJob(manager, "last")];
		const other = runningJob(manager, "other");
		const waiting = new WaitTool(session(snapshotRows(manager))).execute("wait", {});
		first.resolve("first done");
		other.resolve("other done");
		await flushMicrotasks();
		vi.advanceTimersByTime(2_000);
		const result = await waiting;
		expect(result.details?.jobs?.map(job => [job.id, job.status])).toEqual([
			[last.id, "running"],
			[other.id, "completed"],
		]);
		expect(manager.isJobResultConsumed(first.id)).toBe(false);
	});

	test("a wait returning an unrelated undelivered result holds a wave member its refetch reads as settled", async () => {
		const manager = quietManager();
		const parked = parkDeliveries(manager);
		const [first, last] = [waveJob(manager, "first"), waveJob(manager, "last")];
		const other = manager.register("bash", "other", async () => "other done", { ownerId: "Main" });
		await parked.entered;
		first.resolve("first done");
		await manager.getJob(first.id)?.promise;
		// The worker's listing still reads `first` as running; its later per-id refetch sees it settled.
		const rows = new Proxy(manager, {
			get(target, key) {
				if (key === "getAllJobs")
					return (filter?: AsyncJobFilter) =>
						target
							.getAllJobs(filter)
							.map(job =>
								job.id === first.id ? { ...job, status: "running", endTime: undefined } : { ...job },
							);
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const result = await new WaitTool(session(rows)).execute("wait", {});
		expect(result.details?.jobs?.map(job => [job.id, job.status])).toEqual([
			[other, "completed"],
			[last.id, "running"],
		]);
		expect(manager.isJobResultConsumed(first.id)).toBe(false);
		parked.release();
	});

	test("a wait returning an unrelated undelivered result reports a held member with its sibling that settles on refetch", async () => {
		const manager = quietManager();
		const parked = parkDeliveries(manager);
		const [first, last] = [waveJob(manager, "first"), waveJob(manager, "last")];
		const other = manager.register("bash", "other", async () => "other done", { ownerId: "Main" });
		await parked.entered;
		first.resolve("first done");
		last.resolve("last done");
		await manager.waitForAll();
		// The worker's listings still read `last` as running (`first` held with it); its per-id refetch sees it settled.
		const rows = new Proxy(manager, {
			get(target, key) {
				if (key === "getAllJobs")
					return (filter?: AsyncJobFilter) =>
						target
							.getAllJobs(filter)
							.map(job => (job.id === last.id ? { ...job, status: "running", endTime: undefined } : { ...job }));
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const result = await new WaitTool(session(rows)).execute("wait", {});
		expect(result.details?.jobs?.map(job => [job.id, job.status])).toEqual([
			[first.id, "completed"],
			[other, "completed"],
			[last.id, "completed"],
		]);
		parked.release();
	});

	test("a wait returns a wave whose last member settles between its reads of the worker-style rows", async () => {
		const manager = quietManager();
		const parked = parkDeliveries(manager);
		const [first, last] = [waveJob(manager, "first"), waveJob(manager, "last")];
		first.resolve("first done");
		last.resolve("last done");
		await manager.waitForAll();
		await parked.entered;
		// Only the wait's list of jobs to wait on still reads `last` as running: the wave closed before its next read.
		let listings = 0;
		const rows = new Proxy(manager, {
			get(target, key) {
				if (key === "getAllJobs")
					return (filter?: AsyncJobFilter) => {
						// The second read is the wait's list of jobs to wait on (the first records what settled before it).
						const stale = ++listings === 2;
						return target
							.getAllJobs(filter)
							.map(job =>
								stale && job.id === last.id ? { ...job, status: "running", endTime: undefined } : { ...job },
							);
					};
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const result = await new WaitTool(session(rows)).execute("wait", {});
		expect(result.details?.jobs?.map(job => [job.id, job.status])).toEqual([
			[first.id, "completed"],
			[last.id, "completed"],
		]);
		parked.release();
	});

	test("a blocking wait reports a wave whose last member settles between its open-wave read and the final snapshot", async () => {
		const manager = quietManager();
		const [first, last] = [waveJob(manager, "first"), waveJob(manager, "last")];
		first.resolve("first done");
		last.resolve("last done");
		await manager.waitForAll();
		// The worker's listings lag behind its per-id reads: they keep `last` running after it settled.
		const rows = new Proxy(manager, {
			get(target, key) {
				if (key === "getJob") return (id: string) => target.getJob(id) && { ...target.getJob(id)! };
				if (key === "getAllJobs")
					return (filter?: AsyncJobFilter) =>
						target
							.getAllJobs(filter)
							.map(job => (job.id === last.id ? { ...job, status: "running", endTime: undefined } : { ...job }));
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const result = await withTimeout(new WaitTool(session(rows)).execute("wait", {}), 5_000, "the wait never ended");
		expect(result.details?.jobs?.map(job => [job.id, job.status])).toEqual([
			[first.id, "completed"],
			[last.id, "completed"],
		]);
	});

	test("a wait reading worker-style row snapshots reports a wave that settles during it, with no retention", async () => {
		const manager = new AsyncJobManager({ onJobComplete: () => {}, retentionMs: 0 });
		const [first, last] = [waveJob(manager, "first"), waveJob(manager, "last")];
		const waiting = new WaitTool(session(snapshotRows(manager))).execute("wait", {});
		first.resolve("first done");
		last.resolve("last done");
		const result = await withTimeout(waiting, 1_000, "the wave never ended the wait");
		expect(result.details?.jobs?.map(job => [job.id, job.status, job.resultText])).toEqual([
			[first.id, "completed", "first done"],
			[last.id, "completed", "last done"],
		]);
	});

	test("a wait on a wave ends once its last running job is cancelled, without waiting for that run to unwind", async () => {
		const manager = quietManager();
		// `waveJob` bodies ignore the abort, so `stuck` never unwinds.
		const [done, stuck] = [waveJob(manager, "done"), waveJob(manager, "stuck")];
		const waiting = new WaitTool(session(manager)).execute("wait", {});
		done.resolve("done output");
		await flushMicrotasks();
		manager.cancel(stuck.id);
		const result = await withTimeout(waiting, 1_000, "the wait stayed behind a cancelled run");
		expect(result.details?.jobs?.map(job => [job.id, job.status])).toEqual([
			[done.id, "completed"],
			[stuck.id, "cancelled"],
		]);
		expect(manager.isJobResultConsumed(done.id)).toBe(true);
	});

	test("live wait updates only on changes to watched jobs, coalescing progress and preserving elapsed clocks", async () => {
		vi.useFakeTimers();
		const manager = quietManager();
		const build = Promise.withResolvers<string>();
		let progress!: (stage: string) => Promise<void>;
		const id = manager.register(
			"task",
			"build",
			async ctx => {
				progress = stage => ctx.reportProgress("", { progress: [{ id: ctx.jobId, stage }] });
				return build.promise;
			},
			{ ownerId: "Main" },
		);
		const updates: CoordinationDetails[] = [];
		const waiting = new WaitTool(session(manager)).execute("wait", {}, undefined, update => {
			if (update.details) updates.push(update.details);
		});
		manager.publishCompleted("bash", "unrelated", { text: "done" }, { ownerId: "Other" });
		vi.advanceTimersByTime(2_000);
		expect(updates).toHaveLength(1);
		expect(updates[0]?.jobs?.[0]).toMatchObject({ id, startedAtMs: manager.getJob(id)?.startTime });
		await progress("building");
		await progress("testing");
		vi.advanceTimersByTime(500);
		expect(updates).toHaveLength(2);
		expect(updates[1]?.jobs?.[0]?.stage).toBe("testing");
		build.resolve("ok");
		expect((await waiting).details?.jobs?.[0]).toMatchObject({ status: "completed", resultText: "ok" });
		vi.advanceTimersByTime(2_000);
		expect(updates).toHaveLength(2);
	});

	// Fake timers freeze the settle window: a wait that ends without the clock advancing added no delay.
	test("jobs finishing moments apart are reported by one wait; a single job adds no settle delay", async () => {
		vi.useFakeTimers();
		const manager = quietManager();
		const a = runningJob(manager, "a");
		const b = runningJob(manager, "b");
		const waiting = new WaitTool(session(manager)).execute("wait", {});
		a.resolve("a done");
		await flushMicrotasks();
		b.resolve("b done");
		const jobs = (await waiting).details?.jobs ?? [];
		expect(jobs.find(job => job.id === a.id)).toMatchObject({ status: "completed", resultText: "a done" });
		expect(jobs.find(job => job.id === b.id)).toMatchObject({ status: "completed", resultText: "b done" });
		const single = quietManager();
		const id = single.register("bash", "c", async () => "c done", { ownerId: "Main" });
		const result = await new WaitTool(session(single)).execute("wait", {});
		expect(result.details?.jobs?.[0]).toMatchObject({ id, status: "completed" });
	});

	test("a job still running past the settle window does not hold the settled one back", async () => {
		vi.useFakeTimers();
		const manager = quietManager();
		const done = manager.register("bash", "a", async () => "a done", { ownerId: "Main" });
		const running = runningJob(manager, "b");
		const jobs = (await elapse(new WaitTool(session(manager)), 1_500)).details?.jobs ?? [];
		expect(jobs.find(job => job.id === done)).toMatchObject({ status: "completed" });
		expect(jobs.find(job => job.id === running.id)).toMatchObject({ status: "running" });
	});

	test("a fresh job gets 5s, then back-to-back waits get the long window", async () => {
		const { manager, job } = idleJob();
		const tool = new WaitTool(session(manager));
		const first = await elapse(tool, 5_000);
		expect(first.useless).toBe(true);
		expect(first.noop).not.toBe(true);
		expect(first.details?.jobs?.[0]).toMatchObject({ id: job.id, status: "running" });
		expect(notice(first)).toBeUndefined();
		vi.advanceTimersByTime(59_999);
		expect(notice(await elapse(tool, 240_000))).toBeDefined();
		expect(notice(await elapse(tool, 240_000))).toBeDefined();
	});

	test("timed-promoted jobs get the long first window and spend every watched credit", async () => {
		const { manager, job } = idleJob(true);
		const second = manager.getJob(runningJob(manager, "second").id)!;
		second.foregroundWindowSpent = true;
		const tool = new WaitTool(session(manager));
		expect(notice(await elapse(tool, 240_000))).toBeUndefined();
		expect(manager.getJob(job.id)?.foregroundWindowSpent).toBe(false);
		expect(second.foregroundWindowSpent).toBe(false);
		vi.advanceTimersByTime(60_000);
		await elapse(tool, 5_000);
	});

	test("a message interrupt after admission does not restore the foreground credit", async () => {
		const { manager, job } = idleJob(true);
		const tool = new WaitTool(session(manager));
		const controller = new AbortController();
		const waiting = tool.execute("interrupted", {}, controller.signal);
		await flushMicrotasks();
		expect(manager.getJob(job.id)?.foregroundWindowSpent).toBe(false);
		controller.abort(TOOL_INTERRUPT_ABORT_REASON);
		expect((await waiting).details).toMatchObject({ interrupted: true });
		await elapse(tool, 5_000);
	});

	test("news or a minute away from wait restarts the ladder at the floor", async () => {
		const { manager } = idleJob();
		const tool = new WaitTool(session(manager));
		await elapse(tool, 5_000);
		vi.advanceTimersByTime(60_000);
		expect(notice(await elapse(tool, 5_000))).toBeUndefined();
		await elapse(tool, 240_000);
		const lint = runningJob(manager, "lint");
		const woke = tool.execute("wait-news", {});
		await flushMicrotasks();
		lint.resolve("clean");
		await flushMicrotasks();
		vi.advanceTimersByTime(1_500);
		expect((await woke).useless).toBeUndefined();
		expect(notice(await elapse(tool, 5_000))).toBeUndefined();
	});

	test("a fresh job wait in the top-level interactive session skips the short window", async () => {
		const { manager } = idleJob();
		const interactive = new WaitTool(
			session(manager, "Main", false, { tuiTranscript: true, backgroundLifecycle: "interactive" }),
		);
		expect(notice(await elapse(interactive, 240_000))).toBeUndefined();
		expect(notice(await elapse(interactive, 240_000))).toBeDefined();
		await elapse(new WaitTool(session(manager)), 5_000);
	});

	// The wait consumes the result, so the push parked on the yield queue cannot arrive: calling it
	// "still on the way" would make the model expect a duplicate (#16135). A push already in flight when
	// `watchJobs` ran is superseded too, not missed (#18635).
	test.each([false, true])("reports a queued push this snapshot superseded (watched first: %p)", async watched => {
		const manager = quietManager();
		const parked = parkDeliveries(manager);
		const id = manager.register("bash", "queued", async () => "queued result", { ownerId: "Main" });
		await parked.entered;
		expect(manager.isDeliveryPending(id)).toBe(true);
		let result: WaitResult;
		if (watched) {
			manager.watchJobs([id]);
			expect(manager.isDeliveryPending(id)).toBe(true);
			result = buildJobResult(session(manager), manager, "wait", [manager.getJob(id)!], [], [], {
				startedAtMs: Date.now(),
				settledAtEntry: new Set([id]),
			});
		} else {
			result = await new WaitTool(session(manager)).execute("wait-pending", {});
		}
		expect(report(result)).toContain("Delivery: handed over by this snapshot");
		expect(report(result)).toContain("superseded its queued completion push");
		expect(report(result)).not.toContain("still on the way");
		expect(report(result)).not.toContain("not auto-delivered");
		parked.release();
	});

	test("keeps the missed-push wording, with the age, for a result that settled before the wait", async () => {
		const manager = quietManager();
		const id = manager.register("bash", "earlier", async () => "done earlier", { ownerId: "Main" });
		await manager.getJob(id)?.promise;
		manager.getJob(id)!.endTime = Date.now() - 5_000;
		const text = report(await new WaitTool(session(manager)).execute("wait-late", {}));
		expect(text).toContain("Delivery: not auto-delivered; recovered by this snapshot");
		expect(text).toMatch(/already finished \d+(ms|\.\ds) before this call/);
		expect(text).not.toContain("delivered by this wait");
	});

	test("finds nothing to wait for in an agent whose only running work is another agent's job on it", async () => {
		const registry = AgentRegistry.global();
		const streaming = { isStreaming: true, hasIrcInterrupts: () => false } as never;
		registry.register({ id: "Main", displayName: "Main", kind: "main", session: streaming, status: "running" });
		// Not Main's subagent: a live parent would keep the wait blocking for its message.
		registry.register({ id: "Child", displayName: "Child", kind: "sub", session: streaming, status: "running" });
		const manager = quietManager();
		const childRun = registerChildJob(manager);
		const result = await childWait(manager);
		expect(result.useless).toBe(true);
		expect(result.noop).toBe(true);
		expect(report(result)).toContain("Nothing to wait for");
		childRun.resolve("done");
	});

	test("elapsed waits consume only their new suffix; the printed source and terminal status stay readable", async () => {
		const { manager, job } = idleJob();
		const row = manager.getJob(job.id)!;
		const journal = new LineJournal();
		row.origin = "shellChild";
		row.outputs = runJobOutputs(journal, undefined);
		journal.push(Array.from({ length: 500 }, (_, i) => `${i + 1}\n`).join(""));
		const caller = session(manager, "Main", false, {
			...idleTimeout("1s"),
			getSessionFile: () => null,
			getSessionSpawns: () => null,
		});
		const tool = new WaitTool(caller);
		const first = await elapse(tool, 1_000);
		expect(first.useless).toBeFalsy();
		expect(isWaitingPollDetails(first.details)).toBe(false);
		const body = report(first)!;
		expect(body).toContain(`offset=490>\n${Array.from({ length: 11 }, (_, i) => i + 490).join("\n")}\n</tail>`);
		const uri = /<tail src="([^"]+)"/.exec(body)?.[1];
		if (!uri) throw new Error("Missing readable source");
		const page = await new ReadTool(caller).execute("recover-head", { path: `${uri}:1-3:raw` });
		expect(page.content.find(block => block.type === "text")?.text.trimEnd()).toBe("1\n2\n3");
		journal.push("501\n502\n");
		expect(report(await elapse(new WaitTool(caller), 1_000))).toContain(`offset=501>\n501\n502\n</tail>`);
		const quiet = await elapse(tool, 1_000);
		expect(report(quiet)).toContain("no new complete lines; last output");
		expect(report(quiet)).not.toContain("<tail ");
		row.resultTail = { streamId: 0, uri, from: 501, lines: ["501", "502", "503"] };
		const settled = tool.execute("exit", {});
		job.resolve("exit 0");
		const text = report(await settled);
		expect(text).toContain("exit 0");
		expect(text).toContain(`503\nOutput: ${uri}`);
		expect(text).not.toContain("502");
		await manager.dispose();
	});

	test("proc line ranges keep their absolute addresses after a ring evicts the beginning of a stream", async () => {
		const manager = quietManager();
		const job = runningJob(manager);
		const journal = new LineJournal();
		journal.push(`old\n${"x".repeat(1024 * 1024)}\nthree\nfour\nfive\n`);
		manager.getJob(job.id)!.outputs = runJobOutputs(journal, undefined);
		const caller = session(manager, "Main", false, { getSessionFile: () => null, getSessionSpawns: () => null });
		try {
			const result = await new ReadTool(caller).execute("inspect", { path: `proc://${job.id}/streams/0:4-4:raw` });
			const texts = result.content.flatMap(block => (block.type === "text" ? [block.text] : []));
			expect(texts[0]).toBe("four");
			expect(texts.join("\n")).toContain("lines 1–2 are no longer kept");
		} finally {
			job.resolve("done");
			await manager.dispose();
		}
	});

	test("a quick unattended shell success is recovered once despite having no pending push", async () => {
		vi.useFakeTimers();
		const manager = quietManager();
		const id = manager.register("bash", "quick", async () => "exit 0", {
			ownerId: "Main",
			origin: "shellChild",
			quietEligible: true,
		});
		await manager.getJob(id)!.promise;
		const tool = new WaitTool(session(manager));
		expect(report(await tool.execute("first", {}))).toContain("exit 0");
		expect(report(await tool.execute("again", {}))).toContain("Nothing to wait for");
		await manager.dispose();
	});

	test("an interrupt during source read leaves the same lines available to the next wait", async () => {
		const { manager, job } = idleJob();
		const row = manager.getJob(job.id)!;
		const journal = new LineJournal();
		journal.push("keep me\n");
		const output = runJobOutputs(journal, undefined);
		const gate = Promise.withResolvers<void>();
		const reading = Promise.withResolvers<void>();
		row.outputs = {
			list: () => output.list(),
			readLines: async (id, request) => {
				reading.resolve();
				await gate.promise;
				return output.readLines(id, request);
			},
		};
		const tool = new WaitTool(session(manager, "Main", false, idleTimeout("1s")));
		const ctrl = new AbortController();
		const pending = tool.execute("interrupted", {}, ctrl.signal);
		await flushMicrotasks();
		vi.advanceTimersByTime(1_000);
		await reading.promise;
		ctrl.abort(TOOL_INTERRUPT_ABORT_REASON);
		expect((await pending).details?.interrupted).toBe(true);
		row.outputs = output;
		try {
			expect(report(await elapse(tool, 1_000))).toContain("offset=1>\nkeep me\n</tail>");
		} finally {
			gate.resolve();
			job.resolve("done");
			await manager.dispose();
		}
	});

	describe("wait.idleTimeout", () => {
		test("rejects anything but ladder, none, or a positive duration", () => {
			for (const value of ["soon", "0s", "-5m", "1.5h", "", 1800]) {
				expect(() => Settings.isolated({ "wait.idleTimeout": value })).toThrow("wait.idleTimeout takes ladder");
			}
			for (const value of ["ladder", "none", "90s", "30m", "1h30m", " 2H "]) {
				expect(() => Settings.isolated({ "wait.idleTimeout": value })).not.toThrow();
			}
		});

		test("a fixed duration overrides both the ladder and the interactive first window without spending credit", async () => {
			const { manager, job } = idleJob(true);
			const tool = new WaitTool(session(manager, "Main", false, idleTimeout("30m")));
			const first = await elapse(tool, 1_800_000);
			expect(first.useless).toBe(true);
			expect(first.details?.jobs?.[0]).toMatchObject({ id: job.id, status: "running" });
			expect(notice(first)).toBeUndefined();
			expect(notice(await elapse(tool, 1_800_000))).toBeUndefined();
			const interactive = new WaitTool(
				session(manager, "Main", false, {
					tuiTranscript: true,
					backgroundLifecycle: "interactive",
					...idleTimeout("90s"),
				}),
			);
			expect((await elapse(interactive, 90_000)).useless).toBe(true);
			expect(manager.getJob(job.id)?.foregroundWindowSpent).toBe(true);
		});

		test("none blocks until the job settles without spending credit", async () => {
			const { manager, job } = idleJob(true);
			const tool = new WaitTool(session(manager, "Main", false, idleTimeout("none")));
			expect(tool.description).toContain("A wait on your own jobs/services returns only once one finishes");
			expect(tool.description).not.toContain("blocks up to");
			const waiting = tool.execute("wait-none", {});
			await flushMicrotasks();
			vi.advanceTimersByTime(24 * 3_600_000);
			await flushMicrotasks();
			expect(await stillPending(waiting)).toBe(true);
			expect(manager.getJob(job.id)?.foregroundWindowSpent).toBe(true);
			job.resolve("built");
			const result = await waiting;
			expect(result.useless).toBeUndefined();
			expect(result.details?.jobs?.[0]).toMatchObject({ id: job.id, status: "completed", resultText: "built" });
		});

		test("none still ends on steering, and any other abort still stops the run", async () => {
			const manager = quietManager();
			runningJob(manager);
			const tool = new WaitTool(session(manager, "Main", false, idleTimeout("none")));
			const steered = new AbortController();
			const steering = tool.execute("wait-steered", {}, steered.signal);
			expect(await stillPending(steering)).toBe(true);
			steered.abort(TOOL_INTERRUPT_ABORT_REASON);
			expect((await steering).details).toMatchObject({ op: "wait", interrupted: true });
			const cancelled = new AbortController();
			const cancelling = tool.execute("wait-cancelled", {}, cancelled.signal);
			expect(await stillPending(cancelling)).toBe(true);
			cancelled.abort();
			await expect(cancelling).rejects.toThrow("Operation aborted");
		});

		test("the description follows a setting changed mid-session", () => {
			const settings = Settings.isolated();
			const tool = new WaitTool(session(undefined, "Main", false, { settings }));
			expect(tool.description).toContain("it then blocks up to 4m, longer with a long-lived prompt cache.");
			cfgWaitIdleTimeout.override(settings, "none");
			expect(tool.description).toContain("returns only once one finishes or a message arrives");
		});
	});

	test.each([
		["an abort", undefined],
		["a message interrupt", TOOL_INTERRUPT_ABORT_REASON],
	])("%s leaves later job completion auto-deliverable", async (_, reason) => {
		const manager = quietManager();
		const delivered: string[] = [];
		manager.registerDeliverySink("Main", (_id, text) => {
			delivered.push(text);
		});
		const job = runningJob(manager);
		const controller = new AbortController();
		const waiting = new WaitTool(session(manager)).execute("interrupted", {}, controller.signal);
		controller.abort(reason);
		if (reason) {
			const result = await waiting;
			expect(result.isError).toBeUndefined();
			expect(result.content).toEqual([{ type: "text", text: "Wait interrupted by message." }]);
			expect(result.details).toMatchObject({ op: "wait", interrupted: true });
		} else {
			await expect(waiting).rejects.toThrow("Operation aborted");
		}
		job.resolve("finished afterward");
		await manager.waitForAll();
		await manager.drainDeliveries({ timeoutMs: 500 });
		expect(delivered).toEqual(["finished afterward"]);
	});

	test("a hung daemon broker does not fail the wait; the job result still arrives", async () => {
		mockBroker(async () => {
			throw new Error("Daemon list request timed out");
		});
		const manager = quietManager();
		const job = runningJob(manager);
		const waiting = new WaitTool(session(manager, "Main", true)).execute("wait-hung-broker", {});
		job.resolve("build complete");
		const result = await waiting;
		expect(result.details?.jobs?.[0]).toMatchObject({
			id: job.id,
			status: "completed",
			resultText: "build complete",
		});
	});

	test("a job that settles while the daemon is still being reached ends the wait", async () => {
		vi.spyOn(daemonClient, "daemonClient").mockReturnValue(Promise.withResolvers<DaemonClient>().promise);
		const manager = quietManager();
		const job = runningJob(manager);
		const waiting = new WaitTool(session(manager, "Main", true)).execute("wait-during-discovery", {});
		job.resolve("build complete");
		const result = await withTimeout(waiting, 1_000, "wait stayed behind daemon discovery");
		expect(result.details?.jobs?.[0]).toMatchObject({ id: job.id, status: "completed" });
	});

	test("a wave settling while the daemon is still being reached ends the wait once its last job settles", async () => {
		vi.spyOn(daemonClient, "daemonClient").mockReturnValue(Promise.withResolvers<DaemonClient>().promise);
		const manager = quietManager();
		const [first, last] = [waveJob(manager, "first"), waveJob(manager, "last")];
		const waiting = new WaitTool(session(manager, "Main", true)).execute("wait-wave-discovery", {});
		first.resolve("first done");
		await flushMicrotasks();
		last.resolve("last done");
		const result = await withTimeout(waiting, 1_000, "the wave stayed behind daemon discovery");
		expect(result.details?.jobs?.map(job => job.id)).toEqual([first.id, last.id]);
	});

	test("an abort during the first daemon connect ends the wait at once", async () => {
		vi.spyOn(daemonClient, "daemonClient").mockReturnValue(Promise.withResolvers<DaemonClient>().promise);
		const manager = quietManager();
		runningJob(manager);
		const abort = new AbortController();
		const waiting = new WaitTool(session(manager, "Main", true)).execute("wait-abort-connect", {}, abort.signal);
		abort.abort();
		await expect(withTimeout(waiting, 1_000, "abort waited on the daemon connect")).rejects.toThrow();
	});

	describe("an interrupt that aborts the service refresh", () => {
		const interruptedWait = (manager: AsyncJobManager) =>
			new WaitTool(session(manager, "Main", true)).execute(
				"interrupted-refresh",
				{},
				AbortSignal.abort(TOOL_INTERRUPT_ABORT_REASON),
			);

		beforeEach(() => {
			mockBroker(async (_operation, signal) => {
				if (signal?.aborted) throw new Error("Daemon broker request aborted");
				return { units: [] };
			});
		});

		// Also covers the uninterrupted wait: a result parked in the sink has not reached the transcript yet.
		test.each([false, true])("returns a settled job whose notice is still queued (interrupted: %p)", async abort => {
			const manager = new AsyncJobManager({});
			const parked = parkDeliveries(manager);
			const id = manager.register("bash", "build", async () => "build complete", { ownerId: "Main" });
			await parked.entered;
			const result = await (abort ? interruptedWait(manager) : new WaitTool(session(manager)).execute("wait", {}));
			expect(result.details?.jobs?.[0]).toMatchObject({ id, status: "completed", resultText: "build complete" });
			expect(manager.isDeliverySuppressed(id)).toBe(true);
			parked.release();
		});

		test("ends as an interrupted wait, as after the refresh, when only running jobs remain", async () => {
			const manager = quietManager();
			const job = runningJob(manager);
			const result = await interruptedWait(manager);
			expect(result.isError).toBeUndefined();
			expect(result.details).toMatchObject({ op: "wait", jobs: [], interrupted: true });
			expect(manager.getJob(job.id)?.status).toBe("running");
			manager.cancel(job.id);
		});

		test("reports nothing to wait for, as after the refresh, when the caller has no work", async () => {
			const result = await interruptedWait(new AsyncJobManager({}));
			// The interrupt is news for the model, so the loop guard must not skip this poll.
			expect(result.useless).toBeUndefined();
			expect(result.noop).toBeUndefined();
			expect(report(result)).toContain("Nothing to wait for");
		});
	});

	describe("a caller mid-turn", () => {
		/** `Main` streaming through a real IRC bridge, so what reaches it queues for its next step boundary. */
		function streamingMain() {
			const bridge = new IrcBridge({
				agent: { steer: () => {} } as unknown as Agent,
				isDisposed: () => false,
				isStreaming: () => true,
				planModeEnabled: () => false,
				emitSessionEvent: async () => {},
				wakeForIrc: () => {},
			} as unknown as IrcBridgeHost);
			const registry = AgentRegistry.global();
			const live = {
				isStreaming: true,
				deliverIrcMessage: (msg: IrcMessage) => bridge.deliver(msg),
				hasIrcInterrupts: () => bridge.hasInterrupts(),
			};
			registry.register({
				id: "Main",
				displayName: "Main",
				kind: "main",
				status: "running",
				session: live as unknown as AgentSession,
			});
			for (const id of ["Peer", "Other"]) {
				registry.register({ id, displayName: id, kind: "sub", parentId: "Main", session: null });
			}
			const manager = quietManager();
			const pending = () => bridge.drainPending().map((record: AgentMessage) => (record as CustomMessage).details);
			return { bridge, manager, job: runningJob(manager), pending };
		}

		const chatter = async () => {
			await send("Peer", "Main", "editing auth.ts", { broadcast: true });
			await send("Other", "Main", "halfway", { progress: true });
		};
		const CHATTER = [
			{ from: "Peer", message: "editing auth.ts", broadcast: true },
			{ from: "Other", message: "halfway", progress: true },
		];

		test("a broadcast and a progress note leave a wait on its own job blocking, and inject after it", async () => {
			const { bridge, manager, job, pending } = streamingMain();
			const waiting = new WaitTool(session(manager)).execute("wait-chatter", {});
			await chatter();
			expect(await stillPending(waiting)).toBe(true);
			// Nor may they cut the interruptible wait short from the agent loop.
			expect(bridge.hasInterrupts()).toBe(false);
			job.resolve("built");
			expect((await waiting).details?.jobs?.[0]).toMatchObject({
				id: job.id,
				status: "completed",
				resultText: "built",
			});
			// Both still reach the caller, as asides at its next step boundary.
			expect(pending()).toMatchObject(CHATTER);
		});

		test.each([
			["the ladder", {}],
			["wait.idleTimeout none", idleTimeout("none")],
		])(
			"a direct message ends a job wait under %s, reaching the caller after the chatter before it",
			async (_, extra) => {
				const { manager, job, pending } = streamingMain();
				const waiting = new WaitTool(session(manager, "Main", false, extra)).execute("wait-direct", {});
				expect(await stillPending(waiting)).toBe(true);
				await chatter();
				await send("Peer", "Main", "auth.ts is yours");
				const result = await waiting;
				expect(result.details).toMatchObject({ op: "wait", interrupted: true });
				expect(JSON.stringify(result.content)).not.toContain("auth.ts is yours");
				expect(pending()).toMatchObject([...CHATTER, { from: "Peer", message: "auth.ts is yours" }]);
				expect(manager.getJob(job.id)?.status).toBe("running");
				manager.cancel(job.id);
			},
		);

		test("returns at once for direct messages queued before the wait, leaving them to inject oldest first", async () => {
			const { manager, job, pending } = streamingMain();
			for (const body of ["one", "two", "three"]) await send(body === "two" ? "Other" : "Peer", "Main", body);
			const result = await new WaitTool(session(manager)).execute("wait-queued", {});
			expect(result.details).toMatchObject({ op: "wait", interrupted: true });
			expect(pending()).toMatchObject([
				{ from: "Peer", message: "one" },
				{ from: "Other", message: "two" },
				{ from: "Peer", message: "three" },
			]);
			manager.cancel(job.id);
		});

		test("does not return early for chatter alone queued before the wait", async () => {
			const { manager, job, pending } = streamingMain();
			await send("Peer", "Main", "editing auth.ts", { broadcast: true });
			const waiting = new WaitTool(session(manager)).execute("wait-chatter-queued", {});
			expect(await stillPending(waiting)).toBe(true);
			job.resolve("built");
			expect((await waiting).details?.jobs?.[0]).toMatchObject({ status: "completed" });
			expect(pending()).toMatchObject([{ from: "Peer", broadcast: true }]);
		});
	});

	describe("a reply wait", () => {
		test("a leading wait leaves the read in its batch free to run while the parent is busy", async () => {
			registerParentAndChild({ subagent: true });
			const tool = new WaitTool(session(quietManager(), "Child"));
			const waiting = tool.execute("w", {}, undefined, undefined, batch(0));
			const pending = await stillPending(waiting);
			if (pending) await answer();
			const result = await waiting;
			expect(pending).toBe(false);
			expect(result.details).toMatchObject({ op: "wait", jobs: [] });
			// The loop guard must count batches of nothing but waits as empty polls.
			expect(result).toMatchObject({ useless: true, noop: true });
		});

		test("a foreground result reaches the model before a reply wait, without spending the question", async () => {
			const { child } = registerParentAndChild();
			await ask();
			const tool = new WaitTool(session(quietManager(), "Child"));
			const earlier = Promise.withResolvers<void>();
			const waiting = tool.execute("w", {}, undefined, undefined, batch(1, earlier.promise));
			expect(await stillPending(waiting)).toBe(true);
			earlier.resolve();
			const pending = await stillPending(waiting);
			if (pending) await answer();
			await waiting;
			expect(pending).toBe(false);
			expect(await blocksUntilAnswer(tool.execute("again", {}), child)).toMatchObject([{ body: "heliotrope" }]);
		});

		test("a preceding call that leaves a background job still delivers its result through the batched wait", async () => {
			const manager = quietManager();
			const earlier = Promise.withResolvers<void>();
			const waiting = new WaitTool(session(manager)).execute(
				"w",
				{},
				undefined,
				undefined,
				batch(1, earlier.promise),
			);
			const job = runningJob(manager);
			earlier.resolve();
			expect(await stillPending(waiting)).toBe(true);
			job.resolve("built");
			expect((await waiting).details?.jobs).toMatchObject([
				{ id: job.id, status: "completed", resultText: "built" },
			]);
		});

		interface Parties {
			registry: AgentRegistryApi;
			main: LiveSession;
			child: LiveSession;
		}
		interface ChildWaitCase {
			name: string;
			subagent?: boolean;
			/** Runs before `Child` waits. */
			setup: (parties: Parties) => unknown;
			/** Runs once `Child` waits. */
			during?: (parties: Parties) => unknown;
			/** The message that ends a blocking wait. */
			reply?: string;
			/** Text of a wait that returns at once, or what reached `Child` once `reply` ended its blocking wait. */
			expected: string | object[];
		}
		const progressNote = { from: "Main", body: "on it", progress: true };
		const answered = { from: "Main", body: "heliotrope" };
		const childWaitCases: ChildWaitCase[] = [
			{
				name: "ends once the agent asked finishes its turn without replying",
				setup: ask,
				during: ({ main }) => main.endTurn(),
				expected: "`Main` finished its turn without replying",
			},
			{
				name: "a top-level agent that promised a reply and went idle with nothing to wake it waits on the user",
				setup: async ({ main }) => {
					await ask();
					await answer("on it", { progress: true });
					main.endTurn();
				},
				expected: "`Main` is waiting on the user",
			},
			{
				name: "returns at once when the agent asked runs the caller inline and cannot see the question",
				setup: ({ registry }) => {
					registry.awaits.hold("Main", ["Child"], { interruptible: false });
					return ask();
				},
				expected: "`Main` is waiting on you",
			},
			{
				name: "returns at once while the agent asked waits on the user",
				setup: async ({ registry }) => {
					await ask();
					registry.awaits.hold("Main", [USER_AWAIT_ID], { interruptible: false });
				},
				expected: "`Main` is waiting on the user",
			},
			{
				name: "ends once the agent asked opens a dialog that waits on the user",
				setup: ask,
				during: ({ registry }) => registry.awaits.hold("Main", [USER_AWAIT_ID], { interruptible: false }),
				expected: "`Main` is waiting on the user",
			},
			{
				name: "a question from the caller's previous run owes no reply in the next",
				setup: async ({ child }) => {
					await ask();
					child.runStartedAt = Date.now() + 1;
				},
				expected: OWES_NONE,
			},
			{
				name: "a progress note asks nothing back",
				setup: () => send("Child", "Main", "halfway", { progress: true }),
				expected: OWES_NONE,
			},
			{
				name: "a broadcast owes the caller no reply",
				setup: () => send("Child", "Main", "halfway", { broadcast: true }),
				expected: "Nothing to wait for",
			},
			{
				name: "a subagent's wait on an idle top-level parent with nothing to wake it returns at once",
				subagent: true,
				setup: ({ main }) => main.endTurn(),
				expected: "`Main` is waiting on the user",
			},
			{
				name: "a subagent does not wait on a parent that is gone",
				subagent: true,
				setup: ({ registry }) => {
					registry.get("Main")!.session = null;
				},
				expected: "Nothing to wait for",
			},
			{
				name: "keeps waiting when the agent asked ends its turn still holding the question for a turn of its own",
				setup: ask,
				during: ({ main }) => {
					main.holdsQuestion = true;
					main.endTurn();
				},
				expected: [answered],
			},
			{
				name: "a progress note leaves the question owed while the idle agent asked has something to wake it",
				setup: async ({ main }) => {
					await ask();
					await answer("on it", { progress: true });
					main.endTurn(true);
				},
				expected: [progressNote, answered],
			},
			{
				name: "a progress note from the agent asked keeps the wait blocking for its answer",
				setup: ask,
				during: () => answer("on it", { progress: true }),
				expected: [progressNote, answered],
			},
			{
				name: "an agent that promised a reply to the caller's answer keeps the wait blocking for it",
				setup: async () => {
					await answer("which codeword?");
					await send("Child", "Main", "which of the two?");
					await answer("on it", { progress: true });
				},
				expected: [{ body: "which codeword?" }, progressNote, answered],
			},
			{
				name: "a broadcast from an agent not asked leaves the wait blocking",
				setup: ({ registry }) => {
					registry.register({ id: "Peer", displayName: "Peer", kind: "sub", parentId: "Main", session: null });
					return ask();
				},
				during: () => send("Peer", "Child", "editing auth.ts", { broadcast: true }),
				expected: [{ from: "Peer", broadcast: true }, answered],
			},
			{
				name: "a broadcast delivered before wait leaves the direct question owed until its answer",
				setup: async () => {
					await ask();
					const broadcastAt = Date.now();
					await answer("editing auth.ts", { broadcast: true });
					expect(IrcBus.global().sentSince("Main", "Child", broadcastAt)).toBe(true);
				},
				expected: [{ from: "Main", body: "editing auth.ts", broadcast: true }, answered],
			},
			{
				name: "blocks again once the user answers the agent asked",
				setup: async ({ registry }) => {
					await ask();
					registry.awaits.hold("Main", [USER_AWAIT_ID], { interruptible: false })();
				},
				expected: [answered],
			},
			{
				name: "a subagent blocks for its live parent's message without asking it anything",
				subagent: true,
				setup: () => {},
				reply: "go",
				expected: [{ from: "Main", body: "go" }],
			},
			{
				name: "a subagent's parent wait survives an interim answer that was not a progress note",
				subagent: true,
				setup: async () => {
					await ask();
					await answer("hold on, wait for my go");
				},
				reply: "go",
				expected: [
					{ from: "Main", body: "hold on, wait for my go" },
					{ from: "Main", body: "go" },
				],
			},
		];

		test.each(childWaitCases)("$name", async ({ subagent, setup, during, reply, expected }) => {
			const parties = registerParentAndChild({ subagent });
			await setup(parties);
			const waiting = childWait();
			await during?.(parties);
			if (typeof expected === "string") {
				expect(await idleText(waiting)).toContain(expected);
				return;
			}
			expect(await blocksUntilAnswer(waiting, parties.child, reply)).toMatchObject(expected);
			// The answer settled the question: nothing is owed any more.
			if (!subagent) expect(await idleText(childWait())).toContain(OWES_NONE);
		});

		test.each([false, true])("an answer to the caller's question ends its wait (wake relay: %p)", async wakeRelay => {
			const { child } = registerParentAndChild();
			await ask();
			const waiting = childWait();
			await answer("heliotrope", { wakeRelay });
			expect(await received(waiting, child)).toMatchObject([{ from: "Main", body: "heliotrope", wakeRelay }]);
			expect(await idleText(childWait())).toContain(OWES_NONE);
			// A wake relay asks for no reply back; an answer may.
			expect(IrcBus.global().unansweredSends("Main", 0)).toMatchObject(
				wakeRelay ? [] : [{ to: "Child", answer: { lastDirectSeq: expect.any(Number) } }],
			);
		});

		test("after answering an agent, the first wait says that no reply is owed and the next blocks for one", async () => {
			const { child } = registerParentAndChild();
			const tool = new WaitTool(session(new AsyncJobManager({}), "Child"));
			await answer("which codeword?");
			await send("Child", "Main", "which of the two?");
			const told = await tool.execute("child-wait", {});
			// News to act on, not an idle poll.
			expect(told.useless).toBeUndefined();
			expect(report(told)).toContain("`Main`");
			expect(report(told)).toContain("owe you no reply");
			// The answer asked back, so the caller insists.
			const waiting = tool.execute("child-wait", {});
			expect(await blocksUntilAnswer(waiting, child, "the first")).toMatchObject([
				{ body: "which codeword?" },
				{ body: "the first" },
			]);
		});

		test("whoever asked first blocks for the outcome once it answered a question back", async () => {
			const { main } = registerParentAndChild();
			await answer("rename the codeword");
			await send("Child", "Main", "to what?");
			await answer("heliotrope");
			const waiting = waitAs("Main");
			expect(await stillPending(waiting)).toBe(true);
			await send("Child", "Main", "renamed");
			expect(await received(waiting, main)).toMatchObject([{ body: "to what?" }, { body: "renamed" }]);
		});

		test("a wait for an agent asked blocks although the caller only answered another one", async () => {
			const { registry, child } = registerParentAndChild();
			registry.register({ id: "Peer", displayName: "Peer", kind: "sub", session: new LiveSession().session });
			await send("Peer", "Child", "which branch?");
			await send("Child", "Peer", "main");
			await ask();
			expect(await blocksUntilAnswer(childWait(), child)).toMatchObject([{ from: "Peer" }, answered]);
		});

		test("an answer to another peer cannot hide a question left unanswered at turn end", async () => {
			const { registry, main } = registerParentAndChild();
			registry.register({ id: "Peer", displayName: "Peer", kind: "sub", session: new LiveSession().session });
			await send("Peer", "Child", "which branch?");
			await send("Child", "Peer", "main, which file?");
			await ask();
			const tool = new WaitTool(session(quietManager(), "Child"));
			const first = tool.execute("first", {});
			expect(await stillPending(first)).toBe(true);
			main.endTurn();
			const text = await idleText(first);
			expect(text).toContain("`Main` finished its turn without replying");
			expect(text).toContain("`Peer`");
			const again = tool.execute("again", {});
			expect(await stillPending(again)).toBe(true);
			await send("Peer", "Child", "auth.ts");
			expect((await again).details?.interrupted).toBe(true);
		});

		test("a new question supersedes an earlier offer to wait for a reply to an answer", async () => {
			const { registry, main } = registerParentAndChild();
			registry.register({ id: "Peer", displayName: "Peer", kind: "sub", session: new LiveSession().session });
			vi.spyOn(Date, "now").mockReturnValue(1_000_000);
			await send("Peer", "Child", "which branch?");
			await send("Child", "Peer", "main");
			const tool = new WaitTool(session(quietManager(), "Child"));
			expect(report(await tool.execute("notice", {}))).toContain("owe you no reply");
			await ask();
			const waiting = tool.execute("question", {});
			expect(await stillPending(waiting)).toBe(true);
			main.endTurn();
			if (await stillPending(waiting)) await send("Peer", "Child", "unrelated");
			expect(report(await waiting)).toContain("`Main` finished its turn without replying");
		});

		test("a failed send does not cancel a follow-up wait for the last delivered question", async () => {
			const { child } = registerParentAndChild();
			const tool = new WaitTool(session(quietManager(), "Child"));
			await answer("which branch?");
			await send("Child", "Main", "main, which file?");
			await tool.execute("notice", {});
			expect((await send("Child", "Missing", "available?")).outcome).toBe("failed");
			expect(await blocksUntilAnswer(tool.execute("again", {}), child, "auth.ts")).toMatchObject([
				{ body: "which branch?" },
				{ body: "auth.ts" },
			]);
		});

		test("a settled later question cannot bring back an old wait on another peer", async () => {
			const { registry } = registerParentAndChild();
			registry.register({ id: "Peer", displayName: "Peer", kind: "sub", session: new LiveSession().session });
			await send("Peer", "Child", "which branch?");
			await send("Child", "Peer", "main");
			const tool = new WaitTool(session(quietManager(), "Child"));
			await tool.execute("notice", {});
			await ask();
			await answer();
			const waiting = tool.execute("after-answer", {});
			if (await stillPending(waiting)) await send("Peer", "Child", "unrelated");
			expect(report(await waiting)).toContain(OWES_NONE);
		});

		test("a missed reply ends the current wait once, then a subagent can wait for its parent", async () => {
			const { registry, child } = registerParentAndChild({ subagent: true });
			const peer = new LiveSession();
			registry.register({ id: "Peer", displayName: "Peer", kind: "sub", session: peer.session });
			const tool = new WaitTool(session(quietManager(), "Child"));
			await send("Child", "Peer", "which interface?");
			const waiting = tool.execute("question", {});
			expect(await stillPending(waiting)).toBe(true);
			peer.endTurn();
			const stuck = await stillPending(waiting);
			if (stuck) await answer();
			expect(report(await waiting)).toContain("`Peer` finished its turn without replying");
			const next = tool.execute("parent", {});
			expect(registry.awaits.blocksOn("Child", "Main", 0)).toBe(true);
			expect(await blocksUntilAnswer(next, child, "go")).toMatchObject([{ from: "Main", body: "go" }]);
		});

		test("waiting again after answering a peer can return to the parent when the peer stops", async () => {
			const { registry, child } = registerParentAndChild({ subagent: true });
			const peer = new LiveSession();
			registry.register({ id: "Peer", displayName: "Peer", kind: "sub", session: peer.session });
			const tool = new WaitTool(session(quietManager(), "Child"));
			await send("Peer", "Child", "which branch?");
			await send("Child", "Peer", "main");
			expect(report(await tool.execute("notice", {}))).toContain("owe you no reply");
			const followUp = tool.execute("follow-up", {});
			expect(await stillPending(followUp)).toBe(true);
			peer.endTurn();
			expect(await idleText(followUp)).toContain("`Peer` finished its turn without replying");
			expect(await blocksUntilAnswer(tool.execute("parent", {}), child, "go")).toMatchObject([
				{ from: "Peer" },
				{ from: "Main", body: "go" },
			]);
		});

		test("a stopped peer is reported once per send even for two questions in one millisecond", async () => {
			const { registry, child } = registerParentAndChild({ subagent: true });
			const peer = new LiveSession();
			registry.register({ id: "Peer", displayName: "Peer", kind: "sub", session: peer.session });
			const tool = new WaitTool(session(quietManager(), "Child"));
			vi.spyOn(Date, "now").mockReturnValue(1_000_000);
			await send("Child", "Peer", "which branch?");
			peer.endTurn();
			expect(report(await tool.execute("stopped", {}))).toContain("`Peer` finished its turn without replying");
			expect(await blocksUntilAnswer(tool.execute("parent", {}), child, "ask again")).toMatchObject([
				{ from: "Main" },
			]);
			peer.isStreaming = true;
			await send("Child", "Peer", "which file?");
			const retry = tool.execute("retry", {});
			expect(await stillPending(retry)).toBe(true);
			peer.endTurn();
			if (await stillPending(retry)) await answer();
			expect(report(await retry)).toContain("`Peer` finished its turn without replying");
		});

		test("a late progress note reopens a missed reply until the peer disappears", async () => {
			const { registry, child } = registerParentAndChild({ subagent: true });
			const peer = new LiveSession();
			registry.register({ id: "Peer", displayName: "Peer", kind: "sub", session: peer.session });
			const tool = new WaitTool(session(quietManager(), "Child"));
			await send("Child", "Peer", "which branch?");
			peer.endTurn();
			expect(report(await tool.execute("stopped", {}))).toContain("`Peer` finished its turn without replying");
			peer.isStreaming = true;
			await send("Peer", "Child", "checking", { progress: true });
			const waiting = tool.execute("promised", {});
			expect(registry.awaits.blocksOn("Child", "Peer", 0)).toBe(true);
			registry.unregister("Peer");
			if (await stillPending(waiting)) await answer();
			expect(report(await waiting)).toContain("`Peer` finished its turn without replying");
			expect(await blocksUntilAnswer(tool.execute("parent", {}), child, "go")).toMatchObject([
				{ from: "Peer", progress: true },
				{ from: "Main", body: "go" },
			]);
		});

		test("a replacement agent does not inherit the previous generation's question", async () => {
			const { registry, child } = registerParentAndChild();
			await answer("old question");
			registry.register({ id: "Main", displayName: "Main", kind: "main", session: new LiveSession().session });
			await ask();
			expect(await blocksUntilAnswer(childWait(), child)).toMatchObject([{ body: "old question" }, answered]);
		});

		test("a new answer to the same peer in the same millisecond gets its own first wait", async () => {
			registerParentAndChild();
			vi.spyOn(Date, "now").mockReturnValue(1_000_000);
			const tool = new WaitTool(session(quietManager(), "Child"));
			await answer("which branch?");
			await send("Child", "Main", "main");
			await tool.execute("first", {});
			await answer("which file?");
			await send("Child", "Main", "auth.ts");
			const next = tool.execute("next", {});
			if (await stillPending(next)) await answer();
			expect(report(await next)).toContain("owe you no reply");
		});

		test("a subagent that answered its parent blocks for the parent's next message, though the wait it answered is still ending", async () => {
			const { registry, child } = registerParentAndChild({ subagent: true });
			await answer("which codeword? Then hold.");
			registry.awaits.hold("Main", ["Child"], { interruptible: true });
			// The hold began before the answer that ends it.
			await Bun.sleep(2);
			await send("Child", "Main", "heliotrope");
			expect(await blocksUntilAnswer(childWait(), child, "go")).toMatchObject([
				{ body: "which codeword? Then hold." },
				{ body: "go" },
			]);
		});

		test("blocks for a second question asked in the same millisecond its first was answered", async () => {
			const { child } = registerParentAndChild();
			vi.spyOn(Date, "now").mockReturnValue(1_000_000);
			await ask();
			await answer();
			await send("Child", "Main", "and the second word?");
			const waiting = childWait();
			await answer("vermilion");
			expect(await received(waiting, child)).toMatchObject([answered, { from: "Main", body: "vermilion" }]);
		});

		test("a wait on the result of a subagent waiting for the caller's reply returns at once, naming it", async () => {
			const { child } = registerParentAndChild();
			const manager = quietManager();
			const childRun = registerChildJob(manager);
			await ask();
			const waiting = childWait(manager);
			expect(await idleText(waitAs("Main", manager))).toContain("`Child` is waiting on you");
			// The subagent's question stays owed: answering it ends its wait.
			expect(await blocksUntilAnswer(waiting, child)).toMatchObject([answered]);
			childRun.resolve("done");
		});

		test("keeps waiting while the agent asked waits on the caller or other work, whichever ends first", async () => {
			const { child } = registerParentAndChild();
			const manager = quietManager();
			const childRun = registerChildJob(manager);
			const build = runningJob(manager);
			await ask();
			const waiting = childWait(manager);
			const parentWait = waitAs("Main", manager);
			build.resolve("built");
			await parentWait;
			expect(await blocksUntilAnswer(waiting, child)).toMatchObject([answered]);
			childRun.resolve("done");
		});

		test("a subagent that promised a reply and goes idle with nothing to wake it is reported stalled, mid-wait or before", async () => {
			const { child } = registerParentAndChild();
			await answer("which codeword?");
			await send("Child", "Main", "checking", { progress: true });
			const waiting = waitAs("Main");
			expect(await stillPending(waiting)).toBe(true);
			child.endTurn();
			// The stalled agent is news to act on, not an idle poll.
			for (const result of [await waiting, await waitAs("Main")]) {
				expect(result.useless).toBeUndefined();
				expect(report(result)).toContain("`Child` is idle and nothing will wake it: message it");
			}
		});

		test("a subagent's wait on its idle subagent parent with nothing to wake it returns at once", async () => {
			const registry = AgentRegistry.global();
			const lead = new LiveSession();
			lead.endTurn();
			registry.register({ id: "Lead", displayName: "Lead", kind: "sub", session: lead.session, status: "idle" });
			const worker = new LiveSession().session;
			registry.register({ id: "Worker", displayName: "Worker", kind: "sub", parentId: "Lead", session: worker });
			const result = await waitAs("Worker");
			expect(result.useless).toBeUndefined();
			expect(report(result)).toContain("`Lead` is idle and nothing will wake it");
		});

		// A direct message back answers the question it follows, so two agents close a cycle through
		// a reply wait and a wait that needs no question: the subagent's wait for its parent.
		test("a parent's reply wait and its subagent's parent wait: the second to wait is told at once", async () => {
			const { main } = registerParentAndChild({ subagent: true });
			await answer("which codeword?");
			await send("Child", "Main", "checking", { progress: true });
			const mainWaiting = waitAs("Main");
			expect(await stillPending(mainWaiting)).toBe(true);
			expect(await idleText(childWait())).toContain(
				"`Main` is waiting on you, so it cannot reply before you act. Answer it first",
			);
			// The agent that waited first keeps waiting for its answer.
			expect(await stillPending(mainWaiting)).toBe(true);
			await send("Child", "Main", "heliotrope");
			expect(await received(mainWaiting, main)).toMatchObject([
				{ from: "Child", body: "checking", progress: true },
				{ from: "Child", body: "heliotrope" },
			]);
		});

		test("a reply-wait cycle through a third agent names the chain", async () => {
			const { registry } = registerParentAndChild();
			registry.register({ id: "Peer", displayName: "Peer", kind: "sub", session: new LiveSession().session });
			await answer("which codeword?");
			await send("Child", "Peer", "do you know the codeword?");
			const childWaiting = childWait();
			await send("Peer", "Main", "what does Child need?");
			const peerWaiting = waitAs("Peer");
			expect(await stillPending(childWaiting)).toBe(true);
			expect(await stillPending(peerWaiting)).toBe(true);
			expect(await idleText(waitAs("Main"))).toContain("`Child` is waiting on you (via `Peer`)");
			await send("Main", "Peer", "the codeword");
			await peerWaiting;
			await send("Peer", "Child", "heliotrope");
			await childWaiting;
		});

		test("after a progress note, settling the job of the turn that sent it does not answer", async () => {
			registerParentAndChild();
			await answer("which codeword?");
			await send("Child", "Main", "checking", { progress: true });
			IrcBus.recordReply("Child", "Main");
			expect(IrcBus.global().unansweredSends("Main", 0)).toEqual([
				{
					to: "Child",
					seq: expect.any(Number),
					sentAt: expect.any(Number),
					promised: true,
					ask: "which codeword?",
					promise: "checking",
				},
			]);
		});

		test.each([
			["returns at once while", undefined],
			["keeps waiting while", 60_000],
		])("%s the agent asked runs an eval handle wait on the caller (timeout %p)", async (_, timeoutMs) => {
			const { child } = registerParentAndChild();
			const manager = quietManager();
			const childRun = registerChildJob(manager);
			const parentSession = { asyncJobManager: manager, getAgentId: () => "Main" } as unknown as ToolSession;
			const items = [{ kind: "agent" as const, id: "Child" }];
			const handleWait = runEvalWait({ items, timeoutMs }, { session: parentSession });
			await ask();
			if (timeoutMs === undefined) {
				expect(await idleText(childWait(manager))).toContain("`Main` is waiting on you");
			} else {
				const waiting = childWait(manager);
				await answer();
				expect(await received(waiting, child)).toMatchObject([answered]);
			}
			childRun.resolve("done");
			await handleWait;
		});

		test("a broadcast from the agent asked interrupts the wait but leaves the question owed", async () => {
			const { child } = registerParentAndChild();
			await ask();
			const waiting = childWait();
			await answer("codeword is heliotrope", { broadcast: true });
			expect(await received(waiting, child)).toMatchObject([{ from: "Main", broadcast: true }]);
			// News still interrupts this wait, but only a direct answer settles the question.
			expect(await blocksUntilAnswer(childWait(), child)).toMatchObject([
				{ from: "Main", body: "codeword is heliotrope", broadcast: true },
				answered,
			]);
			expect(await idleText(childWait())).toContain(OWES_NONE);
		});

		test("the ladder of a wait for a reply ignores wait.idleTimeout", async () => {
			registerParentAndChild();
			await ask();
			vi.useFakeTimers();
			for (const value of ["none", "1h"]) {
				const tool = new WaitTool(session(undefined, "Child", false, idleTimeout(value)));
				expect((await elapse(tool, 5_000)).useless).toBe(true);
				expect((await elapse(tool, 240_000)).useless).toBe(true);
			}
		});

		test.each<["job" | "reply" | "parent", number, number]>([
			["job", 3_600_000, 1_800_000],
			["job", 600_000, 540_000],
			["job", 300_000, 240_000],
			["reply", 3_600_000, 1_800_000],
			["reply", 600_000, 540_000],
			["parent", 600_000, 540_000],
		])("a back-to-back %s wait with a cache lifetime of %pms blocks up to %pms", async (kind, ttlMs, topMs) => {
			const manager = quietManager();
			if (kind === "job") runningJob(manager);
			else registerParentAndChild({ subagent: kind === "parent" });
			if (kind === "reply") await ask();
			vi.useFakeTimers();
			const tool = cached(manager, kind === "job" ? "Main" : "Child", ttlMs);
			expect((await elapse(tool, 5_000)).useless).toBe(true);
			expect((await elapse(tool, topMs)).useless).toBe(true);
		});

		test("the interactive session's first window stretches to the cache lifetime too", async () => {
			const { manager } = idleJob();
			const tool = cached(manager, "Main", 3_600_000, { tuiTranscript: true });
			expect((await elapse(tool, 1_800_000)).useless).toBe(true);
		});

		test("an elapsed wait of the top-level session names the agent blocked on it instead of ending the turn", async () => {
			const { registry } = registerParentAndChild({ subagent: true });
			registry.register({ id: "Peer", displayName: "Peer", kind: "sub", session: new LiveSession().session });
			// The subagent's wait for its parent's next message.
			registry.awaits.hold("Child", ["Main"], { interruptible: true, message: true });
			await send("Main", "Peer", "which codeword?");
			vi.useFakeTimers();
			const tool = new WaitTool(session(new AsyncJobManager({}), "Main", false, { tuiTranscript: true }));
			const text = report(await elapse(tool, 5_000));
			expect(text).toContain("`Child` is waiting on you");
			expect(text).not.toContain("End your turn");
		});

		test("a subagent does not wait on a parent that waits on its result", async () => {
			registerParentAndChild({ subagent: true });
			const manager = quietManager();
			const childRun = registerChildJob(manager);
			const parentWait = waitAs("Main", manager);
			const result = await childWait(manager);
			expect(result.isError).toBeUndefined();
			expect(report(result)).toContain("`Main` is waiting on you");
			expect(result.useless).toBe(true);
			childRun.resolve("done");
			await parentWait;
		});

		test("a parent's wait on its subagent's result returns at once while the subagent waits for its message", async () => {
			const { child } = registerParentAndChild({ subagent: true });
			const manager = quietManager();
			const childRun = registerChildJob(manager);
			const waiting = childWait(manager);
			expect(await stillPending(waiting)).toBe(true);
			expect(await idleText(waitAs("Main", manager))).toContain("`Child` is waiting on you");
			await answer("go");
			expect(await received(waiting, child)).toMatchObject([{ from: "Main", body: "go" }]);
			// Once the parent's message ended that wait, the parent can wait on the result.
			const parentWait = waitAs("Main", manager);
			childRun.resolve("done");
			expect((await parentWait).details?.jobs?.[0]).toMatchObject({ id: "Child", status: "completed" });
		});

		describe("under a parent waiting on several subagents' results", () => {
			/** Registers `Main` and running subagents `ids`, and has `Main` wait on their jobs; `finish` settles them all. */
			function parentWaitsOn(ids: readonly string[]) {
				const registry = AgentRegistry.global();
				const manager = quietManager();
				const session = () => new LiveSession().session;
				registry.register({ id: "Main", displayName: "Main", kind: "main", session: session(), status: "running" });
				const runs = ids.map(id => {
					registry.register({ id, displayName: id, kind: "sub", parentId: "Main", session: session() });
					const run = Promise.withResolvers<string>();
					manager.register("task", id, async () => run.promise, { id, agentId: id, ownerId: "Main" });
					return run;
				});
				const parentWait = waitAs("Main", manager);
				const finish = async () => {
					for (const run of runs) run.resolve("done");
					return parentWait;
				};
				return { manager, finish, parentWait };
			}

			test("a job wait wakes when its last independent child becomes blocked on the caller", async () => {
				const { manager, finish, parentWait } = parentWaitsOn(["First", "Last"]);
				const { awaits } = AgentRegistry.global();
				const first = awaits.hold("First", ["Main"], { interruptible: false });
				expect(await stillPending(parentWait)).toBe(true);
				const last = awaits.hold("Last", ["First"], { interruptible: false });
				try {
					const result = await withTimeout(parentWait, 1000, "parent missed the new cycle");
					expect(report(result)).toContain("`First` is waiting on you");
					expect(manager.isDeliverySuppressed("First")).toBe(false);
				} finally {
					first();
					last();
					await finish();
				}
			});

			test("the last subagent to wait is told at once, while the first waits as long as the other can finish", async () => {
				const { manager, finish } = parentWaitsOn(["First", "Last"]);
				await send("Last", "First", "which interface?");
				const firstWait = waitAs("First", manager);
				expect(await stillPending(firstWait)).toBe(true);
				const text = await idleText(waitAs("Last", manager));
				expect(text).toContain("`First` is waiting on you (via `Main`)");
				expect(text).toContain("`Main` is waiting on you");
				// Last goes on, so its result can still reach the parent and First keeps waiting for it.
				expect(await stillPending(firstWait)).toBe(true);
				await send("Main", "First", "go");
				await firstWait;
				await finish();
			});

			test("the subagent whose wait closes a ring of questions is told at once", async () => {
				const { manager, finish } = parentWaitsOn(["A", "B", "C"]);
				await send("A", "B", "is the schema final?");
				await send("B", "C", "is the parser done?");
				await send("C", "A", "which fields changed?");
				const waiting = [waitAs("A", manager), waitAs("B", manager)];
				expect(await stillPending(Promise.race(waiting))).toBe(true);
				expect(await idleText(waitAs("C", manager))).toContain("`A` is waiting on you");
				await send("C", "B", "yes");
				await send("B", "A", "yes");
				await Promise.all(waiting);
				await finish();
			});
		});
	});
});
