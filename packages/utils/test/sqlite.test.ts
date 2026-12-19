import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	isSqliteCorruptionError,
	openSqliteDatabase,
	openSqliteDatabaseSync,
	openSqliteReader,
	readSalvageableRows,
	SALVAGE_MAX_IMAGE_BYTES,
} from "../src/sqlite";
import { TempDir } from "../src/temp";

type Leaf = { page: number; ids: number[] };

async function corruptSchemaPages(dbPath: string): Promise<Buffer<ArrayBuffer>> {
	const db = new Database(dbPath);
	db.run("CREATE TABLE entries (value TEXT)");
	db.run("INSERT INTO entries VALUES ('evidence')");
	db.run("PRAGMA wal_checkpoint(TRUNCATE)");
	db.close();
	const damaged = await fs.promises.readFile(dbPath);
	damaged.fill(0xff, 100);
	await fs.promises.writeFile(dbPath, damaged);
	return damaged;
}

/** Point the freelist trunk at a page past EOF: reads still work, but the next page allocation fails. */
async function corruptFreelist(dbPath: string): Promise<Buffer<ArrayBuffer>> {
	const seed = new Database(dbPath);
	seed.run("CREATE TABLE existing (value TEXT)");
	seed.close();
	const damaged = await fs.promises.readFile(dbPath);
	damaged.writeUInt32BE(0x0d000000, 32);
	damaged.writeUInt32BE(1, 36);
	await fs.promises.writeFile(dbPath, damaged);
	return damaged;
}

async function backupNames(dirPath: string): Promise<string[]> {
	return (await fs.promises.readdir(dirPath)).filter(name => name.startsWith("store.db.corrupt-"));
}

/** Asserts exactly one main-file backup exists (sidecars aside), holding `damaged`; returns its path. */
async function expectOneBackup(dirPath: string, damaged: Buffer<ArrayBuffer>): Promise<string> {
	const backups = (await backupNames(dirPath)).filter(name => !/-wal$|-shm$|-journal$/.test(name));
	expect(backups).toHaveLength(1);
	const backupPath = path.join(dirPath, backups[0]!);
	expect(await fs.promises.readFile(backupPath)).toEqual(damaged);
	return backupPath;
}

async function failureOf(run: () => unknown): Promise<Error> {
	try {
		await run();
	} catch (error) {
		if (error instanceof Error) return error;
	}
	throw new Error("expected SQLite initialization to fail");
}

const readValues = (db: Database, table: string) => {
	try {
		return db.query<{ value: string }, []>(`SELECT value FROM ${table} ORDER BY value`).all();
	} finally {
		db.close();
	}
};

