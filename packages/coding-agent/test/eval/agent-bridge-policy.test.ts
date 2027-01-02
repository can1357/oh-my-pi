import { afterAll, afterEach, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import type {
	AgentProgress,
	SingleResult,
	StructuredSubagentOutput,
} from "@oh-my-pi/pi-coding-agent/task/task-details";
import { TempDir } from "@oh-my-pi/pi-utils";
import { type AsyncJob, AsyncJobManager } from "../../src/async";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import {
	type EvalAgentBridgeOptions,
	type EvalAgentResult,
	releaseAgentHandles,
	runEvalAgent,
} from "../../src/eval/agent-bridge";
import { EVAL_TIMEOUT_PAUSE_OP, EVAL_TIMEOUT_RESUME_OP } from "../../src/eval/bridge-timeout";
import { runEvalCancel, runEvalStatus, runEvalWait } from "../../src/eval/handle-bridge";
import { IdleTimeout } from "../../src/eval/idle-timeout";
import { disposeAllVmContexts } from "../../src/eval/js/context-manager";
import { executeJs } from "../../src/eval/js/executor";
import { disposeAllKernelSessions, executePython } from "../../src/eval/py/executor";
import { AgentProtocolHandler } from "../../src/internal-urls/agent-protocol";
import { resetRegisteredArtifactDirsForTests } from "../../src/internal-urls/registry-helpers";
import type { PlanModeState } from "../../src/plan-mode/state";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { AgentSession } from "../../src/session/agent-session";
import { AuthStorage } from "../../src/session/auth-storage";
import { convertToLlm } from "../../src/session/messages";
import { SessionManager } from "../../src/session/session-manager";
import * as taskDiscovery from "../../src/task/discovery";
import type { ExecutorOptions } from "../../src/task/executor";
import * as taskExecutor from "../../src/task/executor";
import * as isolationRunner from "../../src/task/isolation-runner";
import { AgentOutputManager } from "../../src/task/output-manager";
import type { AgentDefinition } from "../../src/task/types";
import type { ToolSession } from "../../src/tools";

const taskAgent = {
	name: "task",
	description: "Task agent",
	systemPrompt: "Run the task.",
	source: "bundled",
	spawns: "*",
	model: ["@task"],
} satisfies AgentDefinition;

const reviewerAgent = {
	name: "reviewer",
	description: "Reviewer agent",
	systemPrompt: "Review the task.",
	source: "bundled",
	model: ["@smol"],
} satisfies AgentDefinition;

const objectSchema = { type: "object", properties: { status: { type: "string" } }, required: ["status"] };
const jobManagers = new Set<AsyncJobManager>();
const tempDirs: TempDir[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	vi.useRealTimers();
	AgentRegistry.resetGlobalForTests();
	resetRegisteredArtifactDirsForTests();
	await Promise.all([...jobManagers].map(manager => manager.dispose()));
	jobManagers.clear();
	for (const dir of tempDirs.splice(0)) dir.removeSync();
});

async function runEvalAgentAndWait(args: unknown, options: EvalAgentBridgeOptions): Promise<EvalAgentResult> {
	const handle = await runEvalAgent(args, options);
	const snapshot = (await runEvalWait({ items: [{ kind: "agent", id: handle.id }] }, options)).items[0];
	if (!snapshot || snapshot.status === "running") throw new Error(`Agent handle ${handle.id} did not settle`);
	if (snapshot.status === "failed" || snapshot.status === "cancelled") {
		throw new Error(snapshot.error || `Agent handle ${handle.id} failed`);
	}
	const result = options.session.asyncJobManager?.getJob(handle.id)?.latestDetails?.evalResult;
	if (!result || typeof result !== "object" || !("text" in result)) {
		throw new Error(`Agent handle ${handle.id} returned no eval result`);
	}
	return result as EvalAgentResult;
}

function settings(overrides: Record<string, unknown> = {}): Settings {
	return Settings.isolated({
		"task.isolation.enabled": false,
		"task.enableLsp": true,
		"task.perCallModel": "on",
		...overrides,
	});
}

interface SessionOptions {
	cwd?: string;
	sessionFile?: string;
	artifactsDir?: string;
	spawns?: string;
	depth?: number;
	activeModel?: string;
	settings?: Settings;
	outputManager?: AgentOutputManager;
	planMode?: boolean;
	outputSchema?: unknown;
}

function makeSession(options: SessionOptions = {}): ToolSession {
	const asyncJobManager = new AsyncJobManager({});
	jobManagers.add(asyncJobManager);
	const cwd = options.cwd ?? process.cwd();
	return {
		cwd,
		hasUI: false,
		settings: options.settings ?? settings(),
		asyncJobManager,
		taskDepth: options.depth ?? 0,
		enableLsp: true,
		agentOutputManager: options.outputManager,
		getSessionFile: () => options.sessionFile ?? null,
		getSessionSpawns: () => options.spawns ?? "*",
		getActiveModelString: () => options.activeModel ?? "p/active",
		getModelString: () => "p/fallback",
		getArtifactsDir: () => options.artifactsDir ?? null,
		getSessionId: () => "test-session",
		getEvalSessionId: () => "test-eval-session",
		outputSchema: options.outputSchema,
		getPlanModeState: options.planMode
			? () => ({ enabled: true, planFilePath: path.join(cwd, "plan.md") }) satisfies PlanModeState
			: undefined,
	};
}

function mockAgents(agents: readonly AgentDefinition[] = [taskAgent, reviewerAgent]): void {
	vi.spyOn(taskDiscovery, "discoverAgents").mockResolvedValue({ agents: [...agents], projectAgentsDir: null });
}

function singleResult(options: ExecutorOptions, overrides: Partial<SingleResult> = {}): SingleResult {
	return {
		index: options.index,
		id: options.id,
		agent: options.agent.name,
		agentSource: options.agent.source,
		task: options.task,
		assignment: options.assignment,
		description: options.description,
		exitCode: 0,
		output: "ok",
		stderr: "",
		truncated: false,
		durationMs: 1,
		tokens: 0,
		requests: 0,
		...overrides,
	};
}

function spyRun(
	impl: (options: ExecutorOptions) => Promise<SingleResult> | SingleResult = options => singleResult(options),
) {
	return vi.spyOn(taskExecutor, "runSubprocess").mockImplementation(async options => impl(options));
}

function progress(options: ExecutorOptions, overrides: Partial<AgentProgress> = {}): AgentProgress {
	return {
		index: options.index,
		id: options.id,
		agent: options.agent.name,
		agentSource: options.agent.source,
		status: "running",
		task: options.task,
		assignment: options.assignment,
		description: options.description,
		recentTools: [],
		recentOutput: [],
		toolCount: 0,
		tokens: 0,
		requests: 0,
		cost: 0,
		durationMs: 0,
		...overrides,
	};
}

function spyOverlapBarrier(count: number): { maxInFlight: () => number } {
	let inFlight = 0;
	let maxInFlight = 0;
	const saturated = Promise.withResolvers<void>();
	spyRun(async options => {
		maxInFlight = Math.max(maxInFlight, ++inFlight);
		if (inFlight === count) saturated.resolve();
		try {
			await saturated.promise;
			return singleResult(options, { output: options.assignment ?? "" });
		} finally {
			inFlight--;
		}
	});
	return { maxInFlight: () => maxInFlight };
}

interface EvalEnv {
	session: ToolSession;
	sessionFile: string;
	cwd: string;
	sessionId: string;
}

function evalEnv(sessionSettings?: Settings): EvalEnv {
	const tempDir = TempDir.createSync("omp-eval-agent-");
	tempDirs.push(tempDir);
	const sessionFile = path.join(tempDir.path(), "session.jsonl");
	const artifactsDir = sessionFile.slice(0, -6);
	const session = makeSession({
		cwd: tempDir.path(),
		sessionFile,
		artifactsDir,
		settings: sessionSettings,
		outputManager: new AgentOutputManager(() => artifactsDir),
	});
	return { session, sessionFile, cwd: tempDir.path(), sessionId: `eval:${crypto.randomUUID()}` };
}

