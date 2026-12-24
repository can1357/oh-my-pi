import { afterEach, expect, test, vi } from "bun:test";
import { AsyncJobManager } from "../../src/async";
import { runEvalCancel, runEvalStatus, runEvalWait } from "../../src/eval/handle-bridge";
import type { ToolSession } from "../../src/tools";

const managers: AsyncJobManager[] = [];
afterEach(async () => {
	await Promise.all(managers.splice(0).map(manager => manager.dispose()));
});

async function waitForCondition(predicate: () => boolean): Promise<void> {
	const deadline = Date.now() + 2_000;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error("Timed out waiting for condition");
		await Bun.sleep(2);
	}
}

function sessionFor(manager: AsyncJobManager, ownerId = "Main"): ToolSession {
	return { asyncJobManager: manager, getAgentId: () => ownerId } as Partial<ToolSession> as ToolSession;
}

test("evicted agent handle still reports status and cancel", async () => {
	const manager = new AsyncJobManager({ retentionMs: 60_000, consumedResultEvictionMs: 10 });
	managers.push(manager);
	manager.register("task", "agent-1", async () => "done", { id: "agent-1", ownerId: "Main", agentId: "agent-1" });
	await manager.getJob("agent-1")?.promise;
	const session = sessionFor(manager);
	await runEvalWait({ items: [{ kind: "agent", id: "agent-1" }] }, { session });
	await waitForCondition(() => !manager.getJob("agent-1"));
	expect(manager.getEvictedJob("agent-1", { ownerId: "Main" })?.reason).toBe("expired");

	expect(runEvalStatus({ item: { kind: "agent", id: "agent-1" } }, { session })).toEqual({
		kind: "agent",
		id: "agent-1",
		status: "completed",
	});
	expect(runEvalCancel({ item: { kind: "agent", id: "agent-1" } }, { session })).toEqual({ cancelled: false });
	await expect(runEvalWait({ items: [{ kind: "agent", id: "agent-1" }] }, { session })).rejects.toThrow(
		"unknown agent handle agent-1",
	);
});

test("evicted handle rejects foreign owner, cleared jobs, non-task jobs, and unknown ids", async () => {
	const manager = new AsyncJobManager({ retentionMs: 60_000, consumedResultEvictionMs: 10 });
	managers.push(manager);
	manager.register("task", "foreign-1", async () => "done", {
		id: "foreign-1",
		ownerId: "Other",
		agentId: "foreign-1",
	});
	manager.register("task", "cleared-1", async () => "done", {
		id: "cleared-1",
		ownerId: "Main",
		agentId: "cleared-1",
	});
	manager.register("bash", "bash-1", async () => "done", { id: "bash-1", ownerId: "Main" });
	await manager.waitForAll();
	// Consume only foreign-1 and bash-1 so they expire by retention while cleared-1 stays live for reset eviction.
	manager.consumeJobResults(["foreign-1", "bash-1"]);
	await waitForCondition(() => !manager.getJob("bash-1") && !manager.getJob("foreign-1"));
	const session = sessionFor(manager);
	expect(manager.getEvictedJob("bash-1", { ownerId: "Main" })?.reason).toBe("expired");
	expect(() => runEvalStatus({ item: { kind: "agent", id: "bash-1" } }, { session })).toThrow("unknown agent handle");
	expect(() => runEvalCancel({ item: { kind: "agent", id: "bash-1" } }, { session })).toThrow("unknown agent handle");

	manager.evictCompletedJobs({ ownerId: "Main" });
	expect(manager.getEvictedJob("cleared-1", { ownerId: "Main" })?.reason).toBe("cleared");
	// The reset invalidates handle lookup without rewriting why the row went:
	// reader-facing text still reports the bash row as expired, not cleared.
	expect(manager.getEvictedJob("bash-1", { ownerId: "Main" })?.reason).toBe("expired");
	for (const id of ["foreign-1", "cleared-1", "bash-1", "never-existed"]) {
		expect(() => runEvalStatus({ item: { kind: "agent", id } }, { session })).toThrow(`unknown agent handle ${id}`);
		expect(() => runEvalCancel({ item: { kind: "agent", id } }, { session })).toThrow(`unknown agent handle ${id}`);
	}
});

