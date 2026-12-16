/**
 * Local task `workerResult` opt-in: refusals before launch, the forced strict
 * built-in contract at dispatch, and the run-outcome gate on the validated
 * report (a transport failure or invalid report is never a worker result).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { finalizeSubprocessOutput, runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { ExecutorOptions } from "@oh-my-pi/pi-coding-agent/task/executor";
import { formatTaskResultSummary } from "@oh-my-pi/pi-coding-agent/task/result-summary";
import type { SingleResult, TaskParams } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import {
	type WorkerResultContract,
	workerResultInstructions,
	workerResultSchema,
} from "@oh-my-pi/pi-coding-agent/worker-result";
import {
	childSessionDefaults,
	executorOptions,
	mockCreateAgentSession,
	sessionEvents,
	taskResult,
	yieldEnd,
} from "../helpers/Ucodingagen10";

const taskAgent: AgentDefinition = {
	name: "task",
	description: "General-purpose task agent",
	systemPrompt: "You are a task agent.",
	source: "bundled",
};

const STATUS: WorkerResultContract = { mode: "status" };

const blocked = {
	status: "blocked" as const,
	summary: "The deploy key is missing.",
	evidence: ["ssh: Permission denied (publickey)"],
	requestedActions: ["Provide a deploy key"],
};

function createSession(settings: Record<string, unknown>, manager?: AsyncJobManager): ToolSession {
	return {
		cwd: "/tmp",
		hasUI: false,
		settings: Settings.isolated(settings),
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getAgentId: () => "ParentA",
		asyncJobManager: manager,
	} as unknown as ToolSession;
}

function firstText(result: { content: Array<{ type: string; text?: string }> }): string {
	const content = result.content.find(part => part.type === "text");
	return content?.type === "text" ? (content.text ?? "") : "";
}

/** Provider errors are terminal assistant messages. A stopped yield turn itself can reject normally. */
function workerRun(id: string, data: unknown, providerError?: string): ExecutorOptions {
	const { emit, subscribe } = sessionEvents();
	mockCreateAgentSession({
		...childSessionDefaults(),
		subscribe,
		getLastAssistantMessage: () =>
			providerError ? { role: "assistant", stopReason: "error", errorMessage: providerError } : undefined,
		prompt: async () => {
			emit(yieldEnd(data));
			return true;
		},
	} as unknown as AgentSession);
	return executorOptions(id, {
		outputSchema: workerResultSchema(STATUS),
		outputSchemaMode: "strict",
		outputSchemaSource: "caller",
		settings: Settings.isolated(),
	});
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("task workerResult request validation", () => {
	beforeEach(() => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [taskAgent], projectAgentsDir: null });
	});

	const base = { task: "Deploy.", solutionSpace: "one fix" };
	it.each([
		[
			{ ...base, workerResult: "status", outputSchema: { type: "object" } },
			"sets both `workerResult` and `outputSchema`",
		],
		[{ ...base, workerResult: "status", schemaMode: "permissive" }, "always validates strictly"],
		[{ ...base, workerResult: "yaml" }, 'invalid `workerResult` "yaml"'],
		[{ ...base, workerResult: { lean4: "True # x" } }, "forbidden syntax"],
		[
			{ ...base, outputSchema: { ...workerResultSchema(STATUS), "x-omp-worker-result": "status" } },
			"reserved `x-omp-worker-result` key",
		],
		[{ ...base, outputSchema: '{"x-omp-worker-result":"status"}' }, "reserved `x-omp-worker-result` key"],
	])("refuses %j before launch", async (params, message) => {
		const run = vi.spyOn(executorModule, "runSubprocess");
		const tool = await TaskTool.create(createSession({ "task.batch": false }));
		const result = await tool.execute("tc-refuse", params as TaskParams);
		expect(result.isError).toBe(true);
		expect(firstText(result)).toContain(message);
		expect(run).not.toHaveBeenCalled();
	});

	it("refuses a bad batch item by its label without launching its siblings", async () => {
		const run = vi.spyOn(executorModule, "runSubprocess");
		const tool = await TaskTool.create(createSession({ "task.batch": true }));
		const result = await tool.execute("tc-refuse-batch", {
			context: "Shared.",
			tasks: [
				{ name: "Alpha", ...base },
				{ name: "Beta", ...base, workerResult: "status", outputSchema: { type: "object" } },
			],
		} as TaskParams);
		expect(firstText(result)).toContain("Task 2 (`Beta`) sets both");
		expect(run).not.toHaveBeenCalled();
	});
});

