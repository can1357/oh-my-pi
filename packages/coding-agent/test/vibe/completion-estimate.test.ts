import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { snapshotJobs } from "@oh-my-pi/pi-coding-agent/async/job-control";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentProgress } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { setInteractiveHost } from "@oh-my-pi/pi-utils";

import { finishedVibeRun, vibeParent } from "../helpers/Ucodingagen20";

const OWNER = "vibe-parent";

function progress(id: string, extra: Partial<AgentProgress> = {}): AgentProgress {
	return {
		index: 0,
		id,
		agent: "sonic",
		agentSource: "bundled",
		status: "running",
		task: "work",
		recentTools: [],
		recentOutput: [],
		toolCount: 0,
		requests: 1,
		tokens: 0,
		cost: 0,
		durationMs: 0,
		...extra,
	};
}

describe("vibe worker completion estimates", () => {
	let manager: AsyncJobManager;
	let parent: ToolSession;
	let wasInteractive: boolean;

	beforeEach(() => {
		wasInteractive = setInteractiveHost(true);
		manager = new AsyncJobManager({ onJobComplete: () => {} });
		parent = vibeParent(manager, { getAgentId: () => OWNER });
	});

	afterEach(async () => {
		setInteractiveHost(wasInteractive);
		vi.restoreAllMocks();
		await manager.dispose({ timeoutMs: 100 });
		VibeSessionRegistry.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	/** Spawn a worker whose first turn reports a 40% estimate, then let that turn settle idle. */
	async function spawnSettledWorker(): Promise<{ id: string; firstJobId: string }> {
		const reported = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			options.onProgress?.(progress(options.id, { completionPercent: 40, stage: "writing the parser" }));
			reported.resolve();
			await release.promise;
			return finishedVibeRun(options);
		});
		const registry = VibeSessionRegistry.global();
		const spawned = await registry.spawn(parent, { cli: "fast", prompt: "initial work" });
		AgentRegistry.global().register({
			id: spawned.id,
			displayName: spawned.id,
			kind: "sub",
			parentId: OWNER,
			session: { isStreaming: false } as unknown as AgentSession,
			status: "idle",
		});
		await reported.promise;

		const [screen] = registry.screens(parent);
		expect(screen).toMatchObject({ completionPercent: 40, stage: "writing the parser" });
		const [job] = snapshotJobs(parent, [manager.getJob(spawned.jobId)!]);
		expect(job).toMatchObject({ completionPercent: 40, stage: "writing the parser" });

		release.resolve();
		await manager.getJob(spawned.jobId)?.promise;
		expect(registry.screens(parent)[0]?.completionPercent).toBeUndefined();
		return { id: spawned.id, firstJobId: spawned.jobId };
	}

	it.each([
		{ interactive: true, probe: true },
		{ interactive: false, probe: false },
	])(
		"follow-up turns probe with normal eligibility (interactive host: $interactive)",
		async ({ interactive, probe }) => {
			const { id } = await spawnSettledWorker();
			setInteractiveHost(interactive);
			const reported = Promise.withResolvers<executorModule.FollowUpTurnOptions>();
			const release = Promise.withResolvers<void>();
			vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockImplementation(async options => {
				options.onProgress?.(progress(id));
				reported.resolve(options);
				await release.promise;
				return finishedVibeRun({ ...options, index: options.index ?? 0, task: options.message });
			});
			const registry = VibeSessionRegistry.global();

			const outcome = await registry.send(parent, { session: id, message: "next step" });
			const options = await reported.promise;

			expect(options.completionProbe).toBe(probe);
			// The previous turn's estimate does not leak into the new turn before its own probe replies.
			expect(registry.screens(parent)[0]?.completionPercent).toBeUndefined();
			expect(snapshotJobs(parent, [manager.getJob(outcome.jobId!)!])[0]?.completionPercent).toBeUndefined();
			release.resolve();
			await manager.getJob(outcome.jobId!)?.promise;
		},
	);
});
