/**
 * An IRC wake turn whose `yield` a background job's result superseded: the agent yielded while its job
 * ran, the job's result arrived, and the agent answered it without yielding again. The superseded payload
 * predates the job outcome the agent was shown, so it is not the turn's result: it must not replace the
 * accepted artifact or reach the parent in place of the agent's later answer.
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
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { YieldTool } from "@oh-my-pi/pi-coding-agent/tools/yield";
import { TempDir, untilAborted } from "@oh-my-pi/pi-utils";

const CHILD = "Child";
const ACCEPTED = '{"report":"accepted verdict"}';
const SCHEMA = { type: "object", properties: { report: { type: "string" } }, required: ["report"] };
const agentDef: AgentDefinition = { name: "task", description: "test", systemPrompt: "test", source: "bundled" };

describe("IRC wake turn with a yield superseded by a background job result", () => {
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
		tempDir = TempDir.createSync("omp-wake-superseded-");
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

	it("neither publishes the superseded payload nor reports it as the turn's result", async () => {
		const artifactsDir = tempDir.path();
		// `block` keeps the job with the child: under `handoff` the parent would take it at the yield,
		// so its result could never reach the child and supersede anything.
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"todo.enabled": false,
			"task.pendingJobs": "block",
		});
		settings.setModelRole("default", "openai/gpt-test");
		manager = new AsyncJobManager({});
		const jobManager = manager;
		const gate = Promise.withResolvers<string>();
		const yielded = Promise.withResolvers<void>();
		const answered = Promise.withResolvers<void>();

		// Starts a background job owned by the child, as a `task` launch or a tracked shell job does.
		const rebuild: AgentTool = {
			name: "rebuild",
			label: "Rebuild",
			description: "Starts a background rebuild",
			parameters: type({}),
			execute: async () => {
				jobManager.register(
					"bash",
					"rebuild",
					({ signal }) => untilAborted(signal, gate.promise).then(text => `rebuild: ${text}`),
					{ id: "rebuild-job", ownerId: CHILD },
				);
				return { content: [{ type: "text", text: "Started background job rebuild-job." }] };
			},
		};
		const yieldTool = new YieldTool({
			cwd: tempDir.path(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings,
			outputSchema: SCHEMA,
		} as ToolSession) as unknown as AgentTool;
		const tools = [rebuild, yieldTool];

		const mock = createMockModel({
			provider: "openai",
			id: "gpt-test",
			responses: [
				{ content: [{ type: "toolCall", id: "rebuild-1", name: "rebuild", arguments: {} }] },
				() => {
					yielded.resolve();
					return {
						content: [
							{
								type: "toolCall",
								id: "yield-1",
								name: "yield",
								arguments: { data: { report: "STALE verdict" } },
							},
						],
					};
				},
				// The async-result continuation: the agent answers the job outcome in prose, without a fresh yield.
				() => {
					answered.resolve();
					return { content: ["The rebuild failed; the earlier verdict no longer holds."] };
				},
			],
			handler: { content: ["ok"] },
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: mock, systemPrompt: ["Test"], tools, messages: [] },
			convertToLlm,
			streamFn: mock.stream,
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings,
			modelRegistry: new ModelRegistry(authStorage),
			toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
			agentId: CHILD,
			ownedAsyncJobManager: manager,
		});

		// A finished structured child whose first run's result is on disk.
		await Bun.write(path.join(artifactsDir, `${CHILD}.md`), ACCEPTED);
		await Bun.write(path.join(artifactsDir, `${CHILD}.json`), ACCEPTED);
		AgentRegistry.global().register({
			id: CHILD,
			displayName: CHILD,
			kind: "sub",
			parentId: "Parent",
			session,
			status: "idle",
		});
		attachIrcWakeTurnMonitor(session, { id: CHILD, agent: agentDef, outputSchema: SCHEMA, artifactsDir });

		// The parent wakes the child: the wake job it waits on is registered at once.
		await session.deliverIrcMessage({
			id: "m1",
			from: "Parent",
			to: CHILD,
			body: "re-run the build",
			ts: Date.now(),
		});
		await yielded.promise;
		const wakeJob = manager.getJob(CHILD);
		expect(wakeJob?.ownerId).toBe("Parent");
		const outcome = wakeJob!.promise.then(
			() => ({ status: wakeJob!.status, text: wakeJob!.resultText ?? "" }),
			(error: unknown) => ({ status: "failed", text: error instanceof Error ? error.message : String(error) }),
		);

		gate.resolve("FAILED");
		await answered.promise;
		const settled = await outcome;
		await session.waitForIdle();
		await session.waitForTurnObservations();

		// The parent hears the agent's answer to the job result, not the payload it superseded, as a
		// completed reply: dropping the stale yield must not turn the undriven turn into a missing-yield failure.
		expect(settled.status).toBe("completed");
		expect(settled.text).toContain("The rebuild failed");
		expect(settled.text).not.toContain("STALE verdict");
		// agent://Child keeps serving the accepted result, and the delivery does not point the parent at it.
		expect(wakeJob!.agentOutputPublished).toBe(false);
		expect(await Bun.file(path.join(artifactsDir, `${CHILD}.md`)).text()).toBe(ACCEPTED);
		expect(await Bun.file(path.join(artifactsDir, `${CHILD}.json`)).text()).toBe(ACCEPTED);
	});
});
