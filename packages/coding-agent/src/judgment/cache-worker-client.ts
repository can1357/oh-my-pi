/** Daemon-side client of the judgment cache migration worker (`./cache-worker`), plus its smoke probe. */
import { Database } from "bun:sqlite";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { workerHostEntry } from "@oh-my-pi/pi-utils/worker-host";
import { JUDGMENT_CACHE_WORKER_ARG } from "../cli/worker-selectors";

/** Disk-heavy compression and VACUUM run off the daemon event loop; terminating rolls back the active batch. */
export async function runJudgmentMigrationWorker(path: string, signal: AbortSignal): Promise<void> {
	signal.throwIfAborted();
	const host = workerHostEntry();
	const worker = host
		? new Worker(host, { type: "module", argv: [JUDGMENT_CACHE_WORKER_ARG] })
		: new Worker(new URL("./cache-worker.ts", import.meta.url).href, { type: "module" });
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	worker.addEventListener("message", (event: MessageEvent<string | null>) =>
		event.data === null ? resolve() : reject(new Error(event.data)),
	);
	worker.addEventListener("error", (event: ErrorEvent) => reject(event.error ?? new Error(event.message)));
	worker.addEventListener("close", () =>
		reject(new Error("judgment cache worker exited before reporting completion")),
	);
	const onAbort = () => reject(signal.reason);
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		worker.postMessage(path);
		await promise;
	} finally {
		signal.removeEventListener("abort", onAbort);
		worker.terminate();
	}
}

/** Bundle probe: resume an interrupted final VACUUM in a private fixture, never the user's database. */
export async function smokeTestJudgmentCacheWorker(): Promise<void> {
	await using temp = await TempDir.create("omp-judgment-worker-");
	const path = temp.join("cache.db");
	{
		using db = new Database(path);
		db.run(
			"CREATE TABLE judgment_vacuum_pending (id INTEGER PRIMARY KEY); CREATE TABLE old_pages(payload); INSERT INTO old_pages VALUES(zeroblob(131072)); DROP TABLE old_pages; PRAGMA user_version=2",
		);
	}
	await runJudgmentMigrationWorker(path, AbortSignal.timeout(30_000));
	using db = new Database(path, { readonly: true });
	if (
		db.query("SELECT 1 FROM sqlite_schema WHERE name='judgment_vacuum_pending'").get() ||
		db.query<{ freelist_count: number }, []>("PRAGMA freelist_count").get()!.freelist_count > 1
	)
		throw new Error("judgment cache worker did not reclaim the fixture's free pages");
}
