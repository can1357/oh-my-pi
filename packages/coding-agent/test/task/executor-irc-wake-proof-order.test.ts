/**
 * Two turns of a kept-alive Lean worker: the first yields a proof whose check is slow, and a second
 * turn yields a `blocked` report (nothing to check) while that check runs. Whether each is the initial
 * run, a wake turn or a follow-up turn, the newer turn's result must stay published: the older turn's
 * late check must not overwrite `<id>.md`/`<id>.json`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import * as leanProof from "@oh-my-pi/pi-coding-agent/lean-proof";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	attachIrcWakeTurnMonitor,
	runSubagentFollowUpTurn,
	runSubprocess,
} from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { YieldTool } from "@oh-my-pi/pi-coding-agent/tools/yield";
import { workerResultSchema } from "@oh-my-pi/pi-coding-agent/worker-result";
import { TempDir } from "@oh-my-pi/pi-utils";
import { executorOptions, mockCreateAgentSession } from "../helpers/Ucodingagen10";

const CHILD = "Prover";
const PARENT = "Main";
const STATEMENT = "∀ n : Nat, n + 0 = n";
const SCHEMA = workerResultSchema({ mode: "lean4", statement: STATEMENT });
const agentDef: AgentDefinition = { name: "task", description: "test", systemPrompt: "test", source: "bundled" };
const PROVED = {
	status: "completed",
	summary: "Proved.",
	evidence: ["lean accepted"],
	requestedActions: [],
	leanProof: { proof: "by intro n; rfl" },
};
const BLOCKED = {
	status: "blocked",
	summary: "NEWER: the statement changed.",
	evidence: ["new request"],
	requestedActions: ["Restate it"],
};

const CONTRACT = {
	outputSchema: SCHEMA,
	outputSchemaMode: "strict",
	outputSchemaSource: "caller",
	workerResult: { lean4: STATEMENT },
} as const;

describe("turns of a Lean worker", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;

	const resetGlobals = () => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
	};

	beforeEach(async () => {
		resetGlobals();
		tempDir = TempDir.createSync("omp-wake-proof-order-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorage.keys.setRuntime("openai", "openai-test-key");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await session?.dispose();
		session = undefined;
		authStorage.close();
		AsyncJobManager.resetForTests();
		resetGlobals();
		tempDir.removeSync();
	});

	/** A live worker whose first turn yields a proof and whose second yields `blocked`; the proof check waits for `release`. */
	function startWorker() {
		const checking = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		vi.spyOn(leanProof, "checkLeanProof").mockImplementation(async () => {
			checking.resolve();
			await release.promise;
		});
		const settings = Settings.isolated({ "compaction.enabled": false, "todo.enabled": false });
		settings.setModelRole("default", "openai/gpt-test");
		const yieldTool = new YieldTool({
			cwd: tempDir.path(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings,
			outputSchema: SCHEMA,
			outputSchemaMode: "strict",
		} as ToolSession) as unknown as AgentTool;
		const yieldCall = (id: string, data: unknown) => ({
			content: [{ type: "toolCall" as const, id, name: "yield", arguments: { data } }],
		});
		const mock = createMockModel({
			provider: "openai",
			id: "gpt-test",
			responses: [yieldCall("y1", PROVED), yieldCall("y2", BLOCKED)],
			handler: { content: ["ok"] },
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: mock, systemPrompt: ["Test"], tools: [yieldTool], messages: [] },
			convertToLlm,
			streamFn: mock.stream,
		});
		const worker = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings,
			modelRegistry: new ModelRegistry(authStorage),
			toolRegistry: new Map([[yieldTool.name, yieldTool]]),
			agentId: CHILD,
		});
		session = worker;
		return { worker, settings, checking: checking.promise, release: () => release.resolve() };
	}

	/** Registers the worker as an idle kept-alive agent whose wake turns are observed. */
	function keepAlive(worker: AgentSession): void {
		AgentRegistry.global().register({
			id: CHILD,
			displayName: CHILD,
			kind: "sub",
			session: worker,
			status: "idle",
		});
		attachIrcWakeTurnMonitor(worker, { id: CHILD, agent: agentDef, ...CONTRACT, artifactsDir: tempDir.path() });
	}

	const message = (id: string, from: string, body: string) => ({ id, from, to: CHILD, body, ts: Date.now() });

	async function expectNewerPublished(): Promise<void> {
		expect(await Bun.file(path.join(tempDir.path(), `${CHILD}.json`)).text()).toContain("NEWER");
		expect(await Bun.file(path.join(tempDir.path(), `${CHILD}.md`)).text()).toContain("NEWER");
	}

	it("keeps a newer wake turn's report when an older wake turn's proof check finishes late", async () => {
		const { worker, checking, release } = startWorker();
		keepAlive(worker);

		await worker.deliverIrcMessage(message("m1", "Peer", "prove it"));
		await checking;
		await worker.waitForIdle();
		await worker.deliverIrcMessage(message("m2", "Peer", "new statement"));
		await worker.waitForIdle();
		// The newer turn settles while the older one's check is still running, then that check passes.
		await Bun.sleep(50);
		release();
		await worker.waitForTurnObservations();

		await expectNewerPublished();
	});

	it("keeps a parent-woken turn's report when the initial run's proof check finishes late", async () => {
		const { worker, settings, checking, release } = startWorker();
		const create = mockCreateAgentSession(worker);
		const created = await create({});
		create.mockImplementation(async () => {
			// The SDK registers the child while it creates the session.
			AgentRegistry.global().register({
				id: CHILD,
				displayName: CHILD,
				kind: "sub",
				parentId: PARENT,
				session: worker,
				status: "running",
			});
			return created;
		});
		const run = runSubprocess(
			executorOptions(CHILD, {
				...CONTRACT,
				agent: agentDef,
				parentAgentId: PARENT,
				artifactsDir: tempDir.path(),
				settings,
			}),
		);

		await Promise.race([checking, run.then(result => Promise.reject(new Error(result.error)))]);
		await worker.deliverIrcMessage(message("m1", PARENT, "new statement"));
		await worker.waitForIdle();
		await Bun.sleep(50);
		release();
		expect((await run).workerResult?.report.status).toBe("completed");
		await worker.waitForTurnObservations();

		await expectNewerPublished();
	});

	it("keeps a follow-up turn's report when an older wake turn's proof check finishes late", async () => {
		const { worker, checking, release } = startWorker();
		keepAlive(worker);

		await worker.deliverIrcMessage(message("m1", "Peer", "prove it"));
		await checking;
		await worker.waitForIdle();
		const followUp = runSubagentFollowUpTurn({
			id: CHILD,
			agent: agentDef,
			message: "new statement",
			...CONTRACT,
			artifactsDir: tempDir.path(),
		});
		await Bun.sleep(100);
		release();
		expect((await followUp).workerResult?.report.status).toBe("blocked");
		await worker.waitForTurnObservations();

		await expectNewerPublished();
	});

	it("keeps a parent-woken turn's report when a follow-up turn's proof check finishes late", async () => {
		const { worker, checking, release } = startWorker();
		keepAlive(worker);

		const followUp = runSubagentFollowUpTurn({
			id: CHILD,
			agent: agentDef,
			message: "prove it",
			...CONTRACT,
			artifactsDir: tempDir.path(),
		});
		await checking;
		await worker.deliverIrcMessage(message("m1", PARENT, "new statement"));
		await worker.waitForIdle();
		await Bun.sleep(50);
		release();
		expect((await followUp).workerResult?.report.status).toBe("completed");
		await worker.waitForTurnObservations();

		await expectNewerPublished();
	});
});
