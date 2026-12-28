import { afterEach, describe, expect, it, vi } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { finishedVibeRun, vibeParent } from "../helpers/Ucodingagen20";
import { fakeSession } from "../helpers/ucodingagen9";

describe("Vibe follow-up runtime limit", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		VibeSessionRegistry.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	it.each([50, 0])("settles a stalled follow-up with task.maxRuntimeMs=%i", async limit => {
		const scheduleFuse = setTimeout;
		const clearFuse = clearTimeout;
		const ownerId = "vibe-runtime-parent";
		const manager = new AsyncJobManager({ onJobComplete: () => {} });
		const parent = vibeParent(manager, {
			getAgentId: () => ownerId,
			settings: Settings.isolated({ "task.maxRuntimeMs": limit }),
		});
		const hang = Promise.withResolvers<void>();
		const prompted = Promise.withResolvers<void>();
		const fake = fakeSession({
			onPrompt: () => {
				prompted.resolve();
				return hang.promise;
			},
			onWaitForIdle: () => hang.promise,
			onAbort: () => hang.resolve(),
			extra: {
				isStreaming: false,
				setWorkPoolYieldItems: async () => {},
			},
		});
		// Only stub the first turn; the kept-alive fake is driven by the real follow-up executor.
		vi.spyOn(executorModule, "runSubprocess").mockImplementationOnce(async options => {
			AgentRegistry.global().register({
				id: options.id,
				displayName: options.id,
				kind: "sub",
				parentId: ownerId,
				session: fake.session,
				status: "idle",
			});
			return finishedVibeRun(options);
		});

		try {
			const registry = VibeSessionRegistry.global();
			const spawned = await registry.spawn(parent, { cli: "fast", prompt: "initial work" });
			const first = manager.getJob(spawned.jobId);
			if (!first) throw new Error("Missing initial Vibe job");
			await first.promise;
			expect(first.status).toBe("completed");

			const message = "continue the work";
			vi.useFakeTimers();
			const followUp = await registry.send(parent, { session: spawned.id, message });
			const job = followUp.jobId ? manager.getJob(followUp.jobId) : undefined;
			if (!job) throw new Error("Missing follow-up Vibe job");
			// Keep the fuse on the real clock so a broken follow-up cannot hang the test.
			const fuse = scheduleFuse(() => manager.cancel(job.id), 500);
			try {
				await Promise.race([prompted.promise, job.promise]);
				vi.advanceTimersByTime(100);
				if (limit === 0) {
					expect(fake.aborts).toBe(0);
					expect(manager.cancel(job.id)).toBe(true);
				}
				await job.promise;
			} finally {
				clearFuse(fuse);
			}

			expect(fake.prompts.map(prompt => prompt.text)).toEqual([message]);
			if (limit > 0) {
				expect(job.status).toBe("failed");
				expect(job.errorText).toContain(`runtime limit exceeded (task.maxRuntimeMs=${limit})`);
			} else {
				expect(job.status).toBe("cancelled");
				expect(job.errorText ?? "").not.toContain("runtime limit exceeded");
				expect(job.resultText ?? "").not.toContain("runtime limit exceeded");
			}
			expect(fake.aborts).toBeGreaterThanOrEqual(1);
		} finally {
			vi.useRealTimers();
			hang.resolve();
			await manager.dispose({ timeoutMs: 100 });
		}
	});
});
