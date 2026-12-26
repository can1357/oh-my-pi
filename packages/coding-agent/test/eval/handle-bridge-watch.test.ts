import { afterEach, describe, expect, it, vi } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runEvalAgent } from "@oh-my-pi/pi-coding-agent/eval/agent-bridge";
import { runEvalWait } from "@oh-my-pi/pi-coding-agent/eval/handle-bridge";
import * as taskDiscovery from "@oh-my-pi/pi-coding-agent/task/discovery";
import * as taskExecutor from "@oh-my-pi/pi-coding-agent/task/executor";
import type { SingleResult } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ToolAbortError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";

const managers = new Set<AsyncJobManager>();
const pendingGates: Array<() => void> = [];
let ownerSeq = 0;

function makeResult(id: string, output: string, overrides: Partial<SingleResult> = {}): SingleResult {
	return {
		index: 0,
		id,
		agent: "task",
		agentSource: "bundled",
		task: "do work",
		exitCode: 0,
		output,
		stderr: "",
		truncated: false,
		durationMs: 1,
		tokens: 0,
		requests: 0,
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		...overrides,
	};
}

function makeSession(manager: AsyncJobManager, ownerId: string): ToolSession {
	return {
		cwd: "/tmp",
		settings: Settings.isolated({ "task.isolation.enabled": false }),
		asyncJobManager: manager,
		getAgentId: () => ownerId,
		getSessionSpawns: () => "*",
		getSessionFile: () => null,
	} as unknown as ToolSession;
}

function createOwnedManager(
	ownerId: string,
	options: ConstructorParameters<typeof AsyncJobManager>[0] = {},
	onDelivered?: (jobId: string) => void,
): AsyncJobManager {
	const manager = new AsyncJobManager(options);
	managers.add(manager);
	manager.registerDeliverySink(ownerId, async jobId => {
		onDelivered?.(jobId);
	});
	return manager;
}

function makeGate(id: string, output: string) {
	const gate = Promise.withResolvers<SingleResult>();
	pendingGates.push(() => gate.resolve(makeResult(id, output)));
	return gate;
}

function mockTaskAgent() {
	return vi.spyOn(taskDiscovery, "discoverAgents").mockResolvedValue({
		agents: [{ name: "task", description: "Task agent", systemPrompt: "Handle task", source: "bundled" }],
		projectAgentsDir: null,
	});
}

afterEach(async () => {
	for (const resolve of pendingGates.splice(0)) resolve();
	if (vi.isFakeTimers()) {
		vi.useRealTimers();
	}
	vi.restoreAllMocks();
	await Promise.all([...managers].map(manager => manager.dispose()));
	managers.clear();
});

