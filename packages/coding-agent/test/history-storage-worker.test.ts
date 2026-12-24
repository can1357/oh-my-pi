import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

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
	void storage.add("running");
	void storage.flush();
	await Bun.sleep(100);
	void storage.add("queued");
	HistoryStorage.close();
	expect(stored()).toEqual([
		["running", 1],
		["queued", 1],
	]);
});

it("gives up a close after its time limit while the worker's write hangs", async () => {
	const running = Promise.withResolvers<void>();
	globalThis.Worker = class extends NativeWorker {
		constructor() {
			// Takes the batch and never finishes it.
			super("data:text/javascript,onmessage = ({ data }) => Atomics.store(new Int32Array(data.cell), 0, 1);");
		}
		override postMessage(request: { cell: SharedArrayBuffer }): void {
			super.postMessage(request);
			const state = new Int32Array(request.cell);
			const poll = setInterval(() => {
				if (Atomics.load(state, 0) !== 1) return;
				clearInterval(poll);
				running.resolve();
			}, 5);
		}
	} as unknown as typeof Worker;
	void storage.add("held");
	void storage.flush();
	void storage.add("behind it");
	await running.promise;
	const startedAt = performance.now();
	HistoryStorage.close();
	expect(performance.now() - startedAt).toBeWithin(2_900, 4_500);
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

it("deletes a prompt whose write still runs", async () => {
	void storage.add("doomed");
	void storage.flush();
	const [entry] = storage.getRecent(1);
	storage.delete(entry!.id);
	expect(recent()).toEqual([]);
	expect(stored()).toEqual([]);
});
