import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import { isSqliteCorruptionError, TempDir } from "@oh-my-pi/pi-utils";
import { readTableSql } from "./helpers/sqlite-inspect";

const LEGACY_TIMESTAMP = 1_700_000_000;

let tempDir: TempDir | null = null;

beforeEach(() => {
	HistoryStorage.close();
});

afterEach(async () => {
	HistoryStorage.close();
	if (tempDir) {
		await Bun.sleep(0);
		await tempDir.remove().catch(() => {});
		tempDir = null;
	}
});

it("migrates legacy history schema away from unixepoch defaults", async () => {
	tempDir = TempDir.createSync("omp-history-storage-legacy-");
	const dbPath = tempDir.join("history.db");
	const legacyDb = new Database(dbPath);
	legacyDb.exec(`
		CREATE TABLE history (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			prompt TEXT NOT NULL,
			created_at INTEGER NOT NULL DEFAULT (unixepoch()),
			cwd TEXT
		);
	`);
	legacyDb
		.prepare("INSERT INTO history (prompt, created_at, cwd) VALUES (?, ?, ?)")
		.run("legacy prompt", LEGACY_TIMESTAMP, "/tmp/legacy");
	legacyDb.close();

	const storage = HistoryStorage.open(dbPath);
	await storage.add("new prompt", "/tmp/new");

	const db = new Database(dbPath, { readonly: true });
	try {
		const prompts = db.prepare("SELECT prompt FROM history ORDER BY id ASC").all() as Array<{ prompt: string }>;
		expect(prompts).toEqual([{ prompt: "legacy prompt" }, { prompt: "new prompt" }]);
		expect(readTableSql(dbPath, "history")).not.toContain("unixepoch(");
		expect(readTableSql(dbPath, "history")).toContain("strftime('%s','now')");
		const indexRow = db
			.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'index' AND name = 'idx_history_created_at'")
			.get() as { present?: number } | undefined;
		expect(indexRow?.present).toBe(1);
		const ftsRow = db
			.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'history_fts'")
			.get() as { present?: number } | undefined;
		expect(ftsRow?.present).toBe(1);
	} finally {
		db.close();
	}
});
it("collapses duplicate prompts and keeps the latest project metadata", async () => {
	tempDir = TempDir.createSync("omp-history-storage-deduplicate-");
	const dbPath = tempDir.join("history.db");
	const legacyDb = new Database(dbPath);
	legacyDb.exec(`
		CREATE TABLE history (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			prompt TEXT NOT NULL,
			created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
			cwd TEXT,
			session_id TEXT
		);
	`);
	const insert = legacyDb.prepare("INSERT INTO history (prompt, created_at, cwd, session_id) VALUES (?, ?, ?, ?)");
	insert.run("shared prompt", 1, "/projects/first", "first-session");
	insert.run("shared prompt", 2, "/projects/second", "second-session");
	legacyDb.close();

	const storage = HistoryStorage.open(dbPath);
	expect(storage.getRecent(10)).toEqual([
		{
			id: 2,
			prompt: "shared prompt",
			created_at: 2,
			cwd: "/projects/second",
			sessionId: "second-session",
			useCount: 2,
		},
	]);

	await storage.add("shared prompt", "/projects/latest", "latest-session");

	const [latest] = storage.getRecent(10);
	expect(storage.getRecent(10)).toHaveLength(1);
	expect(latest?.cwd).toBe("/projects/latest");
	expect(latest?.sessionId).toBe("latest-session");
	expect(latest?.created_at).toBeGreaterThan(2);
	expect(latest?.useCount).toBe(3);
	expect(storage.search("shared", 10).map(entry => entry.sessionId)).toEqual(["latest-session"]);

	const verify = new Database(dbPath);
	try {
		expect(() => verify.prepare("INSERT INTO history (prompt) VALUES (?)").run("shared prompt")).toThrow();
	} finally {
		verify.close();
	}
});
it("adds use_count to a rebuilt store in place, without another rebuild", async () => {
	tempDir = TempDir.createSync("omp-history-storage-use-count-");
	const dbPath = tempDir.join("history.db");
	const v1Db = new Database(dbPath);
	v1Db.exec(`
		CREATE TABLE history (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			prompt TEXT NOT NULL UNIQUE,
			created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
			cwd TEXT,
			session_id TEXT
		);
		PRAGMA user_version = 1;
	`);
	v1Db
		.prepare("INSERT INTO history (id, prompt, created_at, cwd, session_id) VALUES (?, ?, ?, ?, ?)")
		.run(7, "counted prompt", LEGACY_TIMESTAMP, "/tmp/v1", "v1-session");
	v1Db.close();

	const storage = HistoryStorage.open(dbPath);
	expect(storage.getRecent(10)).toEqual([
		{
			id: 7,
			prompt: "counted prompt",
			created_at: LEGACY_TIMESTAMP,
			cwd: "/tmp/v1",
			sessionId: "v1-session",
			useCount: 1,
		},
	]);
	await storage.add("counted prompt", "/tmp/again", "again-session");
	expect(storage.getRecent(10).map(entry => [entry.id, entry.useCount])).toEqual([[7, 2]]);
	HistoryStorage.close();

	const verify = new Database(dbPath);
	try {
		expect(verify.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version).toBe(1);
	} finally {
		verify.close();
	}
});

it("normalizes per-line trailing whitespace so padded resubmissions upsert instead of duplicating", async () => {
	tempDir = TempDir.createSync("omp-history-storage-normalize-");
	const storage = HistoryStorage.open(tempDir.join("history.db"));

	await storage.add("line one   \t\r\nline two  ", "/projects/first", "first-session");
	await storage.add("line one\nline two", "/projects/second", "second-session");

	const entries = storage.getRecent(10);
	expect(entries).toHaveLength(1);
	expect(entries[0]?.prompt).toBe("line one\nline two");
	expect(entries[0]?.sessionId).toBe("second-session");
});

it("collapses preexisting whitespace-padded duplicates on open, keeping the latest provenance", async () => {
	tempDir = TempDir.createSync("omp-history-storage-padded-");
	const dbPath = tempDir.join("history.db");
	HistoryStorage.open(dbPath);
	HistoryStorage.close();

	const raw = new Database(dbPath);
	const insert = raw.prepare(
		"INSERT INTO history (prompt, created_at, cwd, session_id, use_count) VALUES (?, ?, ?, ?, ?)",
	);
	insert.run("keep me tidy\nplease", 1, "/projects/old", "old-session", 4);
	insert.run("keep me tidy   \nplease", 2, "/projects/new", "new-session", 1);
	raw.run("PRAGMA user_version = 0");
	raw.close();

	const storage = HistoryStorage.open(dbPath);
	const entries = storage.getRecent(10);
	expect(entries).toHaveLength(1);
	expect(entries[0]).toMatchObject({
		prompt: "keep me tidy\nplease",
		created_at: 2,
		cwd: "/projects/new",
		sessionId: "new-session",
		useCount: 5,
	});
	// FTS was rebuilt after the delete+update, so no stale index rows remain.
	expect(storage.search("tidy", 10).map(entry => entry.sessionId)).toEqual(["new-session"]);
});

