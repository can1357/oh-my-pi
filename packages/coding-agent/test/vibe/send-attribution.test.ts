import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";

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
				expect(steer).toHaveBeenCalledWith("new constraint", undefined, {
					attribution: "agent",
					parentRequest: true,
				});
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
});
