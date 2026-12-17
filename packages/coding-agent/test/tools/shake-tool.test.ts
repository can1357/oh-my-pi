import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model, UserMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { shakeToolSettings, validateAgentShakeToolOverrides } from "@oh-my-pi/pi-coding-agent/config/shake-tool";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { cfgCompactionShakeToolEnabled } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createSubagentSettings, resolveAgentShakeToolPolicy } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { Tool, ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BUILTIN_TOOL_NAMES } from "@oh-my-pi/pi-coding-agent/tools/builtin-names";
import { ShakeTool } from "@oh-my-pi/pi-coding-agent/tools/shake";
import { TempDir } from "@oh-my-pi/pi-utils";

const SONNET = getBundledModel("anthropic", "claude-sonnet-4-5") as Model;

function assistant(content: AssistantMessage["content"], extra: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: SONNET.api,
		provider: SONNET.provider,
		model: SONNET.id,
		stopReason: "stop",
		usage: {
			input: 16,
			output: 8,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 24,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
		...extra,
	};
}

const userText = (text: string): UserMessage => ({
	role: "user",
	content: [{ type: "text", text }],
	timestamp: Date.now(),
});

function appendToolResult(manager: SessionManager, toolName: string, text: string, details?: unknown): void {
	const toolCallId = `call_${toolName}_${Math.random().toString(36).slice(2)}`;
	manager.appendMessage(
		assistant([{ type: "toolCall", id: toolCallId, name: toolName, arguments: {} }], { stopReason: "toolUse" }),
	);
	manager.appendMessage({
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text }],
		...(details === undefined ? {} : { details }),
		isError: false,
		timestamp: Date.now(),
	});
}

