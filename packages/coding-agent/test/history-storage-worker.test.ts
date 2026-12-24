import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import { type InsertRequest, InsertState } from "@oh-my-pi/pi-coding-agent/session/history-insert";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import { setInteractiveHost, TempDir } from "@oh-my-pi/pi-utils";

const NativeWorker = globalThis.Worker;
let temp: TempDir;
let dbPath: string;
let storage: HistoryStorage;
beforeEach(async () => {
	HistoryStorage.close();
	temp = TempDir.createSync("omp-history-worker-");
	dbPath = temp.join("history.db");
	storage = HistoryStorage.open(dbPath);
});
afterEach(() => {
	globalThis.Worker = NativeWorker;
	vi.restoreAllMocks();
	HistoryStorage.close();
	temp.removeSync();
});

/** Another connection's write transaction, which holds up every other write. */
function lock() {
	const peer = new Database(dbPath);
	peer.run("BEGIN IMMEDIATE");
	return () => {
		peer.run("COMMIT");
		peer.close();
	};
}

/**
 * As {@link lock}, but held by another thread, which commits 300 ms after the returned call: late enough for this
 * thread to be blocked by then.
 */
async function lockElsewhere(): Promise<() => void> {
	const holder = ({ data }: MessageEvent<{ dbPath: string; cell: SharedArrayBuffer }>) => {
		// Runs from its source text in the worker, out of reach of this file's imports.
		const { Database: Peer } = require("bun:sqlite") as { Database: typeof Database };
		const peer = new Peer(data.dbPath);
		peer.run("BEGIN IMMEDIATE");
		postMessage("locked");
		Atomics.wait(new Int32Array(data.cell), 0, 0);
		Bun.sleepSync(300);
		peer.run("COMMIT");
		peer.close();
		process.exit();
	};
	const cell = new Int32Array(new SharedArrayBuffer(4));
	const locked = Promise.withResolvers<void>();
	const worker = new NativeWorker(`data:text/javascript,${encodeURIComponent(`onmessage = ${holder}`)}`);
	worker.addEventListener("message", () => locked.resolve());
	worker.addEventListener("error", (event: ErrorEvent) => locked.reject(new Error(event.message)));
	worker.postMessage({ dbPath, cell: cell.buffer });
	await locked.promise;
	return () => {
		Atomics.store(cell, 0, 1);
		Atomics.notify(cell, 0);
	};
}

/** Resolves with the state of the first batch once a worker has begun it; `script` replaces the worker's own. */
function firstBatchBegun(script?: string): Promise<Int32Array> {
	const begun = Promise.withResolvers<Int32Array>();
	globalThis.Worker = class extends NativeWorker {
		constructor(entry: string | URL, options?: WorkerOptions) {
			super(script ?? entry, options);
		}
		override postMessage(request: InsertRequest): void {
			super.postMessage(request);
			const state = new Int32Array(request.cell);
			const poll = setInterval(() => {
				if (Atomics.load(state, 0) === InsertState.Queued) return;
				clearInterval(poll);
				begun.resolve(state);
			}, 5);
		}
	} as unknown as typeof Worker;
	return begun.promise;
}

const recent = () => storage.getRecent(10).map(entry => [entry.prompt, entry.useCount]);
const stored = () => {
	using db = new Database(dbPath);
	return db.query("SELECT prompt, use_count FROM history ORDER BY id").values();
};

it("keeps the event loop running and recall complete while a write waits, and stores the prompts in order", async () => {
	const release = lock();
	const startedAt = performance.now();
	const saves = [storage.add("first"), storage.flush()];
	saves.push(storage.add("second"), storage.flush());
	saves.push(storage.add("first"), storage.flush());
	await Bun.sleep(1);
	expect(performance.now() - startedAt).toBeLessThan(500);
	expect(recent()).toEqual([
		["first", 2],
		["second", 1],
	]);
	release();
	await Promise.all(saves);
	expect(recent()).toHaveLength(2);
	expect(stored()).toEqual([
		["first", 2],
		["second", 1],
	]);
});

it("stores what waits before a close returns, also behind a write that runs", async () => {
	const begun = firstBatchBegun();
	const releaseSoon = await lockElsewhere();
	void storage.add("running");
	void storage.flush();
	const state = await begun;
	void storage.add("queued");
	expect(Atomics.load(state, 0)).toBe(InsertState.Running);
	releaseSoon();
	HistoryStorage.close();
	expect(stored()).toEqual([
		["running", 1],
		["queued", 1],
	]);
});

it("stores a prompt in the interactive host after another process held the database for over a second", async () => {
	const begun = firstBatchBegun();
	const failed = vi.fn();
	storage.setErrorListener(failed);
	const release = lock();
	const previousHost = setInteractiveHost(true);
	try {
		const save = storage.add("patient");
		await begun;
		// Real time: SQLite in the worker counts its lock timeout on the system clock.
		await Bun.sleep(1_500);
		release();
		await save;
	} finally {
		setInteractiveHost(previousHost);
	}
	expect(failed).not.toHaveBeenCalled();
	expect(stored()).toEqual([["patient", 1]]);
});

it("gives up a close after its time limit while the worker's write hangs", async () => {
	// The hanging write's own connection: with it open, closing the store's does not checkpoint.
	const release = lock();
	// Takes the batch and never finishes it.
	const begun = firstBatchBegun(
		"data:text/javascript,onmessage = ({ data }) => Atomics.store(new Int32Array(data.cell), 0, 1);",
	);
	void storage.add("held");
	void storage.flush();
	void storage.add("behind it");
	await begun;
	const startedAt = performance.now();
	HistoryStorage.close();
	const took = performance.now() - startedAt;
	release();
	expect(took).toBeWithin(2_900, 4_500);
	expect(stored()).toEqual([]);
}, 10_000);

it("stores prompts on this thread while the OS refuses a worker", async () => {
	globalThis.Worker = class {
		constructor() {
			throw new TypeError("Failed to spawn worker thread");
		}
	} as unknown as typeof Worker;
	const failed = vi.fn();
	storage.setErrorListener(failed);
	await storage.add("first");
	globalThis.Worker = NativeWorker;
	await storage.add("second");
	expect(failed).not.toHaveBeenCalled();
	expect(stored()).toEqual([
		["first", 1],
		["second", 1],
	]);
});

it("deletes a prompt whose write still runs, and writes the others of its batch only once", async () => {
	const begun = firstBatchBegun();
	const releaseSoon = await lockElsewhere();
	void storage.add("kept");
	const save = storage.add("doomed");
	void storage.flush();
	const state = await begun;
	const [entry] = storage.getRecent(1);
	expect(Atomics.load(state, 0)).toBe(InsertState.Running);
	releaseSoon();
	storage.delete(entry!.id);
	await save;
	expect(recent()).toEqual([["kept", 1]]);
	expect(stored()).toEqual([["kept", 1]]);
});