describe("eval wait job watching", () => {
	it("watches awaited jobs during runEvalWait so early finishers neither duplicate-deliver nor expire", async () => {
		vi.useFakeTimers();
		mockTaskAgent();
		const fastGate = makeGate("fast", "fast ok");
		const slowGate = makeGate("slow", "slow ok");
		vi.spyOn(taskExecutor, "runSubprocess").mockImplementation(async options =>
			options.task.includes("JOB_FAST") ? await fastGate.promise : await slowGate.promise,
		);

		const delivered: string[] = [];
		const ownerId = `Main-${++ownerSeq}`;
		const manager = createOwnedManager(ownerId, { retentionMs: 100, consumedResultEvictionMs: 25 }, jobId =>
			delivered.push(jobId),
		);
		const session = makeSession(manager, ownerId);

		const fast = await runEvalAgent({ prompt: "JOB_FAST" }, { session });
		const slow = await runEvalAgent({ prompt: "JOB_SLOW" }, { session });

		const waiting = runEvalWait(
			{
				items: [
					{ kind: "agent", id: fast.id },
					{ kind: "agent", id: slow.id },
				],
			},
			{ session },
		);

		fastGate.resolve(makeResult(fast.id, "fast ok"));
		await manager.getJob(fast.id)?.promise;
		await manager.drainDeliveries({ timeoutMs: 1_000 });
		vi.advanceTimersByTime(250);

		expect(delivered).toEqual([]);
		expect(manager.getJob(fast.id)?.status).toBe("completed");

		slowGate.resolve(makeResult(slow.id, "slow ok"));
		const result = await waiting;
		await manager.drainDeliveries({ timeoutMs: 1_000 });
		expect(result.items).toEqual([
			{ kind: "agent", id: fast.id, status: "completed", text: "fast ok" },
			{ kind: "agent", id: slow.id, status: "completed", text: "slow ok" },
		]);
		expect(delivered).toEqual([]);

		// Unwatching re-arms the consumed grace for both rows.
		vi.advanceTimersByTime(25);
		expect(manager.getJob(fast.id)).toBeUndefined();
		expect(manager.getJob(slow.id)).toBeUndefined();
	});

	it("keeps an already-delivered handle row alive while runEvalWait watches it past its consumed grace", async () => {
		vi.useFakeTimers();
		mockTaskAgent();
		const slowGate = makeGate("slow", "slow ok");
		vi.spyOn(taskExecutor, "runSubprocess").mockImplementation(async options =>
			options.task.includes("JOB_FAST") ? makeResult(options.id ?? "fast", "fast ok") : await slowGate.promise,
		);

		const ownerId = `Main-${++ownerSeq}`;
		const manager = createOwnedManager(ownerId, { retentionMs: 1_000, consumedResultEvictionMs: 30 });
		const session = makeSession(manager, ownerId);
		const fast = await runEvalAgent({ prompt: "JOB_FAST" }, { session });
		const slow = await runEvalAgent({ prompt: "JOB_SLOW" }, { session });
		await manager.getJob(fast.id)?.promise;
		await manager.drainDeliveries({ timeoutMs: 1_000 });

		vi.advanceTimersByTime(10);
		const waiting = runEvalWait(
			{
				items: [
					{ kind: "agent", id: fast.id },
					{ kind: "agent", id: slow.id },
				],
			},
			{ session },
		);

		vi.advanceTimersByTime(50);
		expect(manager.getJob(fast.id)?.status).toBe("completed");

		slowGate.resolve(makeResult(slow.id, "slow ok"));
		const result = await waiting;
		expect(result.items).toEqual([
			{ kind: "agent", id: fast.id, status: "completed", text: "fast ok" },
			{ kind: "agent", id: slow.id, status: "completed", text: "slow ok" },
		]);

		vi.advanceTimersByTime(30);
		expect(manager.getJob(fast.id)).toBeUndefined();
	});

	it("delivers an early finisher exactly once when the wait is aborted while another handle runs", async () => {
		vi.useFakeTimers();
		mockTaskAgent();
		const fastGate = makeGate("fast", "fast ok");
		const slowGate = makeGate("slow", "slow ok");
		vi.spyOn(taskExecutor, "runSubprocess").mockImplementation(async options => {
			const gate = options.task.includes("JOB_FAST") ? fastGate : slowGate;
			return await Promise.race([
				gate.promise,
				// A cancelled agent stops where it is; without this the aborted wait would hang on it.
				new Promise<SingleResult>((_, reject) => {
					const signal = options.signal;
					if (!signal) return;
					const fail = (): void => reject(new Error("aborted"));
					if (signal.aborted) fail();
					else signal.addEventListener("abort", fail, { once: true });
				}),
			]);
		});

		const delivered: string[] = [];
		const ownerId = `Main-${++ownerSeq}`;
		const manager = createOwnedManager(ownerId, { retentionMs: 1_000, consumedResultEvictionMs: 25 }, jobId =>
			delivered.push(jobId),
		);
		const session = makeSession(manager, ownerId);
		const fast = await runEvalAgent({ prompt: "JOB_FAST" }, { session });
		const slow = await runEvalAgent({ prompt: "JOB_SLOW" }, { session });

		const controller = new AbortController();
		const waiting = runEvalWait(
			{
				items: [
					{ kind: "agent", id: fast.id },
					{ kind: "agent", id: slow.id },
				],
			},
			{ session, signal: controller.signal },
		);

		fastGate.resolve(makeResult(fast.id, "fast ok"));
		await manager.getJob(fast.id)?.promise;
		await manager.drainDeliveries({ timeoutMs: 1_000 });
		expect(delivered).toEqual([]);

		controller.abort(new Error("eval cancelled"));
		await expect(waiting).rejects.toBeInstanceOf(ToolAbortError);

		// The aborted wait consumed nothing, so unwatching must hand the finished result back once.
		await manager.drainDeliveries({ timeoutMs: 1_000 });
		expect(delivered).toEqual([fast.id]);
	});

	it("unwatches still-running jobs when runEvalWait times out so they deliver on settlement", async () => {
		vi.useFakeTimers();
		mockTaskAgent();
		const slowGate = makeGate("slow", "late ok");
		vi.spyOn(taskExecutor, "runSubprocess").mockImplementation(() => slowGate.promise);

		const delivered: string[] = [];
		const ownerId = `Main-${++ownerSeq}`;
		const manager = createOwnedManager(ownerId, { retentionMs: 1_000, consumedResultEvictionMs: 25 }, jobId =>
			delivered.push(jobId),
		);
		const session = makeSession(manager, ownerId);
		const slow = await runEvalAgent({ prompt: "slow" }, { session });

		const waiting = runEvalWait({ items: [{ kind: "agent", id: slow.id }], timeoutMs: 50 }, { session });
		vi.advanceTimersByTime(50);
		const result = await waiting;
		expect(result.items).toEqual([{ kind: "agent", id: slow.id, status: "running" }]);

		slowGate.resolve(makeResult(slow.id, "late ok"));
		await manager.getJob(slow.id)?.promise;
		await manager.drainDeliveries({ timeoutMs: 1_000 });
		expect(delivered).toEqual([slow.id]);
	});
});
