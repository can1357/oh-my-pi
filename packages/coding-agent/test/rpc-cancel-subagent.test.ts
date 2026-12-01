import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { LoadExtensionsResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { handleRpcCancelSubagent } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { RpcSubagentRegistry } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents";
import type { RpcSubagentFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import {
	type AgentDefinition,
	type SubagentLifecyclePayload,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
} from "@oh-my-pi/pi-coding-agent/task/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";

describe("handleRpcCancelSubagent", () => {
	let registry: RpcSubagentRegistry;
	let eventBus: EventBus;
	let frames: RpcSubagentFrame[];
	let calls: string[];
	/** Real directory: releasing a tombstone persists `<sessionFile>.tombstone`. */
	let sessionDir: string;
	let ownSessionFile: string;

	beforeEach(() => {
		sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rpc-cancel-"));
		ownSessionFile = path.join(sessionDir, "SubagentA.jsonl");
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		calls = [];
		frames = [];
		eventBus = new EventBus();
		registry = new RpcSubagentRegistry(eventBus, frame => frames.push(frame));
	});

	afterEach(() => {
		registry.dispose();
		vi.restoreAllMocks();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		removeSyncWithRetries(sessionDir);
	});

	function emitLifecycle(id: string, status: SubagentLifecyclePayload["status"], sessionFile = ownSessionFile): void {
		eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
			id,
			index: 0,
			agent: "task",
			agentSource: "bundled",
			status,
			sessionFile,
		} satisfies SubagentLifecyclePayload);
	}

	function registerLiveAgent(id: string, sessionFile = ownSessionFile, overrides: Partial<AgentSession> = {}) {
		AgentRegistry.global().register({
			id,
			displayName: id,
			kind: "sub",
			sessionFile,
			status: "running",
			session: {
				abort: async () => {
					calls.push(`abort:${id}`);
				},
				dispose: async () => {
					calls.push(`dispose:${id}`);
				},
				...overrides,
			} as AgentSession,
		});
	}

	test("aborts a running subagent and leaves an aborted tombstone", async () => {
		emitLifecycle("SubagentA", "started");
		registerLiveAgent("SubagentA");

		await expect(handleRpcCancelSubagent(registry, "SubagentA")).resolves.toBe(true);

		expect(calls).toEqual(["abort:SubagentA", "dispose:SubagentA"]);
		const ref = AgentRegistry.global().get("SubagentA");
		expect(ref?.status).toBe("aborted");
		expect(ref?.session).toBeNull();
	});

	test.each(["different session", "accepted result", "unreported", "completed"] as const)(
		"does not abort a live agent with %s",
		async state => {
			const id = "SubagentA";
			if (state !== "unreported") emitLifecycle(id, "started");
			const file = state === "different session" ? path.join(sessionDir, "other", `${id}.jsonl`) : ownSessionFile;
			registerLiveAgent(id, file);
			if (state === "accepted result") AgentRegistry.global().markResultAccepted(id);
			if (state === "completed") emitLifecycle(id, "completed");
			await expect(handleRpcCancelSubagent(registry, id)).resolves.toBe(false);
			expect(calls).toEqual([]);
			expect(AgentRegistry.global().get(id)?.status).toBe(state === "accepted result" ? "idle" : "running");
		},
	);

	test("does not let the run's result be accepted while the abort settles", async () => {
		emitLifecycle("SubagentA", "started");
		let acceptedDuringAbort: boolean | undefined;
		registerLiveAgent("SubagentA", ownSessionFile, {
			abort: async () => {
				acceptedDuringAbort = AgentRegistry.global().markResultAccepted("SubagentA");
			},
		});

		await expect(handleRpcCancelSubagent(registry, "SubagentA")).resolves.toBe(true);

		expect(acceptedDuringAbort).toBe(false);
		expect(AgentRegistry.global().get("SubagentA")?.status).toBe("aborted");
	});

	test("reports a failed tombstone write as an error while the abort is still settling", async () => {
		// The tombstone sidecar lands next to the transcript; a missing directory
		// makes the write fail with ENOENT. release() disposes the session after
		// that failure and then rejects, so the abort stays pending until dispose
		// ran plus one macrotask hop: the release rejection lands mid-abort.
		const missingDirSessionFile = path.join(sessionDir, "missing", "SubagentA.jsonl");
		emitLifecycle("SubagentA", "started", missingDirSessionFile);
		const disposed = Promise.withResolvers<void>();
		const nextMacrotask = () => new Promise<void>(resolve => setImmediate(resolve));
		registerLiveAgent("SubagentA", missingDirSessionFile, {
			abort: async () => {
				await disposed.promise;
				await nextMacrotask();
				calls.push("abort:SubagentA");
			},
			dispose: async () => {
				calls.push("dispose:SubagentA");
				disposed.resolve();
			},
		});
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		try {
			await expect(handleRpcCancelSubagent(registry, "SubagentA")).rejects.toMatchObject({ code: "ENOENT" });
			await nextMacrotask();
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}

		expect(unhandled).toEqual([]);
		expect(calls).toEqual(["dispose:SubagentA", "abort:SubagentA"]);
		expect(AgentRegistry.global().get("SubagentA")?.status).toBe("aborted");
	});

	test("is a no-op for a second cancel of the same subagent", async () => {
		emitLifecycle("SubagentA", "started");
		registerLiveAgent("SubagentA");
		await handleRpcCancelSubagent(registry, "SubagentA");
		calls = [];

		await expect(handleRpcCancelSubagent(registry, "SubagentA")).resolves.toBe(false);
		expect(calls).toEqual([]);
	});

	test("settles a foreground nested task run as aborted and emits the aborted lifecycle frame", async () => {
		const id = "Worker.Child";
		const artifactsDir = sessionDir;
		const promptEntered = Promise.withResolvers<void>();
		const listeners: Array<(event: AgentSessionEvent) => void> = [];
		// Minimal session whose turn never finishes on its own: only a cancel can end the run.
		const session = {
			state: { messages: [] },
			agent: { state: { systemPrompt: ["test"] } },
			sessionId: "child-session-id",
			model: { provider: "anthropic", id: "claude-test" },
			extensionRunner: undefined,
			sessionManager: { appendSessionInit: () => {} },
			getActiveToolNames: () => ["read", "yield"],
			getEnabledToolNames: () => ["read", "yield"],
			getMountedToolCommandNames: () => [],
			getToolByName: () => undefined,
			setActiveToolsByName: async () => {},
			setWorkPoolYieldItems: () => {},
			subscribe: (listener: (event: AgentSessionEvent) => void) => {
				listeners.push(listener);
				return () => listeners.splice(listeners.indexOf(listener), 1);
			},
			prompt: async () => {
				promptEntered.resolve();
				await Promise.withResolvers<never>().promise;
			},
			waitForIdle: async () => {},
			isAdvisorActive: () => false,
			prepareForHeadlessAdvisorDrain: () => {},
			waitForAdvisorCatchup: async () => true,
			getLastAssistantMessage: () => undefined,
			isRunActive: false,
			wakeSources: undefined,
			waitForRunEnd: async () => {},
			getAsyncJobSnapshot: () => ({ running: [], recent: [] }),
			abort: async () => {},
			dispose: async () => {},
			setIrcWakeTurnObserver: () => {},
			holdIrcWakes: () => () => {},
			trackIrcReply: () => {},
			subscribeRunState: () => () => {},
			addDisposer: () => {},
		} as unknown as AgentSession;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async () => {
			// Session creation registers the spawned agent.
			AgentRegistry.global().register({
				id,
				displayName: id,
				kind: "sub",
				session,
				sessionFile: path.join(artifactsDir, `${id}.jsonl`),
				status: "running",
			});
			return {
				session,
				extensionsResult: {} as unknown as LoadExtensionsResult,
				setToolUIContext: () => {},
				eventBus: new EventBus(),
			} as CreateAgentSessionResult;
		});
		registry.setSubscriptionLevel("progress");
		const agent: AgentDefinition = { name: "task", description: "test", systemPrompt: "test", source: "bundled" };

		// Foreground: awaited directly, with no async job behind it.
		const run = runSubprocess({ cwd: artifactsDir, agent, task: "work", index: 0, id, eventBus, artifactsDir });
		await promptEntered.promise;

		await expect(handleRpcCancelSubagent(registry, id)).resolves.toBe(true);

		const result = await run;
		expect(result.aborted).toBe(true);
		expect(frames.filter(frame => frame.type === "subagent_lifecycle").map(frame => frame.payload.status)).toEqual([
			"started",
			"aborted",
		]);
		expect(registry.getSubagents()).toEqual([]);
		// The start frame names the child's own session and model for hosts that address it.
		const started = frames.find(frame => frame.type === "subagent_lifecycle" && frame.payload.status === "started");
		expect(started?.type === "subagent_lifecycle" ? started.payload : undefined).toMatchObject({
			sessionId: "child-session-id",
			model: "anthropic/claude-test",
		});
	});
});
