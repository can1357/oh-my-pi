/**
 * The composed model catalog kept between launches: several MB that any launch can rebuild. It has a
 * database of its own, because a slow write there must not hold the lock `models.db` needs, and every
 * thread leaves the write to a worker (`./composed-catalog-worker`): subagent threads must not stop either.
 */
import { Database } from "bun:sqlite";
import * as path from "node:path";
import { getModelDbPath, isEnoent, logger, openSqliteDatabase, openSqliteReader } from "@oh-my-pi/pi-utils";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { workerHostEntry } from "@oh-my-pi/pi-utils/worker-host";
import { COMPOSED_CATALOG_WORKER_ARG } from "../cli/worker-selectors";

/** Descriptor only: constructing a registry for a scoped lookup never reads the large catalog blob. */
export interface ComposedCatalogDescriptor {
	inputs: string;
	created_at: number;
	expires_at: number;
}

export interface ComposedCatalog {
	/** Identity of everything the catalog was composed from; a reader only takes an exact match. */
	inputs: string;
	/** When its sources were read, or last seen unchanged since an earlier read (ms). */
	createdAt: number;
	expiresAt: number;
	payload: Uint8Array;
}

export interface ComposedCatalogRequest {
	/** The model cache the catalog belongs to. */
	readonly cacheDbPath: string;
	readonly catalog: ComposedCatalog;
}

/** `error` says why the catalog was not stored. */
export interface ComposedCatalogReply {
	readonly error?: string;
}

/** A model cache at this path lives in memory, so its composed catalog is not kept either. */
const IN_MEMORY = ":memory:";

/** The catalog's database next to the model cache at `cacheDbPath` (default: the agent's `models.db`). */
export function composedCatalogDbPath(cacheDbPath: string = getModelDbPath()): string {
	const { dir, name } = path.parse(cacheDbPath);
	return path.join(dir, `${name}-catalog.db`);
}

/**
 * Runs `read` without ever waiting for a lock; undefined when there is no readable database. Read-only,
 * because closing a read-write handle can write a catalog another process has just stored. Apple's SQLite
 * needs the WAL sidecars for that and keeps them after a store; without them the catalog is composed again.
 */
function readCatalogDb<T>(cacheDbPath: string | undefined, read: (db: Database) => T): T | undefined {
	if (cacheDbPath === IN_MEMORY) return undefined;
	try {
		using db = openSqliteReader(composedCatalogDbPath(cacheDbPath), { busyTimeoutMs: 0, readOnly: true });
		return read(db);
	} catch (error) {
		if (!isEnoent(error)) logger.debug("Could not read the composed catalog", { error: String(error) });
		return undefined;
	}
}

export function readComposedCatalogDescriptor(cacheDbPath?: string): ComposedCatalogDescriptor | null {
	const select = "SELECT inputs, created_at, expires_at FROM composed_catalog WHERE slot = 1";
	return readCatalogDb(cacheDbPath, db => db.query<ComposedCatalogDescriptor, []>(select).get()) ?? null;
}

export function readComposedCatalog(inputs: string, now: number, cacheDbPath?: string): Uint8Array | undefined {
	const row = readCatalogDb(cacheDbPath, db =>
		db
			.query<{ payload: Uint8Array; checksum: string }, [string, number]>(
				"SELECT payload, checksum FROM composed_catalog WHERE slot = 1 AND inputs = ?1 AND created_at <= ?2 AND expires_at > ?2",
			)
			.get(inputs, now),
	);
	return row && Bun.hash(row.payload).toString(36) === row.checksum ? row.payload : undefined;
}

/**
 * Stores `catalog` in one statement, unless the database holds one whose sources were read later, by
 * this process or another. One dated in the future comes from a clock since set back, and no reader takes it.
 */
export async function storeComposedCatalog(
	dbPath: string,
	{ inputs, createdAt, expiresAt, payload }: ComposedCatalog,
): Promise<void> {
	const store = (db: Database): void => {
		db.run("PRAGMA journal_mode = WAL");
		db.run("PRAGMA synchronous = NORMAL");
		db.run(`CREATE TABLE IF NOT EXISTS composed_catalog (
			slot INTEGER PRIMARY KEY CHECK(slot = 1), inputs TEXT NOT NULL, created_at INTEGER NOT NULL,
			expires_at INTEGER NOT NULL, checksum TEXT NOT NULL, payload BLOB NOT NULL
		)`);
		db.run(
			`INSERT INTO composed_catalog (slot, inputs, created_at, expires_at, checksum, payload) VALUES (1, ?1, ?2, ?3, ?4, ?5)
			ON CONFLICT(slot) DO UPDATE SET inputs = excluded.inputs, created_at = excluded.created_at,
				expires_at = excluded.expires_at, checksum = excluded.checksum, payload = excluded.payload
			WHERE created_at <= excluded.created_at OR created_at > ?6`,
			[
				inputs,
				createdAt,
				Math.min(expiresAt, Number.MAX_SAFE_INTEGER),
				Bun.hash(payload).toString(36),
				payload,
				Date.now(),
			],
		);
		db.close();
	};
	await openSqliteDatabase(dbPath, store, { recoverCorruption: true });
}

