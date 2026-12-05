import { afterEach, describe, expect, it } from "bun:test";
import { AsyncJobManager } from "../../src/async/job-manager";
import type { WorkerPeer } from "../../src/thread/services";
import { asyncJobsThreadService } from "../../src/thread/services/async-jobs";
import type { WaitProbe } from "../fixtures/wait-progress-worker";
import { spawnLinkedWorker } from "../helpers/t-coding-agen-34";

/** Main-side view of the fixture's probe: every call is async across the link. */
type Probe = (...args: Parameters<WaitProbe>) => Promise<unknown>;

interface Started {
	worker: Worker;
	peer: WorkerPeer;
	probe: Probe;
	/** Rejects once the worker reports an uncaught error. */
	crashed: Promise<never>;
}

/** Longer than the fixture's `SYNC_TIMEOUT_MS` plus the wait card's 500 ms progress coalescing, with slack for a loaded host. */
const MAIN_STALL_MS = 3_000;

const started: Array<Pick<Started, "worker" | "peer">> = [];
const managers: AsyncJobManager[] = [];

afterEach(async () => {
	for (const manager of managers.splice(0)) await manager.dispose({ timeoutMs: 100 });
	for (const { worker, peer } of started.splice(0)) {
		asyncJobsThreadService.onWorkerExit?.(peer, "test end");
		peer.link.close("test end");
		worker.terminate();
	}
});

async function startWorker(): Promise<Started> {
	const { worker, link } = await spawnLinkedWorker(
		new URL("../fixtures/wait-progress-worker.ts", import.meta.url),
		"main↔w1",
	);
	const crash = Promise.withResolvers<never>();
	crash.promise.catch(() => {});
	worker.addEventListener("error", event => crash.reject(new Error(`worker crashed: ${event.message}`)));
	const peer: WorkerPeer = { threadId: "w1", link };
	started.push({ worker, peer });
	asyncJobsThreadService.installMain?.(peer);
	let probe: Probe | undefined;
	await link.call("boot", {
		probe: (registered: Probe) => {
			probe = registered;
		},
	});
	if (!probe) throw new Error("fixture did not register its probe");
	return { worker, peer, probe, crashed: crash.promise };
}

describe("wait on a worker", () => {
	it(
		"keeps the worker and finishes the wait when main answers a progress tick's job read late",
		async () => {
			const manager = new AsyncJobManager({});
			managers.push(manager);
			const { probe, crashed } = await startWorker();
			const finish = Promise.withResolvers<string>();
			let report: ((text: string) => Promise<void>) | undefined;
			manager.register(
				"bash",
				"build",
				async ({ reportProgress }) => {
					report = reportProgress;
					return finish.promise;
				},
				{ ownerId: "Worker" },
			);

			const waited = probe("wait", manager);
			await Promise.race([probe("awaitFirstUpdate"), crashed]);
			// The job's progress reaches the worker's listener, which schedules the wait card's next tick.
			if (!report) throw new Error("the job did not start");
			await report("halfway");
			// Main stalls (a host disk stall holds it in the kernel) past the worker's sync deadline while that
			// tick reads the job's row from main. Only a real block of this thread starves the worker's sync
			// call; no fake clock reaches the other thread.
			Bun.sleepSync(MAIN_STALL_MS);
			finish.resolve("build done");

			expect(await Promise.race([waited, crashed])).toContain("build done");
		},
		MAIN_STALL_MS + 10_000,
	);
});
