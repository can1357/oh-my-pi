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

	it.each([false, true])("reports the new run on its original call (blocking sibling: %p)", async mixed => {
		mockDiscovery([AGENT, { ...testAgent("scout"), blocking: true }]);
		const ready = Promise.withResolvers<string>();
		const release = Promise.withResolvers<void>();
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
			if (options.agent.name === "scout") {
				await release.promise;
				return taskResult(options.id, "scout");
			}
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
			ready.resolve(options.id);
			return taskResult(options.id, "worker", { exitCode: 1, error: "connection dropped" });
		});
		const frames: AgentToolResult<TaskToolDetails>[] = [];
		const tool = await TaskTool.create(
			taskSession({ "task.batch": mixed }, { asyncJobManager: manager, getAgentId: () => "Parent" }),
		);
		const worker = { agent: "worker", task: "Do the work." };
		const params = mixed
			? {
					context: "ctx",
					tasks: [
						{ ...worker, name: "WorkerOne" },
						{ agent: "scout", name: "ScoutOne", task: "Research." },
					],
				}
			: worker;
		const call = tool.execute("tc-task", params, undefined, update => {
			frames.push(update);
		});
		const agentId = mixed ? await ready.promise : (await call).details!.async!.jobId;
		await manager.getJob(agentId)?.promise.catch(() => {});
		expect(frames.at(-1)?.details?.async).toEqual({ state: "failed", jobId: agentId, type: "task" });
		const firstRunFrames = frames.length;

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
			async: { state: "running", jobId: rerunJobId, wakeRevision: 1 },
		});
		expect(frames.at(-1)?.details?.progress?.find(row => row.id === agentId)?.status).toBe("running");
		if (mixed) {
			release.resolve();
			const returned = await call;
			expect(returned.details?.results.map(row => row.id)).toEqual(["ScoutOne"]);
			expect(returned.details?.async).toMatchObject({
				state: "running",
				jobId: agentId,
				jobIds: [agentId, rerunJobId],
				wakeRevision: 1,
			});
		}

		child.say({ role: "assistant", content: [{ type: "text", text: "fixed it" }], stopReason: "stop" });
		await finish?.(undefined);
		await manager.getJob(rerunJobId)?.promise;

		const last = frames.at(-1);
		expect(last?.details?.async?.wakeRevision).toBeGreaterThan(1);
		expect(last?.content).toEqual([{ type: "text", text: "fixed it" }]);
		expect(last?.details).toMatchObject({
			async: { state: "completed", jobId: rerunJobId },
		});
		expect(last?.details?.progress?.find(row => row.id === agentId)?.status).toBe("completed");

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
