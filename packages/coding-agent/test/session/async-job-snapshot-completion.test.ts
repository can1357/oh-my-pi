import { expect, it } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { asyncJobSnapshot } from "@oh-my-pi/pi-coding-agent/session/async-job-views";

// Extensions read a running subagent's completion self-estimate off the snapshot; a collided job id
// (`Beta-2`) must read its own agent's record, and a settled job carries none.
it("snapshots a running task's completionPercent from its own agent's progress record", async () => {
	const manager = new AsyncJobManager({ onJobComplete: () => {} });
	const done = Promise.withResolvers<string>();
	const reported = Promise.withResolvers<void>();
	const jobId = manager.register(
		"task",
		"Beta",
		async ({ reportProgress }) => {
			await reportProgress("running", {
				progress: [
					{ id: "Alpha", completionPercent: 10 },
					{ id: "Beta", completionPercent: 60 },
				],
			});
			reported.resolve();
			return done.promise;
		},
		{ ownerId: "main", id: "Beta-2", agentId: "Beta" },
	);
	await reported.promise;

	expect(asyncJobSnapshot(manager, "main").running.find(job => job.id === jobId)?.completionPercent).toBe(60);

	done.resolve("ok");
	await manager.waitForAll();
	expect(asyncJobSnapshot(manager, "main").recent.find(job => job.id === jobId)?.completionPercent).toBeUndefined();
});
