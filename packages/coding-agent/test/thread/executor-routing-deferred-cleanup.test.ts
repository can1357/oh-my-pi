/**
 * A worker-placed run's deferred cleanup, as main's readers see it: the worker hands it over an
 * RPC link, which rejects it when the link closes, so the routing layer must pass it on settled.
 */
import { afterEach, describe, expect, it, setDefaultTimeout, vi } from "bun:test";
import { LAUNCH_CLEANUP_DEADLINE_MS } from "../../src/registry/agent-lifecycle";
import type { ExecutorOptions } from "../../src/task/executor";
import type { AgentDefinition } from "../../src/task/types";
import { runSubprocessPlaced } from "../../src/thread/executor-routing";
import { SubagentWorkerPool } from "../../src/thread/subagent-worker";

setDefaultTimeout(60_000);

const AGENT: AgentDefinition = {
	name: "task",
	description: "deferred cleanup test agent",
	systemPrompt: "unused",
	source: "bundled",
};

let pool: SubagentWorkerPool | undefined;

afterEach(() => {
	vi.useRealTimers();
	pool?.dispose();
	pool = undefined;
});

describe("runSubprocessPlaced deferred cleanup from a worker", () => {
	it("holds the worker while main waits on its deferred cleanup, which resolves when the link closes", async () => {
		const workerPool = new SubagentWorkerPool({
			maxWorkers: () => 1,
			idleMs: 600_000,
			hostsOnMain: false,
			worker: {
				entry: new URL("../fixtures/deferred-cleanup-worker.ts", import.meta.url),
				services: [],
				initTimeoutMs: 30_000,
			},
		});
		pool = workerPool;
		const received = Promise.withResolvers<{ completion: Promise<void> }>();
		const options: ExecutorOptions = {
			cwd: process.cwd(),
			agent: AGENT,
			task: "t",
			index: 0,
			id: "Deferred",
			onCleanupDeferred: completion => {
				received.resolve({ completion });
			},
		};
		const running = runSubprocessPlaced(workerPool, options, async () => {
			throw new Error("the run must be placed in the worker");
		});
		const { completion } = await received.promise;
		const [worker] = workerPool.workers();
		if (!worker) throw new Error("no pooled worker");
		// The run in flight plus the hold for the pending cleanup: idle shutdown must not close the link under it.
		expect(worker.load).toBe(2);
		worker.terminate("worker crashed: boom");
		await running;
		await expect(completion).resolves.toBeUndefined();
	});

	it("drops the worker hold at the launch cleanup deadline while the cleanup is still pending", async () => {
		const workerPool = new SubagentWorkerPool({
			maxWorkers: () => 1,
			idleMs: 600_000,
			hostsOnMain: false,
			worker: {
				entry: new URL("../fixtures/deferred-cleanup-worker.ts", import.meta.url),
				services: [],
				initTimeoutMs: 30_000,
			},
		});
		pool = workerPool;
		vi.useFakeTimers();
		const received = Promise.withResolvers<void>();
		const options: ExecutorOptions = {
			cwd: process.cwd(),
			agent: AGENT,
			task: "t",
			index: 0,
			id: "DeferredDeadline",
			onCleanupDeferred: () => {
				received.resolve();
			},
		};
		const running = runSubprocessPlaced(workerPool, options, async () => {
			throw new Error("the run must be placed in the worker");
		});
		await received.promise;
		const [worker] = workerPool.workers();
		if (!worker) throw new Error("no pooled worker");
		expect(worker.load).toBe(2);
		vi.advanceTimersByTime(LAUNCH_CLEANUP_DEADLINE_MS);
		expect(worker.load).toBe(1);
		vi.useRealTimers();
		worker.terminate("worker crashed: boom");
		await running;
	});
});