describe("corruption recovery", () => {
	test("failed asynchronous initialization releases and rolls back its write transaction", async () => {
		await using dir = await TempDir.create("omp-sqlite-init-");
		const dbPath = dir.join("store.db");
		await expect(
			openSqliteDatabase(dbPath, async db => {
				db.run("CREATE TABLE entries (value TEXT)");
				db.run("BEGIN IMMEDIATE");
				db.run("INSERT INTO entries VALUES ('uncommitted')");
				await Promise.resolve();
				db.run("INSERT INTO missing_table VALUES (1)");
			}),
		).rejects.toThrow(dbPath);
		const rows = await openSqliteDatabase(dbPath, db => {
			db.run("INSERT INTO entries VALUES ('reopened')");
			return readValues(db, "entries");
		});
		expect(rows).toEqual([{ value: "reopened" }]);
	});

	test("is opt-in: the default preserves the active evidence and reports corruption", async () => {
		await using dir = await TempDir.create("omp-sqlite-default-corrupt-");
		const dbPath = dir.join("store.db");
		const damaged = Buffer.from("not a sqlite database".repeat(64));
		await fs.promises.writeFile(dbPath, damaged);
		const failure = await failureOf(() =>
			openSqliteDatabase(dbPath, db => db.query("SELECT name FROM sqlite_master").all()),
		);
		expect(isSqliteCorruptionError(failure)).toBe(true);
		expect(failure.message).toContain(dbPath);
		expect(await fs.promises.readFile(dbPath)).toEqual(damaged);
		expect(await backupNames(dir.path())).toEqual([]);
	});

	test("never rotates a non-corruption SQLite failure", async () => {
		await using dir = await TempDir.create("omp-sqlite-error-");
		const dbPath = dir.join("store.db");
		const failure = await failureOf(() =>
			openSqliteDatabaseSync(dbPath, db => db.run("INSERT INTO missing_table VALUES (1)"), {
				recoverCorruption: true,
			}),
		);
		expect(isSqliteCorruptionError(failure)).toBe(false);
		expect(failure.message).toContain(dbPath);
		expect(await backupNames(dir.path())).toEqual([]);
	});

	test("synchronous recovery preserves malformed schema pages privately and yields a persistent database", async () => {
		await using dir = await TempDir.create("omp-sqlite-sync-corrupt-");
		const dbPath = dir.join("store.db");
		const damaged = await corruptSchemaPages(dbPath);
		openSqliteDatabaseSync(
			dbPath,
			db => {
				db.run("CREATE TABLE recovered (value TEXT)");
				db.run("INSERT INTO recovered VALUES ('usable')");
				db.close();
			},
			{ recoverCorruption: true },
		);
		const backupPath = await expectOneBackup(dir.path(), damaged);
		if (process.platform !== "win32") expect((await fs.promises.stat(backupPath)).mode & 0o777).toBe(0o600);
		expect(openSqliteDatabaseSync(dbPath, db => readValues(db, "recovered"))).toEqual([{ value: "usable" }]);
	});

	test("preserves sidecars present at corruption detection under one private backup name", async () => {
		await using dir = await TempDir.create("omp-sqlite-sidecars-");
		const dbPath = dir.join("store.db");
		const contents = new Map<string, Buffer<ArrayBuffer>>([
			["", Buffer.from("not a database")],
			["-wal", Buffer.from("damaged wal evidence")],
			["-shm", Buffer.from("damaged shm evidence")],
			["-journal", Buffer.from("damaged journal evidence")],
		]);
		for (const [suffix, bytes] of contents) await fs.promises.writeFile(`${dbPath}${suffix}`, bytes);
		await openSqliteDatabase(
			dbPath,
			async db => {
				try {
					db.run("CREATE TABLE recovered (value TEXT)");
				} catch (error) {
					// SQLite rebuilds its disposable shared-memory index while opening.
					contents.set("-shm", await fs.promises.readFile(`${dbPath}-shm`));
					// SQLite removes invalid rollback journals before reporting corruption.
					await fs.promises.writeFile(`${dbPath}-journal`, contents.get("-journal")!);
					throw error;
				}
				db.close();
			},
			{ recoverCorruption: true },
		);
		const backupPath = await expectOneBackup(dir.path(), contents.get("")!);
		for (const [suffix, bytes] of contents) {
			expect(await fs.promises.readFile(`${backupPath}${suffix}`)).toEqual(bytes);
			if (process.platform !== "win32") {
				expect((await fs.promises.stat(`${backupPath}${suffix}`)).mode & 0o777).toBe(0o600);
			}
		}
	});

	test("concurrent failed openers adopt one replacement without discarding each other's writes", async () => {
		await using dir = await TempDir.create("omp-sqlite-concurrent-");
		const dbPath = dir.join("store.db");
		const damaged = await corruptSchemaPages(dbPath);
		const ready = Promise.withResolvers<void>();
		let opened = 0;
		const initialize = async (db: Database): Promise<Database> => {
			if (++opened === 2) ready.resolve();
			await ready.promise;
			db.run("PRAGMA journal_mode=WAL");
			db.run("CREATE TABLE IF NOT EXISTS recovered (value TEXT)");
			return db;
		};
		const [first, second] = await Promise.all([
			openSqliteDatabase(dbPath, initialize, { recoverCorruption: true }),
			openSqliteDatabase(dbPath, initialize, { recoverCorruption: true }),
		]);
		first.run("INSERT INTO recovered VALUES ('first')");
		second.run("INSERT INTO recovered VALUES ('second')");
		second.close();
		expect(readValues(first, "recovered")).toEqual([{ value: "first" }, { value: "second" }]);
		expect(await backupNames(dir.path())).toHaveLength(1);
		await expectOneBackup(dir.path(), damaged);
	});

	test("a second corruption failure surfaces without rotating the first backup again", async () => {
		await using dir = await TempDir.create("omp-sqlite-repeat-corrupt-");
		const dbPath = dir.join("store.db");
		const damaged = await corruptSchemaPages(dbPath);
		await expect(
			openSqliteDatabase(dbPath, db => db.run("CREATE TABLE recovered (value TEXT)"), {
				recoverCorruption: true,
				onCorruptionPreserved: backupPath => fs.copyFileSync(backupPath, dbPath),
			}),
		).rejects.toMatchObject({ code: "SQLITE_CORRUPT", message: expect.stringContaining(dbPath) });
		expect(await backupNames(dir.path())).toHaveLength(1);
		await expectOneBackup(dir.path(), damaged);
	});

	test("still fires when a multi-statement script hides the corruption behind a later error", async () => {
		await using dir = await TempDir.create("omp-sqlite-hidden-corrupt-");
		const dbPath = dir.join("store.db");
		const damaged = await corruptFreelist(dbPath);
		const db = await openSqliteDatabase(
			dbPath,
			handle => {
				// Bun reports only the final statement's step error, so the failed CREATE is dropped here...
				handle.run(
					"CREATE TABLE IF NOT EXISTS added (value TEXT); CREATE TABLE IF NOT EXISTS existing (value TEXT);",
				);
				// ...and resurfaces as SQLITE_ERROR, which on its own would not trigger recovery.
				handle.prepare("SELECT value FROM added").finalize();
				return handle;
			},
			{ recoverCorruption: true },
		);
		expect(readValues(db, "added")).toEqual([]);
		await expectOneBackup(dir.path(), damaged);
	});

	test("a non-corruption init failure on a store that fails quick_check is preserved as corruption", async () => {
		await using dir = await TempDir.create("omp-sqlite-init-fails-on-corrupt-");
		const dbPath = dir.join("store.db");
		const damaged = await corruptFreelist(dbPath);
		const initFailure = new Error("init failed");
		let attempts = 0;
		let preserved: unknown;
		const db = await openSqliteDatabase(
			dbPath,
			handle => {
				if (attempts++ === 0) throw initFailure;
				return handle;
			},
			{ recoverCorruption: true, onCorruptionPreserved: (_backupPath, error) => (preserved = error) },
		);
		db.close();
		expect(attempts).toBe(2);
		expect(isSqliteCorruptionError(preserved)).toBe(true);
		expect((preserved as Error | undefined)?.cause).toBe(initFailure);
		await expectOneBackup(dir.path(), damaged);
	});
});

