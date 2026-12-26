import { afterEach, expect, test, vi } from "bun:test";
import { AsyncJobManager } from "../../src/async";
import { getAgentHandleSnapshot, runEvalAgent } from "../../src/eval/agent-bridge";
import { runEvalCancel, runEvalWait } from "../../src/eval/handle-bridge";
import * as taskDiscovery from "../../src/task/discovery";
import * as taskExecutor from "../../src/task/executor";
import type { SingleResult } from "../../src/task/task-details";
import type { ToolSession } from "../../src/tools";
import { ToolAbortError } from "../../src/tools/tool-errors";
import { fileToolSession } from "../helpers/Ucodingagen26";

const managers: AsyncJobManager[] = [];
afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	await Promise.all(managers.splice(0).map(manager => manager.dispose()));
});

/** Registers settled task jobs, one per agent id, each reporting `progress` before finishing. */
async function settledJobs(progress: unknown[], ...agentIds: string[]) {
	const manager = new AsyncJobManager({});
	managers.push(manager);
	const ids = agentIds.map(agentId =>
		manager.register(
			"task",
			agentId,
			async ({ reportProgress }) => {
				await reportProgress("done", { progress });
				return "done";
			},
			{ id: agentId, ownerId: "Main", agentId },
		),
	);
	await Promise.all(ids.map(id => manager.getJob(id)?.promise));
	return { manager, ids };
}

/** Waits on `ids` and returns the `agent` status events emitted along the way. */
async function waitAgentEvents(manager: AsyncJobManager, ids: string[]): Promise<Array<Record<string, unknown>>> {
	const events: Array<Record<string, unknown>> = [];
	await runEvalWait(
		{ items: ids.map(id => ({ kind: "agent", id })) },
		{
			session: { asyncJobManager: manager, getAgentId: () => "Main" } as Partial<ToolSession> as ToolSession,
			emitStatus: event => events.push(event),
		},
	);
	return events.filter(event => event.op === "agent");
}

test("settled eval progress is emitted once", async () => {
	const { manager, ids } = await settledJobs(
		[{ status: "completed", assignment: "investigate", toolCount: 7 }],
		"Scout",
	);
	expect(await waitAgentEvents(manager, ids)).toHaveLength(1);
});

test("each awaited batch job reports its own agent's progress (issue #18393)", async () => {
	// A batch `task` call shares one progress array across its jobs.
	const { manager, ids } = await settledJobs(
		[
			{ id: "Alpha", status: "running", assignment: "alpha work", toolCount: 1 },
			{ id: "Beta", status: "running", assignment: "beta work", toolCount: 9 },
		],
		"Alpha",
		"Beta",
	);
	const rows = (await waitAgentEvents(manager, ids)).map(({ id, toolCount, taskPreview }) => ({
		id,
		toolCount,
		taskPreview,
	}));
	expect(rows).toEqual([
		{ id: "Alpha", toolCount: 1, taskPreview: "alpha work" },
		{ id: "Beta", toolCount: 9, taskPreview: "beta work" },
	]);
});

test("agent progress events keep scalar fields and cut long text", async () => {
	const assignment = `Review the parser\n${"x".repeat(20_000)}`;
	const { manager, ids } = await settledJobs(
		[
			{
				status: "completed",
				assignment,
				task: assignment,
				toolCount: 26,
				cost: 0.0177,
				advisor: false,
				resolvedModelIdentity: "anthropic/claude-haiku-5-5",
				extractedToolData: { yield: [{ data: "y".repeat(50_000) }] },
				recentTools: [{ tool: "read", args: "z".repeat(5_000) }],
				recentOutput: ["line"],
			},
		],
		"Scout",
	);
	const [event] = await waitAgentEvents(manager, ids);
	expect(event).toMatchObject({
		op: "agent",
		id: "Scout",
		status: "completed",
		toolCount: 26,
		cost: 0.0177,
		advisor: false,
		resolvedModelIdentity: "anthropic/claude-haiku-5-5",
		taskPreview: "Review the parser",
	});
	for (const key of ["extractedToolData", "recentTools", "recentOutput", "assignment", "task"]) {
		expect(event).not.toHaveProperty(key);
	}
	expect(JSON.stringify(event).length).toBeLessThan(1_500);
});

