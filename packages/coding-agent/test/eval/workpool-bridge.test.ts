import { afterEach, describe, expect, it, vi } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "../../src/async";
import { Settings } from "../../src/config/settings";
import { runEvalWorkpool } from "../../src/eval/workpool-bridge";
import { AgentRegistry } from "../../src/registry/agent-registry";
import * as discovery from "../../src/task/discovery";
import * as structured from "../../src/task/structured-subagent";
import type { AgentDefinition } from "../../src/task/types";
import { WorkPoolRegistry } from "../../src/task/workpool";
import type { ToolSession } from "../../src/tools";

const SCOUT: AgentDefinition = {
	name: "scout",
	description: "Test scout",
	systemPrompt: "Inspect things.",
	source: "bundled",
};

const managers = new Set<AsyncJobManager>();

function makeSession(settings: Record<string, unknown> = {}): ToolSession {
	const manager = new AsyncJobManager({ retentionMs: 0 });
	managers.add(manager);
	return {
		cwd: "/tmp",
		hasUI: false,
		settings: Settings.isolated({
			"task.maxConcurrency": 2,
			"task.maxRecursionDepth": 2,
			"task.isolation.enabled": false,
			"task.enableLsp": false,
			...settings,
		}),
		asyncJobManager: manager,
		getAgentId: () => "Main",
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getArtifactsDir: () => null,
	};
}

afterEach(async () => {
	for (const manager of managers) await manager.dispose();
	managers.clear();
	vi.restoreAllMocks();
	AgentRegistry.resetGlobalForTests();
	WorkPoolRegistry.resetForTests();
});

