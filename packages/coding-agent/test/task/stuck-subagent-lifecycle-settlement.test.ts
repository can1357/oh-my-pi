import { afterEach, describe, expect, it, vi } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildTrayItems, collectTrayInput, TrayMemory } from "@oh-my-pi/pi-coding-agent/modes/tray";
import { getRunningSubagentBadgeAgentIds } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/running-subagent-badge";
import type { AgentHubRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-hub-types";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	type SubagentLifecyclePayload,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TaskTool,
} from "@oh-my-pi/pi-coding-agent/task";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { attachIrcWakeTurnMonitor } from "@oh-my-pi/pi-coding-agent/task/executor";
import { SessionObserverRegistry } from "@oh-my-pi/pi-coding-agent/task/session-observer-registry";
import type { TaskToolDetails } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import * as streamingOutput from "@oh-my-pi/pi-coding-agent/tools/streaming-output";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";

afterEach(() => vi.restoreAllMocks());

describe("PR 4: subagent lifecycle settlement and running-state accuracy", () => {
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
				settings: Settings.isolated({
					"async.enabled": true,
					"task.maxConcurrency": 1,
				}),
				asyncJobManager: manager,
			} as unknown as ToolSession);
			const firstRes = await tool.execute("call-1", {
				agent: "task",
				name: "First",
				task: "hold slot",
			});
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

			blockingFirst.resolve();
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

			vi.spyOn(streamingOutput, "truncateTail").mockImplementationOnce(() => {
				throw new Error("finalizeRunResult boom");
			});
			await finish(undefined);

			expect(lifecyclePayloads.at(-1)?.status).toBe("failed");
			expect(observers.getActiveSubagentCount()).toBe(0);
			expect(observers.getSession("WakeAgent")?.status).toBe("failed");
		} finally {
			observers.dispose();
		}
	});

	it("reconciles attached idle session at syncSessionStatus boundary while keeping isRunning strict for local refs", () => {
		const registry = new AgentRegistry();
		let runListener: ((state: "running" | "idle") => void) | undefined;
		const idleSession = {
			runStartedAt: undefined,
			subscribeRunState: (fn: (state: "running" | "idle") => void) => {
				runListener = fn;
				return () => {
					runListener = undefined;
				};
			},
		};
		registry.register({
			id: "ColdRevived",
			displayName: "ColdRevived",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			status: "running",
			session: idleSession as never,
		});

		// Before syncSessionStatus, ref.status was "running" even though session.runStartedAt is undefined.
		expect(getRunningSubagentBadgeAgentIds(registry)).toEqual([]);
		const trayInput = collectTrayInput({
			observers: { getSessions: () => [] },
			refs: registry.list(),
			isRunning: ref => registry.isRunning(ref as never),
			manager: undefined,
			snapshot: () => null,
			irc: undefined,
			showAgents: true,
			canFocus: true,
			reviving: new Set(),
		});
		expect(trayInput.isRunning?.(registry.get("ColdRevived")!)).toBe(false);

		// Attaching syncSessionStatus reconciles an attached idle session immediately at the attach boundary.
		const unsub = registry.syncSessionStatus("ColdRevived", idleSession as never);
		expect(registry.get("ColdRevived")?.status).toBe("idle");
		expect(runListener).toBeDefined();
		unsub();

		const guestRef = {
			id: "GuestSub",
			displayName: "GuestSub",
			kind: "sub" as const,
			status: "running" as const,
			session: null,
			sessionFile: null,
			createdAt: 0,
			lastActivity: 0,
		};
		const guestLikeRegistry: AgentHubRegistry = {
			list: () => [guestRef],
			get: id => (id === "GuestSub" ? guestRef : undefined),
			onChange: () => () => {},
		};
		expect(getRunningSubagentBadgeAgentIds(guestLikeRegistry)).toEqual(["GuestSub"]);

		registry.register({
			id: "PreLaunch",
			displayName: "PreLaunch",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			status: "running",
			session: null,
		});
		expect(registry.isRunning(registry.get("PreLaunch")!)).toBe(false);
	});

	it("does not classify pre-launch refs as finished in buildTrayItems", () => {
		const registry = new AgentRegistry();
		registry.register({
			id: "PreLaunch",
			displayName: "PreLaunch",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			status: "running",
			session: null,
		});
		registry.register({
			id: "FinishedSub",
			displayName: "FinishedSub",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			status: "idle",
			session: null,
		});

		const trayInput = collectTrayInput({
			observers: { getSessions: () => [] },
			refs: registry.list(),
			isRunning: ref => registry.isRunning(ref as never),
			manager: undefined,
			snapshot: () => null,
			irc: undefined,
			showAgents: true,
			canFocus: true,
			reviving: new Set(),
		});
		const built = buildTrayItems(trayInput, new TrayMemory());
		const doneItem = built.items.find(item => "entries" in item);
		expect(doneItem && "entries" in doneItem ? doneItem.entries.map(entry => entry.id) : []).toEqual(["FinishedSub"]);
	});
});