test("timeouts past the 32-bit timer limit do not fire instantly (issue #12375)", async () => {
	const manager = new AsyncJobManager({});
	managers.push(manager);
	const id = manager.register(
		"task",
		"Scout",
		async () => {
			await Bun.sleep(200);
			return "done";
		},
		{ id: "slow-settle", ownerId: "Main", agentId: "Scout" },
	);
	const startedAt = Date.now();
	// Pre-fix the overflowing timer fired in ~1ms and the wait resolved as "timeout" while the job ran.
	const result = await runEvalWait(
		{ items: [{ kind: "agent", id }], timeoutMs: 2_400_000_000 },
		{ session: { asyncJobManager: manager, getAgentId: () => "Main" } as Partial<ToolSession> as ToolSession },
	);
	expect(Date.now() - startedAt).toBeGreaterThanOrEqual(150);
	expect(result.items[0]).toMatchObject({ status: "completed" });
});

test("raiseErrors: false places unresolvable handles in their slot while still waiting on running siblings", async () => {
	const manager = new AsyncJobManager({});
	managers.push(manager);
	const session = fileToolSession(process.cwd(), { asyncJobManager: manager, getAgentId: () => "Main" });
	manager.publishCompleted(
		"task",
		"Foreign",
		{ text: "private" },
		{ id: "foreign-job", ownerId: "Other", agentId: "Foreign" },
	);
	const slowGate = Promise.withResolvers<void>();
	try {
		const slowId = manager.register(
			"task",
			"Slow",
			async ({ signal }) => {
				const onAbort = () => slowGate.resolve();
				if (signal.aborted) onAbort();
				else signal.addEventListener("abort", onAbort, { once: true });
				try {
					await slowGate.promise;
				} finally {
					signal.removeEventListener("abort", onAbort);
				}
				return "slow-done";
			},
			{ id: "slow-job", ownerId: "Main", agentId: "Slow" },
		);

		// Default raiseErrors still rejects immediately on an unresolvable handle.
		await expect(
			runEvalWait(
				{
					items: [
						{ kind: "agent", id: "evicted-job" },
						{ kind: "agent", id: slowId },
					],
					timeoutMs: 250,
				},
				{ session },
			),
		).rejects.toThrow("unknown agent handle evicted-job");
		expect(manager.getJob(slowId)?.status).toBe("running");

		let settled = false;
		const waiting = runEvalWait(
			{
				items: [
					{ kind: "agent", id: "evicted-job" },
					{ kind: "agent", id: "foreign-job" },
					{ kind: "completion", id: "expired-cmp" },
					{ kind: "agent", id: slowId },
				],
				raiseErrors: false,
			},
			{ session },
		).then(value => {
			settled = true;
			return value;
		});
		await Promise.resolve();
		expect(settled).toBe(false);

		slowGate.resolve();
		const result = await waiting;
		expect(result.items).toEqual([
			{
				kind: "agent",
				id: "evicted-job",
				status: "failed",
				error: "unknown agent handle evicted-job; result expired — read agent://evicted-job",
				unresolved: true,
			},
			{
				kind: "agent",
				id: "foreign-job",
				status: "failed",
				error: "unknown agent handle foreign-job; result expired — read agent://foreign-job",
				unresolved: true,
			},
			{
				kind: "completion",
				id: "expired-cmp",
				status: "failed",
				error: "unknown completion handle expired-cmp; result expired",
				unresolved: true,
			},
			{
				kind: "agent",
				id: slowId,
				status: "completed",
				text: "slow-done",
			},
		]);
		expect(manager.isJobResultConsumed(slowId)).toBe(true);

		// All-unresolvable batch returns per-slot failures unless already aborted.
		expect(
			await runEvalWait({ items: [{ kind: "agent", id: "evicted-job" }], raiseErrors: false }, { session }),
		).toEqual({
			items: [
				{
					kind: "agent",
					id: "evicted-job",
					status: "failed",
					error: "unknown agent handle evicted-job; result expired — read agent://evicted-job",
					unresolved: true,
				},
			],
		});
		const aborted = new AbortController();
		aborted.abort(new Error("cancelled"));
		await expect(
			runEvalWait(
				{ items: [{ kind: "agent", id: "evicted-job" }], raiseErrors: false },
				{ session, signal: aborted.signal },
			),
		).rejects.toBeInstanceOf(ToolAbortError);
	} finally {
		slowGate.resolve();
	}
});