describe("runEvalWorkpool", () => {
	it.each([
		[null, "arguments must be an object"],
		[{}, "requires an op"],
		[{ op: "create", agent: 4 }, "agent must be a non-empty string"],
		[{ op: "status", name: "" }, "requires a non-empty name"],
		[{ op: "status", name: "missing" }, 'unknown workpool "missing"'],
	])("rejects %j", async (args, error) => {
		await expect(runEvalWorkpool(args, { session: makeSession() })).rejects.toThrow(error);
	});

	it("creates unique default names and validates push and peek arguments", async () => {
		vi.spyOn(discovery, "discoverAgents").mockResolvedValue({ agents: [SCOUT], projectAgentsDir: null });
		const session = makeSession();
		const events: Array<Record<string, unknown>> = [];
		const first = await runEvalWorkpool(
			{ op: "create", agent: "scout" },
			{ session, emitStatus: event => events.push(event) },
		);
		const second = await runEvalWorkpool({ op: "create", agent: "scout" }, { session });
		expect(first).toEqual({ name: "scout-pool", agent: "scout", limit: 2 });
		expect(second).toEqual({ name: "scout-pool-2", agent: "scout", limit: 2 });
		expect(events).toEqual([{ op: "workpool", action: "create", pool: "scout-pool", count: 2 }]);
		await expect(runEvalWorkpool({ op: "push", name: "scout-pool", items: ["ok", 1] }, { session })).rejects.toThrow(
			"items string array",
		);
		expect(await runEvalWorkpool({ op: "peek", name: "scout-pool" }, { session })).toEqual({
			batches: [],
			pending: 0,
		});
		await expect(runEvalWorkpool({ op: "wait", name: "scout-pool" }, { session })).rejects.toThrow(
			'unknown workpool operation "wait"',
		);
	});

	it("isolates pools between fileless sessions that share an agent id", async () => {
		vi.spyOn(discovery, "discoverAgents").mockResolvedValue({ agents: [SCOUT], projectAgentsDir: null });
		const sessionA: ToolSession = { ...makeSession(), getEvalKernelOwnerId: () => "scope-a" };
		const sessionB: ToolSession = { ...makeSession(), getEvalKernelOwnerId: () => "scope-b" };
		await runEvalWorkpool({ op: "create", agent: "scout", name: "shared" }, { session: sessionA });
		await expect(runEvalWorkpool({ op: "status", name: "shared" }, { session: sessionB })).rejects.toThrow(
			'unknown workpool "shared"',
		);
		await runEvalWorkpool({ op: "create", agent: "scout", name: "shared" }, { session: sessionB });
		const registry = WorkPoolRegistry.global();
		const poolA = registry.getForSession(sessionA, "shared");
		const poolB = registry.getForSession(sessionB, "shared");
		expect(poolA).toBeDefined();
		expect(poolB).toBeDefined();
		expect(poolA).not.toBe(poolB);

		registry.releaseOwner("Main", "scope-a");
		expect(registry.getForSession(sessionA, "shared")).toBeUndefined();
		expect(registry.getForSession(sessionB, "shared")).toBe(poolB);
		expect(poolA?.closed).toBe(true);
		expect(poolB?.closed).toBe(false);
	});

	it("allocates a tagged id when the plain worker id is held in the global registry, leaving the holder untouched", async () => {
		vi.spyOn(discovery, "discoverAgents").mockResolvedValue({ agents: [SCOUT], projectAgentsDir: null });
		const foreign = AgentRegistry.global().register({
			id: "held-1",
			displayName: "foreign",
			kind: "sub",
			parentId: "Main",
			session: null,
			status: "idle",
		});
		const launched = Promise.withResolvers<string>();
		vi.spyOn(structured, "runStructuredSubagent").mockImplementation(async request => {
			launched.resolve(request.identity?.id ?? "");
			throw new Error("stop after dispatch");
		});
		const session = makeSession();
		await runEvalWorkpool({ op: "create", agent: "scout", name: "held" }, { session });
		await runEvalWorkpool({ op: "push", name: "held", items: ["one"] }, { session });
		const id = await launched.promise;
		expect(id).toMatch(/^held-.+-1$/);
		expect(id).not.toBe("held-1");
		expect(AgentRegistry.global().get("held-1")).toBe(foreign);
	});

	it("gives concurrent same-name pools in different sessions distinct worker ids before either launch registers", async () => {
		vi.spyOn(discovery, "discoverAgents").mockResolvedValue({ agents: [SCOUT], projectAgentsDir: null });
		// Both sessions allocate the same plain label; the second must still see the first's reservation.
		vi.spyOn(structured, "reserveStructuredSubagentId").mockImplementation(async (_session, options) => {
			await Promise.resolve();
			return options?.label ?? "";
		});
		const launchedIds: string[] = [];
		const bothLaunched = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		vi.spyOn(structured, "runStructuredSubagent").mockImplementation(async request => {
			launchedIds.push(request.identity?.id ?? "");
			if (launchedIds.length === 2) bothLaunched.resolve();
			await gate.promise;
			throw new Error("stop after dispatch");
		});
		const sessionA: ToolSession = { ...makeSession(), getEvalKernelOwnerId: () => "scope-a" };
		const sessionB: ToolSession = { ...makeSession(), getEvalKernelOwnerId: () => "scope-b" };
		await runEvalWorkpool({ op: "create", agent: "scout", name: "dup", freshAgents: false }, { session: sessionA });
		await runEvalWorkpool({ op: "create", agent: "scout", name: "dup", freshAgents: false }, { session: sessionB });
		await Promise.all([
			runEvalWorkpool({ op: "push", name: "dup", items: ["one"] }, { session: sessionA }),
			runEvalWorkpool({ op: "push", name: "dup", items: ["two"] }, { session: sessionB }),
		]);
		await bothLaunched.promise;
		gate.resolve();
		expect(new Set(launchedIds).size).toBe(2);
		expect(launchedIds).toContain("dup-1");
		const jobs = [sessionA, sessionB].flatMap(session => {
			const pool = WorkPoolRegistry.global().getForSession(session, "dup");
			const batchId = pool?.peek().batches[0]?.id ?? "";
			return [session.asyncJobManager?.getJob(batchId)?.promise];
		});
		await Promise.allSettled(jobs);
	});

	it("drops a worker whose launch was refused instead of adopting the ref of the agent holding its id", async () => {
		vi.spyOn(discovery, "discoverAgents").mockResolvedValue({ agents: [SCOUT], projectAgentsDir: null });
		const takenId = "taken-worker";
		const foreign = AgentRegistry.global().register({
			id: takenId,
			displayName: "foreign",
			kind: "sub",
			parentId: "Main",
			session: null,
			status: "idle",
		});
		vi.spyOn(structured, "reserveStructuredSubagentId").mockResolvedValue(takenId);
		const launched = Promise.withResolvers<void>();
		const refuse = Promise.withResolvers<void>();
		vi.spyOn(structured, "runStructuredSubagent").mockImplementation(async () => {
			launched.resolve();
			await refuse.promise;
			throw new Error(`Agent "${takenId}" is already owned by another session generation.`);
		});
		const session = makeSession();
		await runEvalWorkpool({ op: "create", name: "late", agent: "scout", freshAgents: false }, { session });
		await runEvalWorkpool({ op: "push", name: "late", items: ["one"] }, { session });
		await launched.promise;
		const pool = WorkPoolRegistry.global().getForSession(session, "late");
		const batchId = pool?.peek().batches[0]?.id ?? "";
		const job = session.asyncJobManager?.getJob(batchId);
		expect(job).toBeDefined();
		refuse.resolve();
		await Promise.allSettled([job?.promise]);

		// The idle ref under the id belongs to another agent: the pool must not keep a worker bound to it.
		expect(pool?.status().agents).toEqual([]);
		expect(AgentRegistry.global().get(takenId)).toBe(foreign);
	});
});

