import { afterEach, describe, expect, it, vi } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runEvalAgent } from "@oh-my-pi/pi-coding-agent/eval/agent-bridge";
import { runEvalBudget } from "@oh-my-pi/pi-coding-agent/eval/budget-bridge";
import { runEvalWait } from "@oh-my-pi/pi-coding-agent/eval/handle-bridge";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as taskDiscovery from "@oh-my-pi/pi-coding-agent/task/discovery";
import * as taskExecutor from "@oh-my-pi/pi-coding-agent/task/executor";
import * as isolationRunner from "@oh-my-pi/pi-coding-agent/task/isolation-runner";
import { cfgTaskIsolationEnabled } from "@oh-my-pi/pi-coding-agent/task/settings";
import { runStructuredSubagent } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { SingleResult, StructuredSubagentOutput } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

const managers = new Set<AsyncJobManager>();

function createResult(output = 0, overrides: Partial<SingleResult> = {}): SingleResult {
	return {
		index: 0,
		id: "0-Task",
		agent: "task",
		agentSource: "bundled",
		task: "do work",
		exitCode: 0,
		output: "done",
		stderr: "",
		truncated: false,
		durationMs: 1,
		tokens: 0,
		requests: 0,
		usage: {
			input: 9_000,
			output,
			cacheRead: 8_000,
			cacheWrite: 7_000,
			totalTokens: 24_000 + output,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		...overrides,
	};
}

function createBudgetSession(sessionManager: SessionManager): ToolSession {
	const asyncJobManager = new AsyncJobManager({});
	managers.add(asyncJobManager);
	return {
		cwd: "/tmp",
		settings: Settings.isolated(),
		asyncJobManager,
		getSessionSpawns: () => "*",
		getSessionFile: () => null,
		getTurnBudget: () => sessionManager.getTurnBudget(),
		recordEvalSubagentUsage: (output: number) => sessionManager.recordEvalSubagentOutput(output),
	} as unknown as ToolSession;
}

afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all([...managers].map(manager => manager.dispose()));
	managers.clear();
});

function mockTaskAgent() {
	return vi.spyOn(taskDiscovery, "discoverAgents").mockResolvedValue({
		agents: [{ name: "task", description: "Task agent", systemPrompt: "Handle task", source: "bundled" }],
		projectAgentsDir: null,
	});
}

describe("runEvalAgent options and output", () => {
	it("maps per-call timeout without changing omission", async () => {
		const agent: AgentDefinition = {
			name: "task",
			description: "Task agent",
			systemPrompt: "Handle task",
			source: "bundled",
		};
		vi.spyOn(taskDiscovery, "discoverAgents").mockResolvedValue({ agents: [agent], projectAgentsDir: null });
		const runSubprocessSpy = vi.spyOn(taskExecutor, "runSubprocess").mockResolvedValue(createResult());
		const session = {
			cwd: "/tmp",
			settings: Settings.isolated(),
			getSessionSpawns: () => "*",
			getSessionFile: () => null,
		} as unknown as ToolSession;
		const options = { session: { ...session, asyncJobManager: new AsyncJobManager({}) } };
		managers.add(options.session.asyncJobManager);
		for (const timeout of [undefined, 5, 0.0001, 0]) {
			const args = { prompt: "do work", agent: "task", ...(timeout !== undefined ? { timeout } : {}) };
			const handle = await runEvalAgent(args, options);
			const [snapshot] = (await runEvalWait({ items: [{ kind: "agent", id: handle.id }] }, options)).items;
			expect(snapshot?.status).toBe("completed");
		}

		expect(runSubprocessSpy.mock.calls[0]?.[0].maxRuntimeMs).toBeUndefined();
		expect(runSubprocessSpy.mock.calls[1]?.[0].maxRuntimeMs).toBe(5000);
		expect(runSubprocessSpy.mock.calls[2]?.[0].maxRuntimeMs).toBe(1);
		expect(runSubprocessSpy.mock.calls[3]?.[0].maxRuntimeMs).toBe(0);
	});

	it.each([
		{ identity: "openrouter/served:max@upstream", family: "gpt" },
		{ identity: "openrouter/unknown", family: undefined },
		{ identity: "openrouter/served:high", family: undefined },
	])("reports the family of the exact served identity $identity", async ({ identity, family }) => {
		const agent: AgentDefinition = {
			name: "task",
			description: "Task agent",
			systemPrompt: "Handle task",
			source: "bundled",
			output: { type: "object" },
		};
		const structuredOutput: StructuredSubagentOutput = {
			source: "agent",
			mode: "strict",
			status: "valid",
			data: { status: "ok" },
		};
		vi.spyOn(taskDiscovery, "discoverAgents").mockResolvedValue({ agents: [agent], projectAgentsDir: null });
		vi.spyOn(taskExecutor, "runSubprocess").mockImplementation(async options =>
			createResult(0, {
				id: options.id,
				output: "not JSON",
				structuredOutput,
				resolvedModel: `${identity}:high`,
				resolvedModelIdentity: identity,
			}),
		);
		const session = {
			cwd: "/tmp",
			settings: Settings.isolated(),
			getSessionSpawns: () => "*",
			modelRegistry: {
				getAvailable: () => [
					{
						provider: "openrouter",
						id: "served",
						identity: { class: "anthropic", family: "opus" },
					},
					{
						provider: "openrouter",
						id: "served:max",
						identity: { class: "openai", family: "gpt" },
						compat: { openRouterRouting: { only: ["upstream"] } },
					},
					{
						provider: "openrouter",
						id: "unknown",
						identity: { class: "unknown" },
					},
				],
			},
			getSessionFile: () => null,
		} as unknown as ToolSession;
		const options = { session: { ...session, asyncJobManager: new AsyncJobManager({}) } };
		managers.add(options.session.asyncJobManager);
		const handle = await runEvalAgent({ prompt: "do work", agent: "task", schemaMode: "strict" }, options);
		const [snapshot] = (await runEvalWait({ items: [{ kind: "agent", id: handle.id }] }, options)).items;

		expect(snapshot).toMatchObject({
			status: "completed",
			data: { status: "ok" },
			model: `${identity}:high`,
		});
		expect(snapshot?.family).toBe(family);
	});
});