test("runEvalWait preserves settled generation when a keep-alive agent reactivates mid-wait", async () => {
	const manager = new AsyncJobManager({});
	managers.push(manager);
	const deliveries: Array<{ jobId: string; text: string }> = [];
	const session = fileToolSession(process.cwd(), { asyncJobManager: manager, getAgentId: () => "Main" });

	const releaseFirst = Promise.withResolvers<string>();
	const releaseSecond = Promise.withResolvers<string>();
	const releaseTurn2 = Promise.withResolvers<string>();
	manager.register("task", "first", () => releaseFirst.promise, { id: "first", ownerId: "Main", agentId: "first" });
	manager.register("task", "second", () => releaseSecond.promise, {
		id: "second",
		ownerId: "Main",
		agentId: "second",
	});
	const firstTurn1 = manager.getJob("first")!;

	const waitPromise = runEvalWait(
		{
			items: [
				{ kind: "agent", id: "first" },
				{ kind: "agent", id: "second" },
			],
		},
		{ session },
	);

	releaseFirst.resolve("turn-1");
	await firstTurn1.promise;
	expect(manager.evictCompletedJobs({ ownerId: "Main" })).toBe(1);

	// Simulate a follow-up wake turn re-registering under the same keep-alive agent id.
	manager.register("task", "first", () => releaseTurn2.promise, { id: "first", ownerId: "Main", agentId: "first" });
	const firstTurn2 = manager.getJob("first")!;
	expect(firstTurn2.generation).toBeGreaterThan(firstTurn1.generation);

	releaseSecond.resolve("second-done");
	const waited = await waitPromise;
	expect(waited).toEqual({
		items: [
			{ kind: "agent", id: "first", status: "completed", text: "turn-1" },
			{ kind: "agent", id: "second", status: "completed", text: "second-done" },
		],
	});
	expect(manager.isJobResultConsumed("second")).toBe(true);
	expect(manager.isDeliverySuppressed("first")).toBe(false);

	manager.registerDeliverySink("Main", (jobId, text) => {
		deliveries.push({ jobId, text });
	});
	releaseTurn2.resolve("turn-2");
	await firstTurn2.promise;
	await manager.drainDeliveries({ filter: { ownerId: "Main" } });
	expect(deliveries).toEqual([{ jobId: "first", text: "turn-2" }]);
});

