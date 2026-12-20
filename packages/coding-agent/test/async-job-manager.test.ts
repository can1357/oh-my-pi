import { afterEach, describe, expect, test, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import {
	AsyncJobError,
	AsyncJobManager,
	type AsyncJobManagerOptions,
} from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { buildAsyncResultBatchMessage } from "@oh-my-pi/pi-coding-agent/session/async-job-delivery";
import { YieldQueue, yieldQueueStaleMessage } from "@oh-my-pi/pi-coding-agent/session/yield-queue";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";
import { logger } from "@oh-my-pi/pi-utils";
import { refusalDisplayRows } from "../../agent/test/helpers";

async function waitForCondition(predicate: () => boolean): Promise<void> {
	const deadline = Date.now() + 2_000;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error("Timed out waiting for condition");
		await scheduler.yield();
	}
}

const waitForJobEviction = (manager: AsyncJobManager, jobId: string) => waitForCondition(() => !manager.getJob(jobId));

/** Resolve positive-duration sleeps immediately so grace-period waits don't cost real wall-clock time. */
function mockPositiveSleepsImmediate() {
	const realSleep = Bun.sleep.bind(Bun);
	return vi.spyOn(Bun, "sleep").mockImplementation((duration?: number | Date) => {
		if (typeof duration === "number" && duration > 0) return Promise.resolve();
		return realSleep(duration ?? 0);
	});
}

/** Resolves once `signal` aborts. */
function holdUntilAbort(signal: AbortSignal): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	if (signal.aborted) resolve();
	else signal.addEventListener("abort", () => resolve(), { once: true });
	return promise;
}

/** Manager whose default sink records `{ jobId, text }` completions. */
function recordingManager(options: AsyncJobManagerOptions = {}) {
	const completions: Array<{ jobId: string; text: string }> = [];
	const manager = new AsyncJobManager({
		...options,
		onJobComplete: async (jobId, text) => {
			completions.push({ jobId, text });
		},
	});
	return { manager, completions };
}

async function settle(manager: AsyncJobManager): Promise<void> {
	await manager.waitForAll();
	await manager.drainDeliveries({ timeoutMs: 2_000 });
}

/** Installs a retained-artifacts cleanup on the job and returns the ids it ran for. */
function trackCleanup(manager: AsyncJobManager, jobId: string): string[] {
	const calls: string[] = [];
	manager.getJob(jobId)!.retainedArtifactsCleanup = async () => {
		calls.push(jobId);
	};
	return calls;
}

async function withFakeTimers(run: () => Promise<void>): Promise<void> {
	vi.useFakeTimers();
	try {
		await run();
	} finally {
		vi.useRealTimers();
	}
}

/** Manager with a "Main" sink parked until the returned gate resolves. */
function parkedMainManager(options: AsyncJobManagerOptions) {
	const gate = Promise.withResolvers<void>();
	const manager = new AsyncJobManager(options);
	manager.registerDeliverySink("Main", () => gate.promise);
	return { manager, gate };
}

async function waitForLogPayload(spy: { mock: { calls: unknown[][] } }, message: string) {
	await waitForCondition(() => spy.mock.calls.some(([m]) => m === message));
	return spy.mock.calls.find(([m]) => m === message)?.[1] as Record<string, unknown> | undefined;
}

const STALE_ASYNC_RESULT = yieldQueueStaleMessage("async-result");
const DELIVERY_FAILED = "Async job completion delivery failed";
const STRUCTURED = { source: "caller", mode: "permissive", status: "valid", data: { count: 7 } } as const;