/**
 * Drops the catalog that versions before `models-catalog.db` kept in the model cache, so its pages take later
 * rows. Never waits for the lock: the next stored catalog tries again. Those versions make the table again when
 * they open the cache, and go on without a stored catalog until then.
 */
export function dropFormerCatalog(cacheDbPath: string): void {
	try {
		using db = new Database(cacheDbPath, { readwrite: true, create: false });
		db.run("PRAGMA busy_timeout = 0");
		db.run("PRAGMA synchronous = NORMAL");
		// Freed pages are not overwritten: that would write the whole catalog once more, under the lock.
		db.run("PRAGMA secure_delete = FAST");
		if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'composed_catalog'").get()) return;
		// The drop reads every page of the catalog; read them from a slow disk now, before it takes the lock.
		db.query("SELECT payload FROM composed_catalog").get();
		db.run("DROP TABLE IF EXISTS composed_catalog");
	} catch (error) {
		logger.debug("Former composed catalog not dropped", { error: String(error) });
	}
}

let worker: Worker | undefined;
/** Catalogs the worker has not answered for. */
let writing = 0;
let idle: PromiseWithResolvers<void> | undefined;

/** Resolves once no catalog is being stored. */
export function composedCatalogWrites(): Promise<void> {
	if (writing === 0) return Promise.resolve();
	idle ??= Promise.withResolvers<void>();
	return idle.promise;
}

/**
 * Keep `catalog` for the next launch. Best-effort: the caller's catalog stays in use whatever happens,
 * and one that is not stored, also because omp exits first, is composed again.
 */
export function writeComposedCatalog(catalog: ComposedCatalog, cacheDbPath: string = getModelDbPath()): void {
	if (cacheDbPath === IN_MEMORY) return;
	const request: ComposedCatalogRequest = { cacheDbPath, catalog };
	try {
		worker ??= startWorker();
		worker.postMessage(request);
		writing++;
	} catch (error) {
		notStored(error);
	}
}

function notStored(error: unknown): void {
	logger.debug("Composed catalog not stored", { error: String(error) });
}

/** One worker takes the catalogs in order and ends with the last. */
function startWorker(): Worker {
	const started = spawnComposedCatalogWorker();
	const stop = (): void => {
		if (worker !== started) return;
		worker = undefined;
		writing = 0;
		started.terminate();
		idle?.resolve();
		idle = undefined;
	};
	started.addEventListener("message", (event: MessageEvent<ComposedCatalogReply>) => {
		if (event.data.error) notStored(event.data.error);
		if (--writing === 0) stop();
	});
	started.addEventListener("error", (event: ErrorEvent) => {
		event.preventDefault();
		logger.debug("Composed catalog worker stopped", { error: event.message });
		stop();
	});
	started.addEventListener("close", stop);
	started.unref();
	return started;
}

function spawnComposedCatalogWorker(): Worker {
	const host = workerHostEntry();
	return host
		? new Worker(host, { type: "module", argv: [COMPOSED_CATALOG_WORKER_ARG] })
		: new Worker(new URL("./composed-catalog-worker.ts", import.meta.url).href, { type: "module" });
}

/** Bundle probe: the worker stores a catalog in a private directory, never the user's. */
export async function smokeTestComposedCatalogWorker(): Promise<void> {
	await using temp = await TempDir.create("omp-composed-catalog-");
	const probe = spawnComposedCatalogWorker();
	const stored = Promise.withResolvers<void>();
	const timer = setTimeout(() => stored.reject(new Error("composed catalog worker did not answer")), 30_000);
	probe.addEventListener("message", (event: MessageEvent<ComposedCatalogReply>) =>
		event.data.error ? stored.reject(new Error(event.data.error)) : stored.resolve(),
	);
	probe.addEventListener("error", (event: ErrorEvent) => stored.reject(new Error(event.message)));
	try {
		const catalog = { inputs: "smoke", createdAt: 1, expiresAt: 2, payload: new Uint8Array(1) };
		const request: ComposedCatalogRequest = { cacheDbPath: temp.join("models.db"), catalog };
		probe.postMessage(request);
		await stored.promise;
	} finally {
		clearTimeout(timer);
		probe.terminate();
	}
}