test("aborting runEvalWait does not cancel a reactivated turn of an already-settled handle", async () => {
	const manager = new AsyncJobManager({});
	managers.push(manager);
	const session = fileToolSession(process.cwd(), { asyncJobManager: manager, getAgentId: () => "Main" });

	const releaseFirst = Promise.withResolvers<string>();
	const releaseSecond = Promise.withResolvers<string>();
	const releaseTurn2 = Promise.withResolvers<string>();
	manager.register("task", "first", () => releaseFirst.promise, { id: "first", ownerId: "Main", agentId: "first" });
	manager.register(
		"task",
		"second",
		({ signal }) => {
			signal.addEventListener("abort", () => releaseSecond.reject(new Error("cancelled")), { once: true });
			return releaseSecond.promise;
		},
		{ id: "second", ownerId: "Main", agentId: "second" },
	);
	const firstTurn1 = manager.getJob("first")!;

	const abortController = new AbortController();
	const waitPromise = runEvalWait(
		{
			items: [
				{ kind: "agent", id: "first" },
				{ kind: "agent", id: "second" },
			],
		},
		{ session, signal: abortController.signal },
	);

	releaseFirst.resolve("turn-1");
	await firstTurn1.promise;
	manager.evictCompletedJobs({ ownerId: "Main" });

	let turn2Aborted = false;
	manager.register(
		"task",
		"first",
		({ signal }) => {
			signal.addEventListener(
				"abort",
				() => {
					turn2Aborted = true;
					releaseTurn2.reject(new Error("turn-2 aborted"));
				},
				{ once: true },
			);
			return releaseTurn2.promise;
		},
		{ id: "first", ownerId: "Main", agentId: "first" },
	);

	abortController.abort(new Error("cell cancelled"));
	await expect(waitPromise).rejects.toBeInstanceOf(ToolAbortError);
	expect(turn2Aborted).toBe(false);
	expect(manager.getJob("first")?.status).toBe("running");
	releaseTurn2.resolve("turn-2");
});

test("runEvalAgent retains turn-1 snapshot when immediate eviction and reactivation race settlement", async () => {
	vi.spyOn(taskDiscovery, "discoverAgents").mockResolvedValue({
		agents: [{ name: "task", description: "Task agent", systemPrompt: "Handle task", source: "bundled" }],
		projectAgentsDir: null,
	});
	const turn1Result: SingleResult = {
		index: 0,
		id: "0-Task",
		agent: "task",
		agentSource: "bundled",
		task: "turn 1",
		exitCode: 0,
		output: "turn-1-retained",
		stderr: "",
		truncated: false,
		durationMs: 1,
		tokens: 0,
		requests: 1,
	};
	const releaseTurn1 = Promise.withResolvers<SingleResult>();
	vi.spyOn(taskExecutor, "runSubprocess").mockImplementation(() => releaseTurn1.promise);

	const manager = new AsyncJobManager({ retentionMs: 0 });
	managers.push(manager);
	const session = fileToolSession("/tmp", {
		asyncJobManager: manager,
		getAgentId: () => "Main",
		getSessionFile: () => null,
	});

	const handle = await runEvalAgent({ prompt: "turn 1" }, { session });
	const turn1Job = manager.getJob(handle.id)!;
	const releaseTurn2 = Promise.withResolvers<string>();
	const unsubscribe = manager.onJobSettled(() => {
		unsubscribe();
		manager.register("task", handle.id, () => releaseTurn2.promise, {
			id: handle.id,
			ownerId: "Main",
			agentId: handle.id,
		});
	});

	releaseTurn1.resolve({ ...turn1Result, id: handle.id });
	await turn1Job.promise;
	expect(manager.getJob(handle.id)?.status).toBe("running");
	expect(getAgentHandleSnapshot("Main", handle.id, manager, turn1Job.generation)).toEqual({
		kind: "agent",
		id: handle.id,
		status: "completed",
		text: "turn-1-retained",
	});
	releaseTurn2.resolve("turn-2");
});

