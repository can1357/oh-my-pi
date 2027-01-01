/** WAL-safe agy conversation checkpoints and copy-on-rewind forks. */
import { Database } from "bun:sqlite";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent, isRecord, openSqliteReader } from "@oh-my-pi/pi-utils";
import type { AntigravityCliCheckpoint } from "../../types";
import type { Ledger, LedgerEntry } from "./reconcile";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DIGEST = /^[0-9a-f]{64}$/;
const FINGERPRINT_PREFIX = "v2:";
/** Host metadata kept beside a store, never read by agy. */
const SIDECARS = [".checkpoints", ".ledger"];
/** A conversation untouched this long is deleted; resuming its session falls back to a replay. */
const CONVERSATION_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;
let sweepEnabled = true;

/** Turn the daily sweep of idle conversations on or off for this process; hosts call it from their settings. */
export function configureAgyConversationSweep(enabled: boolean): void {
	sweepEnabled = enabled;
}

/** Store path of a validated ACP conversation UUID; never accepts path components. */
export function conversationStorePath(geminiDir: string, id: string): string {
	if (!UUID.test(id)) throw new Error("Invalid Antigravity CLI conversation id");
	return path.join(geminiDir, "antigravity-cli", "conversations", `${id}.db`);
}

/**
 * Delete conversations no store, WAL or ledger write touched within the retention window, across every
 * account directory under the agy root. Runs at most once per interval for all processes sharing the root.
 */