describe("shake tool", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;

	beforeEach(async () => {
		vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network request"));
		tempDir = TempDir.createSync("pi-shake-tool-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		authStorage.keys.setRuntime("mock", "test-key");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await session?.dispose();
		session = undefined;
		authStorage.close();
		await tempDir.remove().catch(() => {});
	});

	function toolSession(
		manager: SessionManager,
		settings: Settings,
		percent?: number,
		contextWindow = 100,
	): ToolSession {
		return {
			cwd: tempDir.path(),
			hasUI: false,
			getSessionFile: () => manager.getSessionFile() ?? null,
			getSessionId: () => manager.getSessionId(),
			getSessionSpawns: () => "*",
			sessionManager: manager,
			settings,
			getContextUsage: () =>
				percent === undefined ? session?.getContextUsage() : { tokens: 0, contextWindow, percent },
		};
	}

	it("elides an old tool result from the next request after the model calls shake", async () => {
		const manager = SessionManager.create(tempDir.path(), tempDir.path());
		manager.appendMessage(userText("inspect the logs"));
		const bulky = "BULKY_LOG_LINE ".repeat(8_000);
		appendToolResult(manager, "bash", bulky);
		manager.appendMessage(assistant([{ type: "text", text: `notes ${"tail ".repeat(20_000)}` }]));
		const settings = Settings.isolated({
			"compaction.shakeTool.enabled": true,
			"compaction.shakeTool.minContextPercent": 0,
			"compaction.shakeTool.cooldownTurns": 0,
		});
		const mock = createMockModel({
			responses: [
				{ content: ["Done with the logs.", { type: "toolCall", name: "shake", arguments: {} }] },
				{ content: ["done"] },
			],
		});
		const shake = new ShakeTool(toolSession(manager, settings), manager);
		const agent = new Agent({
			initialState: {
				model: mock.model,
				systemPrompt: ["test"],
				tools: [shake],
				messages: manager.buildSessionContext().messages,
			},
			getApiKey: () => "test-key",
			streamFn: mock.stream,
		});
		session = new AgentSession({
			agent,
			sessionManager: manager,
			settings,
			modelRegistry: new ModelRegistry(authStorage),
			builtInToolNames: BUILTIN_TOOL_NAMES,
			toolRegistry: new Map<string, Tool>([[shake.name, shake]]),
		});
		await session.setActiveToolsByName(["shake"]);

		await session.prompt("continue");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(2);
		const before = JSON.stringify(mock.calls[0].context.messages);
		const after = JSON.stringify(mock.calls[1].context.messages);
		expect(before).toContain(bulky);
		expect(after).not.toContain(bulky);
		expect(after).toMatch(/local:\/\/\d+\.log/);
		// The transcript keeps the original output.
		expect(JSON.stringify(session.buildTranscriptSessionContext().messages)).toContain(bulky);
	});

	it("refuses below the minimum context usage and during the cooldown", async () => {
		const manager = SessionManager.inMemory();
		const settings = Settings.isolated({
			"compaction.shakeTool.enabled": true,
			"compaction.shakeTool.minContextPercent": 50,
			"compaction.shakeTool.cooldownTurns": 3,
		});

		await expect(new ShakeTool(toolSession(manager, settings, 20), manager).execute("t1", {})).rejects.toThrow(
			"context is at 20% of the window; shake is allowed from 50%",
		);
		await expect(new ShakeTool(toolSession(manager, settings, 0, 0), manager).execute("t0", {})).rejects.toThrow(
			"context window is unknown",
		);

		const tool = new ShakeTool(toolSession(manager, settings, 70), manager);
		appendToolResult(manager, "shake", "scheduled", { requested: true, mode: "elide" });
		manager.appendMessage(assistant([{ type: "text", text: "one" }]));
		await expect(tool.execute("t2", {})).rejects.toThrow(
			"the last shake was 1 model request ago; the next is allowed in 2",
		);

		manager.appendMessage(assistant([{ type: "text", text: "two" }]));
		manager.appendMessage(assistant([{ type: "text", text: "three" }]));
		const accepted = await tool.execute("t3", { mode: "thinking" });
		expect(accepted.details).toEqual({ requested: true, mode: "thinking" });
	});

	it("is not offered to a session that borrows another session's journal", () => {
		const manager = SessionManager.inMemory();
		const settings = Settings.isolated({ "compaction.shakeTool.enabled": true });
		expect(ShakeTool.createIf(toolSession(manager, settings))).toBeInstanceOf(ShakeTool);
		const advisor = { ...toolSession(manager, settings), getSessionId: () => `${manager.getSessionId()}-advisor` };
		expect(ShakeTool.createIf(advisor)).toBeNull();
	});

	it("applies a per-agent override to that agent only, not to the agents it spawns", () => {
		const root = Settings.isolated({
			"compaction.shakeTool.enabled": false,
			"compaction.shakeTool.minContextPercent": 30,
			"compaction.shakeTool.cooldownTurns": 10,
		});
		const policy = resolveAgentShakeToolPolicy(root, { enabled: true, cooldownTurns: 2 });
		expect(policy).toEqual({ enabled: true, minContextPercent: 30, cooldownTurns: 2 });
		const child = createSubagentSettings(root, shakeToolSettings(policy));
		expect(cfgCompactionShakeToolEnabled.get(child)).toBe(true);

		const grandchild = createSubagentSettings(child);
		expect(cfgCompactionShakeToolEnabled.get(grandchild)).toBe(false);
		expect(resolveAgentShakeToolPolicy(child, { minContextPercent: 10 })).toEqual({
			enabled: false,
			minContextPercent: 10,
			cooldownTurns: 10,
		});
	});

	it("rejects malformed per-agent overrides", () => {
		expect(validateAgentShakeToolOverrides({ task: { cooldownTurns: 3 }, old: null })).toEqual({
			task: { cooldownTurns: 3 },
		});
		expect(() => validateAgentShakeToolOverrides({ scout: false })).toThrow("expected an object");
		expect(() => validateAgentShakeToolOverrides({ task: { minContextPercent: "50" } })).toThrow(
			"task.agentShakeToolOverrides.task.minContextPercent",
		);
		expect(() => validateAgentShakeToolOverrides(["task"])).toThrow("expected a map");
		expect(() => validateAgentShakeToolOverrides({ task: { minContextPercent: 150 } })).toThrow("from 0 to 100");
		expect(() => validateAgentShakeToolOverrides({ task: { cooldownTurns: -1 } })).toThrow("0 or more");
	});
});
