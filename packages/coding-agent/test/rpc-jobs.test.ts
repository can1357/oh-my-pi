import { expect, test } from "bun:test";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import type { RpcAsyncJobsUpdateFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { TempDir } from "@oh-my-pi/pi-utils";

function startAgent(dir: TempDir, fixture: string): RpcClient {
	return new RpcClient({
		command: [process.execPath, path.join(import.meta.dir, "fixtures", fixture)],
		cwd: dir.path(),
		env: { PI_CODING_AGENT_DIR: dir.path(), PI_NO_TITLE: "1" },
	});
}

/**
 * Reads until `done` accepts what was read; fails with `what` after `timeoutMs`. The agent runs in another
 * process and announces no job change, so each read is a round trip that paces the loop.
 */
async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, what: string, timeoutMs = 15_000) {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await read();
		if (done(value)) return value;
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
	}
}

test("get_jobs lists the jobs /jobs shows, subagents' included, running first, and get_state counts the running ones", async () => {
	using dir = TempDir.createSync("omp-rpc-jobs-");
	const rpc = startAgent(dir, "jobs-rpc-agent.ts");
	try {
		await rpc.start();
		const askedAt = Date.now();
		const snapshot = await until(
			() => rpc.getJobTree(),
			result => result.jobs.some(job => job.id === "lint" && job.status === "completed"),
			"the lint job to settle",
		);
		const jobs = snapshot.jobs;
		const answeredAt = Date.now();

		expect(jobs.map(job => job.id).sort()).toEqual([
			"Parser",
			"Remote-1",
			"Remote-2",
			"build",
			"deploy-preview",
			"inline-test",
			"lint",
			"parser-test",
			"remote-test",
		]);
		expect(snapshot.agents).toHaveLength(3);
		expect(snapshot.agents).toEqual(
			expect.arrayContaining([
				{ id: "Parser", parentId: "Main" },
				{ id: "Inline", parentId: "Main" },
				{ id: "Remote", parentId: "Main" },
			]),
		);
		const firstSettled = jobs.findIndex(job => job.status !== "running");
		expect(firstSettled).toBe(jobs.filter(job => job.status === "running").length);
		const rows = new Map(jobs.map(job => [job.id, job]));

		expect(rows.get("build")).toMatchObject({
			type: "bash",
			status: "running",
			label: "bun run build",
			command: "bun run build --watch",
			intent: "Build the package",
			ownerId: "Main",
		});
		expect(rows.get("Parser")).toMatchObject({
			type: "task",
			status: "running",
			ownerId: "Main",
			agentId: "Parser",
			intent: "Write the parser",
			stage: "writing the parser",
			completionPercent: 42,
		});
		// A subagent's own job is listed, owned by the subagent.
		expect(rows.get("parser-test")).toMatchObject({ type: "bash", status: "running", ownerId: "Parser" });
		expect(rows.get("deploy-preview")).toMatchObject({ type: "extension", status: "running", ownerId: "Main" });

		// A running job has run until this answer; a settled one until it ended.
		for (const job of jobs.filter(candidate => candidate.status === "running")) {
			expect(job.endTime).toBeUndefined();
			expect(job.elapsedMs).toBeGreaterThanOrEqual(askedAt - job.startTime);
			expect(job.elapsedMs).toBeLessThanOrEqual(answeredAt - job.startTime);
		}
		const lint = rows.get("lint");
		expect(lint).toMatchObject({ type: "bash", status: "completed", ownerId: "Main" });
		expect(lint?.endTime).toBeDefined();
		expect(lint?.elapsedMs).toBe((lint?.endTime ?? 0) - (lint?.startTime ?? 0));
		expect(lint?.elapsedMs).toBeGreaterThanOrEqual(5_000);

		expect((await rpc.getState()).asyncJobCount).toBe(7);
	} finally {
		await rpc.stop();
	}
}, 60_000);

test("a job that settles stops counting, and its elapsed time stops with it", async () => {
	using dir = TempDir.createSync("omp-rpc-jobs-");
	const rpc = startAgent(dir, "jobs-rpc-agent.ts");
	try {
		await rpc.start();
		await until(
			() => rpc.getJobs(),
			list => list.filter(job => job.status === "running").length === 7,
			"the seven running jobs",
		);

		await Bun.write(dir.join("release-build"), "");
		const settled = await until(
			() => rpc.getJobs(),
			list => list.find(job => job.id === "build")?.status === "completed",
			"the build job to settle",
		);
		const build = settled.find(job => job.id === "build");
		expect(build?.endTime).toBeDefined();
		expect(build?.elapsedMs).toBe((build?.endTime ?? 0) - (build?.startTime ?? 0));
		expect(settled.findIndex(job => job.status !== "running")).toBe(
			settled.filter(job => job.status === "running").length,
		);
		expect((await rpc.getState()).asyncJobCount).toBe(6);

		// Once the clock has moved a running job's elapsed time on from this snapshot, the settled job's is where it ended.
		const parserWhenSettled = settled.find(job => job.id === "Parser")?.elapsedMs ?? Infinity;
		const later = await until(
			() => rpc.getJobs(),
			list => (list.find(job => job.id === "Parser")?.elapsedMs ?? 0) > parserWhenSettled,
			"a running job's elapsed time to grow",
		);
		expect(later.find(job => job.id === "build")?.elapsedMs).toBe(build?.elapsedMs);
	} finally {
		await rpc.stop();
	}
}, 60_000);

test("a session without a job registry lists no jobs and counts none", async () => {
	using dir = TempDir.createSync("omp-rpc-jobs-");
	const rpc = startAgent(dir, "bash-rpc-agent.ts");
	try {
		await rpc.start();
		expect(await rpc.getJobs()).toEqual([]);
		expect(await rpc.getJobTree()).toEqual({ jobs: [], agents: [] });
		expect((await rpc.getState()).asyncJobCount).toBe(0);
	} finally {
		await rpc.stop();
	}
}, 60_000);

test("a settling job pushes async_jobs_update with the list get_jobs returns", async () => {
	using dir = TempDir.createSync("omp-rpc-jobs-");
	const rpc = startAgent(dir, "jobs-rpc-agent.ts");
	const updates: RpcAsyncJobsUpdateFrame[] = [];
	rpc.onAsyncJobsUpdate(frame => updates.push(frame));
	try {
		await rpc.start();
		await until(
			() => rpc.getJobs(),
			list => list.filter(job => job.status === "running").length === 7,
			"the seven running jobs",
		);
		await Bun.write(dir.join("release-build"), "");
		const { frame, jobs } = await until(
			async () => ({
				jobs: await rpc.getJobs(),
				frame: updates.find(update => update.jobs.some(job => job.id === "build" && job.status === "completed")),
			}),
			({ frame }) => frame !== undefined,
			"the settled build async_jobs_update frame",
		);
		expect(frame).toBeDefined();
		expect(frame?.jobs.map(job => job.id).sort()).toEqual(jobs.map(job => job.id).sort());
		expect(frame?.jobs.find(job => job.id === "build")).toMatchObject({ type: "bash", status: "completed" });
	} finally {
		await rpc.stop();
	}
}, 60_000);