// #13926: report failed persistence once per outage without changing the log-only promise contract.
it("reports failed writes once per outage and permits persistence after recovery", async () => {
	tempDir = TempDir.createSync("omp-history-storage-write-failure-");
	const dbPath = tempDir.join("history.db");
	const storage = HistoryStorage.open(dbPath);
	const peer = new Database(dbPath);
	const reportFailure = vi.fn();
	const reportSuccess = vi.fn();
	storage.setErrorListener(reportFailure);
	storage.setAddListener(reportSuccess);
	try {
		peer.run(
			"CREATE TRIGGER reject_prompt BEFORE INSERT ON history BEGIN SELECT RAISE(ABORT, 'write rejected'); END",
		);
		await storage.add("lost while locked", "/project", "session");
		await storage.add("lost again while locked", "/project", "session");
		expect(reportFailure).toHaveBeenCalledTimes(1);
		expect(reportFailure).toHaveBeenCalledWith(expect.any(Error));
		expect(reportSuccess).not.toHaveBeenCalled();
		peer.run("DROP TRIGGER reject_prompt");
		expect(storage.getRecent(10)).toEqual([]);

		await storage.add("lost while locked", "/project", "session");
		expect(reportSuccess).toHaveBeenCalledTimes(1);
		peer.run("CREATE TRIGGER reject_again BEFORE INSERT ON history BEGIN SELECT RAISE(ABORT, 'write rejected'); END");
		await storage.add("lost after recovery", "/project", "session");
		expect(reportFailure).toHaveBeenCalledTimes(2);
		expect(reportSuccess).toHaveBeenCalledTimes(1);
		peer.run("DROP TRIGGER reject_again");
		HistoryStorage.close();
		const reopened = HistoryStorage.open(dbPath);
		expect(reopened.search("locked", 10)).toMatchObject([
			{ prompt: "lost while locked", cwd: "/project", sessionId: "session", useCount: 1 },
		]);
	} finally {
		if (peer.inTransaction) peer.run("ROLLBACK");
		peer.close();
	}
});

// A damaged page cross-linked into `history` decoded BLOBs as prompts, and the
// first Up arrow crashed the editor with `text.replace is not a function`.
it("recalls and searches only text prompts when a row decodes as a BLOB", async () => {
	tempDir = TempDir.createSync("omp-history-storage-blob-");
	const dbPath = tempDir.join("history.db");
	await HistoryStorage.open(dbPath).add("readable prompt", "/project", "session");
	HistoryStorage.close();
	const raw = new Database(dbPath);
	raw.run("INSERT INTO history (prompt, created_at, session_id) VALUES (x'72656164', 4102444800, 'bad-prompt')");
	raw.run(
		"INSERT INTO history (prompt, created_at, use_count, session_id) VALUES ('readable counter', 4102444800, x'01', 'bad-count')",
	);
	raw.close();

	const storage = HistoryStorage.open(dbPath);
	expect(storage.getRecent(10).map(entry => entry.prompt)).toEqual(["readable prompt"]);
	expect(storage.search("read", 10).map(entry => entry.prompt)).toEqual(["readable prompt"]);
	expect([...storage.matchingSessionExcerpts("read")]).toEqual([["session", "readable prompt"]]);
	// An intact store with odd values is filtered, not quarantined.
	expect(fs.readdirSync(tempDir.path()).filter(name => name.includes(".corrupt-"))).toEqual([]);
});

it("quarantines a store whose newest rows are unreadable and preserves readable history and acceptance links", async () => {
	tempDir = TempDir.createSync("omp-history-storage-salvage-");
	const dbPath = tempDir.join("history.db");
	HistoryStorage.open(dbPath);
	HistoryStorage.close();
	const prompt = (id: number) => `prompt-${String(id).padStart(4, "0")}-${"x".repeat(180)}`;
	const seed = new Database(dbPath);
	// Zero freed space so each prompt's marker appears only on the leaf that holds it.
	seed.run("PRAGMA secure_delete = ON");
	seed.run(`
CREATE TABLE session_titles (session_id TEXT PRIMARY KEY, title TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE session_recaps (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, cwd TEXT NOT NULL, recap TEXT NOT NULL, created_at INTEGER NOT NULL);
INSERT INTO session_titles VALUES ('session-a', 'Title A', 1700000000);
INSERT INTO session_recaps (session_id, cwd, recap, created_at) VALUES ('session-a', '/project', 'Recap A', 1700000000);
CREATE TABLE composer_prediction_offers (
	id INTEGER PRIMARY KEY, session_path TEXT NOT NULL, session_id TEXT NOT NULL, turn_id TEXT NOT NULL, text TEXT NOT NULL
);
CREATE TABLE composer_prediction_accepts (offer_id INTEGER PRIMARY KEY);
INSERT INTO composer_prediction_offers VALUES
	(47, '/project/session.jsonl', 'session-a', 'turn-a', 'run the tests'),
	(48, '/project/session.jsonl', 'session-a', 'turn-a', 'show the diff');
INSERT INTO composer_prediction_accepts VALUES (48);
	`);
	const insert = seed.prepare("INSERT INTO history (id, prompt, created_at, cwd, session_id) VALUES (?, ?, ?, ?, ?)");
	seed.transaction(() => {
		for (let id = 1; id <= 200; id++) insert.run(id, prompt(id), 1_700_000_000 + id, "/project", "session-a");
	})();
	insert.finalize();
	seed.run("PRAGMA wal_checkpoint(TRUNCATE)");
	const pageSize = seed.query<{ page_size: number }, []>("PRAGMA page_size").get()!.page_size;
	seed.close();

	// Destroy the table leaf holding the newest prompts, which recall reads first.
	// The UNIQUE index stores prompts too; table leaves carry b-tree page type 0x0d.
	const bytes = fs.readFileSync(dbPath);
	const pageOf = (id: number) => {
		for (
			let at = bytes.indexOf(prompt(id).slice(0, 12));
			at !== -1;
			at = bytes.indexOf(prompt(id).slice(0, 12), at + 1)
		) {
			const page = Math.floor(at / pageSize);
			if (bytes[page * pageSize] === 0x0d) return page;
		}
		throw new Error(`no table leaf holds prompt ${id}`);
	};
	const damagedPage = pageOf(200);
	const lost = new Set(Array.from({ length: 200 }, (_, index) => index + 1).filter(id => pageOf(id) === damagedPage));
	expect(lost.size).toBeLessThan(50);
	const fd = fs.openSync(dbPath, "r+");
	fs.writeSync(fd, Buffer.alloc(pageSize, 0xff), 0, pageSize, damagedPage * pageSize);
	fs.closeSync(fd);

	const storage = HistoryStorage.open(dbPath);
	const expected = Array.from({ length: 200 }, (_, index) => 200 - index)
		.filter(id => !lost.has(id))
		.map(prompt);
	expect(storage.getRecent(1000).map(entry => entry.prompt)).toEqual(expected);
	expect(storage.search("prompt 0001", 10).map(entry => entry.prompt)).toEqual([prompt(1)]);
	await storage.add("after recovery", "/project", "session-b");
	expect(storage.getRecent(1)[0]).toMatchObject({ prompt: "after recovery", id: 201 });
	HistoryStorage.close();

	expect(fs.readdirSync(tempDir.path()).some(name => /^history\.db\.corrupt-[^.]+$/.test(name))).toBe(true);
	const db = new Database(dbPath, { readonly: true });
	try {
		expect(db.query("SELECT session_id, title FROM session_titles").all()).toEqual([
			{ session_id: "session-a", title: "Title A" },
		]);
		expect(db.query("SELECT session_id, cwd, recap FROM session_recaps").all()).toEqual([
			{ session_id: "session-a", cwd: "/project", recap: "Recap A" },
		]);
		expect(
			db
				.query(`
			SELECT id, text, offer_id
			FROM composer_prediction_offers LEFT JOIN composer_prediction_accepts ON offer_id = id
			ORDER BY id
		`)
				.all(),
		).toEqual([
			{ id: 47, text: "run the tests", offer_id: null },
			{ id: 48, text: "show the diff", offer_id: 48 },
		]);
		expect(db.query<{ quick_check: string }, []>("PRAGMA quick_check").get()?.quick_check).toBe("ok");
	} finally {
		db.close();
	}
});

