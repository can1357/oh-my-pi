/**
 * A kept-alive subagent revived in memory after its park runs a parent message as a new job, and that job
 * reports its progress and outcome on the `task` call that spawned the subagent, as a run of the live session
 * does (#21169). Without it an ACP client never learns the revived subagent ran again.
 */
import { afterEach, expect, it } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import type { WakeJobUpdate } from "@oh-my-pi/pi-coding-agent/task/executor";
import { openReviveEnv, type ReviveEnv } from "./revive-harness";

let env: ReviveEnv | undefined;
let manager: AsyncJobManager | undefined;

afterEach(async () => {
	await manager?.dispose({ timeoutMs: 1_000 });
	manager = undefined;
	await env?.close();
	env = undefined;
});

it("reports a warm-revived subagent's woken run on the task call that spawned it", async () => {
	const id = "WakeReport";
	const opened = await openReviveEnv();
	env = opened;
	const root = opened.createLiveParent();
	const jobs = new AsyncJobManager({ onJobComplete: () => {} });
	manager = jobs;
	root.toolSession.asyncJobManager = jobs;
	const updates: WakeJobUpdate[] = [];
	await opened.spawn(opened.taskSpawn(root, id, { onWakeJob: update => updates.push(update) }));
	await opened.park(id);

	const warm = await opened.revive(id);
	await opened.wake(warm.session, id);
	const jobId = updates[0]?.jobId;
	if (!jobId) throw new Error("The revived subagent's woken run reported no job on the spawning call");
	await jobs.getJob(jobId)?.promise;

	expect(updates.every(update => update.jobId === jobId)).toBe(true);
	expect(updates[0]?.state).toBe("running");
	expect(updates.at(-1)?.state).toBe("completed");
}, 30_000);
