import { afterEach, describe, expect, it, vi } from "bun:test";
import { AsyncJobManager } from "../../src/async";
import { Settings } from "../../src/config/settings";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { AgentLifecycleManager } from "../../src/registry/agent-lifecycle";
import type { AgentSession } from "../../src/session/agent-session";
import { WaitTool } from "../../src/tools/wait";
import type { CustomMessage } from "../../src/session/messages";
import * as executor from "../../src/task/executor";
import type {
	EffectiveSubagentPolicy,
	StructuredSubagentRequest,
	StructuredSubagentResult,
} from "../../src/task/structured-subagent";
import * as structured from "../../src/task/structured-subagent";
import type { AgentDefinition } from "../../src/task/types";
import type { SingleResult } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { WorkPool, WorkPoolRegistry } from "../../src/task/workpool";
import type { ToolSession } from "../../src/tools";

const AGENT: AgentDefinition = {
	name: "scout",
	description: "Test scout",
	systemPrompt: "Do the work.",
	source: "bundled",
};

const POLICY = {
	discovery: { agents: [AGENT], projectAgentsDir: null },
	agentName: "scout",
	agent: AGENT,
	effectiveAgent: AGENT,
	structured: true,
	schema: { schema: undefined, source: "none", mode: "permissive", outputSchemaOverridesAgent: false },
	planMode: false,
	isIsolated: false,
	mergeMode: "patch",
	applyChanges: true,
	enableLsp: false,
	enableIrc: true,
} satisfies EffectiveSubagentPolicy;

const managers = new Set<AsyncJobManager>();

function makeSession(
	cards: CustomMessage[] = [],
	concurrency = 2,
	freshAgents = false,
	deliveries?: Array<{ id: string; text: string }>,
	maxRunningJobs?: number,
): ToolSession {
	const manager = new AsyncJobManager({ maxRunningJobs });
	if (deliveries) {
		manager.registerDeliverySink("Main", (id, text) => {
			deliveries.push({ id, text });
		});
	}
	managers.add(manager);
	const session = {
		cwd: "/tmp",
		hasUI: false,
		settings: Settings.isolated({
			"task.maxConcurrency": concurrency,
			"task.maxRuntimeMs": 0,
			"eval.workpool.freshAgents": freshAgents,
			"launch.enabled": false,
		}),
		asyncJobManager: manager,
		getAgentId: () => "Main",
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getArtifactsDir: () => null,
	} satisfies ToolSession;
	AgentRegistry.global().register({
		id: "Main",
		displayName: "Main",
		kind: "main",
		status: "idle",
		session: { emitIrcRelayObservation: (card: CustomMessage) => cards.push(card) } as unknown as AgentSession,
	});
	return session;
}

function singleResult(id: string, output = `done ${id}`): SingleResult {
	return {
		index: 0,
		id,
		agent: "scout",
		agentSource: "bundled",
		task: "pool batch",
		exitCode: 0,
		output,
		stderr: "",
		truncated: false,
		durationMs: 1,
		tokens: 1,
		requests: 1,
	};
}

function execution(id: string, output?: string): StructuredSubagentResult {
	return {
		result: singleResult(id, output),
		policy: POLICY,
		mergeSummary: "",
		changesApplied: null,
		artifactsDir: "/tmp",
		temporaryArtifacts: true,
	};
}

function markIdle(id: string): void {
	AgentRegistry.global().register({
		id,
		displayName: id,
		kind: "sub",
		status: "idle",
		session: null,
	});
}

async function until(predicate: () => boolean): Promise<void> {
	for (let attempt = 0; attempt < 1_000; attempt++) {
		if (predicate()) return;
		await Promise.resolve();
	}
	throw new Error("condition did not become true");
}

function cardMode(card: CustomMessage): string | undefined {
	const details = card.details;
	if (!details || typeof details !== "object" || !("mode" in details)) return undefined;
	return typeof details.mode === "string" ? details.mode : undefined;
}

function pool(session: ToolSession, name = "review", model?: string): WorkPool {
	return new WorkPool(session, { name, policy: POLICY, model });
}

async function finishPool(session: ToolSession, workpool: WorkPool): Promise<void> {
	const job = session.asyncJobManager?.getJob(workpool.name);
	if (!job) throw new Error(`Missing pool job ${workpool.name}`);
	await job.promise;
}

