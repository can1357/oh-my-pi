import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as path from "node:path";
import { AgentBusyError } from "@oh-my-pi/pi-agent-core";
import type { UserMessage } from "@oh-my-pi/pi-ai";
import type { LoadExtensionsResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { handleRpcSteerSubagent } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { RpcSubagentRegistry } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import {
	type AgentSession,
	type AgentSessionEvent,
	PromptDroppedError,
} from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type {
	PromptOptions,
	QueuedMessageTarget,
	SteerOptions,
} from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import {
	type AgentDefinition,
	type SubagentLifecyclePayload,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
} from "@oh-my-pi/pi-coding-agent/task/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";

type SentMessage = { id: string; text: unknown; streamingBehavior: unknown };

/** How the fake session answers `prompt`; `dropped` resolves `true` unless `throwOnDrop` asks for a {@link PromptDroppedError}, as AgentSession does. */
type Delivery = "queued" | "turn-started" | "dropped";

describe("handleRpcSteerSubagent", () => {
	let registry: RpcSubagentRegistry;
	let eventBus: EventBus;
	let sent: SentMessage[];
	let tmp: TempDir;
	let sessionDir: string;
	let ownSessionFile: string;

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		sent = [];
		tmp = TempDir.createSync("@omp-rpc-steer-");
		sessionDir = tmp.path();
		ownSessionFile = path.join(sessionDir, "SubagentA.jsonl");
		eventBus = new EventBus();
		registry = new RpcSubagentRegistry(eventBus, () => {});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		registry.dispose();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		tmp.removeSync();
	});

	function emitLifecycle(id: string, status: SubagentLifecyclePayload["status"]): void {
		eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
			id,
			index: 0,
			agent: "task",
			agentSource: "bundled",
			status,
			sessionFile: ownSessionFile,
		} satisfies SubagentLifecyclePayload);
	}

	/** A live subagent recording `prompt` calls; `turn-started` emits `agent_start` and never settles, like a new turn. */
	function registerLiveAgent(id: string, sessionFile = ownSessionFile, delivery: Delivery = "queued"): void {
		const listeners: Array<(event: { type: string }) => void> = [];
		AgentRegistry.global().register({
			id,
			displayName: id,
			kind: "sub",
			session: {
				subscribe: (listener: (event: { type: string }) => void) => {
					listeners.push(listener);
					return () => listeners.splice(listeners.indexOf(listener), 1);
				},
				prompt: async (text: unknown, options: { streamingBehavior?: unknown; throwOnDrop?: boolean }) => {
					sent.push({ id, text, streamingBehavior: options.streamingBehavior });
					if (delivery === "turn-started") {
						for (const listener of listeners) listener({ type: "agent_start" });
						await Promise.withResolvers<void>().promise;
					}
					if (delivery === "dropped" && options.throwOnDrop) throw new PromptDroppedError();
					return true;
				},
			} as never,
			sessionFile,
			status: "running",
		});
	}

	const steer = (id = "SubagentA", message = "go") => handleRpcSteerSubagent(registry, id, message);
	const otherSessionFile = () => path.join(sessionDir, "other-session", "SubagentA.jsonl");

	test("steers the subagent's own session with the message untrimmed", async () => {
		emitLifecycle("SubagentA", "started");
		registerLiveAgent("SubagentA");
		const message = "  fn main() {\n      todo!()\n  }\n";
		await expect(steer("SubagentA", message)).resolves.toBeUndefined();
		expect(sent).toEqual([{ id: "SubagentA", text: message, streamingBehavior: "steer" }]);
	});

	test.each<[string, Delivery, string | undefined]>([
		["accepts once a new turn starts, without waiting for the turn", "turn-started", undefined],
		[
			"reports a prompt the subagent dropped before dispatch as refused",
			"dropped",
			`Subagent refused the message: ${new PromptDroppedError().message}`,
		],
	])("%s", async (_label, delivery, expected) => {
		emitLifecycle("SubagentA", "started");
		registerLiveAgent("SubagentA", ownSessionFile, delivery);
		await expect(steer()).resolves.toBe(expected);
	});

	test.each<[string, () => void]>([
		[
			"when the id changes owner while the subagent is brought live",
			() => {
				emitLifecycle("SubagentA", "started");
				registerLiveAgent("SubagentA");
				const original = AgentRegistry.global().get("SubagentA")?.session;
				vi.spyOn(AgentLifecycleManager.global(), "ensureLive").mockImplementation(async () => {
					// Another session's same-name agent replaces the ref during the await.
					registerLiveAgent("SubagentA", otherSessionFile());
					return original as never;
				});
			},
		],
		[
			"to another session's same-name subagent",
			() => {
				emitLifecycle("SubagentA", "started");
				registerLiveAgent("SubagentA", otherSessionFile());
			},
		],
		["to a live agent this session never reported", () => registerLiveAgent("SubagentA")],
		[
			"to a subagent that already finished",
			() => {
				emitLifecycle("SubagentA", "started");
				registerLiveAgent("SubagentA");
				emitLifecycle("SubagentA", "completed");
			},
		],
		[
			"to a subagent whose result was accepted before its terminal frame",
			() => {
				emitLifecycle("SubagentA", "started");
				registerLiveAgent("SubagentA");
				// Yield acceptance flips the ref to idle while the roster still lists it.
				AgentRegistry.global().markResultAccepted("SubagentA");
			},
		],
	])("does not deliver %s", async (_label, arrange) => {
		arrange();
		await expect(steer()).resolves.toBe("Subagent not running: SubagentA");
		expect(sent).toEqual([]);
	});

	test("queues the message for the first turn of a subagent listed running before that turn starts", async () => {
		// Regression: a host steers a subagent that `get_subagents` lists running
		// while its executor still sets it up. The ref reads running but no run
		// is open, so the steer starts a turn of its own, and the executor's
		// assignment prompt then meets AgentBusyError: the run fails without
		// doing its task.
		const id = "Worker";
		const message = "Also check the README.";
		const setupReached = Promise.withResolvers<void>();
		const setupDone = Promise.withResolvers<void>();
		const steerQueued = Promise.withResolvers<void>();
		/** A turn the host's message starts runs until the case ends it, as a model answer takes time. */
		const hostTurnDone = Promise.withResolvers<void>();
		const listeners = new Set<(event: AgentSessionEvent) => void>();
		const emit = (event: unknown) => {
			for (const listener of listeners) listener(event as AgentSessionEvent);
		};
		/** The texts of the steers each turn took before its first model call. */
		const turns: string[][] = [];
		const queuedSteers: Array<{ text: string; message: UserMessage; queueId?: string; onTaken?: () => void }> = [];
		let streaming = false;
		const session = {
			state: { messages: [] },
			agent: { state: { systemPrompt: ["test"] } },
			model: undefined,
			extensionRunner: undefined,
			get isStreaming() {
				return streaming;
			},
			sessionManager: { appendSessionInit: () => {} },
			// `todo` belongs to the parent: the executor drops it between listing
			// the run and sending its first prompt, and this stub holds it there.
			getActiveToolNames: () => ["read", "todo", "yield"],
			getEnabledToolNames: () => ["read", "todo", "yield"],
			getMountedToolCommandNames: () => [],
			getToolByName: () => undefined,
			setActiveToolsByName: async () => {
				setupReached.resolve();
				await setupDone.promise;
			},
			setWorkPoolYieldItems: () => {},
			subscribe: (listener: (event: AgentSessionEvent) => void) => {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
			prompt: async (text: string, options?: PromptOptions) => {
				// As AgentSession: a steer that finds no run open is held for the next run.
				if (!streaming && options?.streamingBehavior === "steer" && options.idleSteer) {
					const { queueId, onTaken, onHeld } = options.idleSteer;
					await session.steer(text, undefined, { holdUntilNextRun: true, queueId, onTaken });
					onHeld();
					return true;
				}
				if (streaming) throw new AgentBusyError();
				streaming = true;
				emit({ type: "agent_start" });
				const steers = queuedSteers.splice(0);
				for (const steer of steers) {
					emit({ type: "message_start", message: steer.message });
					emit({ type: "message_end", message: steer.message });
					steer.onTaken?.();
				}
				turns.push(steers.map(steer => steer.text));
				if (text === message) {
					await hostTurnDone.promise;
				} else {
					emit({
						type: "tool_execution_end",
						toolCallId: "yield-1",
						toolName: "yield",
						result: {
							content: [{ type: "text", text: "Result submitted." }],
							details: { status: "success", data: { done: true } },
						},
					});
				}
				streaming = false;
				return true;
			},
			steer: async (text: string, _images?: unknown, options?: SteerOptions) => {
				const steerMessage: UserMessage = {
					role: "user",
					content: [{ type: "text", text }],
					steering: true,
					attribution: "user",
					timestamp: Date.now(),
				};
				queuedSteers.push({ text, message: steerMessage, queueId: options?.queueId, onTaken: options?.onTaken });
				options?.onPromptQueued?.([steerMessage]);
				steerQueued.resolve();
			},
			removeQueuedMessage: (target: QueuedMessageTarget) => {
				const index = queuedSteers.findIndex(steer =>
					typeof target === "string" ? steer.text === target : steer.queueId === target.queueId,
				);
				if (index >= 0) queuedSteers.splice(index, 1);
				return index >= 0;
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
			// Session creation registers the spawned agent: its ref reads running before its first turn.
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
		const agent: AgentDefinition = { name: "task", description: "test", systemPrompt: "test", source: "bundled" };
		const teardown = new AbortController();
		const run = runSubprocess({
			cwd: sessionDir,
			agent,
			task: "work",
			index: 0,
			id,
			eventBus,
			artifactsDir: sessionDir,
			signal: teardown.signal,
		});
		try {
			await setupReached.promise;
			expect(registry.getSubagents().map(({ id, status }) => ({ id, status }))).toEqual([{ id, status: "running" }]);
			expect(AgentRegistry.global().get(id)?.status).toBe("running");
			expect(session.isStreaming).toBe(false);

			const answer = handleRpcSteerSubagent(registry, id, message);
			// A steer that starts a turn answers once the turn starts; a held one waits on the queue.
			await Promise.race([answer, steerQueued.promise]);
			setupDone.resolve();

			const result = await run;
			expect(result).toMatchObject({ exitCode: 0, aborted: false });
			await expect(answer).resolves.toBeUndefined();
			expect(turns).toEqual([[message]]);
		} finally {
			// End the run the case may leave unsettled.
			teardown.abort();
			setupDone.resolve();
			hostTurnDone.resolve();
			await Promise.allSettled([run]);
		}
	}, 30_000);
});