/**
 * Zeroes the root page of the FTS index of the store at `dbPath`; opening the store reads none of it.
 * The TRUNCATE checkpoint from this second connection resets the WAL, so a store already open on
 * `dbPath` drops its cached pages at its next read transaction and reads the damaged page from disk.
 */
function zeroFtsRootPage(dbPath: string): void {
	const db = new Database(dbPath);
	const { rootpage } = db
		.query<{ rootpage: number }, []>("SELECT rootpage FROM sqlite_master WHERE name = 'history_fts_data'")
		.get()!;
	const { page_size } = db.query<{ page_size: number }, []>("PRAGMA page_size").get()!;
	db.run("PRAGMA wal_checkpoint(TRUNCATE)");
	db.close();
	const bytes = fs.readFileSync(dbPath);
	bytes.fill(0, (rootpage - 1) * page_size, rootpage * page_size);
	fs.writeFileSync(dbPath, bytes);
}

/**
 * Loses the FTS5 averages record (`<index>_data` rowid 1) of the full-text `index` of the store at `dbPath` by
 * renumbering its cell to rowid 0, which keeps the leaf page ordered: `quick_check` still passes while every insert
 * fails with SQLITE_CORRUPT_VTAB. SQLite's defensive mode refuses to edit the shadow table through SQL.
 */
function hideFtsAveragesRecord(dbPath: string, index = "history_fts"): void {
	const db = new Database(dbPath);
	const { rootpage } = db
		.query<{ rootpage: number }, [string]>("SELECT rootpage FROM sqlite_master WHERE name = ?")
		.get(`${index}_data`)!;
	const { page_size } = db.query<{ page_size: number }, []>("PRAGMA page_size").get()!;
	db.run("PRAGMA wal_checkpoint(TRUNCATE)");
	db.close();
	const bytes = fs.readFileSync(dbPath);
	const page = (rootpage - 1) * page_size;
	// A small index fits one table-leaf page (type 13): cell count at +3, cell pointers from +8.
	expect(bytes[page]).toBe(13);
	for (let cell = 0; cell < bytes.readUInt16BE(page + 3); cell++) {
		let at = page + bytes.readUInt16BE(page + 8 + 2 * cell);
		while (bytes[at]! & 0x80) at++; // payload length varint
		at++;
		if (bytes[at] === 1) bytes[at] = 0; // one-byte rowid varint
	}
	fs.writeFileSync(dbPath, bytes);
}

/** Rewrites one key of `history`'s unique prompt index in place; `to` must sort where `from` did. */
function retargetUniqueIndexKey(dbPath: string, from: string, to: string): void {
	const db = new Database(dbPath);
	const { rootpage } = db
		.query<{ rootpage: number }, []>(
			"SELECT rootpage FROM sqlite_master WHERE type = 'index' AND tbl_name = 'history' AND name LIKE 'sqlite_autoindex_%'",
		)
		.get()!;
	const { page_size } = db.query<{ page_size: number }, []>("PRAGMA page_size").get()!;
	db.run("PRAGMA wal_checkpoint(TRUNCATE)");
	db.close();
	const bytes = fs.readFileSync(dbPath);
	const page = bytes.subarray((rootpage - 1) * page_size, rootpage * page_size);
	// A small index fits one index-leaf page (type 10).
	expect(page[0]).toBe(10);
	const at = page.indexOf(from);
	expect(at).toBeGreaterThan(0);
	expect(page.indexOf(from, at + 1)).toBe(-1);
	page.write(to, at);
	fs.writeFileSync(dbPath, bytes);
}

/** A quarantined store, counted once: its `-wal`/`-shm` copies exist only where SQLite left those files. */
function isQuarantinedStore(name: string): boolean {
	return name.startsWith("history.db.corrupt-") && !name.endsWith("-wal") && !name.endsWith("-shm");
}

it("repairs a full-text index damaged under an open store on the next write, keeping every prompt", async () => {
	tempDir = TempDir.createSync("omp-history-fts-damage-");
	const dbPath = tempDir.join("history.db");
	const storage = HistoryStorage.open(dbPath);
	for (let i = 0; i < 30; i++) await storage.add(`alpha prompt ${i}`, "/project", "session-a");

	zeroFtsRootPage(dbPath);

	const failures: unknown[] = [];
	storage.setErrorListener(error => failures.push(error));
	await storage.add("beta prompt after damage", "/project", "session-b");

	expect(failures).toEqual([]);
	expect(storage.search("alpha", 100)).toHaveLength(30);
	expect(storage.search("beta", 10)).toMatchObject([
		{ prompt: "beta prompt after damage", cwd: "/project", sessionId: "session-b" },
	]);
	const backups = fs.readdirSync(tempDir.path()).filter(isQuarantinedStore);
	expect(backups).toHaveLength(1);
});