/** Decodes the rowids a table leaf page holds, in rowid order. Page indices are 0-based file pages. */
function leafPageIds(bytes: Buffer, page: number, pageSize: number): number[] {
	const start = page * pageSize;
	if (page === 0 || bytes[start] !== 0x0d) return [];
	const cells = bytes.readUInt16BE(start + 3);
	const ids: number[] = [];
	for (let index = 0; index < cells; index++) {
		const cell = start + bytes.readUInt16BE(start + 8 + index * 2);
		if (cell < start + 8 + cells * 2 || cell + 5 > start + pageSize) continue;
		// Table leaf cell: payload-size varint, then the rowid varint.
		let offset = cell;
		for (let consumed = 0; offset < start + pageSize; consumed++, offset++) {
			const byte = bytes[offset]!;
			if (consumed === 8 || byte < 0x80) {
				offset++;
				break;
			}
		}
		let key = 0n;
		for (let byteIndex = 0; offset < start + pageSize; byteIndex++, offset++) {
			const byte = bytes[offset]!;
			key = (key << BigInt(byteIndex === 8 ? 8 : 7)) | BigInt(byteIndex === 8 ? byte : byte & 0x7f);
			if (byteIndex === 8 || byte < 0x80) break;
		}
		const rowid = Number(BigInt.asIntN(64, key));
		if (Number.isSafeInteger(rowid)) ids.push(rowid);
	}
	return ids.sort((a, b) => a - b);
}

