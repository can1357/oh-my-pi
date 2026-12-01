/**
 * `prompt({ onlyIfStreaming })` joins a turn already in flight and never starts one: the check is
 * made inside the session, so it holds when the caller's view of `isStreaming` is stale.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession, PromptNotStreamingError } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

describe("AgentSession prompt onlyIfStreaming", () => {
	let session: AgentSession;
	let authStorage: AuthStorage;
	let sessionManager: SessionManager;

	beforeEach(async () => {
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
		sessionManager = SessionManager.inMemory();
		session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
				streamFn: createMockModel({ responses: [{ content: ["Done"], delayMs: 200 }] }).stream,
			}),
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(authStorage),
		});
	});

	afterEach(async () => {
		await session.dispose();
		authStorage.close();
	});

	it("refuses an idle session and starts no turn", async () => {
		await expect(
			session.prompt("steer only", { streamingBehavior: "steer", onlyIfStreaming: true, throwOnDrop: true }),
		).rejects.toBeInstanceOf(PromptNotStreamingError);

		expect(session.isStreaming).toBe(false);
		expect(session.messages).toEqual([]);
		expect(session.queuedMessageCount).toBe(0);
	});

	it("without the flag an idle session starts its own turn", async () => {
		await session.prompt("start", { streamingBehavior: "steer" });

		expect(session.messages.some(message => message.role === "user")).toBe(true);
	});

	it("joins a turn in flight as a steer", async () => {
		const first = session.prompt("first");
		while (!session.isStreaming) await Bun.sleep(1);

		await expect(
			session.prompt("steer only", { streamingBehavior: "steer", onlyIfStreaming: true, throwOnDrop: true }),
		).resolves.toBe(true);
		await first;
	});
});