test("session reset invalidates handles that expired before the reset, not another owner's", async () => {
	const manager = new AsyncJobManager({ retentionMs: 60_000, consumedResultEvictionMs: 10 });
	managers.push(manager);
	manager.register("task", "old-main", async () => "done", { id: "old-main", ownerId: "Main", agentId: "old-main" });
	manager.register("task", "other", async () => "done", { id: "other-task", ownerId: "Other", agentId: "other-task" });
	await manager.waitForAll();
	manager.consumeJobResults(["old-main", "other-task"]);
	await waitForCondition(() => !manager.getJob("old-main") && !manager.getJob("other-task"));

	const mainSession = sessionFor(manager, "Main");
	const otherSession = sessionFor(manager, "Other");
	expect(runEvalStatus({ item: { kind: "agent", id: "old-main" } }, { session: mainSession }).status).toBe(
		"completed",
	);

	manager.evictCompletedJobs({ ownerId: "Main" });
	expect(() => runEvalStatus({ item: { kind: "agent", id: "old-main" } }, { session: mainSession })).toThrow(
		"unknown agent handle",
	);
	expect(() => runEvalCancel({ item: { kind: "agent", id: "old-main" } }, { session: mainSession })).toThrow(
		"unknown agent handle",
	);
	expect(runEvalStatus({ item: { kind: "agent", id: "other-task" } }, { session: otherSession }).status).toBe(
		"completed",
	);
});

test("an evicted agent handle expires 30 minutes after it settled", async () => {
	vi.useFakeTimers();
	const manager = new AsyncJobManager({ retentionMs: 60_000, consumedResultEvictionMs: 10 });
	try {
		manager.register("task", "aging", async () => "done", { id: "aging-1", ownerId: "Main", agentId: "aging-1" });
		await manager.getJob("aging-1")?.promise;
		manager.consumeJobResults(["aging-1"]);
		vi.advanceTimersByTime(10);
		expect(manager.getJob("aging-1")).toBeUndefined();
		const session = sessionFor(manager, "Main");
		expect(runEvalStatus({ item: { kind: "agent", id: "aging-1" } }, { session }).status).toBe("completed");

		vi.advanceTimersByTime(30 * 60 * 1000);
		expect(() => runEvalStatus({ item: { kind: "agent", id: "aging-1" } }, { session })).toThrow(
			"unknown agent handle",
		);
		expect(() => runEvalCancel({ item: { kind: "agent", id: "aging-1" } }, { session })).toThrow(
			"unknown agent handle",
		);
	} finally {
		await manager.dispose();
		vi.useRealTimers();
	}
});

test("session reset invalidates a job it cancelled once that row later expires", async () => {
	const manager = new AsyncJobManager({ retentionMs: 10 });
	managers.push(manager);
	const gate = Promise.withResolvers<void>();
	manager.register(
		"task",
		"cancelled-1",
		async () => {
			await gate.promise;
			return "done";
		},
		{ id: "cancelled-1", ownerId: "Main", agentId: "cancelled-1" },
	);
	const session = sessionFor(manager);

	// The reset cancels the running job; its row stays live until retention
	// expires it afterwards, so invalidation cannot ride on the eviction reason.
	manager.closeOwnerJobs("Main", "interactive");
	manager.evictCompletedJobs({ ownerId: "Main" });
	gate.resolve();
	await waitForCondition(() => !manager.getJob("cancelled-1"));

	const record = manager.getEvictedJob("cancelled-1", { ownerId: "Main" });
	expect(record?.reason).toBe("expired");
	expect(record?.handlesInvalidated).toBe(true);
	expect(() => runEvalStatus({ item: { kind: "agent", id: "cancelled-1" } }, { session })).toThrow(
		"unknown agent handle",
	);
	expect(() => runEvalCancel({ item: { kind: "agent", id: "cancelled-1" } }, { session })).toThrow(
		"unknown agent handle",
	);
});