/** Every table leaf of the file at `dbPath`, ordered by first rowid. */
function listLeaves(dbPath: string, pageSize: number): Leaf[] {
	const bytes = fs.readFileSync(dbPath);
	const leaves: Leaf[] = [];
	for (let page = 1; page < bytes.length / pageSize; page++) {
		const ids = leafPageIds(bytes, page, pageSize);
		if (ids.length > 0) leaves.push({ page, ids });
	}
	return leaves.sort((a, b) => a.ids[0]! - b.ids[0]!);
}

const defaultValue = (id: number) => `row-${String(id).padStart(4, "0")}-${"x".repeat(180)}`;

/** Seeds `entries` with ids 1..count (secure_delete zeroes freed space); `setup` runs first. Returns the page size. */
function seedEntries(dbPath: string, count: number, value = defaultValue, setup?: (db: Database) => void): number {
	using db = new Database(dbPath);
	db.run("PRAGMA secure_delete = ON");
	setup?.(db);
	db.run("CREATE TABLE entries (id INTEGER PRIMARY KEY, value TEXT NOT NULL)");
	const insert = db.prepare("INSERT INTO entries (id, value) VALUES (?, ?)");
	db.transaction(() => {
		for (let id = 1; id <= count; id++) insert.run(id, value(id));
	})();
	insert.finalize();
	return db.query<{ page_size: number }, []>("PRAGMA page_size").get()!.page_size;
}

function blankPages(dbPath: string, pages: readonly number[], pageSize: number): void {
	const fd = fs.openSync(dbPath, "r+");
	try {
		for (const page of pages) fs.writeSync(fd, Buffer.alloc(pageSize, 0xff), 0, pageSize, page * pageSize);
	} finally {
		fs.closeSync(fd);
	}
}

function salvagedIds(dbPath: string, columns = "id", unreadable = "SELECT count(*) FROM entries"): number[] {
	using db = new Database(dbPath, { readonly: true });
	expect(() => db.query(unreadable).get()).toThrow();
	return readSalvageableRows<{ id: number }>(db, "entries", columns).map(row => row.id);
}

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