test("timed-out runEvalWait does not consume a newer generation reusing a settled sibling's id", async () => {
	vi.useFakeTimers();
	const manager = new AsyncJobManager({ consumedResultEvictionMs: 30_000 });
	managers.push(manager);
	const session = fileToolSession(process.cwd(), { asyncJobManager: manager, getAgentId: () => "Main" });

	const releaseSlow = Promise.withResolvers<string>();
	manager.register("task", "slow", () => releaseSlow.promise, { id: "slow", ownerId: "Main", agentId: "slow" });
	manager.register("task", "fast", async () => "turn-1", { id: "fast", ownerId: "Main", agentId: "fast" });
	await manager.getJob("fast")?.promise;

	const timedOutPromise = runEvalWait(
		{
			items: [
				{ kind: "agent", id: "slow" },
				{ kind: "agent", id: "fast" },
			],
			timeoutMs: 50,
		},
		{ session },
	);
	expect(manager.evictCompletedJobs({ ownerId: "Main" })).toBe(1);
	manager.register("task", "fast", async () => "turn-2", { id: "fast", ownerId: "Main", agentId: "fast" });
	await manager.getJob("fast")?.promise;

	vi.advanceTimersByTime(50);
	const timedOut = await timedOutPromise;
	expect(timedOut.items).toEqual([
		{ kind: "agent", id: "slow", status: "running" },
		{ kind: "agent", id: "fast", status: "completed", text: "turn-1" },
	]);
	expect(manager.isJobResultConsumed("fast")).toBe(false);
	expect(manager.isDeliverySuppressed("fast")).toBe(false);
	releaseSlow.resolve("slow-done");
});

test("runEvalWait dismisses an evicted job's still-parked delivery once a long wait settles", async () => {
	vi.useFakeTimers();
	const manager = new AsyncJobManager({ retentionMs: 5 * 60 * 1000 });
	managers.push(manager);
	const session = fileToolSession(process.cwd(), { asyncJobManager: manager, getAgentId: () => "Main" });

	const releaseDeliveryGate = Promise.withResolvers<void>();
	const committedDeliveries: string[] = [];
	manager.registerDeliverySink("Main", async jobId => {
		await releaseDeliveryGate.promise;
		if (manager.isDeliverySuppressed(jobId)) return;
		committedDeliveries.push(jobId);
	});

	const releaseSecond = Promise.withResolvers<string>();
	manager.register("task", "first", async () => "first-done", { id: "first", ownerId: "Main", agentId: "first" });
	manager.register("task", "second", () => releaseSecond.promise, {
		id: "second",
		ownerId: "Main",
		agentId: "second",
	});
	const waitPromise = runEvalWait(
		{
			items: [
				{ kind: "agent", id: "first" },
				{ kind: "agent", id: "second" },
			],
		},
		{ session },
	);

	await manager.getJob("first")?.promise;
	// Advance past the 5-minute row retention while the owner's sink is still busy in Eval.
	vi.advanceTimersByTime(5 * 60 * 1000 + 1);
	expect(manager.getJob("first")).toBeUndefined();
	expect(manager.isDeliveryPending("first")).toBe(true);

	releaseSecond.resolve("second-done");
	const waited = await waitPromise;
	expect(waited).toEqual({
		items: [
			{ kind: "agent", id: "first", status: "completed", text: "first-done" },
			{ kind: "agent", id: "second", status: "completed", text: "second-done" },
		],
	});
	expect(manager.isDeliverySuppressed("first")).toBe(true);
	expect(manager.isDeliverySuperseded("first")).toBe(true);

	releaseDeliveryGate.resolve();
	await manager.drainDeliveries({ filter: { ownerId: "Main" } });
	expect(committedDeliveries).toEqual([]);
});

