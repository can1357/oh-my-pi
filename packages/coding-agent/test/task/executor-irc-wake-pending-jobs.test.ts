/**
 * A kept-alive subagent the parent messages again answers while a background bash job it started
 * still runs. Under `task.pendingJobs: handoff` the answer must reach the parent at once with the job
 * handed over, as a first run's result does; waiting for the job left the parent blocked on a
 * "running" agent that had already replied, and the agent's own view stuck on "Working…". An
 * isolated agent keeps its job: its workspace is captured and removed once the agent is released.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { attachIrcWakeTurnMonitor } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { TempDir, untilAborted } from "@oh-my-pi/pi-utils";

const CHILD = "Child";
const PARENT = "Parent";
const agentDef: AgentDefinition = { name: "task", description: "test", systemPrompt: "test", source: "bundled" };

describe("IRC wake turn that ends while its bash job runs", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;
	let manager: AsyncJobManager | undefined;

	const resetGlobals = () => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
	};

	beforeEach(async () => {
		resetGlobals();
		tempDir = TempDir.createSync("omp-wake-pending-jobs-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorage.keys.setRuntime("openai", "openai-test-key");
	});

	afterEach(async () => {
		await session?.dispose();
		await manager?.dispose({ timeoutMs: 1000 });
		session = undefined;
		manager = undefined;
		authStorage.close();
		AsyncJobManager.resetForTests();
		resetGlobals();
		tempDir.removeSync();
	});

	/** The parent wakes the child, which starts `measure-job` and replies while the job still runs. */
	async function wakeWithRunningJob(isolated: boolean) {
		const settings = Settings.isolated({ "compaction.enabled": false, "todo.enabled": false });
		settings.setModelRole("default", "openai/gpt-test");
		manager = new AsyncJobManager({});
		const jobManager = manager;
		const gate = Promise.withResolvers<string>();
		const measuring = Promise.withResolvers<void>();
		const paused = Promise.withResolvers<void>();

		const measure: AgentTool = {
			name: "measure",
			label: "Measure",
			description: "Starts a long background measurement",
			parameters: type({}),
			execute: async () => {
				jobManager.register("bash", "measure", ({ signal }) => untilAborted(signal, gate.promise), {
					id: "measure-job",
					ownerId: CHILD,
				});
				measuring.resolve();
				return { content: [{ type: "text", text: "Started background job measure-job." }] };
			},
		};
		const mock = createMockModel({
			provider: "openai",
			id: "gpt-test",
			responses: [
				{ content: [{ type: "toolCall", id: "measure-1", name: "measure", arguments: {} }] },
				{ content: ["Two of six scenarios pass; I need your decision on the rest."] },
			],
			handler: { content: ["ok"] },
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: mock, systemPrompt: ["Test"], tools: [measure], messages: [] },
			convertToLlm,
			streamFn: mock.stream,
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings,
			modelRegistry: new ModelRegistry(authStorage),
			toolRegistry: new Map([[measure.name, measure]]),
			agentId: CHILD,
			ownedAsyncJobManager: manager,
		});
		AgentRegistry.global().register({
			id: CHILD,
			displayName: CHILD,
			kind: "sub",
			parentId: PARENT,
			session,
			status: "idle",
		});
		// No output schema: the turn's final message is its result.
		attachIrcWakeTurnMonitor(session, { id: CHILD, agent: agentDef, artifactsDir: tempDir.path(), isolated });
		session.subscribe(event => {
			if (event.type === "agent_pause" && event.awaiting) paused.resolve();
		});

		await session.deliverIrcMessage({ id: "m1", from: PARENT, to: CHILD, body: "go on", ts: Date.now() });
		await measuring.promise;
		return { session, wakeJob: manager.getJob(CHILD)!, measureJob: manager.getJob("measure-job")!, gate, paused };
	}

	it("reports the answer to the parent at once and hands the running job over", async () => {
		const { session, wakeJob, measureJob } = await wakeWithRunningJob(false);
		await wakeJob.promise;
		await session.waitForTurnObservations();

		// The parent hears the answer while the job still runs, and is told the job is now its own.
		expect(wakeJob.status).toBe("completed");
		expect(wakeJob.resultText).toContain("I need your decision on the rest.");
		expect(wakeJob.resultText).toContain("<handed-off-jobs>");
		expect(measureJob.status).toBe("running");
		expect(measureJob.ownerId).toBe(PARENT);
		// Nothing holds the child's run open any more, so its view stops showing "Working…".
		expect(session.isRunActive).toBe(false);
	});

	it("keeps an isolated agent's job with it until the job ends", async () => {
		const { session, wakeJob, measureJob, gate, paused } = await wakeWithRunningJob(true);
		await paused.promise;
		expect(session.isRunActive).toBe(true);

		gate.resolve("measured");
		await wakeJob.promise;
		await session.waitForTurnObservations();

		expect(measureJob.ownerId).toBe(CHILD);
		expect(wakeJob.resultText).not.toContain("<handed-off-jobs>");
		expect(session.isRunActive).toBe(false);
	});
});