describe("readSalvageableRows", () => {
	test.each<[string, number, (leafCount: number) => number[]]>([
		["a damaged first leaf", 200, () => [0]],
		["a damaged middle leaf", 200, () => [3]],
		["a damaged second-to-last leaf", 200, count => [count - 2]],
		["separate damaged regions", 200, () => [0, 2, 3]],
		// Longer than the damaged-region cap: survivable only when the run counts as one region.
		["a run of adjacent damaged leaves charged as one region", 24_000, () => range(100, 1_149)],
	])("keeps every readable row around %s", async (_label, count, pick) => {
		await using dir = await TempDir.create("omp-sqlite-salvage-");
		const dbPath = dir.join("store.db");
		const pageSize = seedEntries(dbPath, count);
		const leaves = listLeaves(dbPath, pageSize);
		expect(leaves.length).toBeGreaterThan(count > 200 ? 1_150 : 5);
		const damaged = new Set(pick(leaves.length));
		blankPages(
			dbPath,
			leaves.filter((_, index) => damaged.has(index)).map(leaf => leaf.page),
			pageSize,
		);
		expect(salvagedIds(dbPath)).toEqual(leaves.filter((_, index) => !damaged.has(index)).flatMap(leaf => leaf.ids));
	});

	test("recovers unbounded instead of imaging an oversized store", async () => {
		await using dir = await TempDir.create("omp-sqlite-salvage-oversize-");
		const dbPath = dir.join("store.db");
		const pageSize = seedEntries(dbPath, 200);
		const leaves = listLeaves(dbPath, pageSize);
		const damaged = [leaves[0]!, leaves[2]!, leaves[3]!];
		const expected = leaves.filter(leaf => !damaged.includes(leaf)).flatMap(leaf => leaf.ids);
		const boundedPath = dir.join("bounded.db");
		fs.copyFileSync(dbPath, boundedPath);
		blankPages(
			boundedPath,
			damaged.map(leaf => leaf.page),
			pageSize,
		);
		// Grow the store past the image cap with pages the drop leaves on the freelist, so the entries pages keep
		// their numbers while imaging the store would copy the whole file.
		const grow = new Database(dbPath);
		const chunk = Buffer.alloc(1024 * 1024, 0x61);
		grow.run("CREATE TABLE junk (payload BLOB)");
		const insertJunk = grow.prepare("INSERT INTO junk (payload) VALUES (?)");
		grow.transaction(() => {
			for (let index = 0; index < SALVAGE_MAX_IMAGE_BYTES / (1024 * 1024) + 2; index++) insertJunk.run(chunk);
		})();
		insertJunk.finalize();
		grow.run("DROP TABLE junk");
		grow.close();
		blankPages(
			dbPath,
			damaged.map(leaf => leaf.page),
			pageSize,
		);

		expect(salvagedIds(boundedPath)).toEqual(expected);
		const ids = salvagedIds(dbPath);
		expect(ids.length).toBeGreaterThan(0);
		for (const id of ids) expect(expected).toContain(id);
		// Without the interior bounds the readable island between the damaged regions is lost again, which is
		// exactly what firing the guard produces.
		expect(ids).not.toEqual(expected);
	});

	// Only the oversized row is undecodable; every other row, before and after it, survives although it shares leaf
	// pages with the damage. Selecting the payload column makes reading that row follow the broken overflow chain, as
	// callers reading prompts do. A single-leaf root has no interior subtree keys and must still cost only that row.
	test.each([
		["a multi-leaf table", 40, 20],
		["a single-leaf root", 8, 3],
	])("keeps rows around one row with a broken overflow chain in %s", async (_label, count, broken) => {
		await using dir = await TempDir.create("omp-sqlite-salvage-overflow-");
		const dbPath = dir.join("store.db");
		const pageSize = seedEntries(dbPath, count, id => (id === broken ? "y".repeat(9000) : defaultValue(id)));
		// The first overflow page is the lowest page carrying a long `y` run that is not a table leaf or interior
		// page; point its next-pointer at page 0x7fffffff.
		const bytes = fs.readFileSync(dbPath);
		const needle = Buffer.from("y".repeat(256));
		let page = 1;
		while (
			page < bytes.length / pageSize &&
			(bytes[page * pageSize] === 0x0d ||
				bytes[page * pageSize] === 0x05 ||
				bytes.indexOf(needle, page * pageSize) >= (page + 1) * pageSize)
		)
			page++;
		expect(page).toBeLessThan(bytes.length / pageSize);
		bytes.writeUInt32BE(0x7fffffff, page * pageSize);
		fs.writeFileSync(dbPath, bytes);

		const ids = salvagedIds(dbPath, "id, value", `SELECT id, value FROM entries WHERE id = ${broken}`);
		expect(ids).toEqual(range(1, count).filter(id => id !== broken));
	});

	test("falls back when interior separator keys are damaged", async () => {
		await using dir = await TempDir.create("omp-sqlite-salvage-interior-");
		const dbPath = dir.join("store.db");
		const pageSize = seedEntries(dbPath, 200);
		const leaves = listLeaves(dbPath, pageSize);
		expect(leaves.length).toBeGreaterThan(5);
		// Corrupt the first interior separator key so it no longer sorts below the second: the page's boundaries are
		// damaged data and must not be used as skip points. The key stays a small single-byte varint, so only seeks up
		// to it are mis-routed into the damaged first leaf.
		const bytes = fs.readFileSync(dbPath);
		const rootPage = bytes.findIndex(
			(byte, offset) => byte === 0x05 && offset % pageSize === (Math.floor(offset / pageSize) === 0 ? 100 : 0),
		);
		expect(rootPage).toBeGreaterThan(0);
		const page = Math.floor(rootPage / pageSize);
		const firstCell = page * pageSize + bytes.readUInt16BE(rootPage + 12);
		const secondKey = bytes[page * pageSize + bytes.readUInt16BE(rootPage + 14) + 4]!;
		expect(secondKey).toBeLessThan(100);
		bytes[firstCell + 4] = secondKey + 10;
		// Damage the first leaf, which the corrupted separator now also routes the following rowids into.
		bytes.fill(0xff, leaves[0]!.page * pageSize, (leaves[0]!.page + 1) * pageSize);
		fs.writeFileSync(dbPath, bytes);

		const ids = salvagedIds(dbPath);
		// SQLite's own seek routing inside the first two subtrees is unreliable, so assert only what must hold: every
		// leaf past the corrupted key's subtree is recovered, and no row of the damaged leaf is fabricated.
		expect(ids).toEqual(expect.arrayContaining(leaves.slice(3).flatMap(leaf => leaf.ids)));
		expect(ids.filter(id => leaves[0]!.ids.includes(id))).toEqual([]);
		expect(new Set(ids).size).toBe(ids.length);
	});

	// Repointing the `<= 8` child either at the `21-24` leaf (reachable twice) or at another table's leaf whose rowids
	// mirror it (in range and unvisited, so only its keys betray it) voids every separator bound: the readable `17-24`
	// rows survive via unbounded recovery instead of the scan resuming at `21` and dropping `17-20`.
	test.each([
		["duplicated", false],
		["redirected to a foreign leaf", true],
	])("falls back when an interior child link is %s", async (_label, foreign) => {
		await using dir = await TempDir.create("omp-sqlite-salvage-cross-link-");
		const dbPath = dir.join("store.db");
		const pageSize = seedEntries(
			dbPath,
			24,
			id => `row-${String(id).padStart(2, "0")}-${"x".repeat(90)}`,
			db => db.run("PRAGMA page_size = 512"),
		);
		const rootPageOf = (db: Database, name: string) =>
			db.query<{ rootpage: number }, [string]>("SELECT rootpage FROM sqlite_schema WHERE name = ?").get(name)!
				.rootpage;
		let rootPage: number;
		let foreignPage = 0;
		{
			using db = new Database(dbPath);
			rootPage = rootPageOf(db, "entries");
			if (foreign) {
				db.run("CREATE TABLE other (id INTEGER PRIMARY KEY, value TEXT NOT NULL)");
				for (let id = 21; id <= 24; id++)
					db.run("INSERT INTO other VALUES (?, ?)", [id, `other-${id}-${"x".repeat(90)}`]);
				foreignPage = rootPageOf(db, "other");
			}
		}
		const leaves = listLeaves(dbPath, pageSize).filter(leaf => leaf.page + 1 !== foreignPage);
		const leafOf = (id: number) => leaves.find(leaf => leaf.ids.includes(id))!;
		const bytes = Buffer.from(fs.readFileSync(dbPath));
		const header = (rootPage - 1) * pageSize + (rootPage === 1 ? 100 : 0);
		let repointed = false;
		for (let index = 0; index < bytes.readUInt16BE(header + 3); index++) {
			const cell = (rootPage - 1) * pageSize + bytes.readUInt16BE(header + 12 + index * 2);
			if (bytes[cell + 4] !== 8) continue;
			bytes.writeUInt32BE(foreign ? foreignPage : leafOf(24).page + 1, cell);
			repointed = true;
		}
		expect(repointed).toBe(true);
		// Damage the `1-4` and `13-16` leaves the scan must not fabricate rows from.
		for (const id of [1, 13]) bytes.fill(0xff, leafOf(id).page * pageSize, (leafOf(id).page + 1) * pageSize);
		fs.writeFileSync(dbPath, bytes);

		using reopened = new Database(dbPath, { readonly: true });
		const ids = readSalvageableRows<{ id: number }>(reopened, "entries", "id").map(row => row.id);
		expect(ids).toEqual(expect.arrayContaining(range(17, 24)));
		expect(ids.filter(id => id <= 4 || (id >= 13 && id <= 16))).toEqual([]);
		expect(new Set(ids).size).toBe(ids.length);
	});
});