test("runEvalWait does not dismiss a newer expired run's queued delivery when returning an older generation", async () => {
	vi.useFakeTimers();
	const manager = new AsyncJobManager({ retentionMs: 5 * 60 * 1000 });
	managers.push(manager);
	const session = fileToolSession(process.cwd(), { asyncJobManager: manager, getAgentId: () => "Main" });

	const deliveries: Array<{ jobId: string; text: string }> = [];
	const releaseSink = Promise.withResolvers<void>();
	let blockSink = false;
	manager.registerDeliverySink("Main", async (jobId, text) => {
		if (blockSink) await releaseSink.promise;
		if (manager.isDeliverySuppressed(jobId)) return;
		deliveries.push({ jobId, text });
	});

	manager.register("task", "first", async () => "turn-1", { id: "first", ownerId: "Main", agentId: "first" });
	const turn1Gen = manager.getJob("first")!.generation;
	await manager.getJob("first")?.promise;
	// Hold turn 1's snapshot via resolveHandle/wait, deliver turn 1, and let it expire.
	await runEvalWait({ items: [{ kind: "agent", id: "first", generation: turn1Gen }] }, { session });
	await manager.drainDeliveries({ filter: { ownerId: "Main" } });
	deliveries.length = 0;
	expect(manager.evictCompletedJobs({ ownerId: "Main" })).toBe(1);
	expect(manager.getJob("first")).toBeUndefined();

	const releaseSlow = Promise.withResolvers<string>();
	manager.register("task", "slow", () => releaseSlow.promise, { id: "slow", ownerId: "Main", agentId: "slow" });
	const waitPromise = runEvalWait(
		{
			items: [
				{ kind: "agent", id: "first", generation: turn1Gen },
				{ kind: "agent", id: "slow" },
			],
		},
		{ session },
	);

	// Reuse "first" for turn 2 and let it expire while its delivery is parked.
	blockSink = true;
	manager.register("task", "first", async () => "turn-2", { id: "first", ownerId: "Main", agentId: "first" });
	await manager.getJob("first")?.promise;
	vi.advanceTimersByTime(5 * 60 * 1000 + 1);
	expect(manager.getJob("first")).toBeUndefined();
	expect(manager.isDeliveryPending("first")).toBe(true);

	releaseSlow.resolve("slow-done");
	const waited = await waitPromise;
	expect(waited).toEqual({
		items: [
			{ kind: "agent", id: "first", status: "completed", text: "turn-1" },
			{ kind: "agent", id: "slow", status: "completed", text: "slow-done" },
		],
	});
	expect(manager.isDeliverySuppressed("first")).toBe(false);
	expect(manager.isDeliverySuperseded("first")).toBe(false);

	releaseSink.resolve();
	await manager.drainDeliveries({ filter: { ownerId: "Main" } });
	expect(deliveries).toEqual([{ jobId: "first", text: "turn-2" }]);
});

test("runEvalWait drops only the matched generation's queued delivery when two expired runs share an id", async () => {
	vi.useFakeTimers();
	const manager = new AsyncJobManager({ retentionMs: 100 });
	managers.push(manager);
	const session = fileToolSession(process.cwd(), { asyncJobManager: manager, getAgentId: () => "Main" });

	const deliveries: Array<{ jobId: string; text: string }> = [];
	let allowDelivery = false;
	const firstAttemptFailed = Promise.withResolvers<void>();
	const secondAttemptFailed = Promise.withResolvers<void>();
	let failedAttempts = 0;
	manager.registerDeliverySink("Main", (jobId, text) => {
		if (!allowDelivery) {
			failedAttempts += 1;
			if (failedAttempts === 1) firstAttemptFailed.resolve();
			if (failedAttempts === 2) secondAttemptFailed.resolve();
			throw new Error("sink busy");
		}
		deliveries.push({ jobId, text });
	});

	const releaseSlow = Promise.withResolvers<string>();
	manager.register("task", "first", async () => "turn-1", { id: "first", ownerId: "Main", agentId: "first" });
	const turn1Gen = manager.getJob("first")!.generation;
	manager.register("task", "slow", () => releaseSlow.promise, { id: "slow", ownerId: "Main", agentId: "slow" });

	const waitPromise = runEvalWait(
		{
			items: [
				{ kind: "agent", id: "first", generation: turn1Gen },
				{ kind: "agent", id: "slow" },
			],
		},
		{ session },
	);

	// Queue turn 1 for retry (~500ms backoff) and let its row expire at 100ms while still queued.
	await manager.getJob("first")?.promise;
	await firstAttemptFailed.promise;
	vi.advanceTimersByTime(101);
	expect(manager.getJob("first")).toBeUndefined();

	// Reuse "first" for turn 2, queue it for retry too, and let its row expire before the retry timer fires.
	manager.register("task", "first", async () => "turn-2", { id: "first", ownerId: "Main", agentId: "first" });
	await manager.getJob("first")?.promise;
	await secondAttemptFailed.promise;
	vi.advanceTimersByTime(101);
	expect(manager.getJob("first")).toBeUndefined();

	releaseSlow.resolve("slow-done");
	const waited = await waitPromise;
	expect(waited).toEqual({
		items: [
			{ kind: "agent", id: "first", status: "completed", text: "turn-1" },
			{ kind: "agent", id: "slow", status: "completed", text: "slow-done" },
		],
	});
	expect(manager.isDeliverySuppressed("first")).toBe(false);
	expect(manager.isDeliverySuperseded("first")).toBe(false);

	allowDelivery = true;
	const draining = manager.drainDeliveries({ filter: { ownerId: "Main" } });
	vi.advanceTimersByTime(1_000);
	await draining;
	expect(deliveries).toEqual([{ jobId: "first", text: "turn-2" }]);
});