export async function sweepConversations(root: string, now = Date.now()): Promise<void> {
	if (!sweepEnabled) return;
	const marker = path.join(root, "conversations-swept");
	try {
		if (now - (await fs.stat(marker)).mtimeMs < SWEEP_INTERVAL_MS) return;
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
	await Bun.write(marker, "");
	for (const account of await fs.readdir(root, { withFileTypes: true })) {
		if (!account.isDirectory()) continue;
		const geminiDir = path.join(root, account.name);
		let files: string[];
		try {
			files = await fs.readdir(path.join(geminiDir, "antigravity-cli", "conversations"));
		} catch (error) {
			if (isEnoent(error)) continue;
			throw error;
		}
		for (const file of files) {
			const id = file.endsWith(".db") ? file.slice(0, -3) : undefined;
			if (!id || !UUID.test(id)) continue;
			const store = conversationStorePath(geminiDir, id);
			const touched = await Promise.all(
				["", "-wal", ".ledger"].map(suffix =>
					fs.stat(`${store}${suffix}`).then(
						stat => stat.mtimeMs,
						() => 0,
					),
				),
			);
			if (now - Math.max(...touched) >= CONVERSATION_TTL_MS) await deleteConversation(geminiDir, id);
		}
	}
}

/**
 * Whether `id` in `geminiDir` is still cleanly at `at.checkpoint` with no later rows written after it
 * (neither subsequent turns nor trailing input from an interrupted prompt), so resuming in place matches
 * rewinding to `at.checkpoint` without minting a new `cascade_id`.
 */
export function isConversationAtCheckpoint(
	geminiDir: string,
	id: string,
	at: { checkpoint: AntigravityCliCheckpoint; digest: string },
): boolean {
	try {
		assertCheckpoint(at.checkpoint);
		const store = conversationStorePath(geminiDir, id);
		const fingerprint = recordedFingerprint(store, at.checkpoint, at.digest);
		if (!DIGEST.test(at.digest) || !fingerprint) return false;
		const db = openSqliteReader(store);
		try {
			return db.transaction(() => {
				assertIdentity(db, id);
				const marks = highWaterMarks(db);
				return (
					marks.steps === at.checkpoint.steps &&
					marks.generations === at.checkpoint.generations &&
					marks.executions === at.checkpoint.executions &&
					prefixFingerprint(db, at.checkpoint) === fingerprint
				);
			})();
		} finally {
			db.close();
		}
	} catch {
		return false;
	}
}

/** Read and record a nonempty turn-end checkpoint bound to this exact transcript digest. */
export function readConversationCheckpoint(geminiDir: string, id: string, digest: string): AntigravityCliCheckpoint {
	if (!DIGEST.test(digest)) throw new Error("Invalid Antigravity CLI transcript digest");
	const store = conversationStorePath(geminiDir, id);
	const db = openSqliteReader(store);
	let checkpoint: AntigravityCliCheckpoint;
	let fingerprint: string;
	try {
		({ checkpoint, fingerprint } = db.transaction(() => {
			assertIdentity(db, id);
			const marks = highWaterMarks(db);
			assertCheckpoint(marks);
			return { checkpoint: marks, fingerprint: prefixFingerprint(db, marks) };
		})());
	} finally {
		db.close();
	}
	// Independent host metadata: agy's schema and source history remain untouched.
	appendFileSync(`${store}.checkpoints`, `${JSON.stringify({ digest, checkpoint, fingerprint })}\n`, { mode: 0o600 });
	return checkpoint;
}

/**
 * Fork conversation `sourceId` from account directory `from` into `to` under a new id: whole, or rewound
 * to a checkpoint previously recorded for the matching transcript. agy stores carry no account identity.
 * VACUUM INTO includes the source WAL. All truncation and identity changes affect only the copy.
 */
export function forkConversation(
	from: string,
	sourceId: string,
	to: string,
	at?: { checkpoint: AntigravityCliCheckpoint; digest: string },
): string {
	const store = conversationStorePath(from, sourceId);
	let fingerprint: string | undefined;
	if (at) {
		assertCheckpoint(at.checkpoint);
		fingerprint = recordedFingerprint(store, at.checkpoint, at.digest);
		if (!DIGEST.test(at.digest) || !fingerprint) {
			throw new Error("Antigravity CLI checkpoint was not recorded for this transcript");
		}
	}
	const forkId = crypto.randomUUID();
	const target = conversationStorePath(to, forkId);
	try {
		mkdirSync(path.dirname(target), { recursive: true });
		vacuumInto(store, sourceId, target);
		const fork = new Database(target, { create: false });
		try {
			fork.transaction(() => {
				assertIdentity(fork, sourceId);
				if (at) {
					const { checkpoint } = at;
					const current = highWaterMarks(fork);
					if (
						checkpoint.steps > current.steps ||
						checkpoint.generations > current.generations ||
						checkpoint.executions > current.executions
					) {
						throw new Error("Antigravity CLI checkpoint exceeds its conversation store");
					}
					if (prefixFingerprint(fork, checkpoint) !== fingerprint) {
						throw new Error("Antigravity CLI checkpoint history no longer matches its recorded state");
					}
					fork.run("DELETE FROM steps WHERE idx >= ?", [checkpoint.steps]);
					fork.run("DELETE FROM parent_references WHERE idx >= ?", [checkpoint.steps]);
					fork.run("DELETE FROM gen_metadata WHERE idx >= ?", [checkpoint.generations]);
					fork.run("DELETE FROM executor_metadata WHERE idx >= ?", [checkpoint.executions]);
				}
				fork.run("UPDATE trajectory_meta SET cascade_id = ?, trajectory_id = ?", [forkId, crypto.randomUUID()]);
			})();
		} finally {
			fork.close();
		}
		if (at) {
			appendFileSync(`${target}.checkpoints`, `${JSON.stringify({ ...at, fingerprint })}\n`, { mode: 0o600 });
		} else {
			// Identical rows keep every recorded checkpoint valid in the copy.
			try {
				copyFileSync(`${store}.checkpoints`, `${target}.checkpoints`);
			} catch (error) {
				if (!isEnoent(error)) throw error;
			}
		}
		return forkId;
	} catch (error) {
		for (const suffix of ["", "-wal", "-shm", ".checkpoints"]) rmSync(`${target}${suffix}`, { force: true });
		throw error;
	}
}

/** Whether `sourceId` in `from` opens as an intact conversation store matching `sourceId`. */
export function hasConversationStore(from: string, sourceId: string): boolean {
	try {
		const db = openSqliteReader(conversationStorePath(from, sourceId));
		try {
			assertIdentity(db, sourceId);
			return true;
		} finally {
			db.close();
		}
	} catch {
		return false;
	}
}

/** Whether `sourceId` in `from` holds a recorded, intact checkpoint matching `at` that {@link forkConversation} can restore. */
export function hasConversationCheckpoint(
	from: string,
	sourceId: string,
	at: { checkpoint: AntigravityCliCheckpoint; digest: string },
): boolean {
	try {
		const store = conversationStorePath(from, sourceId);
		assertCheckpoint(at.checkpoint);
		const fingerprint = recordedFingerprint(store, at.checkpoint, at.digest);
		if (!DIGEST.test(at.digest) || !fingerprint) return false;
		const db = openSqliteReader(store);
		try {
			return db.transaction(() => {
				assertIdentity(db, sourceId);
				const { checkpoint } = at;
				const current = highWaterMarks(db);
				if (
					checkpoint.steps > current.steps ||
					checkpoint.generations > current.generations ||
					checkpoint.executions > current.executions
				) {
					return false;
				}
				return prefixFingerprint(db, checkpoint) === fingerprint;
			})();
		} finally {
			db.close();
		}
	} catch {
		return false;
	}
}

/** The account directory, `geminiDir` first, then its siblings under the same agy root, that holds conversation `id`. */
export function locateConversation(geminiDir: string, id: string): string | undefined {
	if (existsSync(conversationStorePath(geminiDir, id))) return geminiDir;
	const root = path.dirname(geminiDir);
	let accounts: string[];
	try {
		accounts = readdirSync(root);
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
	for (const account of accounts) {
		const dir = path.join(root, account);
		if (existsSync(conversationStorePath(dir, id))) return dir;
	}
	return undefined;
}

/** Record that the conversation holds `ledger`, whose entries before `at` were already recorded. */
export function appendLedger(geminiDir: string, id: string, ledger: Ledger, at: number): void {
	const record = {
		at,
		entries: ledger.entries.slice(at),
		pending: ledger.pendingToolCallId,
		...(ledger.ownerSessionId ? { sessionId: ledger.ownerSessionId } : {}),
	};
	// Leading newline: a record never joins a torn one left by an interrupted append.
	appendFileSync(`${conversationStorePath(geminiDir, id)}.ledger`, `\n${JSON.stringify(record)}\n`, {
		mode: 0o600,
	});
}

/** The last ledger recorded for the conversation; torn records are skipped, gaps end it. */
export function readLedger(geminiDir: string, id: string): Ledger | undefined {
	let records: string;
	try {
		records = readFileSync(`${conversationStorePath(geminiDir, id)}.ledger`, "utf8");
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
	let ledger: Ledger | undefined;
	let ownerSessionId: string | undefined;
	for (const line of records.split("\n")) {
		if (!line) continue;
		let record: unknown;
		try {
			record = JSON.parse(line);
		} catch {
			continue;
		}
		if (!isRecord(record) || !Array.isArray(record.entries)) break;
		const entries = ledger?.entries ?? [];
		const at = record.at;
		if (typeof at !== "number" || !Number.isSafeInteger(at) || at < 0 || at > entries.length) break;
		entries.length = at;
		for (const entry of record.entries as LedgerEntry[]) entries.push(entry);
		if (typeof record.sessionId === "string" && record.sessionId.length > 0) ownerSessionId = record.sessionId;
		else if (at === 0) ownerSessionId = undefined;
		ledger = {
			entries,
			pendingToolCallId: typeof record.pending === "string" ? record.pending : undefined,
			...(ownerSessionId !== undefined ? { ownerSessionId } : {}),
		};
	}
	return ledger;
}

/** Remove only the validated conversation's store, checkpoint records and per-conversation artifacts. */
export async function deleteConversation(geminiDir: string, id: string): Promise<void> {
	const store = conversationStorePath(geminiDir, id);
	const appDir = path.join(geminiDir, "antigravity-cli");
	await Promise.all([
		...["", "-wal", "-shm", ...SIDECARS].map(suffix => fs.rm(`${store}${suffix}`, { force: true })),
		fs.rm(path.join(appDir, "brain", id), { recursive: true, force: true }),
		fs.rm(path.join(appDir, "annotations", `${id}.pbtxt`), { force: true }),
	]);
}

/** WAL-inclusive copy of a validated store. */
function vacuumInto(store: string, id: string, target: string): void {
	// Not query-only: SQLite refuses `VACUUM INTO` on a query-only connection.
	const source = openSqliteReader(store, { queryOnly: false });
	try {
		assertIdentity(source, id);
		source.run("VACUUM INTO ?", [target]);
	} finally {
		source.close();
	}
}

function assertCheckpoint(value: AntigravityCliCheckpoint): void {
	if (![value.steps, value.generations, value.executions].every(count => Number.isSafeInteger(count) && count > 0)) {
		throw new Error("Antigravity CLI checkpoint must contain completed conversation rows");
	}
}

function assertIdentity(db: Database, id: string): void {
	const rows = db.query<{ cascade_id: string }, []>("SELECT cascade_id FROM trajectory_meta").all();
	if (rows.length !== 1 || rows[0]?.cascade_id !== id)
		throw new Error("Antigravity CLI conversation identity mismatch");
}

function recordedFingerprint(store: string, checkpoint: AntigravityCliCheckpoint, digest: string): string | undefined {
	let records: string;
	try {
		records = readFileSync(`${store}.checkpoints`, "utf8");
	} catch {
		return undefined;
	}
	const lines = records.split("\n");
	for (let index = lines.length - 1; index >= 0; index--) {
		try {
			const record: unknown = JSON.parse(lines[index]!);
			if (
				!isRecord(record) ||
				record.digest !== digest ||
				!isRecord(record.checkpoint) ||
				typeof record.fingerprint !== "string" ||
				!record.fingerprint.startsWith(FINGERPRINT_PREFIX)
			)
				continue;
			if (
				record.checkpoint.steps === checkpoint.steps &&
				record.checkpoint.generations === checkpoint.generations &&
				record.checkpoint.executions === checkpoint.executions
			)
				return record.fingerprint;
		} catch {
			/* An incomplete trailing record is not a checkpoint. */
		}
	}
	return undefined;
}

function prefixFingerprint(db: Database, checkpoint: AntigravityCliCheckpoint): string {
	const hash = new Bun.SHA256();
	const tables = [
		["steps", checkpoint.steps],
		["parent_references", checkpoint.steps],
		["gen_metadata", checkpoint.generations],
		["executor_metadata", checkpoint.executions],
	] as const;
	for (const [table, end] of tables) {
		hash.update(table);
		// agy compacts generation blobs in place after recording later generations.
		const columns = table === "gen_metadata" ? "idx" : "*";
		for (const row of db
			.query<Record<string, unknown>, [number]>(`SELECT ${columns} FROM ${table} WHERE idx < ? ORDER BY idx`)
			.iterate(end)) {
			for (const key of Object.keys(row).sort()) {
				hash.update(JSON.stringify(key));
				const value = row[key];
				if (value instanceof Uint8Array) {
					// Native steps contain protobuf blobs: hash bytes directly, not a huge JSON byte dictionary.
					hash.update(`blob:${value.byteLength}:`);
					hash.update(value);
				} else {
					const text = value === null ? "null" : String(value);
					hash.update(`${typeof value}:${text.length}:${text}`);
				}
			}
			hash.update("\n");
		}
	}
	return FINGERPRINT_PREFIX + hash.digest("hex");
}

function highWaterMarks(db: Database): AntigravityCliCheckpoint {
	return {
		steps: nextIndex(db, "steps"),
		generations: nextIndex(db, "gen_metadata"),
		executions: nextIndex(db, "executor_metadata"),
	};
}

/** SQLite indexes are append-order high-water marks, not row counts. */
function nextIndex(db: Database, table: "steps" | "gen_metadata" | "executor_metadata"): number {
	const row = db.query<{ next: number }, []>(`SELECT coalesce(max(idx) + 1, 0) AS next FROM ${table}`).get();
	return row?.next ?? 0;
}