/** Stub first turns: run `before` (e.g. await a gate), mark the worker idle, and succeed. */
function stubFirstTurns(before?: (id: string, request: StructuredSubagentRequest) => unknown) {
	return vi.spyOn(structured, "runStructuredSubagent").mockImplementation(async request => {
		const id = request.identity?.id ?? "missing";
		await before?.(id, request);
		markIdle(id);
		return execution(id);
	});
}

/** Stub first turns that each wait on a per-worker gate, returned keyed by worker id. */
function gatedFirstTurns() {
	const gates = new Map<string, PromiseWithResolvers<void>>();
	const spy = stubFirstTurns(id => {
		const gate = Promise.withResolvers<void>();
		gates.set(id, gate);
		return gate.promise;
	});
	return { gates, spy };
}

/** Stub follow-up turns: run `before`, mark the worker idle, and return `result`. */
function stubFollowUps(before?: () => unknown, result = (id: string) => singleResult(id)) {
	return vi.spyOn(executor, "runSubagentFollowUpTurn").mockImplementation(async options => {
		await before?.();
		markIdle(options.id);
		return result(options.id);
	});
}

afterEach(async () => {
	for (const manager of managers) await manager.dispose();
	managers.clear();
	vi.restoreAllMocks();
	AgentRegistry.resetGlobalForTests();
	// The global lifecycle binds its registry at construction; drop it with the
	// registry so release() in later tests manages the current instance.
	AgentLifecycleManager.resetGlobalForTests();
	WorkPoolRegistry.resetForTests();
});

