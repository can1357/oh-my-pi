import { afterEach, expect, it, vi } from "bun:test";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgTemperature } from "@oh-my-pi/pi-coding-agent/session/settings";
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

it("stops forwarding parent setting changes to a subagent whose abort beat its session's creation", async () => {
	using tempDir = TempDir.createSync("@pi-task-launch-");
	const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
	const sessionGate = Promise.withResolvers<void>();
	try {
		vi.spyOn(ModelRegistry.prototype, "refresh").mockResolvedValue(undefined);
		const parent = Settings.isolated();
		const creating = Promise.withResolvers<Settings>();
		const dispose = vi.fn(async () => {});
		const session = { ...createSessionDefaults(), dispose } as unknown as AgentSession;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			if (!options?.settings) throw new Error("subagent session created without settings");
			creating.resolve(options.settings);
			await sessionGate.promise;
			return {
				session,
				extensionsResult: { extensions: [], errors: [], runtime: new ExtensionRuntime() },
				setToolUIContext: () => {},
				eventBus: new EventBus(),
			};
		});

		const abort = new AbortController();
		const run = runSubprocess({
			cwd: tempDir.path(),
			agent: { name: "task", description: "test", systemPrompt: "test", source: "bundled" },
			task: "test",
			index: 0,
			id: "task-launch-abort-race",
			authStorage,
			settings: parent,
			signal: abort.signal,
			enableLsp: false,
			enableIrc: false,
		});
		const subagentSettings = await creating.promise;
		const seen: number[] = [];
		cfgTemperature.listen(subagentSettings, value => void seen.push(value));
		abort.abort();
		expect((await run).aborted).toBe(true);

		// The session resolves after the run gave up on it, and the run disposes it then.
		sessionGate.resolve();
		// That dispose and what follows it are fire-and-forget microtasks with no handle to await:
		// a zero-length task turn drains them.
		await Bun.sleep(0);
		expect(dispose).toHaveBeenCalledTimes(1);

		cfgTemperature.override(parent, 0.7);
		// Listeners run one microtask after the write.
		await Promise.resolve();
		expect(seen).toEqual([]);
		// Reads of the released overlay still fall through to the parent.
		expect(cfgTemperature.get(subagentSettings)).toBe(0.7);
	} finally {
		sessionGate.resolve();
		await authStorage.close();
	}
}, 10_000);