describe("runEvalAgent turn budget", () => {
	it.each([
		{
			name: "a successful run",
			isolated: false,
			mock: () => vi.spyOn(taskExecutor, "runSubprocess").mockResolvedValue(createResult(1_234)),
			error: undefined,
			spent: 1_234,
		},
		{
			name: "a failed run, exactly once",
			isolated: false,
			mock: () =>
				vi
					.spyOn(taskExecutor, "runSubprocess")
					.mockResolvedValue(createResult(2_345, { exitCode: 1, error: "agent failed", stderr: "agent failed" })),
			error: "agent failed",
			spent: 2_345,
		},
		{
			name: "an isolated run before a later cleanup failure",
			isolated: true,
			mock: () => {
				vi.spyOn(isolationRunner, "prepareIsolationContext").mockResolvedValue({ repoRoot: "/tmp" });
				return vi.spyOn(isolationRunner, "runIsolatedSubprocess").mockImplementation(async options => {
					options.onSubprocessResult?.(createResult(4_567));
					throw new Error("cleanup failed");
				});
			},
			error: "cleanup failed",
			spent: 4_567,
		},
	])("charges output tokens only for $name", async ({ isolated, mock, error, spent }) => {
		const sessionManager = SessionManager.inMemory();
		sessionManager.beginTurnBudget(100_000, true);
		const session = createBudgetSession(sessionManager);
		if (isolated) cfgTaskIsolationEnabled.set(session.settings, true);
		mockTaskAgent();
		mock();

		const handle = await runEvalAgent({ prompt: "do work", agent: "task", isolated }, { session });
		const [snapshot] = (await runEvalWait({ items: [{ kind: "agent", id: handle.id }] }, { session })).items;
		if (error) expect(snapshot).toMatchObject({ status: "failed", error: expect.stringContaining(error) });
		else expect(snapshot?.status).toBe("completed");
		expect(sessionManager.getTurnBudget()).toEqual({ total: 100_000, spent, hard: true });
	});

	it("blocks agent() once the Goal Mode budget budget() reports as hard is exhausted", async () => {
		const discover = vi.spyOn(taskDiscovery, "discoverAgents");
		const session = {
			...createBudgetSession(SessionManager.inMemory()),
			getGoalModeState: () => ({ enabled: true, goal: { tokenBudget: 20, tokensUsed: 20 } }),
		} as unknown as ToolSession;

		expect(await runEvalBudget({}, { session })).toEqual({ total: 20, spent: 20, hard: true });
		await expect(runEvalAgent({ prompt: "do work", agent: "task" }, { session })).rejects.toThrow(
			"Goal Mode token budget exhausted (20/20 tokens)",
		);
		expect(discover).not.toHaveBeenCalled();
	});

	it("does not route ordinary task subagents through the eval budget accumulator", async () => {
		const recordEvalSubagentUsage = vi.fn();
		const session = {
			cwd: "/tmp",
			settings: Settings.isolated(),
			getSessionSpawns: () => "*",
			getSessionFile: () => null,
			recordEvalSubagentUsage,
		} as unknown as ToolSession;
		mockTaskAgent();
		vi.spyOn(taskExecutor, "runSubprocess").mockResolvedValue(createResult(3_456));

		await runStructuredSubagent({ session, invocationKind: "task", assignment: "do work", agent: "task" });

		expect(recordEvalSubagentUsage).not.toHaveBeenCalled();
	});
});
