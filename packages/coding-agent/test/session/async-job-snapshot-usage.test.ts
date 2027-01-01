import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { asyncJobSnapshot } from "@oh-my-pi/pi-coding-agent/session/async-job-views";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { Snowflake } from "@oh-my-pi/pi-utils";
import { mockDiscovery, taskSession, testAgent } from "../helpers/Ucodingagen10";

describe("asyncJobSnapshot usage", () => {
	it("snapshots a task's usage from its own agent record and retains usage after settling", async () => {
		const manager = new AsyncJobManager({ onJobComplete: () => {} });
		const done = Promise.withResolvers<string>();
		const reported = Promise.withResolvers<void>();
		const jobId = manager.register(
			"task",
			"Beta",
			async ({ reportProgress }) => {
				await reportProgress("running", {
					progress: [
						{
							id: "Alpha",
							completionPercent: 10,
							tokens: 1000,
							contextTokens: 800,
							contextWindow: 128000,
							cost: 0.01,
						},
						{
							id: "Beta",
							completionPercent: 60,
							tokens: 24598,
							contextTokens: 18400,
							contextWindow: 200000,
							cost: 0.042,
						},
					],
				});
				reported.resolve();
				return done.promise;
			},
			{ ownerId: "main", id: "Beta-2", agentId: "Beta" },
		);
		await reported.promise;

		const running = asyncJobSnapshot(manager, "main").running.find(job => job.id === jobId);
		expect(running?.completionPercent).toBe(60);
		expect(running?.usage).toEqual({
			tokens: 24598,
			contextTokens: 18400,
			contextWindow: 200000,
			cost: 0.042,
		});

		done.resolve("ok");
		await manager.waitForAll();

		const settled = asyncJobSnapshot(manager, "main").recent.find(job => job.id === jobId);
		expect(settled?.completionPercent).toBeUndefined();
		expect(settled?.usage).toEqual({
			tokens: 24598,
			contextTokens: 18400,
			contextWindow: 200000,
			cost: 0.042,
		});
	});

	it("omits usage for non-task bash jobs even if details contain progress", async () => {
		const manager = new AsyncJobManager({ onJobComplete: () => {} });
		const done = Promise.withResolvers<string>();
		const reported = Promise.withResolvers<void>();
		const jobId = manager.register(
			"bash",
			"echo hi",
			async ({ reportProgress }) => {
				await reportProgress("running", {
					progress: [{ id: "bash-1", tokens: 500, cost: 0.001 }],
				});
				reported.resolve();
				return done.promise;
			},
			{ ownerId: "main", id: "bash-1" },
		);
		await reported.promise;

		const running = asyncJobSnapshot(manager, "main").running.find(job => job.id === jobId);
		expect(running?.usage).toBeUndefined();
		expect(running?.completionPercent).toBeUndefined();

		done.resolve("ok");
		await manager.waitForAll();
	});

	it("omits non-finite or missing optional fields and omits usage when tokens is invalid", async () => {
		const manager = new AsyncJobManager({ onJobComplete: () => {} });
		const done = Promise.withResolvers<string>();
		const reported = Promise.withResolvers<void>();
		const partialId = manager.register(
			"task",
			"Partial",
			async ({ reportProgress }) => {
				await reportProgress("running", {
					progress: [
						{
							id: "Partial",
							tokens: 1200,
							contextTokens: Number.NaN,
							contextWindow: Number.POSITIVE_INFINITY,
							cost: undefined,
						},
					],
				});
				reported.resolve();
				return done.promise;
			},
			{ ownerId: "main", id: "Partial", agentId: "Partial" },
		);
		const invalidReported = Promise.withResolvers<void>();
		const invalidId = manager.register(
			"task",
			"Invalid",
			async ({ reportProgress }) => {
				await reportProgress("running", {
					progress: [
						{
							id: "Invalid",
							tokens: Number.NaN,
							contextTokens: 300,
							cost: 0.02,
						},
					],
				});
				invalidReported.resolve();
				return done.promise;
			},
			{ ownerId: "main", id: "Invalid", agentId: "Invalid" },
		);
		await Promise.all([reported.promise, invalidReported.promise]);

		const snapshot = asyncJobSnapshot(manager, "main");
		const partial = snapshot.running.find(job => job.id === partialId);
		expect(partial?.usage).toEqual({ tokens: 1200 });
		expect("contextTokens" in (partial?.usage ?? {})).toBe(false);
		expect("contextWindow" in (partial?.usage ?? {})).toBe(false);
		expect("cost" in (partial?.usage ?? {})).toBe(false);

		const invalid = snapshot.running.find(job => job.id === invalidId);
		expect(invalid?.usage).toBeUndefined();

		done.resolve("ok");
		await manager.waitForAll();
	});

	it("retains usage counters when a task job rejects without a final result", async () => {
		const manager = new AsyncJobManager({ onJobComplete: () => {} });
		const reported = Promise.withResolvers<void>();
		const fail = Promise.withResolvers<void>();
		const jobId = manager.register(
			"task",
			"FailingWorker",
			async ({ reportProgress }) => {
				await reportProgress("running", {
					progress: [
						{
							id: "FailingWorker",
							tokens: 14500,
							contextTokens: 11200,
							contextWindow: 200000,
							cost: 0.031,
						},
					],
				});
				reported.resolve();
				await fail.promise;
				throw new Error("failed without final result");
			},
			{ ownerId: "main", id: "FailingWorker", agentId: "FailingWorker" },
		);
		await reported.promise;
		fail.resolve();
		await manager.waitForAll();

		const settled = asyncJobSnapshot(manager, "main").recent.find(job => job.id === jobId);
		expect(settled?.status).toBe("failed");
		expect(settled?.usage).toEqual({
			tokens: 14500,
			contextTokens: 11200,
			contextWindow: 200000,
			cost: 0.031,
		});
	});

	it("preserves live progress cost when TaskTool fails without final usage", async () => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-task-empty-res-${Snowflake.next()}`));
		const manager = new AsyncJobManager({ onJobComplete: () => {} });
		try {
			mockDiscovery([testAgent("worker")]);
			vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
				options.onProgress?.({
					index: 0,
					id: options.id,
					agent: options.agent.name,
					agentSource: options.agent.source,
					status: "running",
					task: options.task,
					recentTools: [],
					recentOutput: [],
					toolCount: 1,
					tokens: 7777,
					requests: 2,
					contextTokens: 5400,
					contextWindow: 128000,
					cost: 0.017,
					durationMs: 12,
				});
				return {
					index: 0,
					id: options.id,
					agent: options.agent.name,
					agentSource: options.agent.source,
					task: options.task,
					exitCode: 1,
					output: "",
					stderr: "crashed",
					truncated: false,
					durationMs: 25,
					tokens: 7777,
					requests: 2,
					error: "crashed",
				};
			});

			const tool = await TaskTool.create(taskSession({}, { cwd: tempDir, asyncJobManager: manager }));
			await tool.execute("tc-empty", { agent: "worker", task: "Do work." });
			await manager.waitForAll();

			const settled = asyncJobSnapshot(manager, undefined).recent.find(job => job.type === "task");
			expect(settled?.status).toBe("failed");
			expect(settled?.usage).toEqual({
				tokens: 7777,
				contextTokens: 5400,
				contextWindow: 128000,
				cost: 0.017,
			});
		} finally {
			vi.restoreAllMocks();
			await manager.dispose({ timeoutMs: 1000 });
			AgentLifecycleManager.resetGlobalForTests();
			AgentRegistry.resetGlobalForTests();
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	});
});

describe("asyncJobSnapshot extension API smoke test", () => {
	it("exposes running and settled failed task usage through ExtensionContext.getAsyncJobSnapshot()", async () => {
		const manager = new AsyncJobManager({ onJobComplete: () => {} });
		const runtime = { flagValues: new Map(), pendingProviderRegistrations: [] } as unknown as ExtensionRuntime;
		const runner = new ExtensionRunner(
			[],
			runtime,
			"/tmp",
			{ getCwd: () => "/tmp" } as never,
			{} as never,
			undefined,
			undefined,
			undefined,
			{
				getSnapshot: () => asyncJobSnapshot(manager, "main"),
				cancel: id => manager.cancel(id, { ownerId: "main" }),
			},
		);
		const extCtx = runner.createContext();
		const gate = Promise.withResolvers<void>();
		const reported = Promise.withResolvers<void>();
		const jobId = manager.register(
			"task",
			"SmokeWorker",
			async ({ reportProgress }) => {
				await reportProgress("running", {
					progress: [
						{
							id: "SmokeWorker",
							tokens: 9876,
							contextTokens: 6543,
							contextWindow: 128000,
							cost: 0.019,
						},
					],
				});
				reported.resolve();
				await gate.promise;
				throw new Error("simulated subagent failure");
			},
			{ ownerId: "main", id: "SmokeWorker", agentId: "SmokeWorker" },
		);

		try {
			await reported.promise;
			const running = extCtx.getAsyncJobSnapshot()?.running.find(job => job.id === jobId);
			expect(running?.usage).toEqual({
				tokens: 9876,
				contextTokens: 6543,
				contextWindow: 128000,
				cost: 0.019,
			});

			gate.resolve();
			await manager.waitForAll();

			const settled = extCtx.getAsyncJobSnapshot()?.recent.find(job => job.id === jobId);
			expect(settled?.status).toBe("failed");
			expect(settled?.usage).toEqual({
				tokens: 9876,
				contextTokens: 6543,
				contextWindow: 128000,
				cost: 0.019,
			});
		} finally {
			await manager.dispose({ timeoutMs: 1000 });
		}
	});
});