test("runEvalWait suppresses only the matched generation when two expired runs have parked receipts", async () => {
	vi.useFakeTimers();
	const manager = new AsyncJobManager({ retentionMs: 100 });
	managers.push(manager);
	const session = fileToolSession(process.cwd(), { asyncJobManager: manager, getAgentId: () => "Main" });

	const deliveries: Array<{ jobId: string; text: string }> = [];
	const receipts = new Map<number, PromiseWithResolvers<void>>();
	const parked = new Map<number, PromiseWithResolvers<void>>();
	const waitParked = (generation: number) => {
		let deferred = parked.get(generation);
		if (!deferred) {
			deferred = Promise.withResolvers<void>();
			parked.set(generation, deferred);
		}
		return deferred;
	};
	manager.registerDeliverySink("Main", async (jobId, text, job) => {
		const generation = job?.generation;
		if (generation !== undefined) {
			const receipt = Promise.withResolvers<void>();
			receipts.set(generation, receipt);
			waitParked(generation).resolve();
			await receipt.promise;
		}
		if (manager.isDeliverySuppressed(jobId, generation)) return;
		deliveries.push({ jobId, text });
	});

	const releaseSlow = Promise.withResolvers<string>();
	manager.register("task", "first", async () => "turn-1", { id: "first", ownerId: "Main", agentId: "first" });
	const turn1Gen = manager.getJob("first")!.generation;
	manager.register("task", "slow", () => releaseSlow.promise, { id: "slow", ownerId: "Main", agentId: "slow" });

	const waitPromise = runEvalWait(
		{
			items: [
				{ kind: "agent", id: "first", generation: turn1Gen },
				{ kind: "agent", id: "slow" },
			],
		},
		{ session },
	);

	await manager.getJob("first")?.promise;
	await waitParked(turn1Gen).promise;
	vi.advanceTimersByTime(101);
	expect(manager.getJob("first")).toBeUndefined();

	manager.register("task", "first", async () => "turn-2", { id: "first", ownerId: "Main", agentId: "first" });
	const turn2Gen = manager.getJob("first")!.generation;
	await manager.getJob("first")?.promise;
	await waitParked(turn2Gen).promise;
	vi.advanceTimersByTime(101);
	expect(manager.getJob("first")).toBeUndefined();

	releaseSlow.resolve("slow-done");
	const waited = await waitPromise;
	expect(waited).toEqual({
		items: [
			{ kind: "agent", id: "first", status: "completed", text: "turn-1" },
			{ kind: "agent", id: "slow", status: "completed", text: "slow-done" },
		],
	});
	expect(manager.isDeliverySuppressed("first", turn1Gen)).toBe(true);
	expect(manager.isDeliverySuppressed("first", turn2Gen)).toBe(false);
	expect(manager.isDeliverySuppressed("first")).toBe(false);
	expect(manager.isDeliverySuperseded("first")).toBe(false);

	receipts.get(turn1Gen)!.resolve();
	receipts.get(turn2Gen)!.resolve();
	await manager.drainDeliveries({ filter: { ownerId: "Main" } });
	expect(deliveries).toEqual([{ jobId: "first", text: "turn-2" }]);
	expect(manager.isDeliverySuppressed("first", turn1Gen)).toBe(false);
});

