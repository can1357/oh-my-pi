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
});

describe("workpool model validation", () => {
	const credentialed = createMockModel({ id: "credentialed" });
	const small = createMockModel({ id: "small" });
	// In the catalog, but its provider has no credentials.
	const offline = createMockModel({ id: "offline", provider: "offline" });
	const modelRegistry = {
		getAll: () => [credentialed, small, offline],
		getAvailable: () => [credentialed, small],
		isBackgroundRefreshPending: () => false,
	};
	const sessionWithModels = (settings: Record<string, unknown> = {}) =>
		Object.assign(makeSession(settings), { modelRegistry });

	it("admits any credentialed chat model and rejects an uncredentialed one before creating a pool", async () => {
		// No role, agent frontmatter or parent model names `mock/credentialed`.
		const agent: AgentDefinition = { ...SCOUT, source: "project", model: ["mock/small"] };
		vi.spyOn(discovery, "discoverAgents").mockResolvedValue({ agents: [agent], projectAgentsDir: null });
		const session = sessionWithModels();
		await expect(
			runEvalWorkpool({ op: "create", name: "denied", agent: "scout", model: "offline/offline" }, { session }),
		).rejects.toThrow(/"offline\/offline" has no credentials[\s\S]*list_models/);
		expect(WorkPoolRegistry.global().get("Main", "denied")).toBeUndefined();
		await expect(
			runEvalWorkpool({ op: "create", name: "picked", agent: "scout", model: "mock/credentialed" }, { session }),
		).resolves.toEqual({ name: "picked", agent: "scout", limit: 2 });
	});

	it.each([
		// The gate wins over the selector check, so an invalid selector still reports the disabled gate.
		{ mode: "off", reason: /task\.perCallModel: off/ },
		{ mode: "on", reason: /invalid `model` value/ },
	])("rejects a glob under $mode before registering a pool", async ({ mode, reason }) => {
		vi.spyOn(discovery, "discoverAgents").mockResolvedValue({ agents: [SCOUT], projectAgentsDir: null });
		const session = sessionWithModels({ "task.perCallModel": mode });
		await expect(
			runEvalWorkpool({ op: "create", name: "invalid", agent: "scout", model: "mock/*" }, { session }),
		).rejects.toThrow(reason);
		expect(WorkPoolRegistry.global().get("Main", "invalid")).toBeUndefined();
	});

	// Losing the selector between bridge and pool would silently run workers on the agent's own model.
	it.each([
		// The gate stays off: no per-call route may reach the pool or its workers.
		{ name: "drops a blank model", settings: { "task.perCallModel": "off" }, model: "", expected: undefined },
		{ name: "drops a whitespace model", settings: { "task.perCallModel": "off" }, model: "   ", expected: undefined },
		{
			name: "hands the pool selector to workers",
			settings: { "task.perCallModel": "eval" },
			model: "mock/credentialed",
			expected: "mock/credentialed",
		},
		{
			name: "pins a role preset to the model it resolved to at create",
			settings: { modelRoles: { smol: "mock/small" } },
			model: "smol",
			expected: "mock/small",
		},
	])("$name", async ({ settings, model, expected }) => {
		vi.spyOn(discovery, "discoverAgents").mockResolvedValue({ agents: [SCOUT], projectAgentsDir: null });
		const requested = Promise.withResolvers<unknown>();
		vi.spyOn(structured, "runStructuredSubagent").mockImplementation(async request => {
			requested.resolve(request.perCallModel);
			throw new Error("stop after dispatch");
		});
		const session = sessionWithModels(settings);
		await runEvalWorkpool({ op: "create", name: "picked", agent: "scout", model }, { session });
		await runEvalWorkpool({ op: "push", name: "picked", items: ["one"] }, { session });
		expect(await requested.promise).toEqual(expected);
	});
});