describe("AsyncJobManager", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	// Failure mode: formatting the run callback's failure leaves the job running and never delivers it to its owner.
	test.each(refusalDisplayRows())(
		"fails the job and tells its owner after a %s run failure",
		async (_label, failure) => {
			const manager = new AsyncJobManager({});
			const completions: Array<{ jobId: string; text: string }> = [];
			manager.registerDeliverySink("owner", async (jobId, text) => {
				completions.push({ jobId, text });
			});
			const id = manager.register(
				"task",
				"outside run",
				async () => {
					throw failure;
				},
				{ ownerId: "owner" },
			);
			try {
				await manager.waitForAll().catch(() => {});
				expect(manager.getJob(id)?.status).toBe("failed");
				await manager.drainDeliveries();
				expect(completions).toEqual([{ jobId: id, text: expect.any(String) }]);
				expect(await manager.waitForOwnerJobs("owner")).toBe(true);
			} finally {
				await manager.dispose({ timeoutMs: 200 }).catch(() => false);
			}
		},
	);

	test.each(refusalDisplayRows())(
		"notifies later job-settle listeners after a %s listener failure",
		async (_label, failure) => {
			const { manager } = recordingManager();
			let later = 0;
			manager.onJobSettled(() => {
				throw failure;
			});
			manager.onJobSettled(() => {
				later++;
			});
			manager.register("task", "settling job", async () => "done");
			try {
				const outcome = await manager.waitForAll().then(
					() => ({ rejected: false }),
					() => ({ rejected: true }),
				);
				expect(later).toBe(1);
				expect(outcome).toEqual({ rejected: false });
				await manager.drainDeliveries();
			} finally {
				await manager.dispose({ timeoutMs: 200 }).catch(() => false);
			}
		},
	);

	// Failure mode: a sink failure cannot be formatted, so the owner never hears that its attempt left in-flight state.
	test.each(refusalDisplayRows())("settles owner delivery after a %s sink failure", async (_label, failure) => {
		const manager = new AsyncJobManager({});
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let settled = 0;
		manager.onDeliverySettled(() => {
			settled++;
			stopDeliveryRetries();
		});
		manager.registerDeliverySink("owner", async () => {
			entered.resolve();
			await release.promise;
		});
		const id = manager.register("task", "delivery job", async () => "done", { ownerId: "owner" });
		function stopDeliveryRetries() {
			manager.watchJobs([id]);
		}
		try {
			await manager.waitForAll();
			await entered.promise;
			const drained = manager.drainDeliveries().catch(() => false);
			release.reject(failure);
			await drained;
			expect(settled).toBe(1);
			expect(manager.getDeliveryState({ ownerId: "owner" }).pendingJobIds).toEqual([]);
		} finally {
			release.resolve();
			await manager.dispose({ timeoutMs: 200 }).catch(() => false);
		}
	});

	test.each(refusalDisplayRows())(
		"notifies later delivery-settle listeners after a %s listener failure",
		async (_label, failure) => {
			const manager = new AsyncJobManager({});
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let later = 0;
			manager.onDeliverySettled(() => {
				throw failure;
			});
			manager.onDeliverySettled(() => {
				later++;
			});
			manager.registerDeliverySink("owner", async () => {
				entered.resolve();
				await release.promise;
			});
			manager.register("task", "delivered job", async () => "done", { ownerId: "owner" });
			try {
				await manager.waitForAll();
				await entered.promise;
				const drained = manager.drainDeliveries().catch(() => false);
				release.resolve();
				await drained;
				expect(later).toBe(1);
				expect(manager.getDeliveryState({ ownerId: "owner" }).pendingJobIds).toEqual([]);
			} finally {
				release.resolve();
				await manager.dispose({ timeoutMs: 200 }).catch(() => false);
			}
		},
	);

	test.each(refusalDisplayRows())(
		"notifies later job-change listeners after a %s listener failure",
		async (_label, failure) => {
			const { manager } = recordingManager();
			let notified = 0;
			let later = 0;
			manager.onJobsChanged(() => {
				if (notified++ === 0) throw failure;
			});
			manager.onJobsChanged(() => {
				later++;
			});
			let thrown: unknown;
			try {
				manager.register("task", "changing job", async () => "done");
			} catch (error) {
				thrown = error;
			}
			try {
				const outcome = await manager.waitForAll().then(
					() => ({ rejected: false }),
					() => ({ rejected: true }),
				);
				expect(later, "Every job change must reach the later listener").toBe(notified);
				expect({ thrown, outcome }).toEqual({ thrown: undefined, outcome: { rejected: false } });
				await manager.drainDeliveries();
			} finally {
				await manager.dispose({ timeoutMs: 200 }).catch(() => false);
			}
		},
	);

	test("forwards progress, swallows progress callback errors, and delivers completion", async () => {
		const progressEvents: Array<{ text: string; details?: Record<string, unknown> }> = [];
		const { manager, completions } = recordingManager();
		const body = async ({
			reportProgress,
		}: {
			reportProgress: (t: string, d?: Record<string, unknown>) => Promise<void>;
		}) => {
			await reportProgress("running step", { async: { state: "running" } });
			return "final output";
		};
		const jobId = manager.register("bash", "echo hi", body, {
			onProgress: async (text, details) => {
				progressEvents.push({ text, details });
			},
		});
		const throwingId = manager.register("task", "agent task", body, {
			onProgress: async () => {
				throw new Error("progress renderer exploded");
			},
		});
		await settle(manager);

		expect(progressEvents).toEqual([{ text: "running step", details: { async: { state: "running" } } }]);
		expect(completions).toEqual([
			{ jobId, text: "final output" },
			{ jobId: throwingId, text: "final output" },
		]);
		expect(manager.getJob(throwingId)?.status).toBe("completed");
	});

	test("delivers error text when run fails", async () => {
		const { manager, completions } = recordingManager();
		const jobId = manager.register("bash", "bad command", async () => {
			throw new Error("command failed");
		});
		await settle(manager);

		expect(completions).toEqual([{ jobId, text: "command failed" }]);
		expect(manager.getJob(jobId)).toMatchObject({ status: "failed", errorText: "command failed" });
	});

	test("retains structured output from a result, and from an AsyncJobError while failing", async () => {
		const { manager, completions } = recordingManager();
		const okId = manager.register("task", "agent task", async () => ({ text: "task done", structured: STRUCTURED }));
		const failedId = manager.register("task", "agent task", async () => {
			throw new AsyncJobError("schema_violation: missing required fields: count", {
				source: "caller",
				mode: "strict",
				status: "invalid",
				error: "missing required fields: count",
				data: { summary: "ok" },
			});
		});
		await settle(manager);

		expect(completions[0]).toEqual({ jobId: okId, text: "task done" });
		expect(manager.getJob(okId)?.structured?.data).toEqual({ count: 7 });
		expect(manager.getJob(failedId)).toMatchObject({
			status: "failed",
			errorText: "schema_violation: missing required fields: count",
			structured: { status: "invalid" },
		});
	});

	test("a delivery retried after eviction keeps the snapshotted structured output, images, and native metadata", async () => {
		const image: ImageContent = { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" };
		let sinkCalls = 0;
		const delivered: unknown[] = [];
		const manager = new AsyncJobManager({
			retentionMs: 25,
			onJobComplete: async (jobId, text, job) => {
				sinkCalls += 1;
				if (sinkCalls === 1) throw new Error("simulated delivery failure");
				expect(manager.getJob(jobId)).toBeUndefined();
				const message = buildAsyncResultBatchMessage([
					{ jobId, result: text, job, durationMs: job ? Date.now() - job.startTime : undefined, epoch: 0 },
				]);
				delivered.push({
					jobId,
					job: { id: job?.id, status: job?.status, agentId: job?.agentId, structured: job?.structured },
					images: job?.latestDetails?.images,
					details: message?.details?.jobs[0],
				});
			},
		});

		// A collision-suffixed job id still writes artifacts under the unsuffixed agentId.
		const jobId = manager.register(
			"task",
			"agent task",
			async ({ reportProgress }) => {
				await reportProgress("rendered", { images: [image] });
				return { text: "task done", structured: STRUCTURED };
			},
			{ id: "Foo-t1-2", agentId: "Foo-t1" },
		);
		await manager.waitForAll();
		await waitForJobEviction(manager, jobId);
		await manager.drainDeliveries({ timeoutMs: 2_000 });

		expect(sinkCalls).toBe(2);
		expect(delivered).toEqual([
			{
				jobId: "Foo-t1-2",
				job: { id: "Foo-t1-2", status: "completed", agentId: "Foo-t1", structured: STRUCTURED },
				images: [image],
				details: {
					jobId: "Foo-t1-2",
					type: "task",
					status: "completed",
					agentId: "Foo-t1",
					label: "agent task",
					schema: STRUCTURED,
					durationMs: expect.any(Number),
				},
			},
		]);
	});

	test("defers retained artifacts cleanup until this job's delivery settles (PR #10625)", async () => {
		const deliveryGate = Promise.withResolvers<void>();
		const manager = new AsyncJobManager({
			retentionMs: 0,
			retainedArtifactsCleanupGraceMs: 0,
			onJobComplete: () => deliveryGate.promise,
		});
		const jobId = manager.register("task", "agent task", async () => "task done");
		const cleanupCalls = trackCleanup(manager, jobId);

		await manager.waitForAll();
		await waitForJobEviction(manager, jobId);
		await scheduler.yield();
		await scheduler.yield();
		expect(cleanupCalls).toEqual([]);

		deliveryGate.resolve();
		await manager.drainDeliveries({ timeoutMs: 2_000 });
		await waitForCondition(() => cleanupCalls.length > 0);
		expect(cleanupCalls).toEqual([jobId]);
	});

	test.each([
		{ name: "waits out the configured grace after delivery settles", dispose: false },
		{ name: "bypasses the grace during dispose", dispose: true },
	])("retained artifacts cleanup $name (PR #10625)", async ({ dispose }) => {
		const sleepSpy = mockPositiveSleepsImmediate();
		const manager = new AsyncJobManager({
			retentionMs: dispose ? undefined : 0,
			retainedArtifactsCleanupGraceMs: 45_000,
			onJobComplete: async () => {},
		});
		const jobId = manager.register("task", "agent task", async () => "task done");
		const cleanupCalls = trackCleanup(manager, jobId);

		await manager.waitForAll();
		if (dispose) {
			await manager.dispose();
		} else {
			await waitForJobEviction(manager, jobId);
			await manager.drainDeliveries({ timeoutMs: 2_000 });
		}
		await waitForCondition(() => cleanupCalls.length > 0);

		expect(cleanupCalls).toEqual([jobId]);
		expect(sleepSpy.mock.calls.some(([duration]) => duration === 45_000)).toBe(!dispose);
	});

	test("bounds the wait for a hung delivery sink so retained artifacts cleanup still runs (PR #10625)", async () => {
		const manager = new AsyncJobManager({
			retentionMs: 0,
			retainedArtifactsCleanupGraceMs: 0,
			retainedArtifactsCleanupMaxWaitMs: 20,
		});
		manager.registerDeliverySink("Main", () => Promise.withResolvers<void>().promise);
		const jobId = manager.register("task", "agent task", async () => "task done", { ownerId: "Main" });
		const cleanupCalls = trackCleanup(manager, jobId);

		await manager.waitForAll();
		await waitForJobEviction(manager, jobId);
		await waitForCondition(() => cleanupCalls.length > 0);
		expect(cleanupCalls).toEqual([jobId]);
	});

	test("cancels a running job by id once, without delivering it", async () => {
		const { manager, completions } = recordingManager();
		const jobId = manager.register("bash", "sleep", async ({ signal }) => {
			await holdUntilAbort(signal);
			throw new Error("aborted");
		});

		expect(manager.cancel(jobId)).toBe(true);
		expect(manager.cancel(jobId)).toBe(false);
		await settle(manager);

		expect(manager.getJob(jobId)?.status).toBe("cancelled");
		expect(completions).toHaveLength(0);
	});

	test("a quick unattended child is silent, but its result reaches one explicit wait", async () => {
		const { manager, completions } = recordingManager();
		const id = manager.register("bash", "quick helper", async () => "exit 0", {
			origin: "shellChild",
			quietEligible: true,
			holdsRun: false,
		});
		await settle(manager);
		expect(completions).toEqual([]);
		const tool = new WaitTool({
			asyncJobManager: manager,
			cwd: process.cwd(),
			settings: Settings.isolated({ "launch.enabled": false }),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			hasUI: false,
		});
		const first = await tool.execute("first", {});
		expect(first.details?.jobs?.map(job => job.id)).toContain(id);
		expect(manager.getJob(id)?.resultText).toBe("exit 0");
		expect((await tool.execute("second", {})).details?.jobs).toEqual([]);
		await manager.dispose();
	});

	test("a quick shell-child failure and a watched quick success are not quiet", async () => {
		const { manager, completions } = recordingManager();
		const options = { origin: "shellChild", quietEligible: true } as const;
		const failed = manager.register(
			"bash",
			"fail",
			async () => {
				throw new Error("exit 7");
			},
			options,
		);
		const done = Promise.withResolvers<string>();
		const watched = manager.register("bash", "watched", () => done.promise, options);
		manager.watchJobs([watched]);
		done.resolve("requested");
		await settle(manager);
		manager.unwatchJobs([watched]);
		await manager.drainDeliveries();
		expect(completions).toEqual([
			{ jobId: failed, text: "exit 7" },
			{ jobId: watched, text: "requested" },
		]);
		await manager.dispose();
	});

	test("a late receipt from an evicted generation cannot consume a new job under the same id", async () => {
		const delivery = Promise.withResolvers<void>();
		const manager = new AsyncJobManager({ onJobComplete: () => delivery.promise });
		const old = manager.register("bash", "old", async () => "old", { id: "shared" });
		await manager.waitForAll();
		manager.evictCompletedJobs();
		const fresh = manager.register("bash", "new", async () => "new", {
			id: "shared",
			origin: "shellChild",
			quietEligible: true,
		});
		expect(fresh).toBe(old);
		await manager.waitForAll();
		delivery.resolve();
		await manager.drainDeliveries();
		expect(manager.isJobResultConsumed(fresh)).toBe(false);
		expect(manager.consumeJobResults([fresh])).toBe(1);
		await manager.dispose();
	});

	test("bounds owner-job reap while preserving late settlement", async () => {
		const manager = new AsyncJobManager({ onJobComplete: async () => {} });
		const release = Promise.withResolvers<void>();
		const jobId = manager.register(
			"task",
			"ignores abort",
			async () => {
				await release.promise;
				return "late result";
			},
			{ ownerId: "owner" },
		);

		const reap = await manager.cancelAndReapOwnerJobs("owner", Date.now());
		expect(reap).toMatchObject({ settled: false, pendingJobIds: [jobId] });
		expect(manager.getJob(jobId)?.status).toBe("cancelled");

		release.resolve();
		await reap.completion;
		expect(manager.getJob(jobId)?.resultText).toBe("late result");
	});

	test.each(["single", "bulk"] as const)("keeps %s cancelled work reapable past retention", async kind => {
		vi.useFakeTimers();
		const manager = new AsyncJobManager({ retentionMs: 25 });
		const release = Promise.withResolvers<void>();
		const jobId = manager.register(
			"bash",
			"pending cleanup",
			async () => {
				await release.promise;
				return "cleanup finished";
			},
			{ ownerId: "owner" },
		);
		try {
			if (kind === "single") manager.cancel(jobId);
			else manager.cancelAll({ ownerId: "owner" });
			vi.advanceTimersByTime(50);
			const reap = await manager.cancelAndReapOwnerJobs("owner", Date.now());
			expect(reap).toMatchObject({ settled: false, pendingJobIds: [jobId] });
			release.resolve();
			await reap.completion;
			expect(manager.getJob(jobId)?.resultText).toBe("cleanup finished");
			expect(await manager.waitForOwnerJobs("owner")).toBe(true);
			vi.advanceTimersByTime(25);
			expect(manager.getJob(jobId)).toBeUndefined();
		} finally {
			release.resolve();
			await manager.waitForAll();
			await manager.dispose();
			vi.useRealTimers();
		}
	});

	test("enforces maxRunningJobs, counting queued jobs only once they markRunning", async () => {
		const manager = new AsyncJobManager({ maxRunningJobs: 1, onJobComplete: async () => {} });
		const gate = Promise.withResolvers<void>();
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const queuedJobId = manager.register(
			"task",
			"queued",
			async ({ markRunning }) => {
				await gate.promise;
				markRunning();
				started.resolve();
				await release.promise;
				return "queued done";
			},
			{ queued: true },
		);

		// Queued job holds no slot: another job registers fine at cap 1, and fills it.
		const runningJobId = manager.register("bash", "running", async ({ signal }) => {
			await holdUntilAbort(signal);
			return "done";
		});
		expect(() => manager.register("bash", "second", async () => "second")).toThrow(/Background job limit reached/);

		// Free the slot, then let the queued job start: it now occupies the slot.
		manager.cancel(runningJobId);
		gate.resolve();
		await started.promise;
		expect(() => manager.register("bash", "third", async () => "third")).toThrow(/Background job limit reached/);

		release.resolve();
		await manager.waitForAll();
		expect(manager.getJob(queuedJobId)?.status).toBe("completed");
	});

	test("names who holds the running slots when the job limit refuses a job", async () => {
		const manager = new AsyncJobManager({ maxRunningJobs: 12, onJobComplete: async () => {} });
		const hold = async ({ signal }: { signal: AbortSignal }) => {
			await holdUntilAbort(signal);
			return "done";
		};
		manager.register("bash", "main-a", hold, { ownerId: "Main" });
		manager.register("task", "main-b", hold, { ownerId: "Main" });
		for (let i = 0; i < 9; i++) manager.register("bash", `job${i}`, hold, { ownerId: `Agent${i}` });
		manager.register("bash", "ownerless", hold);

		expect(() => manager.register("bash", "over", async () => "over", { ownerId: "Main" })).toThrow(
			`Background job limit reached (12). Running: "Main" 2, ${Array.from({ length: 7 }, (_, i) => `"Agent${i}" 1`).join(", ")}, 2 more; 1 without an owner. Wait for running jobs to finish or cancel one.`,
		);
		await manager.dispose({ timeoutMs: 100 });
	});

	test("counts only the ownerless jobs when no running job has an owner", async () => {
		const manager = new AsyncJobManager({ maxRunningJobs: 2, onJobComplete: async () => {} });
		const hold = async ({ signal }: { signal: AbortSignal }) => {
			await holdUntilAbort(signal);
			return "done";
		};
		manager.register("bash", "a", hold);
		manager.register("bash", "b", hold);
		expect(() => manager.register("bash", "c", async () => "c")).toThrow("Running: 2 without an owner. Wait");
		await manager.dispose({ timeoutMs: 100 });
	});

	test("evicts completed jobs after retention period", async () => {
		const manager = new AsyncJobManager({ retentionMs: 25, onJobComplete: async () => {} });
		const jobId = manager.register("task", "short", async () => "done");
		await settle(manager);

		expect(manager.getJob(jobId)?.status).toBe("completed");
		await waitForJobEviction(manager, jobId);
	});

	test("never recycles auto ids after settled jobs are evicted", async () => {
		const manager = new AsyncJobManager({ retentionMs: 0, onJobComplete: async () => {} });
		const first = manager.register("bash", "cargo test", async () => "one");
		const second = manager.register("bash", "cargo test", async () => "two");
		await manager.waitForAll();
		expect(manager.getJob(first)).toBeUndefined();
		expect(manager.getJob(second)).toBeUndefined();

		const third = manager.register("bash", "cargo test", async () => "three");
		expect([first, second, third]).toEqual(["cargo-test", "cargo-test-2", "cargo-test-3"]);
		await manager.dispose();
	});

	test("keeps a foreground-backed job out of listings and delivery unless promoted", async () => {
		const { manager, completions } = recordingManager();

		// Released before its body settles (the foreground waiter wins the race).
		const pending = Promise.withResolvers<string>();
		const racing = manager.register("bash", "cargo build", () => pending.promise, { foreground: true });
		expect(manager.getAllJobs()).toEqual([]);
		expect(manager.getRunningJobs()).toEqual([]);
		manager.releaseForegroundJob(racing);
		pending.resolve("done");
		await manager.waitForAll();
		expect(manager.getJob(racing)).toBeUndefined();

		// Settled before promotion: reuses the unexposed foreground slug, stays hidden until promoted, then delivers once.
		const promoted = manager.register("bash", "cargo build", async () => "slow", { foreground: true });
		expect(promoted).toBe(racing);
		await manager.waitForAll();
		expect(manager.getRecentJobs()).toEqual([]);
		expect(manager.backgroundJob(promoted)).toBeTrue();
		expect(manager.getAllJobs().map(job => job.id)).toEqual([promoted]);
		await manager.drainDeliveries({ timeoutMs: 2_000 });
		expect(completions.map(c => c.jobId)).toEqual([promoted]);
		await manager.dispose();
	});

	test("evicts a consumed settled row on the short grace instead of full retention", async () => {
		const manager = new AsyncJobManager({ consumedResultEvictionMs: 25, onJobComplete: async () => {} });
		const jobId = manager.register("task", "delivered", async () => "done");
		await settle(manager);

		expect(manager.isJobResultConsumed(jobId)).toBe(true);
		await waitForJobEviction(manager, jobId);
	});

	test("keeps an unconsumed dead-lettered row inspectable until a snapshot consumes it", () =>
		withFakeTimers(async () => {
			// No sink at all: the delivery dead-letters, so the result is never consumed.
			const manager = new AsyncJobManager({ retentionMs: 60_000, consumedResultEvictionMs: 25 });
			const jobId = manager.register("bash", "orphan", async () => "orphan result");
			await settle(manager);

			vi.advanceTimersByTime(1_000);
			expect(manager.getJob(jobId)?.resultText).toBe("orphan result");

			expect(manager.consumeJobResults([jobId])).toBe(1);
			vi.advanceTimersByTime(25);
			expect(manager.getJob(jobId)).toBeUndefined();
		}));

	test.each([
		{ name: "the consumed grace", retentionMs: undefined, advance: 1_000 },
		{ name: "full retention (#15625)", retentionMs: 60_000, advance: 120_000 },
	])(
		"keeps a consumed result row and suppression while its delivery stays parked past $name",
		({ retentionMs, advance }) =>
			withFakeTimers(async () => {
				// Evicting would clear the suppression marker before the yield queue's
				// isStale check drains the parked entry, re-injecting a consumed result.
				const { manager, gate } = parkedMainManager({ retentionMs, consumedResultEvictionMs: 25 });
				const jobId = manager.register("task", "parked", async () => "done", { ownerId: "Main" });
				await manager.waitForAll();
				await waitForCondition(() => manager.getDeliveryState({ ownerId: "Main" }).delivering);

				expect(manager.consumeJobResults([jobId])).toBe(1);
				vi.advanceTimersByTime(advance);
				if (retentionMs === undefined) expect(manager.getJob(jobId)?.status).toBe("completed");
				expect(manager.isDeliverySuppressed(jobId)).toBe(true);

				gate.resolve();
				await scheduler.yield();
				expect(await manager.drainDeliveries({ timeoutMs: 2_000 })).toBe(true);
				// Once the parked delivery settles, the consumed row starts the short grace.
				vi.advanceTimersByTime(25);
				expect(manager.getJob(jobId)).toBeUndefined();
				await manager.dispose();
			}),
	);

	test("still evicts an unconsumed row on retention while its delivery hangs", () =>
		withFakeTimers(async () => {
			const manager = new AsyncJobManager({ retentionMs: 60_000, consumedResultEvictionMs: 25 });
			manager.registerDeliverySink("Main", () => Promise.withResolvers<void>().promise);
			const jobId = manager.register("task", "hung", async () => "done", { ownerId: "Main" });
			await manager.waitForAll();
			await waitForCondition(() => manager.getDeliveryState({ ownerId: "Main" }).delivering);

			vi.advanceTimersByTime(60_000);
			expect(manager.getJob(jobId)).toBeUndefined();
		}));

	test("cancelAll does not clear retention timers for already completed jobs", async () => {
		let completedJobId = "";
		const completedDelivered = Promise.withResolvers<void>();
		const manager = new AsyncJobManager({
			retentionMs: 30,
			onJobComplete: async jobId => {
				if (jobId === completedJobId) completedDelivered.resolve();
			},
		});
		completedJobId = manager.register("task", "completed", async () => "done");
		const runningJobId = manager.register("bash", "running", async ({ signal }) => {
			await holdUntilAbort(signal);
			throw new Error("aborted");
		});

		await completedDelivered.promise;
		manager.cancelAll();
		await settle(manager);

		expect(manager.getJob(completedJobId)?.status).toBe("completed");
		expect(manager.getJob(runningJobId)?.status).toBe("cancelled");
		await Promise.all([waitForJobEviction(manager, completedJobId), waitForJobEviction(manager, runningJobId)]);
	});

	test("acknowledgeDeliveries suppresses pending retries for completed jobs", async () => {
		let failedJobId = "";
		let attempts = 0;
		const sentinelDelivered = Promise.withResolvers<void>();
		const firstAttempt = Promise.withResolvers<void>();
		const manager = new AsyncJobManager({
			onJobComplete: async jobId => {
				if (jobId !== failedJobId) return sentinelDelivered.resolve();
				attempts += 1;
				firstAttempt.resolve();
				throw new Error("delivery failed");
			},
		});

		failedJobId = manager.register("task", "awaited-job", async () => "done");
		await manager.waitForAll();
		await firstAttempt.promise;
		await waitForCondition(() => manager.hasPendingDeliveries());

		expect(manager.acknowledgeDeliveries([failedJobId])).toBeGreaterThanOrEqual(1);
		expect(await manager.drainDeliveries({ timeoutMs: 200 })).toBe(true);
		expect(manager.hasPendingDeliveries()).toBe(false);

		const attemptsAfterAck = attempts;
		manager.register("task", "sentinel-job", async () => "sentinel");
		await manager.waitForAll();
		await sentinelDelivered.promise;
		expect(attempts).toBe(attemptsAfterAck);
	});

	test("dispose clears jobs and pending deliveries, honoring its timeout", async () => {
		const manager = new AsyncJobManager({
			onJobComplete: async () => {
				throw new Error("delivery failed");
			},
		});
		manager.register("bash", "will-complete", async () => "output");
		await manager.waitForAll();
		expect(manager.hasPendingDeliveries()).toBe(true);
		// Also a cancelled job that never settles.
		manager.register("bash", "ignores-abort", () => Promise.withResolvers<string>().promise);

		expect(await manager.dispose({ timeoutMs: 25 })).toBe(false);
		expect(manager.getAllJobs()).toHaveLength(0);
		expect(manager.hasPendingDeliveries()).toBe(false);
	});

	test("filters evicted jobs by an explicitly undefined owner", () => {
		const manager = new AsyncJobManager({});
		manager.publishCompleted("task", "unowned", { text: "done" }, { id: "unowned" });
		manager.publishCompleted("task", "owned", { text: "done" }, { id: "owned", ownerId: "Main" });
		manager.evictCompletedJobs();

		expect(manager.getEvictedJob("unowned", { ownerId: undefined })?.id).toBe("unowned");
		expect(manager.getEvictedJob("owned", { ownerId: undefined })).toBeUndefined();
		expect(manager.getEvictedJobs({ ownerId: undefined }).map(record => record.id)).toEqual(["unowned"]);
		expect(manager.getEvictedJob("owned", { ownerId: "Main" })?.id).toBe("owned");
		expect(
			manager
				.getEvictedJobs()
				.map(record => record.id)
				.sort(),
		).toEqual(["owned", "unowned"]);
	});

	test("starts queued deliveries while an earlier sink receipt is pending", async () => {
		const releaseDeliveries = Promise.withResolvers<void>();
		const started: string[] = [];
		const manager = new AsyncJobManager({});
		manager.registerDeliverySink("Main", async jobId => {
			started.push(jobId);
			await releaseDeliveries.promise;
		});

		const firstId = manager.register("task", "first", async () => "first result", { ownerId: "Main" });
		const secondId = manager.register("task", "second", async () => "second result", { ownerId: "Main" });
		await manager.waitForAll();
		await waitForCondition(() => started.length === 2);
		expect(started).toEqual([firstId, secondId]);

		releaseDeliveries.resolve();
		expect(await manager.drainDeliveries({ timeoutMs: 200 })).toBe(true);
	});

	test("tells delivery-settle listeners only once the attempt has left the pending deliveries", async () => {
		const sinkReleased = Promise.withResolvers<void>();
		const manager = new AsyncJobManager({});
		manager.registerDeliverySink("Main", () => sinkReleased.promise);
		/** What the owner still had pending each time it was told a delivery settled. */
		const pendingAtNotice: string[][] = [];
		manager.onDeliverySettled(() => {
			pendingAtNotice.push(manager.getDeliveryState({ ownerId: "Main" }).pendingJobIds);
		});

		const jobId = manager.register("bash", "build", async () => "built", { ownerId: "Main" });
		await manager.waitForAll();
		expect(manager.getDeliveryState({ ownerId: "Main" }).pendingJobIds).toEqual([jobId]);
		expect(pendingAtNotice).toEqual([]);

		sinkReleased.resolve();
		expect(await manager.drainDeliveries({ timeoutMs: 200, filter: { ownerId: "Main" } })).toBe(true);
		expect(pendingAtNotice).toEqual([[]]);
		await manager.dispose();
	});

	test("counts an in-flight /tan delivery as pending but not as holding its owner's run", async () => {
		const sinkReleased = Promise.withResolvers<void>();
		const manager = new AsyncJobManager({});
		manager.registerDeliverySink("Main", () => sinkReleased.promise);
		const options = { ownerId: "Main", agentId: "Tan-1", request: "sketch the design" };
		const tanId = manager.register("task", "/tan sketch the design", async () => "Design: A", options);
		const buildId = manager.register("bash", "build", async () => "built", { ownerId: "Main" });
		await manager.waitForAll();

		expect(manager.getDeliveryState({ ownerId: "Main" }).pendingJobIds).toEqual([tanId, buildId]);
		expect(manager.getDeliveryState({ ownerId: "Main" }, true).pendingJobIds).toEqual([buildId]);

		sinkReleased.resolve();
		expect(await manager.drainDeliveries({ timeoutMs: 200 })).toBe(true);
		await manager.dispose();
	});

	test("scoped delivery drain returns once matching owner deliveries finish", async () => {
		const mainStarted = Promise.withResolvers<void>();
		const mainReleased = Promise.withResolvers<void>();
		const mainFinished = Promise.withResolvers<void>();
		const subagentCompletions: Array<{ jobId: string; text: string }> = [];
		const manager = new AsyncJobManager({ retentionMs: 0 });
		manager.registerDeliverySink("0-Main", async () => {
			mainStarted.resolve();
			await mainReleased.promise;
			mainFinished.resolve();
		});
		manager.registerDeliverySink("3-AuthLoader", (jobId, text) => {
			subagentCompletions.push({ jobId, text });
		});

		const mainJobId = manager.register("task", "main job", async () => "main result", { ownerId: "0-Main" });
		const targetJobId = manager.register("task", "subagent job", async () => "subagent result", {
			ownerId: "3-AuthLoader",
		});
		await manager.waitForAll();
		await mainStarted.promise;

		expect(manager.hasPendingDeliveries({ ownerId: "0-Main" })).toBe(true);
		expect(await manager.drainDeliveries({ timeoutMs: 50, filter: { ownerId: "3-AuthLoader" } })).toBe(true);
		expect(subagentCompletions).toEqual([{ jobId: targetJobId, text: "subagent result" }]);
		expect(manager.hasPendingDeliveries({ ownerId: "3-AuthLoader" })).toBe(false);

		expect(manager.acknowledgeDeliveries([mainJobId])).toBe(0);
		expect(manager.hasPendingDeliveries({ ownerId: "0-Main" })).toBe(false);
		mainReleased.resolve();
		await mainFinished.promise;
		await manager.dispose();
	});

	test("scoped delivery drain times out while a matching delivery callback is in flight", async () => {
		const mainStarted = Promise.withResolvers<void>();
		const mainReleased = Promise.withResolvers<void>();
		const targetStarted = Promise.withResolvers<void>();
		const targetReleased = Promise.withResolvers<void>();
		const completions: string[] = [];
		const manager = new AsyncJobManager({});
		manager.registerDeliverySink("0-Main", async () => {
			mainStarted.resolve();
			await mainReleased.promise;
		});
		manager.registerDeliverySink("3-AuthLoader", async jobId => {
			targetStarted.resolve();
			await targetReleased.promise;
			completions.push(jobId);
		});

		manager.register("task", "main job", async () => "main result", { ownerId: "0-Main" });
		const targetJobId = manager.register("task", "subagent job", async () => "subagent result", {
			ownerId: "3-AuthLoader",
		});
		await manager.waitForAll();
		await mainStarted.promise;

		const filter = { ownerId: "3-AuthLoader" };
		expect(await manager.drainDeliveries({ timeoutMs: 10, filter })).toBe(false);
		await targetStarted.promise;
		expect(manager.hasPendingDeliveries(filter)).toBe(true);
		expect(completions).toEqual([]);

		targetReleased.resolve();
		expect(await manager.drainDeliveries({ timeoutMs: 200, filter })).toBe(true);
		expect(completions).toEqual([targetJobId]);

		mainReleased.resolve();
		expect(await manager.drainDeliveries({ timeoutMs: 200 })).toBe(true);
	});

	test("cancelAll and job queries filter by ownerId", async () => {
		const manager = new AsyncJobManager({ onJobComplete: async () => {} });
		const body = async ({ signal }: { signal: AbortSignal }) => {
			await holdUntilAbort(signal);
			return "cancelled";
		};
		const parentJobId = manager.register("bash", "parent-job", body, { ownerId: "0-Main" });
		const subagentJobId = manager.register("bash", "subagent-job", body, { ownerId: "3-AuthLoader" });

		manager.cancelAll({ ownerId: "3-AuthLoader" });
		expect(manager.getJob(parentJobId)?.status).toBe("running");
		expect(manager.getJob(subagentJobId)?.status).toBe("cancelled");
		expect(manager.getRunningJobs({ ownerId: "0-Main" }).map(j => j.id)).toEqual([parentJobId]);
		expect(manager.getRunningJobs({ ownerId: "3-AuthLoader" })).toEqual([]);
		expect(manager.getAllJobs({ ownerId: "0-Main" }).map(j => j.id)).toEqual([parentJobId]);

		manager.cancelAll();
		await manager.waitForAll();
		expect(manager.getJob(parentJobId)?.status).toBe("cancelled");
	});

	test("routes owned deliveries to the owner's sink and dead-letters owners without a live sink", async () => {
		const mainDeliveries: string[] = [];
		const { manager, completions } = recordingManager();
		manager.registerDeliverySink("Main", jobId => {
			mainDeliveries.push(jobId);
		});
		manager.registerDeliverySink("Sub", () => {})();

		manager.register("bash", "owned", async () => "ok", { id: "owned-1", ownerId: "Main" });
		manager.register("bash", "unowned", async () => "ok", { id: "unowned-1" });
		manager.register("bash", "orphan", async () => "orphan result", { id: "orphan-1", ownerId: "Sub" });
		await manager.waitForAll();

		// Dead-letter drops the orphan (drain settles) without misrouting it into the
		// default sink; the outcome stays readable on the job row.
		expect(await manager.drainDeliveries({ timeoutMs: 500 })).toBe(true);
		expect(mainDeliveries).toEqual(["owned-1"]);
		expect(completions.map(c => c.jobId)).toEqual(["unowned-1"]);
		expect(manager.getJob("orphan-1")?.resultText).toBe("orphan result");
	});

	test("transferJobs re-owns running jobs: the new owner gets the result and the old owner's reap spares them", async () => {
		const delivered: string[] = [];
		const manager = new AsyncJobManager({});
		manager.registerDeliverySink("Main", jobId => {
			delivered.push(`Main:${jobId}`);
		});
		manager.registerDeliverySink("Sub", jobId => {
			delivered.push(`Sub:${jobId}`);
		});
		const release = Promise.withResolvers<void>();
		const build = manager.register(
			"bash",
			"build",
			async () => {
				await release.promise;
				return "built";
			},
			{ id: "build", ownerId: "Sub", origin: "shellChild", holdsRun: false, quietEligible: true },
		);
		const done = manager.register("bash", "done", async () => "done", { id: "done", ownerId: "Sub" });
		await manager.getJob(done)?.promise;

		expect(manager.transferJobs("Sub", "Main")).toEqual([
			{ id: build, label: "build", deadlineAt: undefined, observeOnly: true },
		]);
		const reap = await manager.cancelAndReapOwnerJobs("Sub", Date.now() + 500);
		expect(reap.settled).toBe(true);
		expect(manager.getJob(build)?.status).toBe("running");
		expect(manager.getRunningJobs({ ownerId: "Main" }).map(job => job.id)).toEqual([build]);

		release.resolve();
		await manager.waitForAll();
		expect(await manager.drainDeliveries({ timeoutMs: 500 })).toBe(true);
		expect(delivered).toContain("Main:build");
		expect(delivered).not.toContain("Sub:build");
	});

	test("delivers a completion that settled while a wait watched it but returned something else", async () => {
		const delivered: string[] = [];
		const manager = new AsyncJobManager({});
		manager.registerDeliverySink("Main", (_jobId, text) => {
			delivered.push(text);
		});
		const id = manager.register("task", "EchoPeer", async () => "received=kestrel42", { ownerId: "Main" });
		manager.watchJobs([id]);
		await manager.getJob(id)?.promise;
		await manager.drainDeliveries({ timeoutMs: 500 });
		expect(delivered).toEqual([]);

		manager.unwatchJobs([id]);
		await manager.drainDeliveries({ timeoutMs: 500 });
		expect(delivered).toEqual(["received=kestrel42"]);
	});

	test("logs a push a foreground snapshot superseded at debug level and does not requeue it", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const debug = vi.spyOn(logger, "debug").mockImplementation(() => {});
		const manager = new AsyncJobManager({});
		const queue = new YieldQueue({
			isStreaming: () => true,
			injectIdle: async () => {},
			scheduleIdleFlush: () => {},
			recordWithoutTurn: () => {},
		});
		queue.register<{ jobId: string }>("async-result", {
			isStale: entry => manager.isDeliverySuppressed(entry.jobId),
			build: () => null,
		});
		manager.registerDeliverySink("Main", jobId => queue.enqueueWithReceipt("async-result", { jobId }));
		const id = manager.register("bash", "finished", async () => "done", { ownerId: "Main" });
		await manager.getJob(id)?.promise;
		await waitForCondition(() => queue.has("async-result"));

		expect(manager.consumeJobResults([id])).toBe(1);
		expect(manager.isDeliverySuperseded(id)).toBe(true);
		await queue.flush("idle");

		expect(await waitForLogPayload(debug, "Async job completion delivery superseded")).toEqual({
			jobId: id,
			error: STALE_ASYNC_RESULT,
		});
		expect(warn).not.toHaveBeenCalledWith(DELIVERY_FAILED, expect.anything());
		expect(manager.isDeliveryPending(id)).toBe(false);
	});

	test.each([
		{ name: "a watched job's delivery fails for another reason", error: "sink exploded", evict: false },
		{ name: "an evicted job's delivery goes stale", error: STALE_ASYNC_RESULT, evict: true },
	])("still warns without retry when $name", async ({ error, evict }) => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		vi.spyOn(logger, "debug").mockImplementation(() => {});
		const manager = new AsyncJobManager({});
		manager.registerDeliverySink("Main", jobId => {
			if (evict) manager.evictCompletedJobs();
			else manager.watchJobs([jobId]);
			throw new Error(error);
		});
		const id = manager.register("bash", "finished", async () => "done", { ownerId: "Main" });

		const payload = await waitForLogPayload(warn, DELIVERY_FAILED);
		expect(payload).toMatchObject({ jobId: id, attempt: 1, error });
		expect(payload?.nextRetryAt).toBeUndefined();
		expect(manager.isDeliveryPending(id)).toBe(false);
		if (evict) expect(manager.getJob(id)).toBeUndefined();
	});

	test("waitForOwnerJobs settles cancelled jobs and skips suppressed ones on request", async () => {
		const manager = new AsyncJobManager({});
		manager.register(
			"bash",
			"hung",
			async ({ signal }) => {
				await holdUntilAbort(signal);
				return "stopped";
			},
			{ id: "hung-1", ownerId: "Sub" },
		);

		// A watched (suppressed) job can never re-wake a run, so the filtered wait treats it as settled.
		manager.watchJobs(["hung-1"]);
		await expect(manager.waitForOwnerJobs("Sub", { excludeSuppressed: true })).resolves.toBe(true);

		// The unfiltered wait blocks until the cancelled job's body actually finishes.
		const reap = manager.waitForOwnerJobs("Sub", { timeoutMs: 1_000 });
		manager.cancelAll({ ownerId: "Sub" });
		await expect(reap).resolves.toBe(true);
		expect(manager.getJob("hung-1")?.status).toBe("cancelled");
	});

	test("publishFailed notifies onJobsChanged listeners and clears an evicted tombstone for the same id", async () => {
		const manager = new AsyncJobManager({});
		const id = manager.register("bash", "old", async () => "done", { id: "bg_1" });
		await manager.getJob(id)?.promise;
		manager.evictCompletedJobs();
		expect(manager.getEvictedJobs().map(record => record.id)).toContain("bg_1");

		let changes = 0;
		const unsubscribe = manager.onJobsChanged(() => {
			changes += 1;
		});
		manager.publishFailed("bash", "sleep 60", "outcome unknown", { id: "bg_1" });
		unsubscribe();

		expect(changes).toBe(1);
		expect(manager.getJob("bg_1")?.status).toBe("failed");
		expect(manager.getEvictedJobs().map(record => record.id)).not.toContain("bg_1");
	});

	test("holds a wave's results until its last job settles, then delivers them in registration order", async () => {
		const manager = new AsyncJobManager({});
		const delivered: string[] = [];
		manager.registerDeliverySink("Main", jobId => {
			delivered.push(jobId);
		});
		const runs = new Map<string, PromiseWithResolvers<string>>();
		const waves = { a: "wave:1", b: "wave:1", solo: undefined };
		for (const [id, deliveryGroup] of Object.entries(waves)) {
			const run = Promise.withResolvers<string>();
			runs.set(id, run);
			manager.register("task", id, () => run.promise, { id, ownerId: "Main", deliveryGroup });
		}
		const finish = async (id: string, outcome: (run: PromiseWithResolvers<string>) => void) => {
			outcome(runs.get(id)!);
			await manager.getJob(id)?.promise;
			await manager.drainDeliveries({ timeoutMs: 2_000 });
		};

		await finish("a", run => run.resolve("a done"));
		await finish("solo", run => run.resolve("solo done"));
		expect(delivered).toEqual(["solo"]);

		// A failed last job releases the wave like a completed one.
		await finish("b", run => run.reject(new Error("b broke")));
		expect(delivered).toEqual(["solo", "a", "b"]);
	});

	test("releases a wave's held results when its window ends while a member still runs, each settle restarting it", () =>
		withFakeTimers(async () => {
			const manager = new AsyncJobManager({ waveHoldMs: () => 1_000 });
			const delivered: string[] = [];
			manager.registerDeliverySink("Main", jobId => {
				delivered.push(jobId);
			});
			const runs = new Map<string, PromiseWithResolvers<string>>();
			for (const id of ["a", "b", "slow"]) {
				const run = Promise.withResolvers<string>();
				runs.set(id, run);
				manager.register("task", id, () => run.promise, { id, ownerId: "Main", deliveryGroup: "wave:1" });
			}
			const finish = async (id: string) => {
				runs.get(id)!.resolve(`${id} done`);
				await manager.getJob(id)?.promise;
			};
			const elapse = async (ms: number) => {
				vi.advanceTimersByTime(ms);
				await manager.drainDeliveries({ timeoutMs: 2_000 });
			};

			await finish("a");
			await elapse(600);
			// `b` settling restarts the window: `a`'s own would have ended at 1000ms.
			await finish("b");
			await elapse(600);
			expect(delivered).toEqual([]);
			await elapse(500);
			expect(delivered).toEqual(["a", "b"]);
			expect(manager.getJob("slow")?.status).toBe("running");

			// The last member delivers at once.
			await finish("slow");
			await manager.drainDeliveries({ timeoutMs: 2_000 });
			expect(delivered).toEqual(["a", "b", "slow"]);
		}));

	test("cancelling a wave's last running job releases a held result that outlived retention", () =>
		withFakeTimers(async () => {
			const manager = new AsyncJobManager({ retentionMs: 25 });
			const delivered: Array<{ jobId: string; text: string }> = [];
			manager.registerDeliverySink("Main", (jobId, text) => {
				delivered.push({ jobId, text });
			});
			const options = { ownerId: "Main", deliveryGroup: "wave:1" };
			const done = manager.register("task", "done", async () => "done output", { ...options, id: "done" });
			const hung = manager.register("task", "hung", ({ signal }) => holdUntilAbort(signal).then(() => "stopped"), {
				...options,
				id: "hung",
			});
			await manager.getJob(done)?.promise;
			vi.advanceTimersByTime(1_000);
			expect(manager.getJob(done)?.status).toBe("completed");
			expect(delivered).toEqual([]);

			manager.cancel(hung);
			await manager.getJob(hung)?.promise;
			await manager.drainDeliveries({ timeoutMs: 2_000 });
			expect(delivered).toEqual([{ jobId: done, text: "done output" }]);
		}));

	test("cancelling a wave's last running job releases it at once, while that job's run still unwinds", async () => {
		const manager = new AsyncJobManager({});
		const delivered: string[] = [];
		manager.registerDeliverySink("Main", jobId => {
			delivered.push(jobId);
		});
		const options = { ownerId: "Main", deliveryGroup: "wave:1" };
		const cleanup = Promise.withResolvers<void>();
		const done = manager.register("task", "done", async () => "done output", { ...options, id: "done" });
		const stuck = manager.register(
			"task",
			"stuck",
			async ({ signal }) => {
				await holdUntilAbort(signal);
				await cleanup.promise;
				return "stopped";
			},
			{ ...options, id: "stuck" },
		);
		await manager.getJob(done)?.promise;
		await manager.drainDeliveries({ timeoutMs: 2_000 });
		expect(delivered).toEqual([]);

		manager.cancel(stuck);
		await manager.drainDeliveries({ timeoutMs: 2_000 });
		expect(delivered).toEqual([done]);

		cleanup.resolve();
		await manager.getJob(stuck)?.promise;
		await manager.drainDeliveries({ timeoutMs: 2_000 });
		expect(delivered).toEqual([done]);
	});

	test("ending a watch keeps a cancelled wave member's row until its run settles", async () => {
		const manager = new AsyncJobManager({ retentionMs: 0 });
		manager.registerDeliverySink("Main", () => {});
		const options = { ownerId: "Main", deliveryGroup: "wave:1" };
		const cleanup = Promise.withResolvers<void>();
		const stuck = manager.register(
			"task",
			"stuck",
			async ({ signal }) => {
				await holdUntilAbort(signal);
				await cleanup.promise;
				return "stopped";
			},
			{ ...options, id: "stuck" },
		);
		manager.watchJobs([stuck]);
		manager.cancel(stuck);
		manager.unwatchJobs([stuck]);
		expect(manager.getJob(stuck)?.status).toBe("cancelled");
		expect(await manager.waitForOwnerJobs("Main", { timeoutMs: 20 })).toBe(false);

		cleanup.resolve();
		expect(await manager.waitForOwnerJobs("Main", { timeoutMs: 2_000 })).toBe(true);
		expect(manager.getJob(stuck)).toBeUndefined();
	});

	test("with no retention, a watched wave keeps its rows until the watch ends, then delivers them", async () => {
		const manager = new AsyncJobManager({ retentionMs: 0 });
		const delivered: string[] = [];
		manager.registerDeliverySink("Main", jobId => {
			delivered.push(jobId);
		});
		const options = { ownerId: "Main", deliveryGroup: "wave:1" };
		const ids = ["a", "b"].map(id => manager.register("task", id, async () => `${id} output`, { ...options, id }));
		manager.watchJobs(ids);
		await manager.waitForAll();
		expect(ids.map(id => manager.getJob(id)?.status)).toEqual(["completed", "completed"]);

		manager.unwatchJobs(ids);
		await manager.drainDeliveries({ timeoutMs: 2_000 });
		expect(delivered).toEqual(ids);
		expect(ids.map(id => manager.getJob(id))).toEqual([undefined, undefined]);
	});

	test("retention still evicts a released wave's rows while their sink receipts hang", () =>
		withFakeTimers(async () => {
			const manager = new AsyncJobManager({ retentionMs: 25 });
			const started: string[] = [];
			manager.registerDeliverySink("Main", jobId => {
				started.push(jobId);
				return Promise.withResolvers<void>().promise;
			});
			const options = { ownerId: "Main", deliveryGroup: "wave:1" };
			const ids = ["a", "b"].map(id => manager.register("task", id, async () => `${id} output`, { ...options, id }));
			await manager.waitForAll();
			for (let tick = 0; tick < 20 && started.length < ids.length; tick++) await Promise.resolve();
			expect(started).toEqual(ids);

			vi.advanceTimersByTime(1_000);
			expect(ids.map(id => manager.getJob(id))).toEqual([undefined, undefined]);
		}));
});
