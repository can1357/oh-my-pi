import { afterEach, describe, expect, it, vi } from "bun:test";
import { AgentBusyError, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	type SubagentLifecyclePayload,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TaskTool,
} from "@oh-my-pi/pi-coding-agent/task";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { attachIrcWakeTurnMonitor, runSubagentFollowUpTurn } from "@oh-my-pi/pi-coding-agent/task/executor";
import { SessionObserverRegistry } from "@oh-my-pi/pi-coding-agent/task/session-observer-registry";
import type { TaskToolDetails } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import * as streamingOutput from "@oh-my-pi/pi-coding-agent/tools/streaming-output";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { fakeSession, taskAgent } from "../helpers/ucodingagen9";
afterEach(() => vi.restoreAllMocks());

describe("subagent lifecycle settlement and running-state accuracy", () => {
	it("settles parked task progress as aborted when aborted while waiting for spawn permit", async () => {
		const manager = new AsyncJobManager({ onJobComplete: async () => {} });
		try {
			vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
				agents: [
					{
						name: "task",
						description: "General task",
						systemPrompt: "sys",
						source: "bundled",
					},
				],
				projectAgentsDir: null,
			});

			const blockingFirst = Promise.withResolvers<void>();
			vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
				if (options.id === "First") {
					await blockingFirst.promise;
				}
				return {
					index: 0,
					id: options.id ?? "First",
					agent: "task",
					agentSource: "bundled",
					task: "first",
					assignment: "first",
					exitCode: 0,
					output: "ok",
					stderr: "",
					truncated: false,
					durationMs: 1,
					tokens: 0,
					requests: 1,
				};
			});

			const tool = await TaskTool.create({
				cwd: "/tmp/task-permit-abort",
				hasUI: false,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				settings: Settings.isolated({ "task.maxConcurrency": 1 }),
				asyncJobManager: manager,
			} as unknown as ToolSession);
			const firstRes = await tool.execute("call-1", {
				agent: "task",
				name: "First",
				task: "hold slot",
			});
			try {
				expect(firstRes.details?.async?.state).toBe("running");

				const updates: TaskToolDetails[] = [];
				const secondRes = await tool.execute(
					"call-2",
					{ agent: "task", name: "Second", task: "queued on permit" },
					undefined,
					update => {
						if (update.details) updates.push(update.details);
					},
				);
				const secondJobId = secondRes.details!.async!.jobId;
				const secondJob = manager.getJob(secondJobId)!;

				// Cancel the second job before the first releases the concurrency slot.
				manager.cancel(secondJobId);
				await secondJob.promise.catch(() => {});

				const last = updates.at(-1) ?? (secondJob.latestDetails as TaskToolDetails | undefined);
				expect(last?.progress?.[0]?.status).toBe("aborted");
			} finally {
				blockingFirst.resolve();
			}
			await manager.waitForAll();
		} finally {
			await manager.dispose();
		}
	});

	it("emits fallback settled lifecycle frame when finalizeRunResult throws", async () => {
		const bus = new EventBus();
		const observers = new SessionObserverRegistry();
		observers.subscribeToEventBus(bus, bus);
		const lifecyclePayloads: SubagentLifecyclePayload[] = [];
		bus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, payload => {
			lifecyclePayloads.push(payload as SubagentLifecyclePayload);
		});

		try {
			let observerCallback:
				| ((
						records: Array<{ role: "user"; content: string; timestamp: number }>,
				  ) => (err?: unknown) => Promise<void>)
				| undefined;
			const listeners = new Set<(event: AgentSessionEvent) => void>();
			const session = {
				setIrcWakeTurnObserver(fn: typeof observerCallback) {
					observerCallback = fn;
				},
				getToolByName: () => undefined,
				waitForSaves: () => undefined,
				trackIrcReply: () => {},
				subscribe(fn: (event: AgentSessionEvent) => void) {
					listeners.add(fn);
					return () => listeners.delete(fn);
				},
				getLastAssistantMessage: () => undefined,
				isParentIrcSteer: () => false,
				asyncJobManager: undefined,
				isAdvisorActive: () => false,
				agent: { state: { messages: [] } },
				getActiveToolNames: () => [],
				model: undefined,
				configuredThinkingLevel: () => undefined,
				thinkingLevel: undefined,
				getAdvisorCost: () => 0,
			} as unknown as AgentSession;

			attachIrcWakeTurnMonitor(session, {
				id: "WakeAgent",
				agent: { name: "task", description: "General task", systemPrompt: "sys", source: "bundled" },
				eventBus: bus,
				subagentEventBus: bus,
			});

			const finish = observerCallback!([{ role: "user", content: "wake up", timestamp: Date.now() }]);
			expect(observers.getSession("WakeAgent")?.status).toBe("active");

			const truncateTail = vi.spyOn(streamingOutput, "truncateTail").mockImplementationOnce(() => {
				throw new Error("finalizeRunResult boom");
			});
			await finish(undefined);

			expect(truncateTail).toHaveBeenCalled();
			expect(lifecyclePayloads.at(-1)?.status).toBe("failed");
			expect(observers.getActiveSubagentCount()).toBe(0);
			expect(observers.getSession("WakeAgent")?.status).toBe("failed");
		} finally {
			observers.dispose();
		}
	});

	it("settles follow-up observer after onPromptBusy republish when an intervening wake settled the same id", async () => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		const bus = new EventBus();
		const observers = new SessionObserverRegistry();
		observers.subscribeToEventBus(bus, bus);
		const lifecyclePayloads: SubagentLifecyclePayload[] = [];
		bus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, payload => {
			lifecyclePayloads.push(payload as SubagentLifecyclePayload);
		});

		const agentId = "FollowUpRepublishAgent";
		let wakeObserver:
			| ((records: AgentMessage[]) => ((error?: unknown) => void | Promise<void>) | undefined)
			| undefined;
		let promptAttempts = 0;
		let wakeSettled: Promise<void> | undefined;

		const fake = fakeSession({
			onPrompt: async session => {
				promptAttempts += 1;
				if (promptAttempts === 1) {
					throw new AgentBusyError();
				}
				const msg: AssistantMessage = {
					role: "assistant",
					api: "anthropic-messages",
					provider: "anthropic",
					model: "claude-sonnet-4-5",
					content: [{ type: "text", text: "follow-up complete" }],
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: Date.now(),
				};
				session.say(msg);
			},
			onWaitForIdle: async () => {
				if (!wakeSettled) {
					const finishWake = wakeObserver?.([{ role: "user", content: "wake up", timestamp: Date.now() }]);
					if (!finishWake) throw new Error("wake-turn observer was not registered");
					const wakeMsg: AssistantMessage = {
						role: "assistant",
						api: "anthropic-messages",
						provider: "anthropic",
						model: "claude-sonnet-4-5",
						content: [{ type: "text", text: "wake complete" }],
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "stop",
						timestamp: Date.now(),
					};
					fake.say(wakeMsg);
					wakeSettled = Promise.resolve(finishWake(undefined)).then(() => {});
				}
				await wakeSettled;
			},
			extra: {
				setIrcWakeTurnObserver(fn: typeof wakeObserver) {
					wakeObserver = fn;
				},
				setWorkPoolYieldItems: async () => {},
				trackIrcReply: () => {},
				isParentIrcSteer: () => false,
				waitForTurnObservations: async () => {
					await wakeSettled;
				},
			},
		});

		try {
			AgentRegistry.global().register({
				id: agentId,
				displayName: agentId,
				kind: "sub",
				session: fake.session,
				status: "idle",
			});
			attachIrcWakeTurnMonitor(fake.session, {
				id: agentId,
				agent: taskAgent,
				eventBus: bus,
				subagentEventBus: bus,
			});

			// Force finalizeRunResult to throw on the follow-up turn (after the wake turn already settled).
			const truncateSpy = vi.spyOn(streamingOutput, "truncateTail");
			let truncateCalls = 0;
			truncateSpy.mockImplementation((text, options) => {
				truncateCalls += 1;
				if (truncateCalls === 2) {
					throw new Error("follow-up finalizeRunResult boom");
				}
				return {
					content: text,
					truncated: false,
					truncatedBy: undefined,
					totalLines: text ? text.split("\n").length : 0,
					totalBytes: Buffer.byteLength(text, "utf8"),
					outputLines: text ? text.split("\n").length : 0,
					outputBytes: Buffer.byteLength(text, "utf8"),
					lastLinePartial: false,
					firstLineExceedsLimit: false,
					maxLines: options?.maxLines ?? 2000,
					maxBytes: options?.maxBytes ?? 51200,
				};
			});

			await expect(
				runSubagentFollowUpTurn({
					id: agentId,
					agent: taskAgent,
					message: "follow-up",
					eventBus: bus,
					subagentEventBus: bus,
				}),
			).rejects.toThrow("follow-up finalizeRunResult boom");

			expect(promptAttempts).toBe(2);
			expect(lifecyclePayloads.map(p => p.status)).toEqual(["started", "started", "completed", "started", "failed"]);
			expect(observers.getActiveSubagentCount()).toBe(0);
			expect(observers.getSession(agentId)?.status).toBe("failed");
		} finally {
			observers.dispose();
			AgentRegistry.resetGlobalForTests();
			AgentLifecycleManager.resetGlobalForTests();
		}
	});
});
