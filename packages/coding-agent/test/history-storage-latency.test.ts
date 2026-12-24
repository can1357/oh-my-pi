import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, it } from "bun:test";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

let temp: TempDir;
let dbPath: string;
let storage: HistoryStorage;
beforeEach(() => {
	HistoryStorage.close();
	temp = TempDir.createSync("omp-history-latency-");
	dbPath = temp.join("history.db");
	storage = HistoryStorage.open(dbPath);
});
afterEach(() => {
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
}, 30_000);
