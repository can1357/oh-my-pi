/**
 * Worker entry (`__omp_worker_history_insert`): stores submitted prompts, so waiting for the disk or a
 * database lock never stops the thread that reads keys. The store itself is made and repaired there.
 */
import { Database } from "bun:sqlite";
import { parentPort } from "node:worker_threads";
import { getDbBusyTimeoutMs, isSqliteCorruptionError } from "@oh-my-pi/pi-utils";
import { consumeWorkerInbox } from "@oh-my-pi/pi-utils/worker-host";
import { type InsertReply, type InsertRequest, InsertState, insertPrompts } from "./history-insert";

if (!parentPort) throw new Error("history insert worker: missing parent port");
const port = parentPort;

function handle(data: unknown): void {
	const { dbPath, rows, cell } = data as InsertRequest;
	const state = new Int32Array(cell);
	if (Atomics.compareExchange(state, 0, InsertState.Queued, InsertState.Running) !== InsertState.Queued) return;
	let reply: InsertReply = {};
	let outcome = InsertState.Stored;
	try {
		using db = new Database(dbPath, { readwrite: true, create: false });
		db.run(`PRAGMA busy_timeout = ${getDbBusyTimeoutMs()}`);
		db.run("PRAGMA synchronous = NORMAL");
		insertPrompts(db, rows);
	} catch (caught) {
		const error = caught as NodeJS.ErrnoException;
		outcome = isSqliteCorruptionError(caught) ? InsertState.Damaged : InsertState.Failed;
		reply = { error: { message: String(error?.message ?? caught), code: error?.code } };
	}
	Atomics.store(state, 0, outcome);
	Atomics.notify(state, 0);
	port.postMessage(reply);
}

const inbox = consumeWorkerInbox();
if (inbox) inbox.bind(handle);
else port.on("message", handle);