/** Seeds a WAL database whose second row lives only in the WAL; returns the standalone db+wal bytes (no `-shm`). */
function standaloneWalSnapshot(dbPath: string): { base: Buffer<ArrayBuffer>; wal: Buffer<ArrayBuffer> } {
	using db = new Database(dbPath);
	db.run("PRAGMA journal_mode=WAL");
	db.run("CREATE TABLE t (x INTEGER)");
	db.run("INSERT INTO t VALUES (1)");
	db.run("PRAGMA wal_checkpoint(TRUNCATE)");
	db.run("INSERT INTO t VALUES (2)");
	return { base: fs.readFileSync(dbPath), wal: fs.readFileSync(`${dbPath}-wal`) };
}

describe("openSqliteReader preserveSidecars", () => {
	test("valid WAL without -shm stays byte-identical and both rows are visible", async () => {
		await using dir = await TempDir.create("omp-sqlite-preserve-wal-");
		const { base, wal } = standaloneWalSnapshot(dir.join("seed.db"));
		const dbPath = dir.join("snap.db");
		await fs.promises.writeFile(dbPath, base);
		await fs.promises.writeFile(`${dbPath}-wal`, wal);
		const before = fs.readdirSync(os.tmpdir()).filter(name => name.startsWith("omp-sqlite-preserved-"));
		const db = openSqliteReader(dbPath, { preserveSidecars: true });
		try {
			expect(db.query<{ x: number }, []>("SELECT x FROM t ORDER BY x").all()).toEqual([{ x: 1 }, { x: 2 }]);
		} finally {
			db.close();
		}
		db.close();
		expect(await fs.promises.readFile(dbPath)).toEqual(base);
		expect(await fs.promises.readFile(`${dbPath}-wal`)).toEqual(wal);
		expect(fs.existsSync(`${dbPath}-shm`)).toBe(false);
		expect(fs.readdirSync(os.tmpdir()).filter(name => name.startsWith("omp-sqlite-preserved-"))).toEqual(before);
	});

	test("corrupted WAL errors and leaves both files byte-identical", async () => {
		await using dir = await TempDir.create("omp-sqlite-preserve-corrupt-");
		const { base, wal } = standaloneWalSnapshot(dir.join("seed.db"));
		const altered = Buffer.from(wal.map(byte => byte ^ 0x55));
		const dbPath = dir.join("snap.db");
		await fs.promises.writeFile(dbPath, base);
		await fs.promises.writeFile(`${dbPath}-wal`, altered);
		expect(() => openSqliteReader(dbPath, { preserveSidecars: true })).toThrow(/WAL/);
		expect(await fs.promises.readFile(dbPath)).toEqual(base);
		expect(await fs.promises.readFile(`${dbPath}-wal`)).toEqual(altered);
		expect(fs.existsSync(`${dbPath}-shm`)).toBe(false);
	});

	test("WAL with -shm opens read-only in place without copying", async () => {
		await using dir = await TempDir.create("omp-sqlite-preserve-live-");
		const dbPath = dir.join("live.db");
		using writer = new Database(dbPath);
		writer.run("PRAGMA journal_mode=WAL");
		writer.run("CREATE TABLE t (x INTEGER)");
		writer.run("INSERT INTO t VALUES (1)");
		writer.run("INSERT INTO t VALUES (2)");
		expect(fs.existsSync(`${dbPath}-wal`)).toBe(true);
		expect(fs.existsSync(`${dbPath}-shm`)).toBe(true);
		const base = fs.readFileSync(dbPath);
		const wal = fs.readFileSync(`${dbPath}-wal`);

		const before = fs.readdirSync(os.tmpdir()).filter(name => name.startsWith("omp-sqlite-preserved-"));
		const db = openSqliteReader(dbPath, { preserveSidecars: true });
		try {
			expect(fs.readdirSync(os.tmpdir()).filter(name => name.startsWith("omp-sqlite-preserved-"))).toEqual(before);
			expect(db.query<{ x: number }, []>("SELECT x FROM t ORDER BY x").all()).toEqual([{ x: 1 }, { x: 2 }]);
		} finally {
			db.close();
		}
		expect(fs.readFileSync(dbPath)).toEqual(base);
		expect(fs.readFileSync(`${dbPath}-wal`)).toEqual(wal);
		// -shm is volatile WAL index state and changes on any open; db and -wal must not.
	});

	test("default without preserveSidecars still opens a standalone WAL snapshot via the sidecar fallback", async () => {
		await using dir = await TempDir.create("omp-sqlite-default-wal-");
		const { base, wal } = standaloneWalSnapshot(dir.join("seed.db"));
		const dbPath = dir.join("snap.db");
		await fs.promises.writeFile(dbPath, base);
		await fs.promises.writeFile(`${dbPath}-wal`, wal);
		const db = openSqliteReader(dbPath);
		try {
			expect(db.query<{ x: number }, []>("SELECT x FROM t ORDER BY x").all()).toEqual([{ x: 1 }, { x: 2 }]);
		} finally {
			db.close();
		}
	});
});