describe("task workerResult dispatch", () => {
	const managers: AsyncJobManager[] = [];

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [taskAgent], projectAgentsDir: null });
	});

	afterEach(async () => {
		for (const manager of managers.splice(0)) await manager.dispose({ timeoutMs: 1000 });
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	it("forces the built-in strict contract per item, even with task.structured off, and leaves siblings alone", async () => {
		const spawns: ExecutorOptions[] = [];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			spawns.push(options);
			return taskResult(options.id ?? "?");
		});
		const manager = new AsyncJobManager({ onJobComplete: () => {} });
		managers.push(manager);
		const tool = await TaskTool.create(createSession({ "task.batch": true, "task.structured": false }, manager));

		await tool.execute("tc-dispatch", {
			context: "# Goal\nShared.",
			tasks: [
				{ name: "Worker", task: "Deploy.", solutionSpace: "one fix", workerResult: "status" },
				{
					name: "Prover",
					task: "Prove it.",
					solutionSpace: "one proof",
					workerResult: { lean4: "∀ n : Nat, n + 0 = n" },
				},
				{ name: "Plain", task: "Read.", solutionSpace: "one fix" },
			],
		} as TaskParams);
		await Promise.all(["Worker", "Prover", "Plain"].map(id => manager.getJob(id)?.promise));

		const worker = spawns.find(spawn => spawn.id === "Worker");
		expect(worker).toMatchObject({
			outputSchema: workerResultSchema(STATUS),
			outputSchemaMode: "strict",
			outputSchemaSource: "caller",
		});
		expect(worker?.context).toContain("# Goal\nShared.");
		expect(worker?.context).toContain(workerResultInstructions(STATUS));
		const prover = spawns.find(spawn => spawn.id === "Prover");
		const lean: WorkerResultContract = { mode: "lean4", statement: "∀ n : Nat, n + 0 = n" };
		expect(prover).toMatchObject({ outputSchema: workerResultSchema(lean), outputSchemaMode: "strict" });
		expect(prover?.context).toContain(workerResultInstructions(lean));
		const plain = spawns.find(spawn => spawn.id === "Plain");
		expect(plain?.outputSchema).toBeUndefined();
		expect(plain?.context).not.toContain(workerResultInstructions(STATUS));
	});
});

describe("worker report finalization", () => {
	it("delivers a valid blocked report labeled apart from the completed run", async () => {
		const result = await runSubprocess(workerRun("Blocked", blocked));

		expect(result.exitCode).toBe(0);
		expect(result.workerResult).toEqual({ mode: "status", report: blocked });
		expect(result.structuredOutput).toMatchObject({ status: "valid", data: blocked });
		const summary = formatTaskResultSummary(result, { totalDurationMs: 5 });
		expect(summary).toContain('status="completed"');
		expect(summary).toContain('<worker-result mode="status" status="blocked">');
	});

	it.each([
		["a blank summary", { ...blocked, summary: "   " }],
		["a missing requestedActions", { status: "retryable", summary: "Flaky.", evidence: [] }],
		["leanProof outside lean4", { ...blocked, leanProof: { proof: "trivial" } }],
		["an unknown status", { ...blocked, status: "approved" }],
	])("fails the run on %s instead of reporting it", async (_label, data) => {
		const result = await runSubprocess(workerRun("Invalid", data));

		expect(result.exitCode).not.toBe(0);
		expect(result.workerResult).toBeUndefined();
		expect(result.structuredOutput?.status).toBe("invalid");
		expect(formatTaskResultSummary(result, { totalDurationMs: 5 })).not.toContain("<worker-result");
	});

	it("never turns a provider failure after a valid yield into a worker report", async () => {
		const result = await runSubprocess(
			workerRun("Terminated", { ...blocked, status: "completed" }, "529 overloaded_error"),
		);

		expect(result.exitCode).not.toBe(0);
		expect(result.stderr).toContain("529 overloaded_error");
		expect(result.workerResult).toBeUndefined();
	});

	it("never parses a worker report out of prose when the child did not yield", () => {
		const finalized = finalizeSubprocessOutput({
			rawOutput: `\`\`\`json\n${JSON.stringify(blocked)}\n\`\`\``,
			exitCode: 0,
			stderr: "",
			doneAborted: false,
			signalAborted: false,
			yieldItems: undefined,
			outputSchema: workerResultSchema(STATUS),
			outputSchemaMode: "permissive",
			outputSchemaSource: "caller",
		});

		expect(finalized.exitCode).toBe(1);
		expect(finalized.structuredOutput?.status).not.toBe("valid");
	});

	it("rejects an exhausted-retry override even when the persisted mode says permissive", () => {
		const finalized = finalizeSubprocessOutput({
			rawOutput: "",
			exitCode: 0,
			stderr: "",
			doneAborted: false,
			signalAborted: false,
			yieldItems: [{ status: "success", data: { status: "blocked" }, schemaOverridden: true }],
			outputSchema: workerResultSchema(STATUS),
			outputSchemaMode: "permissive",
			outputSchemaSource: "caller",
		});

		expect(finalized.exitCode).toBe(1);
		expect(finalized.structuredOutput).toMatchObject({ mode: "strict", status: "invalid" });
	});

	it("does not label an ordinary run that carries no worker report", () => {
		const summary = formatTaskResultSummary(taskResult("Plain") as SingleResult, { totalDurationMs: 5 });
		expect(summary).not.toContain("<worker-result");
	});
});
