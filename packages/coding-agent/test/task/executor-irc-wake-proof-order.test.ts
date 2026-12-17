/**
 * Two IRC wake turns of a kept-alive Lean worker: the first yields a proof whose check is slow, and a
 * second turn yields a `blocked` report (nothing to check) while that check runs. The newer turn's
 * result must stay published: the older turn's late check must not overwrite `<id>.md`/`<id>.json`.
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
import { attachIrcWakeTurnMonitor } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { YieldTool } from "@oh-my-pi/pi-coding-agent/tools/yield";
import { workerResultSchema } from "@oh-my-pi/pi-coding-agent/worker-result";
import { TempDir } from "@oh-my-pi/pi-utils";

const CHILD = "Prover";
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

describe("IRC wake turns of a Lean worker", () => {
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

	it("keeps a newer turn's report published when an older turn's proof check finishes late", async () => {
		const artifactsDir = tempDir.path();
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
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings,
			modelRegistry: new ModelRegistry(authStorage),
			toolRegistry: new Map([[yieldTool.name, yieldTool]]),
			agentId: CHILD,
		});
		AgentRegistry.global().register({ id: CHILD, displayName: CHILD, kind: "sub", session, status: "idle" });
		attachIrcWakeTurnMonitor(session, {
			id: CHILD,
			agent: agentDef,
			outputSchema: SCHEMA,
			outputSchemaMode: "strict",
			outputSchemaSource: "caller",
			workerResult: { lean4: STATEMENT },
			artifactsDir,
		});

		await session.deliverIrcMessage({ id: "m1", from: "Peer", to: CHILD, body: "prove it", ts: Date.now() });
		await checking.promise;
		await session.waitForIdle();
		await session.deliverIrcMessage({ id: "m2", from: "Peer", to: CHILD, body: "new statement", ts: Date.now() });
		await session.waitForIdle();
		// The newer turn settles while the older one's check is still running, then that check passes.
		await Bun.sleep(50);
		release.resolve();
		await session.waitForTurnObservations();

		expect(await Bun.file(path.join(artifactsDir, `${CHILD}.json`)).text()).toContain("NEWER");
		expect(await Bun.file(path.join(artifactsDir, `${CHILD}.md`)).text()).toContain("NEWER");
	});
});
