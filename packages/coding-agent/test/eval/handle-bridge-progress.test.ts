import { afterEach, expect, test } from "bun:test";
import { AsyncJobManager } from "../../src/async";
import { runEvalWait } from "../../src/eval/handle-bridge";
import type { ToolSession } from "../../src/tools";
import { ToolAbortError } from "../../src/tools/tool-errors";
import { fileToolSession } from "../helpers/Ucodingagen26";

const managers: AsyncJobManager[] = [];
afterEach(async () => {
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
