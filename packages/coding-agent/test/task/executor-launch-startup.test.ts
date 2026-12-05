import { afterEach, expect, it, vi } from "bun:test";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createSessionDefaults } from "../helpers/session-defaults";

afterEach(() => {
	vi.restoreAllMocks();
});

it("overlaps registry refresh with session-file opening and session setup", async () => {
	using tempDir = TempDir.createSync("@pi-task-launch-");
	const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
	try {
		const refreshGate = Promise.withResolvers<void>();
		vi.spyOn(ModelRegistry.prototype, "refresh").mockImplementation(() => refreshGate.promise);
		const openGate = Promise.withResolvers<SessionManager>();
		const openStarted = Promise.withResolvers<void>();
		const openSpy = vi.spyOn(SessionManager, "open").mockImplementation(() => {
			openStarted.resolve();
			return openGate.promise;
		});

		const listeners: Array<(event: AgentSessionEvent) => void> = [];
		const yieldEnd = {
			type: "tool_execution_end",
			toolCallId: "yield",
			toolName: "yield",
			result: { content: [], details: { status: "success", data: { ok: true } } },
			isError: false,
		} as AgentSessionEvent;
		const session = {
			...createSessionDefaults(),
			state: { messages: [] },
			agent: { state: { systemPrompt: ["test"] } },
			model: undefined,
			extensionRunner: undefined,
			sessionManager: { appendSessionInit: () => {} },
			getActiveToolNames: () => ["yield"],
			getEnabledToolNames: () => ["yield"],
			subscribe: (listener: (event: AgentSessionEvent) => void) => {
				listeners.push(listener);
				return () => {};
			},
			prompt: async () => {
				for (const listener of listeners) listener(yieldEnd);
				return true;
			},
		} as unknown as AgentSession;
		const sessionCreated = Promise.withResolvers<void>();
		const createSpy = vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async () => {
			sessionCreated.resolve();
			return {
				session,
				extensionsResult: { extensions: [], errors: [], runtime: new ExtensionRuntime() },
				setToolUIContext: () => {},
				eventBus: new EventBus(),
			};
		});

		const run = runSubprocess({
			cwd: tempDir.path(),
			artifactsDir: tempDir.path(),
			agent: { name: "task", description: "test", systemPrompt: "test", source: "bundled" },
			task: "test",
			index: 0,
			id: "task-launch-overlap",
			authStorage,
			enableLsp: false,
			enableIrc: false,
		});
		await openStarted.promise;
		expect(openSpy).toHaveBeenCalledTimes(1);
		expect(createSpy).not.toHaveBeenCalled();

		// Session setup proceeds while the registry refresh is still pending.
		openGate.resolve(SessionManager.inMemory(tempDir.path()));
		await sessionCreated.promise;
		refreshGate.resolve();
		expect((await run).exitCode).toBe(0);
	} finally {
		await authStorage.close();
	}
});

it("fails a per-call list whose non-chat literal precedes the chosen chat model", async () => {
	using tempDir = TempDir.createSync("@pi-task-percall-");
	const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
	try {
		const target = createMockModel({ id: "target" });
		const painter = { ...createMockModel({ id: "painter" }), kind: "image" as const };
		const modelRegistry = new ModelRegistry(authStorage);
		vi.spyOn(modelRegistry, "refresh").mockResolvedValue(undefined);
		vi.spyOn(modelRegistry, "getAll").mockReturnValue([target, painter]);
		vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind =>
			(kind ?? "chat") === "chat" ? [target] : [target, painter],
		);
		const createSpy = vi.spyOn(sdkModule, "createAgentSession");
		const settings = Settings.isolated({ "task.perCallModel": "on", modelRoles: { review: "mock/target" } });
		const result = await runSubprocess({
			cwd: tempDir.path(),
			artifactsDir: tempDir.path(),
			agent: { name: "task", description: "test", systemPrompt: "test", source: "bundled" },
			task: "test",
			index: 0,
			id: "task-percall-non-chat",
			modelOverride: ["mock/painter", "mock/target"],
			perCallModelGrants: { settings, agentName: "task", agentSource: "bundled" },
			authStorage,
			modelRegistry,
			settings,
			enableLsp: false,
			enableIrc: false,
		});
		expect(createSpy).not.toHaveBeenCalled();
		expect(result.exitCode).not.toBe(0);
	} finally {
		await authStorage.close();
	}
});