describe("runEvalAgent", () => {
	it("resolves the default agent, overrides, and the first allowed spawn", async () => {
		mockAgents();
		const runSpy = spyRun(options => singleResult(options, { output: options.agent.name }));
		const session = makeSession();

		expect((await runEvalAgentAndWait({ prompt: "hello" }, { session })).text).toBe("task");
		expect((await runEvalAgentAndWait({ prompt: "hello", agent: "reviewer" }, { session })).text).toBe("reviewer");
		const restricted = makeSession({ spawns: "reviewer,task" });
		expect((await runEvalAgentAndWait({ prompt: "hello" }, { session: restricted })).text).toBe("reviewer");
		expect(runSpy.mock.calls.map(([options]) => options.agent.name)).toEqual(["task", "reviewer", "reviewer"]);
	});

	it.each([
		{
			agents: [taskAgent],
			args: { prompt: "hello", agent: "missing" },
			spawns: "*",
			error: 'Unknown agent "missing"',
		},
		{ agents: [taskAgent, reviewerAgent], args: { prompt: "hello" }, spawns: "", error: "spawns disabled" },
		{
			agents: [taskAgent, reviewerAgent],
			args: { prompt: "hello", agent: "task" },
			spawns: "reviewer",
			error: "Allowed: reviewer",
		},
	])("rejects with $error", async ({ agents, args, spawns, error }) => {
		mockAgents(agents);
		const runSpy = spyRun();
		await expect(runEvalAgentAndWait(args, { session: makeSession({ spawns }) })).rejects.toThrow(error);
		expect(runSpy).not.toHaveBeenCalled();
	});

	it("honors task.maxRecursionDepth without an eval-specific ceiling", async () => {
		mockAgents();
		const runSpy = spyRun();
		const capped = makeSession({ settings: settings({ "task.maxRecursionDepth": 0 }) });
		await expect(runEvalAgentAndWait({ prompt: "hello" }, { session: capped })).rejects.toThrow("maximum depth is 0");
		const unlimited = makeSession({ depth: 3, settings: settings({ "task.maxRecursionDepth": -1 }) });
		await runEvalAgentAndWait({ prompt: "hello" }, { session: unlimited });
		expect(runSpy).toHaveBeenCalledTimes(1);
	});

	it("runs plan-mode eval agents with an attenuated policy", async () => {
		mockAgents([{ ...taskAgent, tools: ["ast_grep", "write"] }]);
		const runSpy = spyRun();

		await expect(
			runEvalAgentAndWait({ prompt: "hello" }, { session: makeSession({ planMode: true }) }),
		).resolves.toMatchObject({ text: "ok" });
		expect(runSpy.mock.calls[0]?.[0].agent.tools).toEqual(["read", "grep", "glob", "web_search", "ast_grep"]);
		expect(runSpy.mock.calls[0]?.[0].agent.spawns).toBeUndefined();
		await expect(
			runEvalAgentAndWait({ prompt: "unsafe", isolated: true }, { session: makeSession({ planMode: true }) }),
		).rejects.toThrow("isolation, apply, and merge controls are unavailable in plan mode");
		expect(runSpy).toHaveBeenCalledTimes(1);
	});

	it("passes parent execution options and only sets outputSchema when schema is supplied", async () => {
		mockAgents();
		const runSpy = spyRun();
		const abortController = new AbortController();
		const schema = { type: "object", properties: { ok: { type: "boolean" } } };
		const session = makeSession({
			depth: 2,
			activeModel: "p/current",
			settings: settings({ "task.maxRecursionDepth": -1 }),
		});

		await runEvalAgentAndWait(
			{ prompt: " hello ", label: "My Agent", schema },
			{ session, signal: abortController.signal },
		);
		await runEvalAgentAndWait({ prompt: "plain" }, { session });

		const [first, second] = runSpy.mock.calls.map(([options]) => options);
		expect(first?.signal).not.toBe(abortController.signal);
		expect(first?.signal?.aborted).toBe(false);
		expect(first).toMatchObject({
			taskDepth: 2,
			parentActiveModelPattern: "p/current",
			outputSchema: schema,
			outputSchemaOverridesAgent: true,
			assignment: "hello",
			description: "My Agent",
			// No per-call override: the agent's own frontmatter model applies.
			modelOverride: ["p/current"],
			enableLsp: true,
			enableIrc: true,
			keepAlive: true,
		});
		expect(second?.outputSchema).toBeUndefined();
		expect(second?.outputSchemaOverridesAgent).toBeUndefined();
	});

	it("routes an agent() model above a pinned agent in eval-only mode", async () => {
		mockAgents();
		const runSpy = spyRun();
		const session = makeSession({ settings: settings({ "task.perCallModel": "eval" }) });
		await runEvalAgentAndWait({ prompt: "work", agent: "reviewer", model: "p/requested:high" }, { session });
		expect(runSpy.mock.calls[0]?.[0]?.modelOverride).toEqual(["p/requested:high"]);
	});

	it.each([
		// The gate wins over the selector check, so an invalid selector still reports the disabled gate.
		{ mode: "off", model: "@smol", error: /task\.perCallModel: off/ },
		{ mode: "on", model: "default", error: /invalid `model`/ },
		// The argument schema accepts only a string, so a candidate array never reaches preflight.
		{ mode: "on", model: ["p/preferred:high", "p/alternative"], error: /model must be a string/ },
	])("rejects agent() model $model under $mode before dispatch", async ({ mode, model, error }) => {
		mockAgents();
		const runSpy = spyRun();
		const session = makeSession({ settings: settings({ "task.perCallModel": mode }) });
		await expect(runEvalAgent({ prompt: "work", agent: "reviewer", model }, { session })).rejects.toThrow(error);
		expect(runSpy).not.toHaveBeenCalled();
	});

	it.each(["", "   "])("treats a blank agent() model (%p) as omitted", async model => {
		mockAgents();
		const runSpy = spyRun();
		const session = makeSession({ activeModel: "p/current", settings: settings({ "task.perCallModel": "off" }) });

		await runEvalAgentAndWait({ prompt: "work", model }, { session });

		expect(runSpy.mock.calls[0]?.[0]?.modelOverride).toEqual(["p/current"]);
		expect(runSpy.mock.calls[0]?.[0]?.perCallModelGrants).toBeUndefined();
	});

	it("returns host-parsed data for caller, agent, and inherited schemas", async () => {
		const agentSchema = { type: "object" };
		const sessionSchema = { type: "object" };
		const callerSchema = { type: "object" };
		mockAgents([taskAgent, { ...reviewerAgent, name: "structured", output: agentSchema }]);
		const runSpy = spyRun(options => {
			const source = options.outputSchemaOverridesAgent
				? "caller"
				: options.agent.name === "structured"
					? "agent"
					: "session";
			const structuredOutput: StructuredSubagentOutput = {
				source,
				mode: options.outputSchemaMode ?? "permissive",
				status: "valid",
				data: { source },
			};
			return singleResult(options, { output: "not JSON", structuredOutput });
		});
		const run = (args: object) =>
			runEvalAgentAndWait(args, { session: makeSession({ outputSchema: sessionSchema }) });

		const caller = await run({ prompt: "caller", schema: callerSchema, schemaMode: "strict" });
		expect(caller.data).toEqual({ source: "caller" });
		expect(caller.details).toMatchObject({ schemaSource: "caller", schemaMode: "strict", schemaStatus: "valid" });
		expect((await run({ prompt: "agent", agent: "structured" })).data).toEqual({ source: "agent" });
		expect((await run({ prompt: "session" })).data).toEqual({ source: "session" });
		expect(runSpy.mock.calls.map(([options]) => options.outputSchema)).toEqual([
			callerSchema,
			agentSchema,
			sessionSchema,
		]);
	});

	it("registers temp artifact dirs for in-memory handle results so agent URLs resolve", async () => {
		mockAgents();
		spyRun(async options => {
			if (!options.artifactsDir) throw new Error("artifactsDir missing");
			await Bun.write(path.join(options.artifactsDir, `${options.id}.md`), "recoverable output");
			return singleResult(options, { output: "recoverable output" });
		});

		const result = await runEvalAgentAndWait({ prompt: "hello", handle: true }, { session: makeSession() });
		const resource = await new AgentProtocolHandler().resolve(new URL(`agent://${result.details.id}`) as never);

		expect(resource.content).toBe("recoverable output");
	});

	it("retains eval subagents for handle follow-up", async () => {
		mockAgents();
		const order: string[] = [];
		const cleanupSession = {
			prepareForHeadlessAdvisorDrain: () => order.push("prepare"),
			waitForAdvisorCatchup: async () => order.push("catchup") > 0,
			dispose: async () => order.push("dispose"),
		} as unknown as AgentSession;
		spyRun(async options => {
			AgentRegistry.global().register({
				id: options.id,
				displayName: options.id,
				kind: "sub",
				session: cleanupSession,
				status: "idle",
			});
			await taskExecutor.finalizeSubagentLifecycle({
				id: options.id,
				session: cleanupSession,
				aborted: false,
				keepAlive: options.keepAlive !== false,
				isolated: options.worktree !== undefined,
				agentIdleTtlMs: 0,
				maxIdleAgents: 0,
				reviveSession: null,
			});
			return singleResult(options);
		});

		await runEvalAgentAndWait({ prompt: "hello", label: "Cleanup" }, { session: makeSession() });

		expect(order).toEqual([]);
		expect(AgentRegistry.global().get("Cleanup")?.status).toBe("idle");
		expect(
			AgentRegistry.global()
				.listVisibleTo("Main")
				.map(ref => ref.id),
		).toContain("Cleanup");
	});

	it("maps a successful subagent result", async () => {
		mockAgents();
		spyRun(options => singleResult(options, { id: "0-EvalAgent", output: "done", resolvedModel: "p/model" }));
		expect(await runEvalAgentAndWait({ prompt: "hello" }, { session: makeSession() })).toEqual({
			text: "done",
			details: { agent: "task", id: "0-EvalAgent", model: "p/model", structured: false },
		});
	});

	// #2006: a runtime-limit abort leaves stderr empty; `??` stopped at "" and shipped an empty
	// error, so Python surfaced the generic `bridge call '__agent__' failed`.
	it.each([
		{ result: { stderr: "stderr", error: "boom" }, message: "boom" },
		{
			result: { aborted: true, abortReason: "Subagent runtime limit exceeded (task.maxRuntimeMs=900000)" },
			message: "Subagent runtime limit exceeded (task.maxRuntimeMs=900000)",
		},
		{
			result: { stderr: "   ", error: "   ", aborted: true, abortReason: "Cancelled by caller" },
			message: "Cancelled by caller",
		},
		{ result: {}, message: "agent() subagent 'task' failed." },
	])("surfaces failure message $message", async ({ result, message }) => {
		mockAgents();
		spyRun(options => singleResult(options, { exitCode: 1, output: "", stderr: "", ...result }));
		await expect(runEvalAgentAndWait({ prompt: "fail" }, { session: makeSession() })).rejects.toThrow(message);
	});

	it("retains settled agent handles across job eviction for 30 minutes and isolates owners", async () => {
		mockAgents();
		const tempDir = TempDir.createSync("omp-eval-agent-retention-");
		tempDirs.push(tempDir);
		const sessionFile = path.join(tempDir.path(), "session.jsonl");
		const artifactsDir = sessionFile.slice(0, -6);
		await fs.mkdir(artifactsDir, { recursive: true });
		vi.useFakeTimers();

		const manager = new AsyncJobManager({ consumedResultEvictionMs: 30_000 });
		jobManagers.add(manager);
		const deliveredIds = new Set<string>();
		const deliveriesSettled = Promise.withResolvers<void>();
		manager.registerDeliverySink("Main", jobId => {
			deliveredIds.add(jobId);
		});
		manager.onDeliverySettled(() => {
			if (deliveredIds.size === 2) deliveriesSettled.resolve();
		});

		const session: ToolSession = {
			...makeSession({
				cwd: tempDir.path(),
				sessionFile,
				artifactsDir,
				outputManager: new AgentOutputManager(() => artifactsDir),
			}),
			asyncJobManager: manager,
			getAgentId: () => "Main",
		};
		const foreignSession: ToolSession = {
			...session,
			getAgentId: () => "Other",
		};

		const cancelStarted = Promise.withResolvers<void>();
		const secondStarted = Promise.withResolvers<void>();
		const releaseSecond = Promise.withResolvers<void>();
		spyRun(async options => {
			switch (options.assignment) {
				case "structured-first":
					return singleResult(options, {
						output: "narrative not JSON",
						structuredOutput: {
							source: "caller",
							mode: "permissive",
							status: "valid",
							data: { status: "ready" },
						},
					});
				case "failed-first":
					return singleResult(options, {
						exitCode: 1,
						output: "",
						stderr: "first failed",
						error: "first failed",
					});
				case "cancelled-first": {
					const aborted = Promise.withResolvers<void>();
					if (options.signal?.aborted) aborted.resolve();
					else options.signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
					cancelStarted.resolve();
					await aborted.promise;
					return singleResult(options, {
						exitCode: 1,
						output: "",
						stderr: "",
						aborted: true,
						abortReason: "Cancelled by eval handle",
					});
				}
				default:
					options.signal?.addEventListener("abort", () => releaseSecond.resolve(), { once: true });
					secondStarted.resolve();
					await releaseSecond.promise;
					return singleResult(options, { output: "second done" });
			}
		});

		try {
			const structured = await runEvalAgent({ prompt: "structured-first", schema: objectSchema }, { session });
			const failed = await runEvalAgent({ prompt: "failed-first" }, { session });
			const cancelled = await runEvalAgent({ prompt: "cancelled-first" }, { session });
			const second = await runEvalAgent({ prompt: "running-second" }, { session });

			await cancelStarted.promise;
			await secondStarted.promise;
			expect(runEvalCancel({ item: { kind: "agent", id: cancelled.id } }, { session })).toEqual({
				cancelled: true,
			});
			await manager.getJob(cancelled.id)?.promise;
			await deliveriesSettled.promise;

			// Auto-delivered jobs evict after consumedResultEvictionMs (30s); unconsumed cancelled jobs evict at 5m.
			vi.advanceTimersByTime(30_000);
			expect(manager.getJob(structured.id)).toBeUndefined();
			expect(manager.getJob(failed.id)).toBeUndefined();
			vi.advanceTimersByTime(5 * 60 * 1000);
			expect(manager.getJob(cancelled.id)).toBeUndefined();
			expect(manager.getJob(second.id)?.status).toBe("running");

			expect(runEvalStatus({ item: { kind: "agent", id: structured.id } }, { session })).toEqual({
				kind: "agent",
				id: structured.id,
				status: "completed",
				text: "narrative not JSON",
				data: { status: "ready" },
			});
			expect(runEvalStatus({ item: { kind: "agent", id: failed.id } }, { session })).toEqual({
				kind: "agent",
				id: failed.id,
				status: "failed",
				error: "first failed",
			});
			expect(runEvalStatus({ item: { kind: "agent", id: cancelled.id } }, { session })).toEqual({
				kind: "agent",
				id: cancelled.id,
				status: "cancelled",
				error: "Cancelled by eval handle",
			});
			expect(runEvalCancel({ item: { kind: "agent", id: structured.id } }, { session })).toEqual({
				cancelled: false,
			});
			expect(() =>
				runEvalStatus({ item: { kind: "agent", id: structured.id } }, { session: foreignSession }),
			).toThrow("unknown agent handle");

			const waitPromise = runEvalWait(
				{
					items: [structured, failed, cancelled, second].map(handle => ({
						kind: "agent" as const,
						id: handle.id,
					})),
				},
				{ session },
			);
			releaseSecond.resolve();
			const waited = await waitPromise;
			expect(waited.items).toEqual([
				{
					kind: "agent",
					id: structured.id,
					status: "completed",
					text: "narrative not JSON",
					data: { status: "ready" },
				},
				{
					kind: "agent",
					id: failed.id,
					status: "failed",
					error: "first failed",
				},
				{
					kind: "agent",
					id: cancelled.id,
					status: "cancelled",
					error: "Cancelled by eval handle",
				},
				{
					kind: "agent",
					id: second.id,
					status: "completed",
					text: "second done",
				},
			]);
			expect(manager.isJobResultConsumed(second.id)).toBe(true);

			// Retention expires 30 minutes after each handle's own settlement.
			vi.advanceTimersByTime(24 * 60 * 1000);
			expect(runEvalStatus({ item: { kind: "agent", id: structured.id } }, { session }).status).toBe("completed");
			vi.advanceTimersByTime(30_001);
			expect(() => runEvalStatus({ item: { kind: "agent", id: structured.id } }, { session })).toThrow(
				"unknown agent handle",
			);
			expect(runEvalStatus({ item: { kind: "agent", id: second.id } }, { session })).toMatchObject({
				status: "completed",
				text: "second done",
			});
			vi.advanceTimersByTime(6 * 60 * 1000);
			expect(() => runEvalStatus({ item: { kind: "agent", id: second.id } }, { session })).toThrow(
				"unknown agent handle",
			);
		} finally {
			releaseSecond.resolve();
		}
	});

	it("reports status when snapshot capture runs after the job row was evicted", async () => {
		mockAgents();
		spyRun(options => singleResult(options, { output: "done" }));
		const captureGate = Promise.withResolvers<void>();
		// A stalled capture fetch: the registration-time projection stays
		// "running" and its settle callback runs only after the row is gone,
		// the way a busy eval worker misses its capture window on main. The
		// capture then deletes the handle entry, leaving only the evicted
		// record to answer status/cancel.
		class DelayedCaptureManager extends AsyncJobManager {
			captured = false;
			override getJob(id: string): AsyncJob | undefined {
				const job = super.getJob(id);
				if (!job || this.captured) return job;
				this.captured = true;
				return { ...job, status: "running", promise: captureGate.promise };
			}
		}
		const manager = new DelayedCaptureManager({ consumedResultEvictionMs: 0 });
		jobManagers.add(manager);
		const session: ToolSession = {
			...makeSession(),
			asyncJobManager: manager,
			getAgentId: () => "Main",
		};
		const handle = await runEvalAgent({ prompt: "hello" }, { session });
		await AsyncJobManager.prototype.getJob.call(manager, handle.id)?.promise;
		manager.consumeJobResults([handle.id]);
		const deadline = Date.now() + 2_000;
		while (AsyncJobManager.prototype.getJob.call(manager, handle.id)) {
			if (Date.now() >= deadline) throw new Error("Timed out waiting for job eviction");
			await Bun.sleep(2);
		}
		captureGate.resolve();
		await Bun.sleep(10);
		expect(manager.getEvictedJob(handle.id, { ownerId: "Main" })?.reason).toBe("expired");
		expect(runEvalStatus({ item: { kind: "agent", id: handle.id } }, { session })).toMatchObject({
			status: "completed",
		});
		expect(runEvalCancel({ item: { kind: "agent", id: handle.id } }, { session })).toEqual({ cancelled: false });
	});

	it("clears retained agent handles on owning AgentSession reset without affecting other sessions", async () => {
		mockAgents();
		spyRun(options => singleResult(options, { output: "done" }));

		const manager = new AsyncJobManager({ retentionMs: 0 });
		jobManagers.add(manager);
		const authStorage = await AuthStorage.create(":memory:");
		const isolatedSettings = settings();
		const modelRegistry = new ModelRegistry(authStorage, undefined, { settings: isolatedSettings });
		const makeAgent = () =>
			new Agent({
				getApiKey: () => "test-token",
				initialState: { model: createMockModel(), systemPrompt: ["Test"], tools: [] },
				convertToLlm,
				streamFn: createMockModel().stream,
			});
		const primarySession = new AgentSession({
			agent: makeAgent(),
			sessionManager: SessionManager.inMemory(),
			settings: isolatedSettings,
			modelRegistry,
			agentId: "Main",
			asyncJobManager: manager,
		});
		const secondarySession = new AgentSession({
			agent: makeAgent(),
			sessionManager: SessionManager.inMemory(),
			settings: isolatedSettings,
			modelRegistry,
			agentId: "Main",
		});

		try {
			const toolSession: ToolSession = {
				...makeSession({ settings: isolatedSettings }),
				asyncJobManager: manager,
				getAgentId: () => primarySession.getAgentId() ?? "Main",
			};
			const settled = Promise.withResolvers<void>();
			manager.onJobSettled(() => settled.resolve());
			const handle = await runEvalAgent({ prompt: "hello" }, { session: toolSession });
			await settled.promise;
			expect(manager.getJob(handle.id)).toBeUndefined();
			expect(runEvalStatus({ item: { kind: "agent", id: handle.id } }, { session: toolSession }).status).toBe(
				"completed",
			);

			// Disposing a secondary session without a scoped manager must not clear the primary session's handles.
			await secondarySession.dispose();
			expect(runEvalStatus({ item: { kind: "agent", id: handle.id } }, { session: toolSession }).status).toBe(
				"completed",
			);

			await primarySession.newSession();
			expect(() => runEvalStatus({ item: { kind: "agent", id: handle.id } }, { session: toolSession })).toThrow(
				"unknown agent handle",
			);
		} finally {
			await secondarySession.dispose();
			await primarySession.dispose();
			authStorage.close();
		}
	});
});