describe("WorkPool dispatch", () => {
	it("spawns while there is room, then queues round-robin, and dispatches to an idle agent", async () => {
		const cards: CustomMessage[] = [];
		const session = makeSession(cards);
		const { gates } = gatedFirstTurns();
		stubFollowUps(undefined, id => singleResult(id, "follow-up done"));
		const workpool = pool(session);

		expect(workpool.push(["one", "two", "three", "four"])).toEqual(["review#1", "review#2", "review#3", "review#4"]);
		await until(() => workpool.agents.length === 2 && workpool.agents.every(agent => agent.queue.length === 1));
		expect(workpool.agents.map(agent => agent.queue[0]?.id)).toEqual(["review#3", "review#4"]);
		expect(cards.map(cardMode)).toEqual(["spawned", "spawned", "queued", "queued"]);

		gates.get(workpool.agents[0]!.id)?.resolve();
		await until(() => workpool.agents[0]?.state === "idle" && workpool.agents[0]?.turns === 2);
		workpool.push(["five"]);
		await until(() => cards.some(card => cardMode(card) === "dispatched"));
		expect(workpool.items[4]?.agentId).toBe(workpool.agents[0]?.id);
		gates.get(workpool.agents[1]!.id)?.resolve();
		await finishPool(session, workpool);
		expect(cards.map(cardMode)).toContain("completed");
	});

	it("hands a queued batch to a follow-up turn after the first turn settles", async () => {
		const session = makeSession([], 1);
		const first = Promise.withResolvers<void>();
		const follow = Promise.withResolvers<void>();
		stubFirstTurns(() => first.promise);
		const followSpy = stubFollowUps(
			() => follow.promise,
			id => singleResult(id, "second batch"),
		);
		const workpool = pool(session, "handoff");
		workpool.push(["first", "second"]);
		await until(() => workpool.agents[0]?.queue.length === 1);
		first.resolve();
		await until(() => followSpy.mock.calls.length === 1);

		expect(workpool.batches.map(batch => batch.items.map(item => item.id))).toEqual([["handoff#1"], ["handoff#2"]]);
		const followUp = followSpy.mock.calls[0]?.[0];
		expect(followUp?.workPoolYieldItems).toEqual([{ id: "handoff#2", index: 1 }]);
		expect(followUp?.message).toContain("After EACH item");
		expect(followUp?.message).not.toContain("todo");
		follow.resolve();
		await finishPool(session, workpool);
	});

	it("marks only the submitted error item failed after a mixed-result batch", async () => {
		const deliveries: Array<{ id: string; text: string }> = [];
		const session = makeSession([], 1, false, deliveries);
		const first = Promise.withResolvers<void>();
		stubFirstTurns(() => first.promise);
		const failed = { error: "review unavailable" };
		stubFollowUps(undefined, id => ({
			...singleResult(id, JSON.stringify({ "mixed#2": failed, "mixed#3": { ok: true } })),
			extractedToolData: {
				yield: [
					{ status: "success", type: ["mixed#2"], error: failed.error, data: failed },
					{ status: "success", type: ["mixed#3"], data: { ok: true }, complete: true },
				],
			},
		}));
		const workpool = pool(session, "mixed");
		workpool.push(["warmup"]);
		await until(() => workpool.agents[0]?.state === "running");
		workpool.push(["failed review", "independent review"]);
		await until(() => workpool.agents[0]?.queue.length === 2);
		first.resolve();
		await finishPool(session, workpool);

		expect(workpool.batches[1]?.status).toBe("completed");
		expect(workpool.items.map(item => item.status)).toEqual(["completed", "failed", "completed"]);
		expect(workpool.batches[1]?.output).toContain("review unavailable");
		expect(deliveries[0]?.text).toContain("2 completed, 1 failed, 0 cancelled");
	});

	it("tombstones the worker session when clearing the yield contract fails", async () => {
		const session = makeSession([], 1);
		let workerId = "";
		let disposed = false;
		vi.spyOn(structured, "runStructuredSubagent").mockImplementation(async request => {
			workerId = request.identity?.id ?? "missing";
			// Retained worker whose prompt rebuild throws after the runtime contract already flipped:
			// pool-local drop alone would leave it messageable with a stale keyed declaration.
			AgentRegistry.global().register({
				id: workerId,
				displayName: workerId,
				kind: "sub",
				status: "idle",
				session: {
					setWorkPoolYieldItems: async () => {
						throw new Error("prompt rebuild boom");
					},
					dispose: async () => {
						disposed = true;
					},
				} as unknown as AgentSession,
			});
			return execution(workerId);
		});
		const workpool = pool(session, "poison");
		workpool.push(["one"]);
		await finishPool(session, workpool);

		// The turn result survives, but the poisoned worker is gone locally and terminal in the registry,
		// so a later persisted-agent scan must not resurrect it as parked.
		expect(workpool.batches[0]?.status).toBe("completed");
		expect(workpool.agents.length).toBe(0);
		expect(disposed).toBe(true);
		expect(AgentRegistry.global().get(workerId)).toMatchObject({ status: "aborted", session: null });
	});

	it("requeues a dead agent's queued items onto another worker", async () => {
		const session = makeSession([], 2);
		const gates = new Map<string, PromiseWithResolvers<void>>();
		let firstId = "";
		vi.spyOn(structured, "runStructuredSubagent").mockImplementation(async request => {
			const id = request.identity?.id ?? "missing";
			firstId ||= id;
			const gate = Promise.withResolvers<void>();
			gates.set(id, gate);
			await gate.promise;
			if (id !== firstId) markIdle(id);
			return execution(id);
		});
		stubFollowUps();
		const workpool = pool(session, "requeue");
		workpool.push(["one", "two", "three"]);
		await until(() => workpool.agents.length === 2 && workpool.items[2]?.agentId === firstId);
		gates.get(firstId)?.resolve();
		await until(() => workpool.items[2]?.agentId !== firstId && workpool.items[2]?.status === "running");
		expect(workpool.agents.some(agent => agent.id === firstId)).toBe(false);
		for (const gate of gates.values()) gate.resolve();
		await finishPool(session, workpool);
	});

	it("uses the pool name as the aggregate job id and label", async () => {
		const session = makeSession([], 1);
		stubFirstTurns();
		const manager = session.asyncJobManager!;
		const consume = vi.spyOn(manager, "consumeJobResults");
		const workpool = pool(session, "waiter");
		workpool.push(["one"]);
		expect(manager.getJob("waiter")).toMatchObject({ id: "waiter", label: "waiter" });

		const jobs = (await new WaitTool(session).execute("wait-workpool", {})).details?.jobs;
		expect(jobs?.map(job => [job.id, job.status])).toEqual([["waiter", "completed"]]);
		expect(workpool.peek().pending).toBe(0);
		expect(workpool.peek().batches).toHaveLength(1);
		expect(consume).toHaveBeenCalledWith([workpool.batches[0]!.jobId]);
	});

	it("auto-delivers one aggregate completion under the pool id", async () => {
		const deliveries: Array<{ id: string; text: string }> = [];
		const cards: CustomMessage[] = [];
		const session = makeSession(cards, 1, false, deliveries);
		stubFirstTurns();
		const workpool = pool(session, "aggregate");
		workpool.push(["one"]);
		await finishPool(session, workpool);
		await session.asyncJobManager?.drainDeliveries({ filter: { ownerId: "Main" } });

		expect(deliveries).toHaveLength(1);
		expect(deliveries[0]?.id).toBe("aggregate");
		expect(deliveries[0]?.text).toContain("Pool `aggregate`");
		expect(cards.map(cardMode)).toContain("completed");
	});

	it("sends new work to the least context-loaded idle agent", async () => {
		const session = makeSession([], 3);
		const gates = new Map<string, PromiseWithResolvers<void>>();
		const load: Record<string, number> = { "loaded-1": 80, "loaded-2": 20, "loaded-3": 50 };
		stubFirstTurns((id, request) => {
			const gate = Promise.withResolvers<void>();
			gates.set(id, gate);
			request.onProgress?.({
				index: 0,
				id,
				agent: "scout",
				agentSource: "bundled",
				status: "running",
				task: request.assignment,
				recentTools: [],
				recentOutput: [],
				toolCount: 0,
				requests: 1,
				tokens: 1,
				contextTokens: load[id],
				contextWindow: 100,
				cost: 0,
				durationMs: 1,
			});
			return gate.promise;
		});
		stubFollowUps();
		const workpool = pool(session, "loaded");
		workpool.push(["one", "two", "three"]);
		await until(() => workpool.agents.length === 3);
		gates.get("loaded-1")?.resolve();
		gates.get("loaded-2")?.resolve();
		await until(() => workpool.agents.filter(agent => agent.state === "idle").length === 2);
		workpool.push(["four"]);
		await until(() => workpool.items[3]?.status !== "queued");
		expect(workpool.items[3]?.agentId).toBe("loaded-2");
		gates.get("loaded-3")?.resolve();
		await finishPool(session, workpool);
	});

	it("spawns a fresh agent per item when eval.workpool.freshAgents is enabled", async () => {
		const session = makeSession([], 1, true);
		const { gates, spy } = gatedFirstTurns();
		const followSpy = vi.spyOn(executor, "runSubagentFollowUpTurn");
		const workpool = pool(session, "fresh");
		workpool.push(["one", "two"]);
		await until(() => gates.size === 1);
		gates.get("fresh-1")?.resolve();
		await until(() => gates.size === 2);
		gates.get("fresh-2")?.resolve();
		await finishPool(session, workpool);

		expect(spy).toHaveBeenCalledTimes(2);
		expect(followSpy).not.toHaveBeenCalled();
		expect(workpool.batches.map(batch => batch.agentId)).toEqual(["fresh-1", "fresh-2"]);
		expect(workpool.batches.every(batch => batch.items.length === 1)).toBe(true);
		expect(workpool.status().freshAgents).toBe(true);
	});

	it("per-pool freshAgents overrides the setting for that pool only", async () => {
		const session = makeSession([], 1, false);
		const { gates, spy } = gatedFirstTurns();
		const followSpy = vi.spyOn(executor, "runSubagentFollowUpTurn");
		const fresh = new WorkPool(session, { name: "audit", policy: POLICY, freshAgents: true });
		const reuse = pool(session, "impl");
		expect(reuse.status().freshAgents).toBe(false);
		expect(
			new WorkPool(makeSession([], 1, true), { name: "pinned", policy: POLICY, freshAgents: false }).status()
				.freshAgents,
		).toBe(false);

		fresh.push(["one", "two"]);
		await until(() => gates.size === 1);
		gates.get("audit-1")?.resolve();
		await until(() => gates.size === 2);
		gates.get("audit-2")?.resolve();
		await finishPool(session, fresh);

		expect(spy).toHaveBeenCalledTimes(2);
		expect(followSpy).not.toHaveBeenCalled();
		expect(fresh.batches.map(batch => batch.agentId)).toEqual(["audit-1", "audit-2"]);
		expect(fresh.status().freshAgents).toBe(true);
	});

	it("reports items that failed before dispatch instead of dropping them from the result", async () => {
		const deliveries: Array<{ id: string; text: string }> = [];
		const session = makeSession([], 1, false, deliveries);
		vi.spyOn(structured, "reserveStructuredSubagentId").mockRejectedValueOnce(new Error("Cannot reserve worker"));
		const workpool = pool(session, "preflight");
		workpool.push(["review changes"]);
		await finishPool(session, workpool);
		expect(deliveries[0]?.text).toContain("0 completed, 1 failed, 0 cancelled");
		expect(deliveries[0]?.text).toContain("[preflight#1] failed");
		expect(deliveries[0]?.text).toContain("Cannot reserve worker");
	});

	it("accepts a new push after a frozen project rejected the pool job", async () => {
		const session = makeSession();
		const manager = session.asyncJobManager!;
		stubFirstTurns();
		const workpool = pool(session, "frozen");
		manager.freezeProjectJobs("Main");
		expect(() => workpool.push(["refused"])).toThrow("frozen");
		manager.thawProjectJobs("Main");
		expect(workpool.peek().pending).toBe(0);
		workpool.push(["accepted"]);
		await finishPool(session, workpool);
		expect(workpool.status().items.completed).toBe(1);
	});

	it("reports a rejected worker without consuming an unrelated job with the requested batch id", async () => {
		const deliveries: Array<{ id: string; text: string }> = [];
		const session = makeSession([], 2, false, deliveries, 1);
		const manager = session.asyncJobManager!;
		manager.watchJobs(["cap-2-b1"]);
		manager.publishCompleted("task", "unrelated", { text: "other result" }, { id: "cap-2-b1", ownerId: "Main" });
		const first = Promise.withResolvers<void>();
		stubFirstTurns(() => first.promise);
		const workpool = pool(session, "cap");
		workpool.push(["one", "two"]);
		await until(() => workpool.batches.length === 2);
		first.resolve();
		expect(workpool.peek().batches[1]).toMatchObject({ id: "cap-2-b1", status: "failed", items: ["cap#2"] });
		await finishPool(session, workpool);

		expect(workpool.peek().pending).toBe(0);
		expect(workpool.status().agents.some(agent => agent.state === "running")).toBe(false);
		expect(deliveries[0]?.text).toContain("1 completed, 1 failed, 0 cancelled");
		expect(deliveries[0]?.text).toContain("[cap#2] failed");
		expect(deliveries[0]?.text).toContain("Background job limit reached");
		expect(manager.isJobResultConsumed("cap-2-b1")).toBe(false);
	});

	it("fails an entire rejected follow-up batch without failing the previous turn", async () => {
		const deliveries: Array<{ id: string; text: string }> = [];
		const session = makeSession([], 1, false, deliveries, 1);
		const first = Promise.withResolvers<void>();
		stubFirstTurns(() => first.promise);
		const workpool = pool(session, "handoff");
		workpool.push(["one", "two", "three"]);
		await until(() => workpool.agents[0]?.queue.length === 2);
		first.resolve();
		await until(() => workpool.batches.length === 2);
		expect(workpool.items.map(item => item.status)).toEqual(["completed", "failed", "failed"]);
		await finishPool(session, workpool);
		expect(session.asyncJobManager?.getJob("handoff-1-b1")?.status).toBe("completed");
		expect(workpool.status().agents.some(agent => agent.state === "running")).toBe(false);
		expect(workpool.peek().batches[1]?.output).toContain("Background job limit reached");
		expect(deliveries[0]?.text).toContain("1 completed, 2 failed, 0 cancelled");
		expect(deliveries[0]?.text).toContain("Background job limit reached");
	});

	it("continues the fresh queue when reserving the next worker fails", async () => {
		const cards: CustomMessage[] = [];
		const deliveries: Array<{ id: string; text: string }> = [];
		const session = makeSession(cards, 1, true, deliveries);
		const first = Promise.withResolvers<void>();
		stubFirstTurns(() => first.promise);
		const workpool = pool(session, "fresh");
		workpool.push(["one", "two", "three"]);
		await until(() => cards.filter(card => cardMode(card) === "queued").length === 2);
		vi.spyOn(structured, "reserveStructuredSubagentId").mockRejectedValueOnce(new Error("Cannot reserve worker"));
		first.resolve();
		await until(() => workpool.items[2]?.status !== "queued");
		await finishPool(session, workpool);

		expect(workpool.items.map(item => item.status)).toEqual(["completed", "failed", "completed"]);
		expect(deliveries[0]?.text).toContain("[fresh#2] failed");
		expect(deliveries[0]?.text).toContain("Cannot reserve worker");
		expect(deliveries[0]?.text).toContain("[fresh#3] completed");
	});

	it("keeps the failure reason when a worker returns no output", async () => {
		const deliveries: Array<{ id: string; text: string }> = [];
		const session = makeSession([], 1, false, deliveries);
		const failed = execution("empty-1", "");
		failed.result.exitCode = 1;
		failed.result.error = "Worker unavailable";
		vi.spyOn(structured, "runStructuredSubagent").mockResolvedValueOnce(failed);
		const workpool = pool(session, "empty");
		workpool.push(["one"]);
		await finishPool(session, workpool);

		expect(workpool.peek().batches[0]).toMatchObject({ status: "failed", output: "Worker unavailable" });
		expect(deliveries[0]?.text).toContain("Worker unavailable");
	});

	it("reports every item and a cancelled card when closed immediately after push", async () => {
		const cards: CustomMessage[] = [];
		const deliveries: Array<{ id: string; text: string }> = [];
		const session = makeSession(cards, 1, false, deliveries);
		const workpool = pool(session, "dropped");
		workpool.push(["one", "two"]);
		workpool.close();
		await finishPool(session, workpool);

		expect(deliveries[0]?.text).toContain("0 completed, 0 failed, 2 cancelled");
		expect(deliveries[0]?.text).toContain("[dropped#1] cancelled");
		expect(deliveries[0]?.text).toContain("[dropped#2] cancelled");
		expect(cards.map(cardMode).at(-1)).toBe("cancelled");
	});

	it("close drops queued items but lets the in-flight turn finish", async () => {
		const deliveries: Array<{ id: string; text: string }> = [];
		const session = makeSession([], 1, false, deliveries);
		const first = Promise.withResolvers<void>();
		stubFirstTurns(() => first.promise);
		const workpool = pool(session, "closing");
		workpool.push(["running", "queued"]);
		await until(() => workpool.items[0]?.status === "running" && workpool.items[1]?.status === "queued");
		expect(workpool.close()).toEqual({ dropped: ["closing#2"] });
		expect(workpool.items[1]?.status).toBe("cancelled");
		first.resolve();
		await finishPool(session, workpool);
		expect(workpool.peek().pending).toBe(0);
		expect(deliveries[0]?.text).toContain("1 completed, 0 failed, 1 cancelled");
		expect(deliveries[0]?.text).toContain("[closing#2] cancelled");
	});
});