test("runEvalAgent uses the registered job id when a follow-up already holds the reserved agent name", async () => {
	vi.spyOn(taskDiscovery, "discoverAgents").mockResolvedValue({
		agents: [{ name: "task", description: "Task agent", systemPrompt: "Handle task", source: "bundled" }],
		projectAgentsDir: null,
	});
	const releaseFollowUp = Promise.withResolvers<string>();
	const releaseSecond = Promise.withResolvers<SingleResult>();
	const firstStarted = Promise.withResolvers<void>();
	vi.spyOn(taskExecutor, "runSubprocess").mockImplementation(async options => {
		if (options.assignment === "first") {
			firstStarted.resolve();
			return {
				index: 0,
				id: options.id,
				agent: "task",
				agentSource: "bundled",
				task: "first",
				exitCode: 0,
				output: "turn-1",
				stderr: "",
				truncated: false,
				durationMs: 1,
				tokens: 0,
				requests: 0,
			};
		}
		const onAbort = () =>
			releaseSecond.resolve({
				index: 0,
				id: options.id,
				agent: "task",
				agentSource: "bundled",
				task: "second",
				exitCode: 1,
				output: "",
				stderr: "",
				truncated: false,
				durationMs: 1,
				tokens: 0,
				requests: 0,
				aborted: true,
				abortReason: "Cancelled by eval handle",
			});
		if (options.signal?.aborted) onAbort();
		else options.signal?.addEventListener("abort", onAbort, { once: true });
		try {
			return await releaseSecond.promise;
		} finally {
			options.signal?.removeEventListener("abort", onAbort);
		}
	});

	const manager = new AsyncJobManager({});
	managers.push(manager);
	const session = fileToolSession("/tmp", {
		asyncJobManager: manager,
		getAgentId: () => "Main",
		getSessionFile: () => null,
	});

	try {
		// First helper reserves agent name "Review" and keeps its job row listed; its follow-up gets job id "Review-2".
		const first = await runEvalAgent({ prompt: "first", label: "Review" }, { session });
		expect(first.id).toBe("Review");
		await firstStarted.promise;
		const followUpJobId = manager.register("task", "Review", () => releaseFollowUp.promise, {
			id: "Review",
			ownerId: "Main",
			agentId: "Review",
		});
		expect(followUpJobId).toBe("Review-2");
		const followUpJob = manager.getJob(followUpJobId)!;

		// A second helper labelled "Review" reserves agent name "Review-2", so its job id becomes "Review-2-2".
		const handle = await runEvalAgent({ prompt: "second", label: "Review" }, { session });
		expect(handle.id).toBe("Review-2");
		expect(handle.jobId).toBe("Review-2-2");
		expect(handle.generation).toBe(manager.getJob("Review-2-2")!.generation);
		expect(handle.generation).not.toBe(followUpJob.generation);

		expect(
			runEvalCancel(
				{ item: { kind: "agent", id: handle.jobId ?? handle.id, generation: handle.generation } },
				{ session },
			),
		).toEqual({ cancelled: true });
		expect(manager.getJob("Review-2")?.status).toBe("running");
		expect(manager.getJob("Review-2-2")?.status).toBe("cancelled");
	} finally {
		releaseFollowUp.resolve("turn-2");
		releaseSecond.resolve({
			index: 0,
			id: "Review-2",
			agent: "task",
			agentSource: "bundled",
			task: "second",
			exitCode: 1,
			output: "",
			stderr: "",
			truncated: false,
			durationMs: 1,
			tokens: 0,
			requests: 0,
			aborted: true,
			abortReason: "Cancelled by eval handle",
		});
	}
});