describe("agent() through eval runtimes", () => {
	// One shared JS worker backs the JavaScript cells; each run still threads its own ToolSession.
	const sharedJsSessionId = "agent-bridge-shared-js";

	afterAll(async () => {
		await disposeAllVmContexts();
		await disposeAllKernelSessions();
	});

	const runtimes = {
		js: (env: EvalEnv, code: string) =>
			executeJs(code, {
				cwd: env.cwd,
				sessionId: sharedJsSessionId,
				session: env.session,
				sessionFile: env.sessionFile,
			}),
		py: (env: EvalEnv, code: string) =>
			executePython(code, {
				cwd: env.cwd,
				sessionId: env.sessionId,
				sessionFile: env.sessionFile,
				kernelMode: "per-call",
				toolSession: env.session,
			}),
	};

	/** Runs a cell that prints/returns one JSON value; undefined when the Python kernel is unavailable. */
	async function runCell(lang: keyof typeof runtimes, code: string, env = evalEnv()): Promise<unknown> {
		const result = await runtimes[lang](env, code);
		if (lang === "py" && result.exitCode === undefined && result.cancelled) {
			expect(result.output).toBe("");
			return undefined;
		}
		expect(result.exitCode).toBe(0);
		return JSON.parse(result.output.trim());
	}

	const exposeCode = {
		js: [
			'const plain = await agent("hi");',
			'const structured = await agent("json", { schema: { type: "object" } });',
			'const node = await agent("handle", { schema: { type: "object" } });',
			"const [text, data, nodeData] = await wait([plain, structured, node]);",
			"return JSON.stringify({ text, data, node: { data: nodeData, handle: node.handle, id: node.id } });",
		].join("\n"),
		py: [
			"import json",
			'plain = agent("hi")',
			'structured = agent("structured", schema={"type": "object"})',
			'node = agent("handle", schema={"type": "object"})',
			"text, data, node_data = wait([plain, structured, node])",
			'print(json.dumps({"text": text, "data": data, "node": {"data": node_data, "handle": node.handle, "id": node.id}}))',
		].join("\n"),
	};

	it.each(["js", "py"] as const)("exposes agent() in %s and returns host-parsed structured data", async lang => {
		mockAgents();
		spyRun(options =>
			singleResult(options, {
				output: options.outputSchema ? "not JSON" : "hello from agent",
				structuredOutput: options.outputSchema
					? {
							source: "caller",
							mode: options.outputSchemaMode ?? "permissive",
							status: "valid",
							data: { ok: true },
						}
					: undefined,
			}),
		);
		const output = (await runCell(lang, exposeCode[lang])) as
			| { text: string; data: unknown; node: { data: unknown; handle: string; id: string } }
			| undefined;
		if (!output) return;
		expect(output.text).toBe("hello from agent");
		expect(output.data).toEqual({ ok: true });
		expect(output.node.data).toEqual({ ok: true });
		expect(output.node.handle).toBe(`agent://${output.node.id}`);
	});

	it.each([
		{
			lang: "js" as const,
			code: 'const h = await agent("hello"); const value = await wait([h.id]); let error; try { await wait(["not-owned"]); } catch (e) { error = e.message; } return JSON.stringify({ value, error });',
		},
		{
			lang: "py" as const,
			code: 'import json\nh = agent("hello")\nvalue = wait([h.id])\ntry:\n    wait(["not-owned"])\nexcept Exception as e:\n    error = str(e)\nprint(json.dumps({"value": value, "error": error}))',
		},
	])("waits for an existing $lang agent by displayed id and rejects unknown ids", async ({ lang, code }) => {
		mockAgents();
		spyRun(options => singleResult(options, { output: "done" }));
		const output = (await runCell(lang, code)) as { value: string[]; error: string } | undefined;
		if (!output) return;
		expect(output.value).toEqual(["done"]);
		expect(output.error).toContain("unknown agent handle");
	});

	it.each([
		{
			lang: "js" as const,
			code: 'return JSON.stringify(await wait(["a", "b", "c", "d"].map(name => agent(name))));',
		},
		{ lang: "py" as const, code: 'import json\nprint(json.dumps(wait([agent(n) for n in ["a", "b", "c", "d"]])))' },
	])("runs $lang agent handles concurrently and returns results in input order", async ({ lang, code }) => {
		mockAgents();
		const overlap = spyOverlapBarrier(4);
		const output = await runCell(lang, code);
		if (!output) return;
		expect(output).toEqual(["a", "b", "c", "d"]);
		expect(overlap.maxInFlight()).toBe(4);
	});

	it("waits for a separately spawned task by name without exposing another owner's task", async () => {
		const env = evalEnv();
		env.session.getAgentId = () => "Main";
		const manager = env.session.asyncJobManager!;
		manager.publishCompleted(
			"task",
			"OwnWorker",
			{ text: "delivered" },
			{ id: "OwnWorker", agentId: "OwnWorker", ownerId: "Main" },
		);
		manager.publishCompleted(
			"task",
			"ForeignWorker",
			{ text: "private" },
			{ id: "ForeignWorker", agentId: "ForeignWorker", ownerId: "Other" },
		);
		const output = await runCell(
			"js",
			'const value = await wait(["OwnWorker"]); let error; try { await wait(["ForeignWorker"]); } catch (e) { error = e.message; } return JSON.stringify({value, error});',
			env,
		);
		expect(output).toEqual({ value: ["delivered"], error: expect.stringContaining("unknown agent handle") });
	});

	it("propagates handle failures or returns them in place when requested", async () => {
		mockAgents();
		spyRun(options =>
			options.assignment === "bad"
				? singleResult(options, { exitCode: 1, output: "", stderr: "boom", error: "boom" })
				: singleResult(options, { output: options.assignment ?? "" }),
		);
		const output = await runCell(
			"js",
			[
				"let raised;",
				'try { await wait([agent("ok"), agent("bad")]); } catch (error) { raised = error.message; }',
				'const second = await wait([agent("ok"), agent("bad")], { raiseErrors: false });',
				"return JSON.stringify({ raised, values: [second[0], second[1].message] });",
			].join("\n"),
		);
		expect(output).toEqual({ raised: "boom", values: ["ok", "boom"] });
	});

	it.each([
		{
			lang: "js" as const,
			code: [
				'const bad = await agent("bad");',
				'const slow = await agent("slow");',
				"while (!(await bad.done())) await Bun.sleep(5);",
				"let timeoutName;",
				"try {",
				"    await wait([bad, slow], { timeout: 0.05 });",
				"} catch (error) {",
				"    timeoutName = error.name;",
				"}",
				"await Bun.sleep(50);",
				"let waitError;",
				"try {",
				"    await wait([bad]);",
				"} catch (error) {",
				"    waitError = error.message;",
				"}",
				"const collected = await wait([bad], { raiseErrors: false });",
				"let handleError;",
				"try {",
				"    await bad.wait();",
				"} catch (error) {",
				"    handleError = error.message;",
				"}",
				"return JSON.stringify({ badId: bad.id, timeoutName, waitError, collectedError: collected[0].message, handleError });",
			].join("\n"),
		},
		{
			lang: "py" as const,
			code: [
				"import json, time",
				'bad = agent("bad")',
				'slow = agent("slow")',
				"while not bad.done():",
				"    time.sleep(0.005)",
				"try:",
				"    wait([bad, slow], timeout=0.05)",
				"except TimeoutError as error:",
				"    timeout_name = type(error).__name__",
				"time.sleep(0.05)",
				"try:",
				"    wait([bad])",
				"except Exception as error:",
				"    wait_error = str(error)",
				"collected = wait([bad], raise_errors=False)",
				"try:",
				"    bad.wait()",
				"except Exception as error:",
				"    handle_error = str(error)",
				'print(json.dumps({"badId": bad.id, "timeoutName": timeout_name, "waitError": wait_error, "collectedError": str(collected[0]), "handleError": handle_error}))',
			].join("\n"),
		},
	])("preserves a settled failure across a timeout and eviction in $lang", async ({ lang, code }) => {
		const env = evalEnv();
		const manager = new AsyncJobManager({ retentionMs: 5_000, consumedResultEvictionMs: 0 });
		jobManagers.add(manager);
		env.session.asyncJobManager = manager;
		env.session.getAgentId = () => "Main";
		const consumedIds: string[] = [];
		const origConsume = manager.consumeJobResults.bind(manager);
		vi.spyOn(manager, "consumeJobResults").mockImplementation(ids => {
			consumedIds.push(...ids);
			const count = origConsume(ids);
			releaseAgentHandles("Main", manager);
			return count;
		});
		const slowGate = Promise.withResolvers<void>();
		mockAgents();
		spyRun(async options => {
			if (options.assignment === "bad") {
				return singleResult(options, { exitCode: 1, output: "", stderr: "boom", error: "boom" });
			}
			const onAbort = () => slowGate.resolve();
			if (options.signal?.aborted) onAbort();
			else options.signal?.addEventListener("abort", onAbort, { once: true });
			try {
				await slowGate.promise;
			} finally {
				options.signal?.removeEventListener("abort", onAbort);
			}
			return singleResult(options, { output: "slow-done" });
		});
		try {
			const output = (await runCell(lang, code, env)) as
				| { badId: string; timeoutName: string; waitError: string; collectedError: string; handleError: string }
				| undefined;
			if (!output) return;
			expect(output).toEqual({
				badId: output.badId,
				timeoutName: "TimeoutError",
				waitError: "boom",
				collectedError: "boom",
				handleError: "boom",
			});
			expect(consumedIds).toContain(output.badId);
			expect(manager.getJob(output.badId)).toBeUndefined();
			// The evicted row still answers status with its terminal state, so the
			// repeated handle.wait() calls above could only throw "boom" from the
			// failure cached on the handle, not from a fresh result snapshot.
			expect(runEvalStatus({ item: { kind: "agent", id: output.badId } }, { session: env.session })).toMatchObject({
				status: "failed",
			});
		} finally {
			slowGate.resolve();
		}
	});

	it("streams the latest enriched agent progress through onStatus before the cell finishes", async () => {
		const env = evalEnv();
		mockAgents();
		const releaseCompletion = Promise.withResolvers<void>();
		spyRun(async options => {
			options.onProgress?.(
				progress(options, { currentTool: "read", lastIntent: "Reading config", toolCount: 4, contextTokens: 5000 }),
			);
			await releaseCompletion.promise;
			options.onProgress?.(
				progress(options, { status: "completed", toolCount: 7, contextTokens: 8000, cost: 0.06, durationMs: 1500 }),
			);
			return singleResult(options, { output: "done" });
		});

		const events: Array<{ op: string; [key: string]: unknown }> = [];
		const result = await executeJs(
			'const handle = await agent("investigate", { label: "Scout" }); await handle.wait();',
			{
				cwd: env.cwd,
				sessionId: sharedJsSessionId,
				session: env.session,
				sessionFile: env.sessionFile,
				onStatus: event => {
					events.push(event);
					if (event.op === "agent" && event.status === "running") releaseCompletion.resolve();
				},
			},
		);
		expect(result.exitCode).toBe(0);

		// Assert the final enriched state, not a timing-dependent event count (#10821).
		const agentEvents = events.filter(event => event.op === "agent");
		const completedIndex = agentEvents.findIndex(event => event.status === "completed");
		expect(completedIndex).toBeGreaterThan(0);
		expect(completedIndex).toBe(agentEvents.length - 1);
		expect(agentEvents.slice(0, completedIndex).every(event => event.status === "running")).toBe(true);
		expect(agentEvents[completedIndex - 1]).toMatchObject({
			currentTool: "read",
			lastIntent: "Reading config",
			toolCount: 4,
		});
		const completed = agentEvents[completedIndex];
		expect(completed).toMatchObject({
			status: "completed",
			toolCount: 7,
			contextTokens: 8000,
			taskPreview: "investigate",
		});
		expect(completed?.cost).toBeCloseTo(0.06);
		expect(typeof completed?.id).toBe("string");

		const displayAgentEvents = result.displayOutputs.filter(
			(output): output is Extract<typeof output, { type: "status" }> =>
				output.type === "status" && output.event.op === "agent",
		);
		expect(displayAgentEvents.at(-1)?.event).toEqual(completed);
	});

	it("pauses the idle watchdog while a quiet or chatty agent() runs past the budget", async () => {
		const { session } = evalEnv(settings({ "task.maxRuntimeMs": 1 }));
		mockAgents();
		const released = Promise.withResolvers<void>();
		const inFlight = Promise.withResolvers<void>();
		let observedMaxRuntimeMs: number | undefined;
		spyRun(async options => {
			observedMaxRuntimeMs = options.maxRuntimeMs;
			// Progress snapshots render as status but must not re-arm the paused watchdog.
			for (let i = 0; i < 20; i++) options.onProgress?.(progress(options, { toolCount: i }));
			inFlight.resolve();
			await released.promise;
			return singleResult(options, { output: "done" });
		});

		const ops: string[] = [];
		vi.useFakeTimers();
		using idle = new IdleTimeout(20);
		const resultPromise = runEvalAgentAndWait(
			{ prompt: "investigate" },
			{
				session,
				signal: idle.signal,
				emitStatus: event => {
					ops.push(event.op);
					if (event.op === EVAL_TIMEOUT_PAUSE_OP) idle.pause();
					if (event.op === EVAL_TIMEOUT_RESUME_OP) idle.resume();
				},
			},
		);

		await inFlight.promise;
		// agent() must not pin the wall-clock cap; the executor inherits task.maxRuntimeMs.
		expect(observedMaxRuntimeMs).toBeUndefined();
		vi.advanceTimersByTime(10_000);
		expect(idle.signal.aborted).toBe(false);

		released.resolve();
		expect((await resultPromise).text).toBe("done");
		expect(ops[0]).toBe(EVAL_TIMEOUT_PAUSE_OP);
		expect(ops.at(-1)).toBe(EVAL_TIMEOUT_RESUME_OP);
		expect(ops).toContain("agent");
		expect(ops.slice(1, -1).every(op => op === "agent")).toBe(true);
		expect(idle.signal.aborted).toBe(false);

		// RESUME re-armed a fresh window; staying idle past it fires the watchdog.
		vi.advanceTimersByTime(idle.idleMs + 5);
		expect(idle.signal.aborted).toBe(true);
	});

	it("interrupting a JavaScript agent() aborts it at once but waits out its critical phase", async () => {
		// Regression: onAbort hard-killed the worker while handleToolCall carried on, so an
		// isolation merge could keep cherry-picking after the cell returned.
		const env = evalEnv();
		mockAgents();
		const order: string[] = [];
		const inFlight = Promise.withResolvers<void>();
		const waiting = Promise.withResolvers<void>();
		const sawAbort = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		spyRun(async options => {
			options.signal?.addEventListener(
				"abort",
				() => {
					order.push("agent-saw-abort");
					sawAbort.resolve();
				},
				{ once: true },
			);
			inFlight.resolve();
			await release.promise;
			order.push("agent-returned");
			return singleResult(options, { output: "merged" });
		});

		const ac = new AbortController();
		const cell = executeJs('const handle = await agent("merge"); return await handle.wait();', {
			cwd: env.cwd,
			sessionId: "agent-bridge-js-interrupt",
			session: env.session,
			sessionFile: env.sessionFile,
			signal: ac.signal,
			onStatus: event => {
				if (event.op === EVAL_TIMEOUT_PAUSE_OP) waiting.resolve();
			},
		}).finally(() => order.push("cell-settled"));

		// Abort only once the cell is parked in handle.wait().
		await inFlight.promise;
		await waiting.promise;
		ac.abort(new Error("external interrupt"));
		await sawAbort.promise;
		for (let i = 0; i < 200; i++) await Promise.resolve();
		expect(order).toEqual(["agent-saw-abort"]);

		release.resolve();
		const result = await cell;
		expect(order).toEqual(["agent-saw-abort", "agent-returned", "cell-settled"]);
		expect(result.cancelled).toBe(true);
	}, 30_000);

	it("preserves settled handles across persistent eval cells after job eviction while siblings still run", async () => {
		mockAgents();
		const runAcrossCells = async (lang: "js" | "py") => {
			const env = evalEnv();
			const manager = new AsyncJobManager({ retentionMs: 0 });
			jobManagers.add(manager);
			env.session.asyncJobManager = manager;
			env.session.getAgentId = () => "Main";

			const settledIds = new Set<string>();
			const fastSettled = Promise.withResolvers<void>();
			const secondStarted = Promise.withResolvers<void>();
			const releaseSecond = Promise.withResolvers<void>();
			manager.onJobSettled(() => {
				if (settledIds.size >= 2) fastSettled.resolve();
			});

			spyRun(async options => {
				if (options.assignment === "first") {
					settledIds.add(options.id);
					return singleResult(options, {
						output: "not JSON",
						structuredOutput: {
							source: "caller",
							mode: "permissive",
							status: "valid",
							data: { status: "ok" },
						},
					});
				}
				if (options.assignment === "bad") {
					settledIds.add(options.id);
					return singleResult(options, { exitCode: 1, output: "", stderr: "boom", error: "boom" });
				}
				options.signal?.addEventListener("abort", () => releaseSecond.resolve(), { once: true });
				secondStarted.resolve();
				await releaseSecond.promise;
				return singleResult(options, { output: "second-ok" });
			});

			try {
				const cellSessionId = `agent-bridge-retained-${lang}-${crypto.randomUUID()}`;
				const firstCell =
					lang === "js"
						? await executeJs(
								[
									'globalThis.first = await agent("first", { schema: { type: "object" } });',
									'globalThis.failed = await agent("bad");',
									'globalThis.second = await agent("second");',
									"return JSON.stringify({ firstId: globalThis.first.id, failedId: globalThis.failed.id, secondId: globalThis.second.id });",
								].join("\n"),
								{
									cwd: env.cwd,
									sessionId: cellSessionId,
									session: env.session,
									sessionFile: env.sessionFile,
								},
							)
						: await executePython(
								[
									"import json",
									'first = agent("first", schema={"type": "object"})',
									'failed = agent("bad")',
									'second = agent("second")',
									'print(json.dumps({"firstId": first.id, "failedId": failed.id, "secondId": second.id}))',
								].join("\n"),
								{
									cwd: env.cwd,
									sessionId: cellSessionId,
									sessionFile: env.sessionFile,
									kernelMode: "session",
									toolSession: env.session,
								},
							);
				if (lang === "py" && firstCell.exitCode === undefined && firstCell.cancelled) {
					return;
				}
				expect(firstCell.exitCode).toBe(0);
				const ids = JSON.parse(firstCell.output.trim()) as {
					firstId: string;
					failedId: string;
					secondId: string;
				};

				await fastSettled.promise;
				await secondStarted.promise;
				expect(manager.getJob(ids.firstId)).toBeUndefined();
				expect(manager.getJob(ids.failedId)).toBeUndefined();
				expect(manager.getJob(ids.secondId)?.status).toBe("running");

				const onStatus = (event: { op: string }) => {
					if (event.op === EVAL_TIMEOUT_PAUSE_OP) releaseSecond.resolve();
				};
				const secondCell =
					lang === "js"
						? await executeJs(
								[
									"const [firstVal, failedErr, secondVal] = await wait([globalThis.first, globalThis.failed, globalThis.second], { raiseErrors: false });",
									"const firstStatus = await globalThis.first.status();",
									"const firstCancelled = await globalThis.first.cancel();",
									"return JSON.stringify({ firstStatus, firstCancelled, firstVal, failedErr: failedErr?.message, secondVal });",
								].join("\n"),
								{
									cwd: env.cwd,
									sessionId: cellSessionId,
									session: env.session,
									sessionFile: env.sessionFile,
									onStatus,
								},
							)
						: await executePython(
								[
									"first_val, failed_err, second_val = wait([first, failed, second], raise_errors=False)",
									"first_status = first.status",
									"first_cancelled = first.cancel()",
									'print(json.dumps({"firstStatus": first_status, "firstCancelled": first_cancelled, "firstVal": first_val, "failedErr": str(failed_err), "secondVal": second_val}))',
								].join("\n"),
								{
									cwd: env.cwd,
									sessionId: cellSessionId,
									sessionFile: env.sessionFile,
									kernelMode: "session",
									toolSession: env.session,
									onStatus,
								},
							);
				expect(secondCell.exitCode).toBe(0);
				expect(JSON.parse(secondCell.output.trim())).toEqual({
					firstStatus: "completed",
					firstCancelled: false,
					firstVal: { status: "ok" },
					failedErr: "boom",
					secondVal: "second-ok",
				});
			} finally {
				releaseSecond.resolve();
			}
		};

		await runAcrossCells("js");
		await runAcrossCells("py");
	});
});