describe("workpool model validation", () => {
	it("eval mode admits an approved pinned worker and rejects an unapproved model before creating a pool", async () => {
		const approved = createMockModel();
		const unapproved = createMockModel({ id: "unapproved" });
		// A project agent's frontmatter never grants its own model.
		const agent: AgentDefinition = { ...SCOUT, source: "project", model: ["mock/unapproved"] };
		vi.spyOn(discovery, "discoverAgents").mockResolvedValue({ agents: [agent], projectAgentsDir: null });
		const session = Object.assign(
			makeSession({ "task.perCallModel": "eval", modelRoles: { review: "mock/mock-model" } }),
			{ modelRegistry: { getAll: () => [approved, unapproved], getAvailable: () => [approved, unapproved] } },
		);
		await expect(
			runEvalWorkpool({ op: "create", name: "denied", agent: "scout", model: "mock/unapproved" }, { session }),
		).rejects.toThrow(/not approved/);
		expect(WorkPoolRegistry.global().getForSession(session, "denied")).toBeUndefined();
		await expect(
			runEvalWorkpool({ op: "create", name: "approved", agent: "scout", model: "mock/mock-model" }, { session }),
		).resolves.toEqual({ name: "approved", agent: "scout", limit: 2 });
	});

	it.each([
		// The gate wins over the selector check, so an invalid selector still reports the disabled gate.
		{ mode: "off", reason: /task\.perCallModel: off/ },
		{ mode: "on", reason: /invalid `model` value/ },
	])("rejects @smol under $mode before registering a pool", async ({ mode, reason }) => {
		vi.spyOn(discovery, "discoverAgents").mockResolvedValue({ agents: [SCOUT], projectAgentsDir: null });
		const session = makeSession({ "task.perCallModel": mode });
		await expect(
			runEvalWorkpool({ op: "create", name: "invalid", agent: "scout", model: "@smol" }, { session }),
		).rejects.toThrow(reason);
		expect(WorkPoolRegistry.global().getForSession(session, "invalid")).toBeUndefined();
	});

	// Losing the selector between bridge and pool would silently run workers on the agent's own model.
	it.each([
		// The gate stays off: no per-call route may reach the pool or its workers.
		{ name: "drops a blank model", settings: { "task.perCallModel": "off" }, model: "", expected: undefined },
		{ name: "drops a whitespace model", settings: { "task.perCallModel": "off" }, model: "   ", expected: undefined },
		{
			name: "hands the pool selector to workers",
			settings: { "task.perCallModel": "eval", modelRoles: { smol: "p/small" } },
			model: "p/small",
			expected: "p/small",
		},
	])("$name", async ({ settings, model, expected }) => {
		vi.spyOn(discovery, "discoverAgents").mockResolvedValue({ agents: [SCOUT], projectAgentsDir: null });
		const requested = Promise.withResolvers<unknown>();
		vi.spyOn(structured, "runStructuredSubagent").mockImplementation(async request => {
			requested.resolve(request.perCallModel);
			throw new Error("stop after dispatch");
		});
		const session = makeSession(settings);
		await runEvalWorkpool({ op: "create", name: "picked", agent: "scout", model }, { session });
		await runEvalWorkpool({ op: "push", name: "picked", items: ["one"] }, { session });
		expect(await requested.promise).toEqual(expected);
	});
});