it("repairs a stale chronological index on resubmission without replacing the history store", async () => {
	tempDir = TempDir.createSync("omp-history-index-");
	const dbPath = tempDir.join("history.db");
	const storage = HistoryStorage.open(dbPath);
	await storage.add("original prompt", "/project", "session-a");
	const db = new Database(dbPath);
	const { rootpage } = db
		.query<{ rootpage: number }, []>("SELECT rootpage FROM sqlite_master WHERE name = 'idx_history_created_at'")
		.get()!;
	const { page_size } = db.query<{ page_size: number }, []>("PRAGMA page_size").get()!;
	db.run("PRAGMA wal_checkpoint(TRUNCATE)");
	db.close();
	const bytes = await Bun.file(dbPath).bytes();
	const lastTimestampByte = rootpage * page_size - 1;
	bytes[lastTimestampByte] = bytes[lastTimestampByte]! ^ 1;
	await Bun.write(dbPath, bytes);
	const damaged = new Database(dbPath, { readonly: true });
	try {
		expect(damaged.query("PRAGMA quick_check").get()).toEqual({ quick_check: "ok" });
		expect(damaged.query("PRAGMA integrity_check(history)").get()).toEqual({
			integrity_check: expect.stringContaining("idx_history_created_at"),
		});
	} finally {
		damaged.close();
	}
	await storage.add("original prompt", "/other", "session-b");
	await storage.add("another prompt", "/project", "session-c");
	expect(storage.search("original", 10)).toMatchObject([{ sessionId: "session-b", cwd: "/other", useCount: 2 }]);
	expect(storage.getRecent(10)).toHaveLength(2);
	expect(fs.readdirSync(tempDir.path()).filter(isQuarantinedStore)).toEqual([]);
	const repaired = new Database(dbPath, { readonly: true });
	try {
		expect(repaired.query("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
	} finally {
		repaired.close();
	}
});

it("salvages a store whose stale unique index let a prompt in twice, merging the copies", async () => {
	tempDir = TempDir.createSync("omp-history-unique-index-");
	const dbPath = tempDir.join("history.db");
	const storage = HistoryStorage.open(dbPath);
	for (let i = 0; i < 30; i++) await storage.add(`alpha prompt ${i}`, "/project", "session-a");
	retargetUniqueIndexKey(dbPath, "alpha prompt 7", "alpha prompt 6");
	const db = new Database(dbPath);
	try {
		db.run("INSERT INTO history (prompt, created_at, cwd, session_id) VALUES ('alpha prompt 7', 1, '/other', 'x')");
		expect(db.query("SELECT count(*) AS n FROM history NOT INDEXED WHERE prompt = 'alpha prompt 7'").get()).toEqual({
			n: 2,
		});
	} finally {
		db.close();
	}
	hideFtsAveragesRecord(dbPath);

	const failures: unknown[] = [];
	storage.setErrorListener(error => failures.push(error));
	await storage.add("beta prompt after damage", "/project", "session-b");

	expect(failures).toEqual([]);
	expect(storage.search("beta", 10)).toMatchObject([{ prompt: "beta prompt after damage" }]);
	const recent = storage.getRecent(100);
	expect(recent).toHaveLength(31);
	expect(recent.filter(entry => entry.prompt === "alpha prompt 7")).toMatchObject([
		{ cwd: "/project", sessionId: "session-a", useCount: 2 },
	]);
	expect(fs.readdirSync(tempDir.path()).filter(isQuarantinedStore)).toHaveLength(1);
});

it("rebuilds a full-text index whose damage passes quick_check, so writes resume", async () => {
	tempDir = TempDir.createSync("omp-history-fts-averages-");
	const dbPath = tempDir.join("history.db");
	const storage = HistoryStorage.open(dbPath);
	for (let i = 0; i < 30; i++) await storage.add(`alpha prompt ${i}`, "/project", "session-a");
	hideFtsAveragesRecord(dbPath);

	const failures: unknown[] = [];
	storage.setErrorListener(error => failures.push(error));
	await storage.add("beta prompt after damage", "/project", "session-b");

	expect(failures).toEqual([]);
	expect(storage.search("alpha", 100)).toHaveLength(30);
	expect(storage.search("beta", 10)).toMatchObject([{ prompt: "beta prompt after damage" }]);
});

// Windows cannot move a store aside while a handle holds it, so no handle outlives its file there.
it.skipIf(process.platform === "win32")(
	"writes to the store at its path after another process replaced the file",
	async () => {
		tempDir = TempDir.createSync("omp-history-replaced-");
		const dbPath = tempDir.join("history.db");
		const storage = HistoryStorage.open(dbPath);
		await storage.add("before the move", "/project", "session-a");
		for (const suffix of ["", "-wal", "-shm"]) {
			if (fs.existsSync(dbPath + suffix)) fs.renameSync(dbPath + suffix, `${dbPath}.moved${suffix}`);
		}

		await storage.add("after the move", "/project", "session-a");

		const db = new Database(dbPath, { readonly: true });
		try {
			expect(db.query("SELECT prompt FROM history").all()).toEqual([{ prompt: "after the move" }]);
		} finally {
			db.close();
		}
	},
);

it("keeps recall working when a damaged store cannot be moved aside, and repairs it on a later write", async () => {
	tempDir = TempDir.createSync("omp-history-fts-damage-held-");
	const dbPath = tempDir.join("history.db");
	const storage = HistoryStorage.open(dbPath);
	for (let i = 0; i < 30; i++) await storage.add(`alpha prompt ${i}`, "/project", "session-a");

	zeroFtsRootPage(dbPath);

	holdStoreFiles(dbPath);
	const failures: unknown[] = [];
	storage.setErrorListener(error => failures.push(error));
	const dir = tempDir.path();
	const backups = () => fs.readdirSync(dir).filter(isQuarantinedStore);
	try {
		// Each held write retries the repair; a failed attempt keeps no copy of the store.
		for (const prompt of ["beta one while held", "beta two while held", "beta three while held"]) {
			await storage.add(prompt, "/project", "session-b");
		}
	} finally {
		vi.restoreAllMocks();
	}

	// The outage is reported once, and recall keeps working on the store left in place.
	expect(failures).toHaveLength(1);
	expect(backups()).toEqual([]);
	expect(storage.getRecent(100)).toHaveLength(30);

	await storage.add("gamma prompt after release", "/project", "session-c");
	expect(storage.search("gamma", 10)).toMatchObject([
		{ prompt: "gamma prompt after release", cwd: "/project", sessionId: "session-c" },
	]);
	expect(storage.search("alpha", 100)).toHaveLength(30);
	expect(backups()).toHaveLength(1);
});

it("skips a delete while a damaged store cannot be reopened, and repairs it on a later write", async () => {
	tempDir = TempDir.createSync("omp-history-damage-unreachable-");
	const dbPath = tempDir.join("history.db");
	const storage = HistoryStorage.open(dbPath);
	for (let i = 0; i < 30; i++) await storage.add(`alpha prompt ${i}`, "/project", "session-a");
	// An undecodable row atop the recent window makes reopening the damaged store as it is fail too.
	const peer = new Database(dbPath);
	peer.run("INSERT INTO history (prompt, created_at) VALUES ('undecodable', 'not a time')");
	peer.close();

	zeroFtsRootPage(dbPath);

	const failures: unknown[] = [];
	storage.setErrorListener(error => failures.push(error));
	holdStoreFiles(dbPath);
	try {
		// The picker lists a still-queued prompt; deleting an entry writes that prompt first, which
		// finds the damage and, unable to repair or reopen the store, leaves it closed.
		void storage.add("beta prompt while held", "/project", "session-b");
		const target = storage.getRecent(100).find(entry => entry.prompt === "alpha prompt 0")!;
		storage.delete(target.id);
	} finally {
		vi.restoreAllMocks();
	}
	expect(failures).toHaveLength(1);

	await storage.add("gamma prompt after release", "/project", "session-c");
	expect(storage.search("gamma", 10)).toMatchObject([
		{ prompt: "gamma prompt after release", cwd: "/project", sessionId: "session-c" },
	]);
	// The skipped delete left its prompt in place.
	expect(storage.search("alpha", 100)).toHaveLength(30);
});

/** Makes unlinking the store at `dbPath` fail as on Windows while another process holds its files open. */
function holdStoreFiles(dbPath: string): void {
	const held = new Set(["", "-wal", "-shm", "-journal"].map(suffix => `${dbPath}${suffix}`));
	const unlink = fs.unlinkSync.bind(fs);
	vi.spyOn(fs, "unlinkSync").mockImplementation(file => {
		if (held.has(file.toString())) {
			throw Object.assign(new Error(`EBUSY: resource busy or locked, unlink '${file}'`), { code: "EBUSY" });
		}
		return unlink(file);
	});
}

/** The query plan of each statement `act` prepares that names `history`, planned with no bound values. */
function plansPreparedBy(dbPath: string, act: () => void): string[] {
	const prepare = spyOn(Database.prototype, "prepare");
	let statements: string[];
	try {
		act();
	} finally {
		statements = prepare.mock.calls.map(call => String(call[0]));
		prepare.mockRestore();
	}
	using reader = new Database(dbPath, { readonly: true });
	return statements
		.filter(sql => /\bhistory\b/.test(sql) && !/^\s*(PRAGMA|EXPLAIN)/i.test(sql))
		.flatMap(sql => (reader.query(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map(row => row.detail));
}

// If this regresses, listing a project's or a session's prompts reads every stored prompt.
it("reads a project's and a session's prompts through their indexes", () => {
	tempDir = TempDir.createSync("@omp-history-storage-filter-index-");
	const dbPath = tempDir.join("history.db");
	HistoryStorage.open(dbPath);
	HistoryStorage.close();
	const writer = new Database(dbPath);
	const insert = writer.prepare("INSERT INTO history (prompt, created_at, cwd, session_id) VALUES (?, ?, ?, ?)");
	for (let i = 0; i < 40; i++) insert.run(`prompt ${i}`, LEGACY_TIMESTAMP + i, `/repo-${i % 4}`, `session-${i % 5}`);
	insert.finalize();
	writer.close();
	let byProject: string[] = [];
	let bySession: string[] = [];

	const plans = plansPreparedBy(dbPath, () => {
		const storage = HistoryStorage.open(dbPath);
		byProject = storage.getRecent(2, { cwd: "/repo-1" }).map(entry => entry.prompt);
		bySession = storage.getRecent(2, { sessionId: "session-2" }).map(entry => entry.prompt);
	});

	expect([byProject, bySession]).toEqual([
		["prompt 37", "prompt 33"],
		["prompt 37", "prompt 32"],
	]);
	expect(plans.some(detail => detail.includes("INDEX idx_history_cwd_created_at (cwd=?)"))).toBe(true);
	expect(plans.some(detail => detail.includes("INDEX idx_history_session_created_at (session_id=?)"))).toBe(true);
});

/**
 * A store as the release before the filter and trigram indexes wrote it, holding `prompts` (`[prompt, cwd]`) one
 * second apart.
 */
function makeStoreBeforeIndexes(dbPath: string, prompts: Array<[string, string]>): void {
	const previous = new Database(dbPath);
	previous.exec(`
		PRAGMA journal_mode = WAL;
		CREATE TABLE history (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			prompt TEXT NOT NULL UNIQUE,
			created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
			cwd TEXT,
			session_id TEXT,
			use_count INTEGER NOT NULL DEFAULT 1
		);
		CREATE INDEX idx_history_created_at ON history(created_at DESC);
		CREATE VIRTUAL TABLE history_fts USING fts5(prompt, content='history', content_rowid='id');
		CREATE TRIGGER history_ai AFTER INSERT ON history BEGIN
			INSERT INTO history_fts(rowid, prompt) VALUES (new.id, new.prompt);
		END;
		CREATE TRIGGER history_ad AFTER DELETE ON history BEGIN
			INSERT INTO history_fts(history_fts, rowid, prompt) VALUES ('delete', old.id, old.prompt);
		END;
		PRAGMA user_version = 1;
	`);
	const insert = previous.prepare("INSERT INTO history (prompt, created_at, cwd) VALUES (?, ?, ?)");
	for (const [index, [prompt, cwd]] of prompts.entries()) insert.run(prompt, LEGACY_TIMESTAMP + index, cwd);
	insert.finalize();
	previous.close();
}

// If this regresses, a search limited to one project reads every stored prompt of every project, also in a store
// made before the project index.
it("searches a project's prompts of a store made before its index through that index", () => {
	tempDir = TempDir.createSync("@omp-history-storage-filtered-search-");
	const dbPath = tempDir.join("history.db");
	makeStoreBeforeIndexes(dbPath, [
		["run git commit later", "/repo"],
		["unrelated text", "/repo"],
		["recommit the patch", "/other"],
	]);
	const storage = HistoryStorage.open(dbPath);
	let inRepo: string[] = [];

	const plans = plansPreparedBy(dbPath, () => {
		inRepo = storage.search("mit", 10, { cwd: "/repo" }).map(entry => entry.prompt);
	});

	expect(inRepo).toEqual(["run git commit later"]);
	expect(plans.some(detail => detail.includes("INDEX idx_history_cwd_created_at (cwd=?)"))).toBe(true);
});

/** The names of the history filter indexes the store at `dbPath` holds. */
function filterIndexes(dbPath: string): string[] {
	using reader = new Database(dbPath, { readonly: true });
	return reader
		.query<{ name: string }, []>(
			"SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_history_cwd_created_at', 'idx_history_session_created_at') ORDER BY name",
		)
		.all()
		.map(row => row.name);
}

// If this regresses, opening the history waits for another process's write lock to build the filter indexes, and
// fails once that wait passes the busy timeout.
it("opens without the filter indexes while another process holds the write lock, and makes them at a later open", () => {
	tempDir = TempDir.createSync("omp-history-storage-index-lock-");
	const dbPath = tempDir.join("history.db");
	HistoryStorage.open(dbPath);
	HistoryStorage.close();
	const peer = new Database(dbPath);
	try {
		peer.run("DROP INDEX idx_history_cwd_created_at");
		peer.run("DROP INDEX idx_history_session_created_at");
		peer.run(
			"INSERT INTO history (prompt, created_at, cwd, session_id) VALUES ('scoped prompt', ?, '/repo', 'session')",
			[LEGACY_TIMESTAMP],
		);
		peer.run("BEGIN IMMEDIATE");

		const locked = HistoryStorage.open(dbPath);
		expect(locked.getRecent(10, { cwd: "/repo" }).map(entry => entry.prompt)).toEqual(["scoped prompt"]);
		expect(filterIndexes(dbPath)).toEqual([]);

		peer.run("COMMIT");
		HistoryStorage.close();
		HistoryStorage.open(dbPath);
		expect(filterIndexes(dbPath)).toEqual(["idx_history_cwd_created_at", "idx_history_session_created_at"]);
	} finally {
		if (peer.inTransaction) peer.run("ROLLBACK");
		peer.close();
	}
});

// If this regresses, a batch of prompts whose write meets another process's write lock past the busy timeout is
// lost, and prompts queued after it are written without it.
it("writes a batch again, ahead of later prompts, once another process releases the write lock", async () => {
	tempDir = TempDir.createSync("omp-history-storage-busy-write-");
	const dbPath = tempDir.join("history.db");
	const storage = HistoryStorage.open(dbPath);
	const peer = new Database(dbPath);
	try {
		peer.run("BEGIN IMMEDIATE");
		await storage.add("queued while locked", "/project", "session");
		peer.run("COMMIT");
		await storage.add("queued after the lock", "/project", "session");

		using reader = new Database(dbPath, { readonly: true });
		expect(reader.query<{ prompt: string }, []>("SELECT prompt FROM history ORDER BY id").all()).toEqual([
			{ prompt: "queued while locked" },
			{ prompt: "queued after the lock" },
		]);
	} finally {
		if (peer.inTransaction) peer.run("ROLLBACK");
		peer.close();
	}
});

/** Matches that scans through the trigram index returned to searches, counted by the wrapper {@link traceSearch} adds. */
let trigramScanMatches = 0;

/**
 * Runs `search` and returns the prompts it found, whether a statement it prepared plans a MATCH of the trigram index,
 * and how many matches scans through that index returned to it. A scan through the index that fails is followed by the
 * walk without it, which finds the same prompts, so only the count shows that the index answered. A statement is
 * prepared once per store and SQL; its wrapper stays on it and counts for later searches too.
 */
function traceSearch(
	dbPath: string,
	search: () => Array<{ prompt: string }>,
): { prompts: string[]; trigramPlanned: boolean; trigramMatches: number } {
	const prepare = Database.prototype.prepare;
	const prepared: string[] = [];
	const spy = spyOn(Database.prototype, "prepare").mockImplementation(function (
		this: Database,
		...args: Parameters<typeof prepare>
	) {
		prepared.push(args[0]);
		const statement = prepare.apply(this, args);
		if (args[0].includes("history_trigram MATCH")) {
			const iterate = statement.iterate.bind(statement);
			statement.iterate = function* (...params) {
				for (const row of iterate(...params)) {
					if (row !== null && typeof row === "object" && "hit" in row && row.hit) trigramScanMatches++;
					yield row;
				}
			};
		}
		return statement;
	} as typeof prepare);
	trigramScanMatches = 0;
	let prompts: string[];
	try {
		prompts = search().map(entry => entry.prompt);
	} finally {
		spy.mockRestore();
	}
	using reader = new Database(dbPath, { readonly: true });
	const trigramPlanned = prepared
		.filter(sql => sql.includes("history_trigram MATCH"))
		.some(sql =>
			(reader.query(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).some(row =>
				/^SCAN history_trigram VIRTUAL TABLE INDEX \d+:M/.test(row.detail),
			),
		);
	return { prompts, trigramPlanned, trigramMatches: trigramScanMatches };
}

/** How far the trigram index of the store at `dbPath` is built, as another connection sees it; undefined without one. */
function trigramIndexState(dbPath: string): { indexed: number; pending: boolean } | undefined {
	using reader = new Database(dbPath, { readonly: true });
	if (!reader.query("SELECT 1 FROM sqlite_master WHERE name = 'history_trigram'").get()) return undefined;
	const { indexed } = reader
		.query<{ indexed: number }, []>("SELECT count(*) AS indexed FROM history_trigram_docsize")
		.get()!;
	const pending = reader.query("SELECT 1 FROM sqlite_master WHERE name = 'history_trigram_build'").get() !== null;
	return { indexed, pending };
}

/** Waits on the real clock, as the build's steps run, until the trigram index of the store at `dbPath` is built. */
async function trigramBuildEnded(dbPath: string): Promise<boolean> {
	const deadline = Date.now() + 3_000;
	while (Date.now() < deadline) {
		if (trigramIndexState(dbPath)?.pending === false) return true;
		await Bun.sleep(5);
	}
	return false;
}

/** Whether the trigram index of the store at `dbPath` holds exactly its stored prompts, by FTS5's check against them. */
function trigramIndexMatches(dbPath: string): boolean {
	using checker = new Database(dbPath);
	try {
		checker.run("INSERT INTO history_trigram(history_trigram, rank) VALUES ('integrity-check', 1)");
		return true;
	} catch (error) {
		if (isSqliteCorruptionError(error)) return false;
		throw error;
	}
}

// If this regresses, a search by a word part of three or more characters runs LIKE on every stored prompt again, or
// returns other prompts than LIKE finds.
it("finds a word part of three or more characters through the trigram index, as LIKE finds it", () => {
	tempDir = TempDir.createSync("omp-history-storage-trigram-search-");
	const dbPath = tempDir.join("history.db");
	HistoryStorage.open(dbPath);
	HistoryStorage.close();
	using writer = new Database(dbPath);
	const insert = writer.prepare("INSERT INTO history (prompt, created_at, cwd) VALUES (?, ?, ?)");
	// Matches in either ASCII case, prompts that hold the word part's trigrams apart, two prompts a second, and
	// resubmissions newer than their ids.
	const kinds = ["recommit change", "COMMIT change", "omm then mmi", "unrelated change"];
	writer.transaction(() => {
		for (let i = 0; i < 1_200; i++) {
			const resubmitted = i % 7 === 3 ? 400 : 0;
			insert.run(`${kinds[i % 4]} ${i}`, LEGACY_TIMESTAMP + Math.floor(i / 2) + resubmitted, `/repo-${i % 3}`);
		}
	})();
	insert.finalize();
	const likeScan = (cwd: string | null, limit: number): string[] =>
		writer
			.query<{ prompt: string }, [string | null, number]>(
				"SELECT prompt FROM history WHERE prompt LIKE '%ommi%' AND (?1 IS NULL OR cwd = ?1) ORDER BY created_at DESC, id DESC LIMIT ?2",
			)
			.all(cwd, limit)
			.map(row => row.prompt);
	const storage = HistoryStorage.open(dbPath);

	const newest = traceSearch(dbPath, () => storage.search("OMMI", 25));
	const all = traceSearch(dbPath, () => storage.search("ommi", 1000));
	const inRepo = traceSearch(dbPath, () => storage.search("ommi", 1000, { cwd: "/repo-1" }));

	const expected = [likeScan(null, 25), likeScan(null, 1000), likeScan("/repo-1", 1000)];
	expect([newest.prompts, all.prompts, inRepo.prompts]).toEqual(expected);
	// Every prompt found is a match the scan through the index returned.
	expect([newest.trigramMatches, all.trigramMatches, inRepo.trigramMatches]).toEqual(expected.map(set => set.length));
	expect([newest.trigramPlanned, inRepo.trigramPlanned]).toEqual([true, true]);
});

// If this regresses, the first open after the upgrade waits for another process's write lock to make the trigram
// index, or a search reads the index before its build reaches every stored prompt and misses some.
it("makes the trigram index of an earlier store at an open that finds no write lock, and searches without it until built", async () => {
	tempDir = TempDir.createSync("omp-history-storage-trigram-build-");
	const dbPath = tempDir.join("history.db");
	makeStoreBeforeIndexes(dbPath, [
		["run git commit later", "/repo"],
		["unrelated text", "/repo"],
		["recommit the patch", "/other"],
	]);
	const searchMit = (storage: HistoryStorage): { prompts: string[]; trigramMatches: number } => {
		const { prompts, trigramMatches } = traceSearch(dbPath, () => storage.search("mit", 10));
		return { prompts, trigramMatches };
	};
	const found = ["recommit the patch", "run git commit later"];
	const peer = new Database(dbPath);
	let openMs: number;
	try {
		peer.run("BEGIN IMMEDIATE");
		const started = performance.now();
		const locked = HistoryStorage.open(dbPath);
		openMs = performance.now() - started;
		expect(searchMit(locked)).toEqual({ prompts: found, trigramMatches: 0 });
	} finally {
		peer.run("ROLLBACK");
		peer.close();
	}
	HistoryStorage.close();
	expect(openMs).toBeLessThan(500);
	expect(trigramIndexState(dbPath)).toBeUndefined();

	const storage = HistoryStorage.open(dbPath);
	expect(trigramIndexState(dbPath)).toEqual({ indexed: 0, pending: true });
	expect(searchMit(storage)).toEqual({ prompts: found, trigramMatches: 0 });

	expect(await trigramBuildEnded(dbPath)).toBe(true);
	expect(trigramIndexMatches(dbPath)).toBe(true);
	expect(searchMit(storage)).toEqual({ prompts: found, trigramMatches: 2 });
});

// If this regresses, a step of the trigram index build that meets another process's write lock stalls this process
// for the whole busy timeout. SQLite's busy handler waits on the real clock, so the probe does too.
it("runs a 10 ms timer on time while another process holds the write lock during the trigram index build", async () => {
	tempDir = TempDir.createSync("omp-history-storage-trigram-busy-");
	const dbPath = tempDir.join("history.db");
	makeStoreBeforeIndexes(
		dbPath,
		Array.from({ length: 20 }, (_, i): [string, string] => [`deploy step ${i}`, "/repo"]),
	);
	HistoryStorage.open(dbPath);
	const peer = new Database(dbPath);
	let elapsed: number;
	try {
		peer.run("BEGIN IMMEDIATE");
		const started = performance.now();
		await Bun.sleep(10);
		elapsed = performance.now() - started;
	} finally {
		peer.run("ROLLBACK");
		peer.close();
	}

	expect(elapsed).toBeLessThan(500);
	expect(await trigramBuildEnded(dbPath)).toBe(true);
	expect(trigramIndexMatches(dbPath)).toBe(true);
});

// If this regresses, the trigram index drifts from the stored prompts as they are written and deleted: a new prompt
// is missing from it, a deleted one stays in it, or deleting a prompt its build has not reached corrupts it.
it("keeps the trigram index exact as prompts are added and deleted during and after its build", async () => {
	tempDir = TempDir.createSync("omp-history-storage-trigram-writes-");
	const dbPath = tempDir.join("history.db");
	makeStoreBeforeIndexes(dbPath, [
		["deploy step 0", "/repo"],
		["deploy step 1", "/repo"],
		["deploy step 2", "/repo"],
	]);
	const storage = HistoryStorage.open(dbPath);
	const idOf = (prompt: string): number => storage.getRecent(100).find(entry => entry.prompt === prompt)!.id;
	// Before the build's first step: the insert trigger indexes step 3, and step 0 is a row the build has not reached.
	void storage.add("deploy step 3", "/repo");
	void storage.flush();
	storage.delete(idOf("deploy step 3"));
	storage.delete(idOf("deploy step 0"));
	expect(trigramIndexState(dbPath)).toEqual({ indexed: 0, pending: true });
	expect(await trigramBuildEnded(dbPath)).toBe(true);
	expect(trigramIndexMatches(dbPath)).toBe(true);

	await storage.add("deploy step 4", "/repo");
	storage.delete(idOf("deploy step 1"));
	// Another process's writes reach the index through the store's own triggers.
	using other = new Database(dbPath);
	other.run("INSERT INTO history (prompt, created_at, cwd) VALUES ('deploy step 5', ?, '/repo')", [
		LEGACY_TIMESTAMP + 10,
	]);
	other.run("DELETE FROM history WHERE prompt = 'deploy step 2'");

	expect(trigramIndexMatches(dbPath)).toBe(true);
	expect(traceSearch(dbPath, () => storage.search("ploy", 10))).toEqual({
		prompts: ["deploy step 4", "deploy step 5"],
		trigramPlanned: true,
		trigramMatches: 2,
	});
});

// If this regresses, damage to the trigram index that quick_check passes fails every later write of a prompt.
it("rebuilds a trigram index whose damage passes quick_check, so writes resume", async () => {
	tempDir = TempDir.createSync("omp-history-trigram-averages-");
	const dbPath = tempDir.join("history.db");
	const storage = HistoryStorage.open(dbPath);
	for (let i = 0; i < 30; i++) void storage.add(`alpha prompt ${i}`, "/project", "session-a");
	await storage.flush();
	hideFtsAveragesRecord(dbPath, "history_trigram");

	const failures: unknown[] = [];
	storage.setErrorListener(error => failures.push(error));
	await storage.add("beta prompt after damage", "/project", "session-b");

	expect(failures).toEqual([]);
	expect(await trigramBuildEnded(dbPath)).toBe(true);
	expect(trigramIndexMatches(dbPath)).toBe(true);
	const { prompts, trigramMatches } = traceSearch(dbPath, () => storage.search("pha prom", 100));
	expect({ found: prompts.length, trigramMatches }).toEqual({ found: 30, trigramMatches: 30 });
});

// If this regresses, a search that finds the trigram index built reads it after another process has started its build
// again (as a repair makes the index again), and misses every prompt the new build has not reached.
it("tests every prompt when another process starts the trigram index build again before a search reads it", async () => {
	tempDir = TempDir.createSync("omp-history-storage-trigram-restart-");
	const dbPath = tempDir.join("history.db");
	const storage = HistoryStorage.open(dbPath);
	await storage.add("prefixneedle suffix", "/repo", "session-a");
	using peer = new Database(dbPath);
	const prepare = Database.prototype.prepare;
	// The scan through the index is prepared and run after the search found the build ended; the peer restarts the
	// build in between, as its repair and next open do.
	const spy = spyOn(Database.prototype, "prepare").mockImplementation(function (
		this: Database,
		...args: Parameters<typeof prepare>
	) {
		const statement = prepare.apply(this, args);
		if (args[0].includes("history_trigram MATCH")) {
			const iterate = statement.iterate.bind(statement);
			statement.iterate = function* (...params) {
				peer.exec(`
					BEGIN;
					INSERT INTO history_trigram(history_trigram) VALUES ('delete-all');
					CREATE TABLE history_trigram_build (id INTEGER PRIMARY KEY CHECK (id = 1), next_id INTEGER NOT NULL, end_id INTEGER NOT NULL);
					INSERT INTO history_trigram_build VALUES (1, 0, (SELECT max(id) FROM history));
					COMMIT;
				`);
				yield* iterate(...params);
			};
		}
		return statement;
	} as typeof prepare);
	let found: string[];
	try {
		found = storage.search("needle", 10).map(entry => entry.prompt);
	} finally {
		spy.mockRestore();
	}

	expect(found).toEqual(["prefixneedle suffix"]);
});

// If this regresses, the background build of a large store skips prompts, or a build an earlier process left
// unfinished never ends, and substring search keeps testing every prompt.
it("resumes at a later open a trigram index build of several steps that an earlier process left unfinished", async () => {
	tempDir = TempDir.createSync("omp-history-storage-trigram-resume-");
	const dbPath = tempDir.join("history.db");
	// More prompts than one step reads, and more prompt text than one step indexes.
	const prompts = Array.from({ length: 600 }, (_, i): [string, string] => [
		`deploy step ${i} ${"x".repeat(400)}`,
		"/repo",
	]);
	makeStoreBeforeIndexes(dbPath, prompts);
	// The close stops the build before its first step.
	HistoryStorage.open(dbPath);
	HistoryStorage.close();
	expect(trigramIndexState(dbPath)).toEqual({ indexed: 0, pending: true });

	const storage = HistoryStorage.open(dbPath);
	expect(await trigramBuildEnded(dbPath)).toBe(true);
	await storage.add(prompts[0]![0], "/repo");

	expect(trigramIndexState(dbPath)).toEqual({ indexed: 600, pending: false });
	expect(trigramIndexMatches(dbPath)).toBe(true);
});

// If this regresses, the build's last step fails while a search holds its scan open between two of its steps, as the
// history picker does between slices: the index waits for the next open, or the failed step aborts the search's scan
// and the search loses its full-text matches.
it("ends the trigram index build when its last step runs while a search holds its scan open", async () => {
	tempDir = TempDir.createSync("omp-history-storage-trigram-open-scan-");
	const dbPath = tempDir.join("history.db");
	// The oldest prompt matches "zzze" only in the full-text index, which folds accents.
	makeStoreBeforeIndexes(dbPath, [
		["zzzébra stripes", "/repo"],
		...Array.from({ length: 300 }, (_, i): [string, string] => [`deploy step ${i}`, "/repo"]),
	]);
	const storage = HistoryStorage.open(dbPath);
	const steps = storage.searchSteps("zzze", 10);
	// The scan stops at its first beat and keeps its statement open.
	let step = steps.next();
	expect(step.done).toBe(false);
	const deadline = Date.now() + 3_000;
	while (trigramIndexState(dbPath)?.indexed !== 301 && Date.now() < deadline) await Bun.sleep(5);
	// The step after the one that indexed the last rows is scheduled at once; it runs while the scan is open.
	await Bun.sleep(50);
	while (!step.done) step = steps.next();

	expect(step.value.map(entry => entry.prompt)).toEqual(["zzzébra stripes"]);
	expect(await trigramBuildEnded(dbPath)).toBe(true);
	expect(trigramIndexMatches(dbPath)).toBe(true);
});

/** Renames the tokenizer the trigram index of the closed store at `dbPath` names, as an omp on another SQLite sees it. */
async function renameTrigramTokenizer(dbPath: string, from: string, to: string): Promise<void> {
	const file = Buffer.from(await Bun.file(dbPath).bytes());
	const at = file.indexOf(`tokenize='${from}'`);
	expect(at).toBeGreaterThan(0);
	Buffer.from(`tokenize='${to}'`).copy(file, at);
	await Bun.write(dbPath, file);
}

// If this regresses, an omp whose SQLite lacks the trigram tokenizer (older than 3.34) loses every prompt it writes to
// a history whose index a newer omp made, or a newer omp later searches an index that misses those prompts.
it("writes prompts where the trigram tokenizer is missing, and makes the index again where it is not", async () => {
	tempDir = TempDir.createSync("omp-history-storage-trigram-tokenizer-");
	const dbPath = tempDir.join("history.db");
	await HistoryStorage.open(dbPath).add("prefixneedle suffix", "/repo", "session-a");
	HistoryStorage.close();
	// "missing" has as many letters as "trigram", so the schema record keeps its length.
	await renameTrigramTokenizer(dbPath, "trigram", "missing");

	const older = HistoryStorage.open(dbPath);
	const failures: unknown[] = [];
	older.setErrorListener(error => failures.push(error));
	await older.add("second needle prompt", "/repo", "session-b");
	older.delete(older.getRecent(10).find(entry => entry.prompt === "prefixneedle suffix")!.id);
	expect(failures).toEqual([]);
	expect(older.search("needle", 10).map(entry => entry.prompt)).toEqual(["second needle prompt"]);
	HistoryStorage.close();

	await renameTrigramTokenizer(dbPath, "missing", "trigram");
	const storage = HistoryStorage.open(dbPath);
	expect(await trigramBuildEnded(dbPath)).toBe(true);
	expect(trigramIndexMatches(dbPath)).toBe(true);
	expect(traceSearch(dbPath, () => storage.search("needle", 10))).toEqual({
		prompts: ["second needle prompt"],
		trigramPlanned: true,
		trigramMatches: 1,
	});
});

// If this regresses, an omp whose SQLite lacks the trigram tokenizer waits for another process's write lock at open
// or fails to open, or, once that lock is released, cannot delete a prompt or loses the prompts it writes.
it.each([
	["runs", "deletes", false],
	["runs", "writes", false],
	["prepares", "deletes", true],
	["prepares", "writes", true],
] as const)(
	"opens at once without the trigram tokenizer, loaded when SQLite %s a statement, and first %s a prompt",
	async (_loads, first, eager) => {
		tempDir = TempDir.createSync("omp-history-storage-trigram-tokenizer-busy-");
		const dbPath = tempDir.join("history.db");
		await HistoryStorage.open(dbPath).add("prefixneedle suffix", "/repo", "session-a");
		HistoryStorage.close();
		await renameTrigramTokenizer(dbPath, "trigram", "missing");
		using checker = new Database(dbPath, { readonly: true });
		const prepare = Database.prototype.prepare;
		const query = Database.prototype.query;
		// Bun's SQLite loads a tokenizer when a statement runs; an older one fails the prepare of a statement whose
		// triggers need it, as the prompt upsert's insert trigger and a delete's trigger do.
		const failsEagerly = (sql: string) =>
			eager &&
			/^\s*(INSERT INTO history \(prompt|DELETE FROM history\b)/.test(sql) &&
			query
				.call(checker, "SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'history_trigram_ai'")
				.get() !== null;
		const spy = spyOn(Database.prototype, "prepare").mockImplementation(function (
			this: Database,
			...args: Parameters<typeof prepare>
		) {
			if (failsEagerly(args[0])) throw new Error("no such tokenizer: missing");
			return prepare.apply(this, args);
		} as typeof prepare);
		const querySpy = spyOn(Database.prototype, "query").mockImplementation(function (
			this: Database,
			...args: Parameters<typeof query>
		) {
			if (failsEagerly(args[0])) throw new Error("no such tokenizer: missing");
			return query.apply(this, args);
		} as typeof query);
		try {
			const peer = new Database(dbPath);
			let openMs: number;
			let older: HistoryStorage;
			try {
				peer.run("BEGIN IMMEDIATE");
				const started = performance.now();
				older = HistoryStorage.open(dbPath);
				openMs = performance.now() - started;
			} finally {
				peer.run("ROLLBACK");
				peer.close();
			}
			const failures: unknown[] = [];
			older.setErrorListener(error => failures.push(error));
			const deleteStored = () =>
				older.delete(older.getRecent(10).find(entry => entry.prompt === "prefixneedle suffix")!.id);
			if (first === "deletes") deleteStored();
			await older.add("second needle prompt", "/repo", "session-b");
			if (first === "writes") deleteStored();

			expect(openMs).toBeLessThan(500);
			expect(failures).toEqual([]);
			expect(older.getRecent(10).map(entry => entry.prompt)).toEqual(["second needle prompt"]);
		} finally {
			spy.mockRestore();
			querySpy.mockRestore();
		}
	},
);
