import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import { type InsertRequest, InsertState, insertPrompts } from "@oh-my-pi/pi-coding-agent/session/history-insert";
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

/** A worker that begins a batch and never finishes it. */
const STUCK_WORKER = "data:text/javascript,onmessage = ({ data }) => Atomics.store(new Int32Array(data.cell), 0, 1);";

/**
 * Puts another file with the same prompts at the store's path, as another process does that repairs a damaged one.
 * Not on Windows, which refuses to rename a database that is open.
 */
function replaceStore(): void {
	const replacement = temp.join("replacement.db");
	{
		using db = new Database(dbPath);
		db.query("VACUUM INTO ?").run(replacement);
	}
	for (const suffix of ["", "-wal", "-shm"]) {
		if (fs.existsSync(dbPath + suffix)) fs.renameSync(dbPath + suffix, temp.join(`aside.db${suffix}`));
	}
	fs.renameSync(replacement, dbPath);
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

/** Stores enough prompts that a search pauses before it has read them all. */
function storeFillers(): void {
	using db = new Database(dbPath);
	const insert = db.query("INSERT INTO history (prompt, created_at) VALUES (?, 1)");
	db.transaction(() => {
		for (let i = 0; i < 1_000; i++) insert.run(`filler ${i}`);
	})();
}

const recent = () => storage.getRecent(10).map(entry => [entry.prompt, entry.useCount]);
const stored = () => {
	using db = new Database(dbPath);
	return db.query("SELECT prompt, use_count FROM history ORDER BY id").values();
};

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
	const begun = firstBatchBegun(STUCK_WORKER);
	const failed = vi.fn();
	storage.setErrorListener(failed);
	const saves = [storage.add("held"), storage.flush()];
	saves.push(storage.add("behind it"));
	await begun;
	const startedAt = performance.now();
	HistoryStorage.close();
	const took = performance.now() - startedAt;
	release();
	expect(took).toBeWithin(2_900, 4_500);
	expect(stored()).toEqual([]);
	const settled = Promise.all(saves).then(() => "settled");
	expect(await Promise.race([settled, Bun.sleep(1_000).then(() => "pending")])).toBe("settled");
	expect(failed).toHaveBeenCalledTimes(1);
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

it("deletes a prompt at once while its write waits, and stores the others of its batch only once", async () => {
	const begun = firstBatchBegun();
	const release = lock();
	void storage.add("kept");
	void storage.add("doomed");
	void storage.flush();
	const state = await begun;
	const [entry] = storage.getRecent(1);
	expect(Atomics.load(state, 0)).toBe(InsertState.Running);
	const startedAt = performance.now();
	const deleted = storage.delete(entry!.id);
	expect(performance.now() - startedAt).toBeLessThan(500);
	expect(recent()).toEqual([["kept", 1]]);
	release();
	await deleted;
	expect(recent()).toEqual([["kept", 1]]);
	expect(stored()).toEqual([["kept", 1]]);
}, 20_000);

it("deletes a prompt although the worker died while writing it", async () => {
	const begun = firstBatchBegun(
		"data:text/javascript,onmessage = ({ data }) => { Atomics.store(new Int32Array(data.cell), 0, 1); setTimeout(() => process.exit(), 200); };",
	);
	void storage.add("kept");
	void storage.add("doomed");
	void storage.flush();
	await begun;
	globalThis.Worker = NativeWorker;
	await storage.delete(storage.getRecent(1)[0]!.id);
	expect(recent()).toEqual([["kept", 1]]);
	expect(stored()).toEqual([["kept", 1]]);
});

it("counts a prompt anew that is submitted again right after its deletion", async () => {
	await storage.add("again");
	await storage.add("again");
	void storage.delete(storage.getRecent(1)[0]!.id);
	const save = storage.add("again");
	expect(recent()).toEqual([["again", 1]]);
	await save;
	expect(recent()).toEqual([["again", 1]]);
	expect(stored()).toEqual([["again", 1]]);
});

it("counts a submission once while its commit is visible and the worker has not reported it", async () => {
	const begun = firstBatchBegun(STUCK_WORKER);
	void storage.add("new");
	void storage.flush();
	const cell = await begun;
	using worker = new Database(dbPath);
	insertPrompts(worker, [{ prompt: "new", cwd: undefined, sessionId: undefined, createdAt: 1 }], cell);
	expect(recent()).toEqual([["new", 1]]);
	Atomics.store(cell, 0, InsertState.Failed);
});

it("keeps listing a prompt stored while a search reads the store as it was before", async () => {
	storeFillers();
	const search = storage.searchSteps("needle", 10);
	expect(search.next().done).toBe(false);
	await storage.add("needle");
	expect(storage.getRecent(1)).toMatchObject([{ prompt: "needle", useCount: 1 }]);
	search.return([]);
	expect(storage.getRecent(1)).toMatchObject([{ prompt: "needle", useCount: 1 }]);
});

it("stores what waits before a close returns while a search is paused behind an earlier save", async () => {
	storeFillers();
	const failed = vi.fn();
	storage.setErrorListener(failed);
	const [newest] = storage.getRecent(1);
	expect(storage.searchSteps("needle", 10).next().done).toBe(false);
	await storage.add("one");
	void storage.add("two");
	void storage.delete(newest!.id);
	HistoryStorage.close();
	expect(failed).not.toHaveBeenCalled();
	expect(stored().slice(-3)).toEqual([
		["filler 998", 1],
		["one", 1],
		["two", 1],
	]);
});

it("stores a prompt on this thread while a search is paused behind an earlier save", async () => {
	storeFillers();
	const failed = vi.fn();
	storage.setErrorListener(failed);
	const search = storage.searchSteps("filler 700", 1);
	expect(search.next().done).toBe(false);
	await storage.add("one");
	globalThis.Worker = class {
		constructor() {
			throw new TypeError("Failed to spawn worker thread");
		}
	} as unknown as typeof Worker;
	await storage.add("two");
	expect(failed).not.toHaveBeenCalled();
	expect(stored().slice(-2)).toEqual([
		["one", 1],
		["two", 1],
	]);
	let step = search.next();
	while (!step.done) step = search.next();
	expect(step.value).toMatchObject([{ prompt: "filler 700" }]);
});

it.skipIf(process.platform === "win32")(
	"recalls a prompt whose store another process replaced before the worker opened it",
	async () => {
		await storage.add("earlier");
		let replaced = false;
		globalThis.Worker = class extends NativeWorker {
			override postMessage(request: InsertRequest): void {
				if (!replaced) replaceStore();
				replaced = true;
				super.postMessage(request);
			}
		} as unknown as typeof Worker;
		await storage.add("late");
		expect(replaced).toBe(true);
		expect(recent().sort()).toEqual([
			["earlier", 1],
			["late", 1],
		]);
		expect(stored()).toEqual([
			["earlier", 1],
			["late", 1],
		]);
	},
);

it.skipIf(process.platform === "win32")(
	"stores a prompt in the new file when another process replaces the store during the write",
	async () => {
		await storage.add("earlier");
		const begun = firstBatchBegun();
		const release = lock();
		const save = storage.add("late");
		await begun;
		// Real time: the worker has to open the old file and start waiting for its lock.
		await Bun.sleep(300);
		replaceStore();
		release();
		await save;
		expect(recent().sort()).toEqual([
			["earlier", 1],
			["late", 1],
		]);
		expect(stored()).toEqual([
			["earlier", 1],
			["late", 1],
		]);
	},
);
