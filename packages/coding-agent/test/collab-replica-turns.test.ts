/**
 * Contract: while a collab guest mirrors a session, the host runs every turn of it. The replica
 * sends no request of its own, whatever asks for one: a prompt, a side turn (/btw), a side
 * request, a compaction, a due scheduled prompt from the host's transcript, or any other
 * main-loop request. Releasing the replica restores local turns.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { scheduler as eventLoop } from "node:timers/promises";
import { type Api, clearCustomApis, type Model, type ModelSpec, registerCustomApi } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { CollabReplicaTurnError } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createTestSession, disposeTestSessions } from "./helpers/t-agent-session-7";

afterEach(disposeTestSessions);

describe("collab replica session", () => {
	it("refuses every local turn while mirrored, and runs them again once released", async () => {
		const { session } = createTestSession({ responses: [{ content: ["local answer"] }] });
		session.setCollabReplica(true);

		session.scheduledPrompts.add("from the host's transcript", Date.now() - 1);
		session.scheduledPrompts.start();
		await expect(session.prompt("hi")).rejects.toThrow(CollabReplicaTurnError);
		await expect(session.runEphemeralTurn({ promptText: "side question" })).rejects.toThrow(CollabReplicaTurnError);
		expect(() => session.sideRequestOptions(session.model!, "side")).toThrow(CollabReplicaTurnError);
		await expect(session.compact()).rejects.toThrow(CollabReplicaTurnError);
		await expect(session.navigateTree("any-entry", { summarize: true })).rejects.toThrow(CollabReplicaTurnError);
		for (let i = 0; i < 20; i++) await eventLoop.yield();
		expect(session.scheduledPrompts.prompts.map(prompt => prompt.text)).toEqual(["from the host's transcript"]);
		expect(session.messages).toEqual([]);
		session.scheduledPrompts.stop();

		session.setCollabReplica(false);
		await session.prompt("hi");
		expect(session.messages.map(message => message.role)).toEqual(["user", "assistant"]);
	});

	it("refuses a main-loop request that bypasses prompt (continue, retry, queued input) before the provider", async () => {
		const api = "test-collab-replica";
		let calls = 0;
		registerCustomApi(api, () => {
			calls++;
			throw new Error("the provider must not be called");
		});
		using tempDir = TempDir.createSync("omp-collab-replica-");
		const authStorage = await AuthStorage.create(":memory:");
		const model = buildModel({
			id: "replica-model",
			name: "Replica Model",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 4096,
			maxTokens: 1024,
			api,
			provider: "llama.cpp",
			baseUrl: "http://127.0.0.1:8080/v1",
		} as ModelSpec<Api>) as Model<Api>;
		const { session } = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			authStorage,
			modelRegistry: new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"), {
				cacheDbPath: ":memory:",
			}),
			settings: Settings.isolated({ "compaction.enabled": false }),
			model,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
		});
		try {
			session.setCollabReplica(true);
			await expect(Promise.resolve(session.agent.streamFn(model, { messages: [] }))).rejects.toThrow(
				CollabReplicaTurnError,
			);
			expect(calls).toBe(0);
		} finally {
			await session.dispose();
			authStorage.close();
			clearCustomApis();
		}
	});
});
