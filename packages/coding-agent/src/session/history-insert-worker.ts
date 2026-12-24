/**
 * Worker entry (`__omp_worker_history_insert`): stores and deletes prompts, so waiting for the disk or a
 * database lock never stops the thread that reads keys. The store itself is made and repaired there.
 */
import { Database } from "bun:sqlite";
import { parentPort } from "node:worker_threads";
import { isSqliteCorruptionError, sqliteFileIdentity } from "@oh-my-pi/pi-utils";
import { consumeWorkerInbox } from "@oh-my-pi/pi-utils/worker-host";
import { type InsertReply, type InsertRequest, InsertState, insertPrompts } from "./history-insert";

if (!parentPort) throw new Error("history insert worker: missing parent port");
const port = parentPort;

function handle(data: unknown): void {
	const { dbPath, identity, rows, cell, busyTimeoutMs } = data as InsertRequest;
	const state = new Int32Array(cell);
	if (Atomics.compareExchange(state, 0, InsertState.Queued, InsertState.Running) !== InsertState.Queued) return;
	const replaced = (): boolean => {
		const current = sqliteFileIdentity(dbPath);
		return identity !== undefined && current !== undefined && current !== identity;
	};
	let reply: InsertReply = {};
	let outcome = InsertState.Stored;
	try {
		using db = new Database(dbPath, { readwrite: true, create: false });
		if (replaced()) outcome = InsertState.Replaced;
		else {
			db.run(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
			db.run("PRAGMA synchronous = NORMAL");
			insertPrompts(db, rows, state);
			// Moved aside while this wrote to it: the file now at the path needs the batch.
			if (replaced()) outcome = InsertState.Replaced;
		}
	} catch (caught) {
		const error = caught as NodeJS.ErrnoException;
		if (replaced()) outcome = InsertState.Replaced;
		else outcome = isSqliteCorruptionError(caught) ? InsertState.Damaged : InsertState.Failed;
		reply = { error: { message: String(error?.message ?? caught), code: error?.code } };
	}
	Atomics.store(state, 0, outcome);
	Atomics.notify(state, 0);
	port.postMessage(reply);
}

const inbox = consumeWorkerInbox();
if (inbox) inbox.bind(handle);
else port.on("message", handle);
