/**
 * A background agent messaged after its run ended runs again as a new job
 * (`<id>-2`). That run reports on the `task` call that spawned the agent, as
 * the first run did: ACP clients only learn about it from those frames.
 */
import { describe, expect, it, vi } from "bun:test";
import type { AgentMessage, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import type { TaskToolDetails } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { mockDiscovery, taskResult, taskSession, testAgent, useJobManagers } from "../helpers/Ucodingagen10";
import { fakeSession } from "../helpers/ucodingagen9";

const AGENT = testAgent("worker");

type WakeObserver = (records: AgentMessage[]) => ((error?: unknown) => void | Promise<void>) | undefined;

function parentMessage(body: string): AgentMessage {
	return {
		role: "custom",
		customType: "irc:incoming",
		content: body,
		display: false,
		details: { id: "msg-parent", from: "Parent", message: body },
		attribution: "agent",
		timestamp: Date.now(),
	} as unknown as AgentMessage;
}

describe("task agent revived after its run ended", () => {
	const jobManager = useJobManagers();

	it("reports the new run's job, progress, and outcome on the task call that spawned it", async () => {
		mockDiscovery([AGENT]);
		const manager = jobManager();
		let observer: WakeObserver | undefined;
		const child = fakeSession({
			extra: {
				asyncJobManager: manager,
				setIrcWakeTurnObserver: (next: WakeObserver | undefined) => {
					observer = next;
				},
				trackIrcReply: () => {},
			},
		});
		let spawned: executorModule.ExecutorOptions | undefined;
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			spawned = options;
			// The run registers its agent, which stays messageable after the run ends.
			AgentRegistry.global().register({
				id: options.id,
				displayName: options.id,
				kind: "sub",
				parentId: "Parent",
				session: child.session,
				status: "idle",
			});
			return taskResult(options.id, "worker", { exitCode: 1, error: "connection dropped" });
		});
		const frames: AgentToolResult<TaskToolDetails>[] = [];
		const tool = await TaskTool.create(
			taskSession(
				{ "async.enabled": true },
				{
					asyncJobManager: manager,
					getAgentId: () => "Parent",
					getActiveModelString: () => "mock/parent",
				},
			),
		);
		const started = await tool.execute("tc-task", { agent: "worker", task: "Do the work." }, undefined, update => {
			frames.push(update);
		});
		const agentId = started.details!.async!.jobId;
		await manager.getJob(agentId)?.promise.catch(() => {});
		expect(frames.at(-1)?.details?.async).toEqual({ state: "failed", jobId: agentId, type: "task" });
		const firstRunFrames = frames.length;
		const spawnTier = frames.at(-1)?.details?.progress?.[0]?.modelSelectionTier;
		expect(spawnTier).toBeDefined();

		// The executor arms the ended agent's wake monitor with the spawn's options.
		executorModule.attachIrcWakeTurnMonitor(child.session, {
			id: agentId,
			agent: AGENT,
			parentToolCallId: "tc-task",
			onWakeJob: spawned?.onWakeJob,
		});

		const finish = observer?.([parentMessage("retry")]);
		const rerunJobId = `${agentId}-2`;
		expect(frames.slice(firstRunFrames).at(-1)?.details).toMatchObject({
			async: { state: "running", jobId: rerunJobId },
			progress: [{ id: agentId, status: "running", modelSelectionTier: spawnTier }],
		});

		child.say({ role: "assistant", content: [{ type: "text", text: "fixed it" }], stopReason: "stop" });
		await finish?.(undefined);
		await manager.getJob(rerunJobId)?.promise;

		const last = frames.at(-1);
		expect(last?.content).toEqual([{ type: "text", text: "fixed it" }]);
		expect(last?.details).toMatchObject({
			async: { state: "completed", jobId: rerunJobId },
			progress: [{ id: agentId, status: "completed", modelSelectionTier: spawnTier }],
		});

		// Once the registry drops the agent, its sink (and the call it reports on) is released.
		AgentRegistry.global().unregister(agentId);
		const framesBeforeRemoval = frames.length;
		spawned?.onWakeJob?.({
			jobId: `${agentId}-3`,
			state: "running",
			text: "late",
			progress: { ...last!.details!.progress![0]!, status: "running" },
		});
		expect(frames.length).toBe(framesBeforeRemoval);
	});
});
