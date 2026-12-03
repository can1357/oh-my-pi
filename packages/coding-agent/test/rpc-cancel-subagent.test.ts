import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Context } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { LoadExtensionsResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import {
	handleRpcCancelSubagent,
	handleRpcSteerSubagent,
	RpcShutdownCoordinator,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { RpcSubagentRegistry } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents";
import type { RpcSubagentFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { getAgentTombstonePath } from "@oh-my-pi/pi-coding-agent/registry/agent-tombstone";
import type { CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type {
	PromptOptions,
	QueuedMessageTarget,
	SteerOptions,
} from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import {
	attachIrcWakeTurnMonitor,
	runSubagentFollowUpTurn,
	runSubprocess,
} from "@oh-my-pi/pi-coding-agent/task/executor";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import {
	type AgentDefinition,
	type SubagentLifecyclePayload,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
} from "@oh-my-pi/pi-coding-agent/task/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { __resetDirsFromEnvForTests, removeSyncWithRetries, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { createSessionDefaults } from "./helpers/session-defaults";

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
			model: undefined,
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
	});

	/**
	 * A subagent the roster lists running whose ref is idle between two turns of a
	 * run nobody ended or accepted, as a follow-up run is before its first turn.
	 * Its session mirrors AgentSession's steering queue: a steer that finds no run
	 * open is held for the next run (`idleSteer`), a take-back by `queueId` removes
	 * exactly that steer, and one by text the first with that text.
	 */
	function registerSubagentBetweenTurns() {
		const id = "Worker";
		const sessionFile = path.join(sessionDir, `${id}.jsonl`);
		const queuedSteers: Array<{ text: string; queueId?: string }> = [];
		const steerCalls: string[] = [];
		const listeners = new Set<(event: AgentSessionEvent) => void>();
		const steerQueued = Promise.withResolvers<void>();
		const session = {
			isStreaming: false,
			subscribe: (listener: (event: AgentSessionEvent) => void) => {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
			prompt: async (text: string, options?: PromptOptions) => {
				if (options?.streamingBehavior !== "steer" || !options.idleSteer) throw new Error("not a held steer");
				const { queueId, onTaken, onHeld } = options.idleSteer;
				await session.steer(text, undefined, { holdUntilNextRun: true, queueId, onTaken });
				onHeld();
				return true;
			},
			steer: async (text: string, _images?: unknown, options?: SteerOptions) => {
				steerCalls.push(text);
				queuedSteers.push({ text, queueId: options?.queueId });
				steerQueued.resolve();
			},
			removeQueuedMessage: (target: QueuedMessageTarget) => {
				const index = queuedSteers.findIndex(steer =>
					typeof target === "string" ? steer.text === target : steer.queueId === target.queueId,
				);
				if (index >= 0) queuedSteers.splice(index, 1);
				return index >= 0;
			},
			abort: async () => {
				calls.push(`abort:${id}`);
			},
			dispose: async () => {
				calls.push(`dispose:${id}`);
			},
		} as unknown as AgentSession;
		emitLifecycle(id, "started", sessionFile);
		AgentRegistry.global().register({ id, displayName: id, kind: "sub", session, sessionFile, status: "idle" });
		return {
			id,
			session,
			queuedSteers,
			steerCalls,
			/** Resolves once a steer reached the subagent's session. */
			steerQueued: steerQueued.promise,
			/** Listeners subscribed to the subagent's session. */
			sessionListenerCount: () => listeners.size,
			/** Someone other than the steer's sender takes its message off the queue. */
			takeBackElsewhere: (text: string) => session.removeQueuedMessage(text, "steering"),
		};
	}

	test("cancels a subagent idle between two turns of its run", async () => {
		const subagent = registerSubagentBetweenTurns();

		await expect(handleRpcCancelSubagent(registry, subagent.id)).resolves.toBe(true);

		expect(calls).toEqual([`abort:${subagent.id}`, `dispose:${subagent.id}`]);
		expect(AgentRegistry.global().get(subagent.id)?.status).toBe("aborted");
	});

	test("steer_subagent takes its message back and answers an error when the subagent stops before its next turn", async () => {
		const subagent = registerSubagentBetweenTurns();
		const answer = handleRpcSteerSubagent(registry, subagent.id, "Also check the README.");
		await Promise.race([answer, subagent.steerQueued]);

		await expect(handleRpcCancelSubagent(registry, subagent.id)).resolves.toBe(true);

		await expect(answer).resolves.toBe(`Subagent's run ended before the message reached it: ${subagent.id}`);
		expect(subagent.queuedSteers).toEqual([]);
	});

	test("steer_subagent answers an error when someone else takes its message back and the run then ends", async () => {
		const subagent = registerSubagentBetweenTurns();
		const message = "Also check the README.";
		const answer = handleRpcSteerSubagent(registry, subagent.id, message);
		await Promise.race([answer, subagent.steerQueued]);
		expect(subagent.takeBackElsewhere(message)).toBe(true);

		// The parent accepts the run's result: the subagent is out of reach.
		AgentRegistry.global().markResultAccepted(subagent.id);

		await expect(answer).resolves.toBe(`The message was not delivered to subagent: ${subagent.id}`);
	});

	test("a deferred RPC shutdown ends a steer waiting between turns: the message is taken back", async () => {
		const betweenTurnSteers = new AbortController();
		let shutDown = false;
		// Wired as runRpcMode wires it; the steer is a tracked background command.
		const coordinator = new RpcShutdownCoordinator({
			isShutdownRequested: () => true,
			onShutdownRequested: () => betweenTurnSteers.abort(),
			performShutdown: async () => {
				shutDown = true;
			},
		});
		const subagent = registerSubagentBetweenTurns();
		const answer = handleRpcSteerSubagent(registry, subagent.id, "Also check the README.", betweenTurnSteers.signal);
		coordinator.track(answer.then(() => {}));
		await Promise.race([answer, subagent.steerQueued]);

		// Nothing else ends the subagent's wait: a steer that held the shutdown
		// would show as this case's timeout.
		await coordinator.checkShutdownRequested();

		expect(shutDown).toBe(true);
		await expect(answer).resolves.toBe(`Subagent's run ended before the message reached it: ${subagent.id}`);
		expect(subagent.queuedSteers).toEqual([]);
	});

	test("steer_subagent answers at once, queueing nothing and leaving no subscription, when the RPC shutdown already began", async () => {
		const betweenTurnSteers = new AbortController();
		betweenTurnSteers.abort();
		const subagent = registerSubagentBetweenTurns();
		// The steer's `ensureLive` builds the lifecycle manager on first use, which
		// subscribes to the registry for good; build it first so only the steer's own count.
		AgentLifecycleManager.global();
		/** Subscriptions the steer made and did not end, per source. */
		const live = { registry: 0, global: 0, shutdown: 0 };
		const track = (target: { onChange(listener: () => void): () => void }, key: "registry" | "global") => {
			const onChange = target.onChange.bind(target);
			vi.spyOn(target, "onChange").mockImplementation(listener => {
				live[key]++;
				const unsubscribe = onChange(listener);
				return () => {
					live[key]--;
					unsubscribe();
				};
			});
		};
		track(registry, "registry");
		track(AgentRegistry.global(), "global");
		const signal = betweenTurnSteers.signal;
		const addEventListener = signal.addEventListener.bind(signal);
		const removeEventListener = signal.removeEventListener.bind(signal);
		vi.spyOn(signal, "addEventListener").mockImplementation((type, listener, options) => {
			if (type === "abort" && listener) live.shutdown++;
			addEventListener(type, listener, options);
		});
		vi.spyOn(signal, "removeEventListener").mockImplementation((type, listener, options) => {
			if (type === "abort" && listener) live.shutdown--;
			removeEventListener(type, listener, options);
		});
		const sessionListeners = subagent.sessionListenerCount();

		await expect(handleRpcSteerSubagent(registry, subagent.id, "Also check the README.", signal)).resolves.toBe(
			`Subagent's run ended before the message reached it: ${subagent.id}`,
		);

		expect(subagent.steerCalls).toEqual([]);
		expect(subagent.queuedSteers).toEqual([]);
		expect(live).toEqual({ registry: 0, global: 0, shutdown: 0 });
		expect(subagent.sessionListenerCount()).toBe(sessionListeners);
	});

	/**
	 * A run whose setup fails before its first prompt: the session enables the
	 * parent-owned `todo` tool, and taking it away throws. `onIdle` runs the
	 * moment the run's cleanup leaves the ref idle, before the terminal
	 * lifecycle frame prunes the roster.
	 */
	function runFailingInSetup<T>(onIdle: () => T) {
		const id = "Worker";
		const session = {
			...createSessionDefaults(),
			state: { messages: [] },
			agent: { state: { systemPrompt: ["test"] } },
			model: undefined,
			extensionRunner: undefined,
			sessionManager: { appendSessionInit: () => {} },
			getActiveToolNames: () => ["read", "todo", "yield"],
			getEnabledToolNames: () => ["read", "todo", "yield"],
			setActiveToolsByName: async () => {
				throw new Error("tool registry unavailable");
			},
			setWorkPoolYieldItems: () => {},
			subscribe: () => () => {},
			getAsyncJobSnapshot: () => ({ running: [], recent: [] }),
			trackIrcReply: () => {},
		} as unknown as AgentSession;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async () => {
			AgentRegistry.global().register({
				id,
				displayName: id,
				kind: "sub",
				session,
				sessionFile: path.join(sessionDir, `${id}.jsonl`),
				status: "running",
			});
			return {
				session,
				extensionsResult: {} as unknown as LoadExtensionsResult,
				setToolUIContext: () => {},
				eventBus: new EventBus(),
			} as CreateAgentSessionResult;
		});
		let atIdle: { listed: string | undefined; value: T } | undefined;
		const unsubscribe = AgentRegistry.global().onChange(event => {
			if (atIdle || event.type !== "status_changed" || event.ref.id !== id || event.ref.status !== "idle") return;
			atIdle = { listed: registry.getSubagents().find(snapshot => snapshot.id === id)?.status, value: onIdle() };
		});
		const agent: AgentDefinition = { name: "task", description: "test", systemPrompt: "test", source: "bundled" };
		const run = runSubprocess({
			cwd: sessionDir,
			agent,
			task: "work",
			index: 0,
			id,
			eventBus,
			artifactsDir: sessionDir,
		});
		return {
			id,
			result: run.finally(unsubscribe),
			atIdle: () => atIdle,
		};
	}

	// Regression: a host cancels a subagent whose first run failed in its setup, before its first
	// prompt, as the run's cleanup leaves it idle and before the terminal lifecycle frame prunes the
	// roster; the cancel kills and tombstones a subagent whose run already ended, where
	// `cancel_subagent` answers `cancelled: false`.
	test("cancel_subagent leaves a subagent idle whose first run failed in its setup while its cleanup still holds it", async () => {
		const subagent = runFailingInSetup(() => handleRpcCancelSubagent(registry, "Worker"));

		expect(await subagent.result).toMatchObject({ exitCode: 1, aborted: false });
		expect(subagent.atIdle()?.listed).toBe("running");
		await expect(subagent.atIdle()?.value).resolves.toBe(false);
		expect(AgentRegistry.global().get(subagent.id)?.status).toBe("idle");
	});

	test("steer_subagent refuses at once a subagent whose run failed while its cleanup still holds it", async () => {
		const subagent = runFailingInSetup(() => {
			const answer = handleRpcSteerSubagent(registry, "Worker", "Also check the README.");
			// Refused before any wait: the answer is settled ahead of a pending marker queued after it.
			return Promise.race([answer, Promise.resolve().then(() => "still pending")]);
		});

		await subagent.result;
		expect(subagent.atIdle()?.listed).toBe("running");
		await expect(subagent.atIdle()?.value).resolves.toBe(`Subagent not running: ${subagent.id}`);
	});

	// Regression: a host cancels a kept-alive subagent as its IRC wake turn ends, before the
	// turn's terminal lifecycle frame prunes the roster, and the cancel kills and tombstones a
	// subagent whose turn already ended, where `cancel_subagent` answers `cancelled: false`.
	test("cancel_subagent leaves a subagent idle whose IRC wake turn ended while the turn's end is processed", async () => {
		const id = "Worker";
		let observer: ((records: unknown[]) => ((turnError?: unknown) => Promise<void>) | undefined) | undefined;
		let cancelled: Promise<boolean> | undefined;
		const session = {
			...createSessionDefaults(),
			subscribe: () => () => {},
			setIrcWakeTurnObserver: (next: typeof observer) => {
				observer = next;
			},
			trackIrcReply: () => {},
			getLastAssistantMessage: () => {
				// Read once the turn has ended: the host's cancel lands here.
				cancelled ??= handleRpcCancelSubagent(registry, id);
				return undefined;
			},
		} as unknown as AgentSession;
		AgentRegistry.global().register({
			id,
			displayName: id,
			kind: "sub",
			session,
			sessionFile: path.join(sessionDir, `${id}.jsonl`),
			status: "idle",
		});
		const agent: AgentDefinition = { name: "task", description: "test", systemPrompt: "test", source: "bundled" };
		attachIrcWakeTurnMonitor(session, { id, agent, eventBus });
		const turnEnded = observer?.([{ role: "user", content: "wake up" }]);
		if (!turnEnded) throw new Error("wake-turn observer was not registered");
		expect(registry.getSubagents().map(({ id, status }) => ({ id, status }))).toEqual([{ id, status: "running" }]);
		// The turn runs and settles; the run-state mirror moves the ref.
		AgentRegistry.global().setStatus(id, "running", session);
		AgentRegistry.global().setStatus(id, "idle", session);

		await turnEnded();

		await expect(cancelled).resolves.toBe(false);
		expect(AgentRegistry.global().get(id)?.status).toBe("idle");
	});
});