describe("WorkPool model selection", () => {
	const selected = "p/reviewer:high";

	it("forwards the pool model to every fresh worker", async () => {
		const session = makeSession([], 1, true);
		const initial = stubFirstTurns();
		const follow = vi.spyOn(executor, "runSubagentFollowUpTurn");
		const workpool = pool(session, "fresh-models", selected);
		workpool.push(["one", "two", "three"]);
		await finishPool(session, workpool);

		expect(initial.mock.calls.map(([request]) => [request.identity?.id, request.perCallModel])).toEqual([
			["fresh-models-1", selected],
			["fresh-models-2", selected],
			["fresh-models-3", selected],
		]);
		expect(follow).not.toHaveBeenCalled();
	});

	it("selects each worker on the first turn and reuses its session on subsequent turns", async () => {
		const session = makeSession([], 1);
		const first = Promise.withResolvers<void>();
		const initial = stubFirstTurns(() => first.promise);
		const follow = stubFollowUps();
		const workpool = pool(session, "models", selected);
		workpool.push(["one", "two"]);
		await until(() => workpool.agents[0]?.queue.length === 1);
		first.resolve();
		await finishPool(session, workpool);

		expect(initial.mock.calls).toHaveLength(1);
		expect(initial.mock.calls[0]?.[0].perCallModel).toEqual(selected);
		expect(follow.mock.calls).toHaveLength(1);
		const followUp = follow.mock.calls[0]?.[0];
		expect(followUp?.id).toBe(initial.mock.calls[0]?.[0].identity?.id ?? "missing first turn id");
		expect((followUp as { perCallModel?: string } | undefined)?.perCallModel).toBeUndefined();
	});
});
