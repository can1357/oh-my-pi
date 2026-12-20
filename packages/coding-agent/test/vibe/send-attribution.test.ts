import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";

import { refuseFirstPreparation } from "../../../agent/test/helpers";
import { hold, recordedUserMessages, requestsCarrying } from "../helpers/queued-message-fixtures";
import { createTestSession, disposeTestSessions, harnessDir } from "../helpers/t-agent-session-7";
import { finishedVibeRun, vibeParent } from "../helpers/Ucodingagen20";

const ATTRIBUTION_OWNER = "vibe-parent";

describe("vibe_send attribution", () => {
	let manager: AsyncJobManager;
	let parent: ToolSession;

	beforeEach(() => {
		manager = new AsyncJobManager({ onJobComplete: () => {} });
		parent = vibeParent(manager, { getAgentId: () => ATTRIBUTION_OWNER });
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await manager.dispose({ timeoutMs: 100 });
		VibeSessionRegistry.resetGlobalForTests();
		await disposeTestSessions();
		AgentRegistry.resetGlobalForTests();
	});

	it.each([false, true])("sends agent-authored steers only while a worker is streaming: %s", async isStreaming => {
		const release = Promise.withResolvers<void>();
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			await release.promise;
			return finishedVibeRun(options);
		});
		const registry = VibeSessionRegistry.global();
		const spawned = await registry.spawn(parent, { cli: "fast", prompt: "initial work" });
		const steer = vi.fn(async () => {});
		AgentRegistry.global().register({
			id: spawned.id,
			displayName: spawned.id,
			kind: "sub",
			parentId: ATTRIBUTION_OWNER,
			session: { isStreaming, steer } as unknown as AgentSession,
			status: isStreaming ? "running" : "idle",
		});
		const first = manager.getJob(spawned.jobId)?.promise;
		const followUp = Promise.withResolvers<Parameters<typeof executorModule.runSubagentFollowUpTurn>[0]>();
		vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockImplementation(async options => {
			followUp.resolve(options);
			return finishedVibeRun({ ...options, index: options.index ?? 0, task: options.message });
		});
		try {
			if (!isStreaming) {
				release.resolve();
				await first;
			}
			const outcome = await registry.send(parent, { session: spawned.id, message: "new constraint" });
			if (isStreaming) {
				expect(outcome).toEqual({ id: spawned.id, mode: "steered" });
			} else {
				expect(outcome.mode).toBe("turn");
				expect((await followUp.promise).message).toBe("new constraint");
				expect(steer).not.toHaveBeenCalled();
			}
		} finally {
			release.resolve();
			await first;
		}
	});

	it("delivers a parent's streaming vibe steer without releasing the worker's refused cohort", async () => {
		const retained = "worker task withheld by refusal";
		const instruction = "parent agent's new constraint";
		const wake = hold();
		const executor = hold();
		const { session: worker, mock } = createTestSession({
			responses: [{ content: ["seeded"] }, wake.response],
			mock: { handler: { content: ["answered"] } },
		});
		parent = vibeParent(manager, { cwd: harnessDir().path(), getAgentId: () => ATTRIBUTION_OWNER });
		await worker.prompt("seed");
		refuseFirstPreparation(worker.agent, new RangeError("worker preparation refused"));
		await worker.followUp(retained);
		await worker.waitForIdle();
		const before = worker.getSessionStatsWithoutAiu().userMessages;
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			await executor.wait();
			return finishedVibeRun(options);
		});
		const registry = VibeSessionRegistry.global();
		const spawned = await registry.spawn(parent, { cli: "fast", prompt: "initial work" });
		const first = manager.getJob(spawned.jobId)?.promise;
		AgentRegistry.global().register({
			id: spawned.id,
			displayName: spawned.id,
			kind: "sub",
			parentId: ATTRIBUTION_OWNER,
			session: worker,
			status: "running",
		});
		try {
			await executor.reached;
			// An IRC wake uses the existing session without pretending the parent supplied explicit user input.
			await worker.deliverIrcMessage({
				id: "vibe-worker-background-wake",
				from: "peer",
				to: spawned.id,
				body: "background wake",
				ts: Date.now(),
			});
			await wake.reached;
			expect(recordedUserMessages(worker.messages, retained)).toBe(0);

			const outcome = await registry.send(parent, { session: spawned.id, message: instruction });
			wake.release();
			await worker.waitForIdle();

			// The parent's steer is inside input: the standing refusal holds it with the retained task, and the wake's own
			// run carries neither.
			expect(recordedUserMessages(worker.messages, retained)).toBe(0);
			expect(outcome).toEqual({ id: spawned.id, mode: "steered" });
			expect(
				requestsCarrying(
					mock.calls.map(call => call.context),
					instruction,
					true,
				),
			).toBe(0);
			expect(worker.getSessionStatsWithoutAiu().userMessages).toBe(before);
			expect(worker.getQueuedMessages()).toMatchObject({ followUp: [retained] });

			const callsBefore = mock.calls.length;
			await worker.followUp("explicit request for the worker", undefined, { origin: "outside" });
			await worker.waitForIdle();
			const later = mock.calls.slice(callsBefore).map(call => call.context);
			expect(requestsCarrying(later, instruction, true)).toBe(1);
			expect(requestsCarrying(later, retained, true)).toBe(1);
			expect(
				worker.messages.filter(
					message => message.role === "user" && JSON.stringify(message.content).includes(instruction),
				),
			).toMatchObject([{ attribution: "agent" }]);
			expect(recordedUserMessages(worker.messages, retained)).toBe(1);
			expect(worker.getSessionStatsWithoutAiu().userMessages).toBe(before + 3);
			expect(worker.getQueuedMessages()).toMatchObject({ steering: [], followUp: [] });
		} finally {
			wake.release();
			await worker.waitForIdle();
			executor.release();
			await first;
		}
	});
});