const AGENT_ID = "Worker";
const PARENT_ID = "Main";
const CHILD_ID = "Worker.Child";
const WAITING = "Started the child agent; waiting for its result.";
const REPORT = "FULL_REPORT: the child's findings.";
const MESSAGE = "Also check the README.";
const MOCK_API_SOURCE = "test/rpc-cancel-subagent";
const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
const AGENT: AgentDefinition = { name: "task", description: "test", systemPrompt: "test", source: "bundled" };

/**
 * The same commands against subagents the task executor runs on a real session
 * and a mock model: between two turns of a run its ref can be idle while the
 * roster lists it running.
 */
describe("cancel_subagent and steer_subagent between a subagent's turns", () => {
	setDefaultTimeout(20_000);
	let savedEnv: Record<string, string | undefined> = {};
	let root: string;
	let manager: AsyncJobManager;
	let eventBus: EventBus;
	let roster: RpcSubagentRegistry;
	/** Called with each frame the roster writes to the host. */
	let onFrame: (frame: RpcSubagentFrame) => void;
	/** Teardown registered by runs and jobs, run before the globals reset. */
	const cleanups: Array<() => void> = [];

	const restoreEnvValue = (key: string, value: string | undefined): void => {
		if (value === undefined) {
			delete process.env[key];
			delete Bun.env[key];
			return;
		}
		process.env[key] = value;
		Bun.env[key] = value;
	};

	beforeEach(async () => {
		savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
		root = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-rpc-between-turns-"));
		const home = path.join(root, "home");
		await fsp.mkdir(home, { recursive: true });
		restoreEnvValue("HOME", home);
		vi.spyOn(os, "homedir").mockReturnValue(home);
		setAgentDir(path.join(home, ".omp", "agent"));
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
		registerMockApi(MOCK_API_SOURCE);
		manager = new AsyncJobManager({ maxRunningJobs: 4 });
		AsyncJobManager.setInstance(manager);
		eventBus = new EventBus();
		onFrame = () => {};
		roster = new RpcSubagentRegistry(eventBus, frame => onFrame(frame));
		roster.setSubscriptionLevel("progress");
	});

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0)) cleanup();
		roster.dispose();
		await AgentLifecycleManager.global().dispose();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
		AsyncJobManager.setInstance(undefined);
		await manager.dispose({ timeoutMs: 1_000 });
		unregisterCustomApis(MOCK_API_SOURCE);
		vi.restoreAllMocks();
		for (const key of ENV_KEYS) restoreEnvValue(key, savedEnv[key]);
		__resetDirsFromEnvForTests();
		AgentStorage.close();
		closeModelCache();
		await removeWithRetries(root);
	});

	/** Texts of every message of a request's context. */
	function contextTexts(context: Context): string[] {
		return context.messages.flatMap(message => {
			const content = message.content as unknown;
			if (typeof content === "string") return [content];
			if (!Array.isArray(content)) return [];
			return content.flatMap(part =>
				part && typeof part === "object" && "text" in part ? [String(part.text)] : [],
			);
		});
	}

	/**
	 * Registers the subagent's eval `agent()` job as `runEvalAgent` registers it: a task job on the
	 * parent's manager, owned by the subagent. It runs until `result` resolves or it is cancelled.
	 */
	function startEvalAgentJob(result: Promise<string>): void {
		manager.register(
			"task",
			CHILD_ID,
			async ({ signal, markRunning }) => {
				markRunning();
				const cancelled = Promise.withResolvers<never>();
				signal.addEventListener("abort", () => cancelled.reject(new Error("cancelled")), { once: true });
				return await Promise.race([result, cancelled.promise]);
			},
			{ id: CHILD_ID, agentId: CHILD_ID, ownerId: AGENT_ID },
		);
	}

	/**
	 * Starts a synchronous subagent run through the task executor: the test awaits the run, as a
	 * parent's foreground task call does. `respond` answers request `n`; `structured` makes the run
	 * answer through `yield`.
	 */
	async function startRun(respond: (request: number, context: Context) => MockResponse, structured = false) {
		const cwd = path.join(root, "home", "work");
		const artifactsDir = path.join(root, "artifacts");
		await fsp.mkdir(cwd, { recursive: true });
		await fsp.mkdir(artifactsDir, { recursive: true });
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("mock", "test-key");
		const modelRegistry = new ModelRegistry(authStorage);
		let request = 0;
		const loopStopped = Promise.withResolvers<void>();
		const mock = createMockModel({
			handler: async context => {
				const n = ++request;
				if (n === 1) {
					// Resolves once the first turn's model loop stopped: the run pauses or ends.
					const session = AgentRegistry.global().get(AGENT_ID)?.session;
					const unsubscribe = session?.subscribe(event => {
						if (event.type !== "agent_pause" && event.type !== "agent_end") return;
						unsubscribe?.();
						loopStopped.resolve();
					});
				}
				return respond(n, context);
			},
		});
		const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
		vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [mock, ...catalogAvailable(kind)]);
		cleanups.push(() => authStorage.close());
		const settings = Settings.isolated({
			"task.agentIdleTtlMs": 0,
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
			"advisor.enabled": false,
			modelRoles: { default: "mock/mock-model" },
		});
		const teardown = new AbortController();
		const run = runSubprocess({
			cwd,
			artifactsDir,
			agent: AGENT,
			task: "work",
			index: 0,
			id: AGENT_ID,
			parentAgentId: PARENT_ID,
			asyncJobManager: manager,
			eventBus,
			signal: teardown.signal,
			outputSchema: structured ? {} : undefined,
			modelOverride: "mock/mock-model",
			authStorage,
			modelRegistry,
			settings,
			enableLsp: false,
			enableMCP: false,
		});
		cleanups.push(() => teardown.abort());
		return {
			run,
			cwd,
			artifactsDir,
			authStorage,
			modelRegistry,
			settings,
			/** Resolves once the first turn's model loop stopped. */
			loopStopped: loopStopped.promise,
			/** Whether any request showed the model `text`. */
			saw: (text: string) => mock.calls.some(call => contextTexts(call.context).some(part => part.includes(text))),
			/** How many requests the model got. */
			requests: () => mock.calls.length,
		};
	}

	/** Ends request `n` of a structured run in prose, and every other request with a `yield`. */
	const proseThenYield =
		(proseRequest: number) =>
		(request: number, context: Context): MockResponse => {
			if (context.messages.at(-1)?.role === "toolResult") return { content: ["ok"] };
			if (request === proseRequest) return { content: ["Working on it."] };
			const args = { type: "result", data: REPORT };
			return { content: [{ type: "toolCall", id: `yield-${request}`, name: "yield", arguments: args }] };
		};

	/** Runs `onIdle` the moment the subagent's ref goes idle, before anything else reacts. */
	function whenIdle<T>(onIdle: () => T): () => { listed: string | undefined; value: T } | undefined {
		let atIdle: { listed: string | undefined; value: T } | undefined;
		const unsubscribe = AgentRegistry.global().onChange(event => {
			if (atIdle || event.type !== "status_changed" || event.ref.id !== AGENT_ID || event.ref.status !== "idle")
				return;
			atIdle = { listed: roster.getSubagents().find(snapshot => snapshot.id === AGENT_ID)?.status, value: onIdle() };
		});
		cleanups.push(unsubscribe);
		return () => atIdle;
	}

	/** What `get_subagents` lists: each subagent's id and status. */
	const listed = () => roster.getSubagents().map(({ id, status }) => ({ id, status }));

	it("cancels a subagent waiting between turns for its eval agent() job, and ends the job", async () => {
		const child = Promise.withResolvers<string>();
		cleanups.push(() => child.resolve("stopped"));
		const subagent = await startRun(request => {
			if (request === 1) startEvalAgentJob(child.promise);
			return { content: [request === 1 ? WAITING : REPORT] };
		});
		await subagent.loopStopped;
		expect(listed()).toEqual([{ id: AGENT_ID, status: "running" }]);
		const job = manager.getJob(CHILD_ID);
		expect(job?.status).toBe("running");

		await expect(handleRpcCancelSubagent(roster, AGENT_ID)).resolves.toBe(true);

		await job?.promise;
		expect(job?.status).toBe("cancelled");
		expect((await subagent.run).aborted).toBe(true);
		expect(roster.getSubagents()).toEqual([]);
		expect(AgentRegistry.global().get(AGENT_ID)?.status).toBe("aborted");
	});

	it("steer_subagent's message reaches a subagent waiting between turns for its eval agent() job", async () => {
		const child = Promise.withResolvers<string>();
		cleanups.push(() => child.resolve("stopped"));
		const subagent = await startRun((request, context) => {
			if (request === 1) startEvalAgentJob(child.promise);
			if (request === 1) return { content: [WAITING] };
			if (contextTexts(context).at(-1)?.includes(MESSAGE)) return { content: ["Noted; still waiting."] };
			return { content: [REPORT] };
		});
		await subagent.loopStopped;
		expect(listed()).toEqual([{ id: AGENT_ID, status: "running" }]);

		await expect(handleRpcSteerSubagent(roster, AGENT_ID, MESSAGE)).resolves.toBeUndefined();

		child.resolve("child done");
		expect((await subagent.run).aborted).toBeFalsy();
		expect(subagent.saw(MESSAGE)).toBe(true);
	});

	it("refuses a subagent idle between turns once the parent accepted its result", async () => {
		let atAcceptance: { listed: string | undefined; refStatus: string; cancelled: Promise<boolean> } | undefined;
		// The host's cancel lands once the result is accepted, before the terminal lifecycle frame prunes the roster.
		const unsubscribe = AgentRegistry.global().onChange(event => {
			if (atAcceptance || event.ref.id !== AGENT_ID || event.ref.lifecycle?.acceptedAt === undefined) return;
			atAcceptance = {
				listed: roster.getSubagents().find(snapshot => snapshot.id === AGENT_ID)?.status,
				refStatus: event.ref.status,
				cancelled: handleRpcCancelSubagent(roster, AGENT_ID),
			};
		});
		cleanups.push(unsubscribe);
		const subagent = await startRun(() => ({ content: [REPORT] }));

		expect((await subagent.run).aborted).toBeFalsy();
		expect(atAcceptance).toMatchObject({ listed: "running", refStatus: "idle" });
		await expect(atAcceptance?.cancelled).resolves.toBe(false);
		expect(AgentRegistry.global().get(AGENT_ID)?.status).toBe("idle");
	});

	it("cancels a structured subagent idle between its turn without a yield and the yield reminder", async () => {
		const atIdle = whenIdle(() => handleRpcCancelSubagent(roster, AGENT_ID));
		const subagent = await startRun(proseThenYield(1), true);

		expect((await subagent.run).aborted).toBe(true);
		expect(atIdle()?.listed).toBe("running");
		await expect(atIdle()?.value).resolves.toBe(true);
		expect(AgentRegistry.global().get(AGENT_ID)?.status).toBe("aborted");
	});

	it("steer_subagent's message reaches the yield reminder's turn of a structured subagent idle between turns", async () => {
		const atIdle = whenIdle(() => handleRpcSteerSubagent(roster, AGENT_ID, MESSAGE));
		const subagent = await startRun(proseThenYield(1), true);

		const result = await subagent.run;
		expect(atIdle()?.listed).toBe("running");
		await expect(atIdle()?.value).resolves.toBeUndefined();
		expect(result).toMatchObject({ exitCode: 0, aborted: false });
		expect(subagent.saw(MESSAGE)).toBe(true);
	});

	// Regression: a host cancels a subagent whose run's drive threw (here the acceptance of its
	// result, a registry call, failed) while the run's cleanup still holds it, and the cancel kills
	// and tombstones a subagent whose run already ended, where `cancel_subagent` answers
	// `cancelled: false` for a run that is only being cleaned up.
	it("cancel_subagent leaves a subagent idle whose run's drive threw while its cleanup still holds it", async () => {
		vi.spyOn(AgentRegistry.global(), "markResultAccepted").mockImplementation(() => {
			throw new Error("registry unreachable");
		});
		let atCleanup:
			| { listed: string | undefined; refStatus: string | undefined; cancelled: Promise<boolean> }
			| undefined;
		// The host's cancel lands as the run's cleanup reaps its jobs, before the terminal
		// lifecycle frame prunes the roster.
		const reap = AsyncJobManager.prototype.cancelAndReapOwnerJobs;
		vi.spyOn(AsyncJobManager.prototype, "cancelAndReapOwnerJobs").mockImplementation(function (
			this: AsyncJobManager,
			ownerId: string,
			deadlineAt: number,
		) {
			atCleanup ??= {
				listed: roster.getSubagents().find(snapshot => snapshot.id === AGENT_ID)?.status,
				refStatus: AgentRegistry.global().get(AGENT_ID)?.status,
				cancelled: handleRpcCancelSubagent(roster, AGENT_ID),
			};
			return reap.call(this, ownerId, deadlineAt);
		});
		const subagent = await startRun(() => ({ content: [REPORT] }));
		const result = await subagent.run;

		expect(atCleanup).toMatchObject({ listed: "running", refStatus: "idle" });
		await expect(atCleanup?.cancelled).resolves.toBe(false);
		expect(AgentRegistry.global().get(AGENT_ID)?.status).toBe("idle");
		expect(result.aborted).toBeFalsy();
	});

	it("cancel_subagent reaches a follow-up run listed before its first turn", async () => {
		const subagent = await startRun(request => ({ content: [request === 1 ? REPORT : "FOLLOW_UP_REPORT"] }));
		expect((await subagent.run).output).toBe(REPORT);
		let atStart:
			| { listed: string | undefined; refStatus: string | undefined; cancelled: Promise<boolean> }
			| undefined;
		// The host's cancel lands as the follow-up is listed, before its first turn starts.
		onFrame = frame => {
			if (atStart || frame.type !== "subagent_lifecycle" || frame.payload.status !== "started") return;
			atStart = {
				listed: roster.getSubagents().find(snapshot => snapshot.id === AGENT_ID)?.status,
				refStatus: AgentRegistry.global().get(AGENT_ID)?.status,
				cancelled: handleRpcCancelSubagent(roster, AGENT_ID),
			};
		};

		// The follow-up settles: the cancel ends a run whose first turn had not started.
		const result = await runSubagentFollowUpTurn({
			id: AGENT_ID,
			agent: AGENT,
			message: "report again",
			artifactsDir: subagent.artifactsDir,
			eventBus,
		});

		expect(atStart).toMatchObject({ listed: "running", refStatus: "idle" });
		await expect(atStart?.cancelled).resolves.toBe(true);
		expect(result.aborted).toBe(true);
		expect(AgentRegistry.global().get(AGENT_ID)?.status).toBe("aborted");
	});

	it("steer_subagent's message reaches the first turn of a follow-up run listed before that turn starts", async () => {
		const subagent = await startRun(request => ({ content: [request === 1 ? REPORT : "FOLLOW_UP_REPORT"] }));
		expect((await subagent.run).output).toBe(REPORT);
		let atStart: { refStatus: string | undefined; answer: Promise<string | undefined> } | undefined;
		// The host's steer lands as the follow-up is listed, before its first turn starts.
		onFrame = frame => {
			if (atStart || frame.type !== "subagent_lifecycle" || frame.payload.status !== "started") return;
			atStart = {
				refStatus: AgentRegistry.global().get(AGENT_ID)?.status,
				answer: handleRpcSteerSubagent(roster, AGENT_ID, MESSAGE),
			};
		};

		const result = await runSubagentFollowUpTurn({
			id: AGENT_ID,
			agent: AGENT,
			message: "report again",
			artifactsDir: subagent.artifactsDir,
			eventBus,
		});

		expect(atStart?.refStatus).toBe("idle");
		await expect(atStart?.answer).resolves.toBeUndefined();
		expect(result.aborted).toBeFalsy();
		expect(subagent.saw(MESSAGE)).toBe(true);
	});

	it("an Agent Hub kill ends a follow-up run when it lands while the run acquires its session", async () => {
		const subagent = await startRun(request => ({ content: [request === 1 ? REPORT : "FOLLOW_UP_REPORT"] }));
		expect((await subagent.run).output).toBe(REPORT);
		const ref = AgentRegistry.global().get(AGENT_ID);
		const session = ref?.session;
		if (!ref || !session) throw new Error("the subagent has no live session");
		// The follow-up installs its yield contract, then confirms the live session. The kill lands as that
		// confirmation returns the session, before the run reads the subagent's ref.
		const lifecycle = AgentLifecycleManager.global();
		const ensureLive = lifecycle.ensureLive.bind(lifecycle);
		const installYieldItems = session.setWorkPoolYieldItems.bind(session);
		let installed = false;
		const confirming = Promise.withResolvers<void>();
		const killed = Promise.withResolvers<void>();
		cleanups.push(() => killed.resolve());
		vi.spyOn(session, "setWorkPoolYieldItems").mockImplementation(async items => {
			await installYieldItems(items);
			installed = true;
		});
		vi.spyOn(lifecycle, "ensureLive").mockImplementation(async id => {
			const live = await ensureLive(id);
			if (installed) {
				confirming.resolve();
				await killed.promise;
			}
			return live;
		});

		const followUp = runSubagentFollowUpTurn({
			id: AGENT_ID,
			agent: AGENT,
			message: "report again",
			artifactsDir: subagent.artifactsDir,
			eventBus,
		});
		await confirming.promise;
		await expect(lifecycle.release(AGENT_ID, ref, { tombstone: true })).resolves.toBe(true);
		killed.resolve();

		// The follow-up settles as aborted instead of driving the released session.
		expect(await followUp).toMatchObject({ aborted: true });
		expect(AgentRegistry.global().get(AGENT_ID)?.status).toBe("aborted");
	});

	it("an Agent Hub kill ends a follow-up run when it lands while the run installs its yield contract", async () => {
		const subagent = await startRun(request => ({ content: [request === 1 ? REPORT : "FOLLOW_UP_REPORT"] }));
		expect((await subagent.run).output).toBe(REPORT);
		const ref = AgentRegistry.global().get(AGENT_ID);
		const session = ref?.session;
		const sessionFile = ref?.sessionFile;
		if (!ref || !session || !sessionFile) throw new Error("the subagent has no live session");
		// The CLI's cold reviver, which reopens a killed subagent from its transcript.
		const owner = {
			sessionManager: {
				getCwd: () => subagent.cwd,
				getArtifactManager: () => undefined,
				getSessionId: () => "root-session",
			},
			effectiveExtensionRoots: { explicit: [], mode: "merge", configured: [], configuredLevel: "user" },
			preparedExtensions: undefined,
			asyncJobManager: manager,
			settings: subagent.settings,
		} as unknown as AgentSession;
		const lifecycle = AgentLifecycleManager.global();
		lifecycle.setPersistedSubagentReviverFactory(
			createPersistedSubagentReviverFactory({
				session: owner,
				authStorage: subagent.authStorage,
				modelRegistry: subagent.modelRegistry,
				settings: subagent.settings,
				enableLsp: false,
				eventBus,
			}),
			() => 0,
		);
		// The follow-up's first yield-contract install starts, then waits until the kill landed.
		const installYieldItems = session.setWorkPoolYieldItems.bind(session);
		const installing = Promise.withResolvers<void>();
		const killed = Promise.withResolvers<void>();
		cleanups.push(() => killed.resolve());
		let holding = true;
		vi.spyOn(session, "setWorkPoolYieldItems").mockImplementation(async items => {
			if (!holding) return installYieldItems(items);
			holding = false;
			const install = installYieldItems(items);
			void install.catch(() => {});
			installing.resolve();
			await killed.promise;
			return install;
		});

		const followUp = runSubagentFollowUpTurn({
			id: AGENT_ID,
			agent: AGENT,
			message: "report again",
			artifactsDir: subagent.artifactsDir,
			eventBus,
		});
		await installing.promise;
		await expect(lifecycle.release(AGENT_ID, ref, { tombstone: true })).resolves.toBe(true);
		killed.resolve();

		// The follow-up settles as aborted without asking the model, and the agent stays killed.
		expect(await followUp).toMatchObject({ aborted: true });
		expect(subagent.requests()).toBe(1);
		expect(AgentRegistry.global().get(AGENT_ID)?.status).toBe("aborted");
		expect(await Bun.file(getAgentTombstonePath(sessionFile)).exists()).toBe(true);
	});
});