describe("runEvalAgent isolation", () => {
	let prepSpy: Mock<typeof isolationRunner.prepareIsolationContext>;
	beforeEach(() => {
		mockAgents();
		prepSpy = vi.spyOn(isolationRunner, "prepareIsolationContext").mockResolvedValue({ repoRoot: "/repo-root" });
	});

	function isolatedSession(overrides: Record<string, unknown> = {}): ToolSession {
		return makeSession({
			settings: settings({ "task.isolation.enabled": true, "task.isolation.merge": "patch", ...overrides }),
		});
	}

	function mockIsolatedRun(overrides: (agentId: string) => Partial<SingleResult>) {
		return vi
			.spyOn(isolationRunner, "runIsolatedSubprocess")
			.mockImplementation(async opts => singleResult(opts.baseOptions, overrides(opts.agentId)));
	}

	function mockMerge(summary: string, changesApplied = true, hadAnyChanges = true) {
		return vi
			.spyOn(isolationRunner, "mergeIsolatedChanges")
			.mockResolvedValue({ summary, changesApplied, hadAnyChanges, mergedBranchForNestedPatches: false });
	}

	const withPatch = (output: string) => (id: string) => ({ output, patchPath: `/artifacts/${id}.patch` });

	it("rejects isolated=true when task.isolation.enabled is false", async () => {
		const runSpy = spyRun();
		await expect(
			runEvalAgentAndWait({ prompt: "do work", isolated: true }, { session: makeSession() }),
		).rejects.toThrow("task.isolation.enabled; it is currently false");
		expect(prepSpy).not.toHaveBeenCalled();
		expect(runSpy).not.toHaveBeenCalled();
	});

	it("stays non-isolated by default even when task isolation is enabled; isolated=true opts in", async () => {
		const isolatedSpy = mockIsolatedRun(() => ({ output: "isolated-run" }));
		const plainSpy = spyRun(options => singleResult(options, { output: "plain-run" }));
		const mergeSpy = mockMerge("", true, false);

		const defaultResult = await runEvalAgentAndWait({ prompt: "default" }, { session: isolatedSession() });
		expect(isolatedSpy).not.toHaveBeenCalled();
		expect(mergeSpy).not.toHaveBeenCalled();
		expect(defaultResult.details.isolated).toBeUndefined();
		expect(defaultResult.details.changesApplied).toBeUndefined();

		const explicitOn = await runEvalAgentAndWait({ prompt: "on", isolated: true }, { session: isolatedSession() });
		expect(isolatedSpy).toHaveBeenCalledTimes(1);
		expect(plainSpy).toHaveBeenCalledTimes(1);
		expect(mergeSpy).toHaveBeenCalledTimes(1);
		expect(explicitOn.details.isolated).toBe(true);
	});

	it("forwards merge=false as patch mode and passes the worktree cwd through baseOptions", async () => {
		const isolatedSpy = mockIsolatedRun(withPatch("isolated-run"));
		mockMerge("\n\nApplied patches: yes");

		// Branch is the configured merge mode, but `merge: false` must demote to patch.
		const session = isolatedSession({ "task.isolation.merge": "branch" });
		const result = await runEvalAgentAndWait({ prompt: "migration", isolated: true, merge: false }, { session });

		const isolatedCall = isolatedSpy.mock.calls[0]?.[0];
		expect(isolatedCall?.mergeMode).toBe("patch");
		expect(isolatedCall?.baseOptions.cwd).toBe(session.cwd);
		expect(isolatedCall?.context.repoRoot).toBe("/repo-root");
		expect(result.details.patchPath).toMatch(/\.patch$/);
		expect(result.text).toContain("Applied patches: yes");
	});

	it("keeps the timeout paused through baseline capture and merge so the cell can't abort mid-cherry-pick", async () => {
		const ops: string[] = [];
		prepSpy.mockImplementation(async () => {
			ops.push("prepare");
			return {
				repoRoot: "/repo-root",
				baseline: {
					root: {
						repoRoot: "/repo-root",
						headCommit: "HEAD",
						staged: "",
						unstaged: "",
						untracked: [],
						untrackedPatch: "",
					},
					nested: [],
				},
			};
		});
		mockIsolatedRun(withPatch("done"));
		vi.spyOn(isolationRunner, "mergeIsolatedChanges").mockImplementation(async () => {
			ops.push("merge");
			return {
				summary: "\n\nMerged",
				changesApplied: true,
				hadAnyChanges: true,
				mergedBranchForNestedPatches: false,
			};
		});

		await runEvalAgentAndWait(
			{ prompt: "migration", isolated: true },
			{
				session: isolatedSession(),
				emitStatus: event => {
					if (event.op === EVAL_TIMEOUT_PAUSE_OP || event.op === EVAL_TIMEOUT_RESUME_OP) ops.push(event.op);
				},
			},
		);

		const pauseIdx = ops.indexOf(EVAL_TIMEOUT_PAUSE_OP);
		expect(pauseIdx).toBeGreaterThanOrEqual(0);
		expect(ops.indexOf("prepare")).toBeGreaterThan(pauseIdx);
		expect(ops.indexOf("merge")).toBeGreaterThan(ops.indexOf("prepare"));
		expect(ops.lastIndexOf(EVAL_TIMEOUT_RESUME_OP)).toBeGreaterThan(ops.indexOf("merge"));
	});

	it("keeps schema-backed isolated output parseable by moving merge text into details", async () => {
		const structuredOutput = JSON.stringify({ status: "ok" });
		mockIsolatedRun(withPatch(structuredOutput));
		mockMerge("\n\nNo changes to apply.", true, false);

		const result = await runEvalAgentAndWait(
			{ prompt: "structured", isolated: true, schema: objectSchema },
			{ session: isolatedSession() },
		);

		expect(result.text).toBe(structuredOutput);
		expect(result.details.isolationSummary).toBe("No changes to apply.");
	});

	it.each([
		{
			name: "a schema patch apply failure",
			mergeMode: "patch",
			schema: objectSchema,
			result: withPatch(JSON.stringify({ status: "ok" })),
			mergeSummary: "\n\n<system-notification>Patch apply failed: conflict in foo.ts</system-notification>",
			error: /isolated apply failed.*Patch apply failed.*Captured patch preserved at \/artifacts\//s,
		},
		{
			name: "a branch transfer failure before merge runs",
			mergeMode: "branch",
			schema: undefined,
			result: (id: string) => ({
				output: "ran",
				patchPath: `/artifacts/${id}.patch`,
				error: "Merge failed: remote: garbage at end of loose object '4de7bad'",
			}),
			mergeSummary: undefined,
			error: /Merge failed.*garbage at end of loose object.*Captured patch preserved at \/artifacts\//s,
		},
		{
			name: "a non-schema branch merge failure",
			mergeMode: "branch",
			schema: undefined,
			result: (id: string) => ({ output: "ran", branchName: `omp/task/${id}` }),
			mergeSummary:
				"\n\n<system-notification>Branch merge failed: omp/task/x.\nConflict: foo.ts</system-notification>",
			error: /isolated apply failed.*Branch merge failed.*Captured branch preserved as omp\/task\//s,
		},
	])("throws with the preserved artifact on $name", async ({ mergeMode, schema, result, mergeSummary, error }) => {
		mockIsolatedRun(result);
		const mergeSpy = mergeSummary
			? mockMerge(mergeSummary, false, false)
			: vi.spyOn(isolationRunner, "mergeIsolatedChanges");

		const session = isolatedSession({ "task.isolation.merge": mergeMode });
		await expect(runEvalAgentAndWait({ prompt: "scout", isolated: true, schema }, { session })).rejects.toThrow(
			error,
		);
		if (!mergeSummary) expect(mergeSpy).not.toHaveBeenCalled();
	});

	it("persists captured nested patches to a recoverable file before throwing on apply failure", async () => {
		const nestedPatch = "diff --git a/file b/file\n";
		mockIsolatedRun(id => ({
			...withPatch("ran")(id),
			nestedPatches: [{ relativePath: "sub/nested", patch: nestedPatch }],
		}));
		mockMerge("\n\n<system-notification>Patch apply failed: conflict in foo.ts</system-notification>", false, false);

		const error = await runEvalAgentAndWait({ prompt: "scout", isolated: true }, { session: isolatedSession() }).then(
			() => undefined,
			(err: Error) => err,
		);
		const persistedPath = error?.message.match(/([^\s,]+?\.nested-0-sub_nested\.patch)/)?.[1];
		if (!persistedPath) throw new Error(`nested patch path missing from: ${error?.message}`);
		expect(await Bun.file(persistedPath).text()).toBe(nestedPatch);
		await fs.rm(path.dirname(persistedPath), { recursive: true, force: true });
	});

	it("throws schema calls when nested patch application reports a warning", async () => {
		mockIsolatedRun(id => ({
			...withPatch(JSON.stringify({ status: "ok" }))(id),
			nestedPatches: [{ relativePath: "sub/nested", patch: "diff --git a/file b/file\n" }],
		}));
		mockMerge("\n\nApplied patches: yes");
		vi.spyOn(isolationRunner, "applyEligibleNestedPatches").mockResolvedValue(
			"\n\n<system-notification>Some nested repository patches failed to apply.</system-notification>",
		);

		await expect(
			runEvalAgentAndWait(
				{ prompt: "structured", isolated: true, schema: objectSchema },
				{ session: isolatedSession() },
			),
		).rejects.toThrow(
			/nested patch apply failed.*Some nested repository patches failed to apply.*nested-0-sub_nested\.patch/s,
		);
	});

	const nestedPatchPath = "/artifacts/NestedOnly.nested-0-inner.patch";
	it.each([
		{
			name: "the patch artifact",
			mergeMode: "patch",
			result: () => ({ output: "captured", patchPath: "/artifacts/captured.patch" }),
			check: (result: EvalAgentResult) => {
				expect(result.details).toMatchObject({
					isolated: true,
					changesApplied: null,
					patchPath: "/artifacts/captured.patch",
				});
				expect(result.text).toContain("/artifacts/captured.patch");
			},
		},
		{
			name: "the captured branch",
			mergeMode: "branch",
			result: (id: string) => ({ output: "branched", branchName: `omp/task/${id}` }),
			check: (result: EvalAgentResult) => {
				expect(result.details.branchName).toMatch(/^omp\/task\//);
				expect(result.text).toContain("omp/task/");
			},
		},
		{
			name: "branch-mode nested-only patches",
			mergeMode: "branch",
			result: () => ({ output: "nested-only", nestedPatches: [{ relativePath: "nested", patch: "diff\n" }] }),
			check: (result: EvalAgentResult) => {
				expect(result.details.branchName).toBeUndefined();
				expect(result.details.patchPath).toBeUndefined();
				expect(result.details.nestedPatches).toEqual([{ relativePath: "nested", patch: "diff\n" }]);
				expect(result.text).toContain("nested repository");
			},
		},
		{
			name: "each nested patch file instead of an empty root patch",
			mergeMode: "patch",
			result: (id: string) => ({
				output: "nested-only",
				patchPath: `/artifacts/${id}.patch`,
				hasRootChanges: false,
				nestedPatches: [{ relativePath: "inner", patch: "diff --git a/b.txt b/b.txt\n" }],
				nestedPatchPaths: [nestedPatchPath],
			}),
			check: (result: EvalAgentResult) => {
				expect(result.text).toContain(
					"Isolation: changes captured for 1 nested repository (apply=false). Not applied.",
				);
				expect(result.text).toContain(`- nested repository patch: \`${nestedPatchPath}\``);
				expect(result.text).not.toContain("changes captured at");
				expect(result.details.nestedPatchPaths).toEqual([nestedPatchPath]);
			},
		},
	])("skips merge when apply=false and surfaces $name", async ({ mergeMode, result, check }) => {
		mockIsolatedRun(result);
		const mergeSpy = vi.spyOn(isolationRunner, "mergeIsolatedChanges");

		const session = isolatedSession({ "task.isolation.merge": mergeMode });
		const output = await runEvalAgentAndWait({ prompt: "scout", isolated: true, apply: false }, { session });

		expect(mergeSpy).not.toHaveBeenCalled();
		expect(output.text).toContain("apply=false");
		check(output);
	});

	it.each([false, true])("preserves the temp artifacts dir for handle output (apply=%p)", async apply => {
		const rmSpy = vi.spyOn(fs, "rm").mockResolvedValue(undefined);
		mockIsolatedRun(withPatch("captured"));
		if (apply) mockMerge("\n\nApplied");

		const result = await runEvalAgentAndWait(
			{ prompt: "scout", isolated: true, apply },
			{ session: isolatedSession() },
		);

		expect(result.details.patchPath).toMatch(/\.patch$/);
		expect(
			rmSpy.mock.calls.some(([target]) => typeof target === "string" && target.includes("omp-eval-agent-")),
		).toBe(false);
	});
});
