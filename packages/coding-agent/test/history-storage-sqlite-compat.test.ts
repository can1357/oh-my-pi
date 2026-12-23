import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import { deleteHistoryRowsForSessions } from "@oh-my-pi/pi-coding-agent/session/session-db-purge";
import { salvageSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { TempDir } from "@oh-my-pi/pi-utils";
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
 * Loses the FTS5 averages record (`history_fts_data` rowid 1) of the store at `dbPath` by renumbering
 * its cell to rowid 0, which keeps the leaf page ordered: `quick_check` still passes while every insert
 * fails with SQLITE_CORRUPT_VTAB. SQLite's defensive mode refuses to edit the shadow table through SQL.
 */
function hideFtsAveragesRecord(dbPath: string): void {
	const db = new Database(dbPath);
	const { rootpage } = db
		.query<{ rootpage: number }, []>("SELECT rootpage FROM sqlite_master WHERE name = 'history_fts_data'")
		.get()!;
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

/** Adds 30 prompts in one flush; awaiting them one at a time would wait out the flush delay 30 times. */
async function addAlphaPrompts(storage: HistoryStorage): Promise<void> {
	await Promise.all(Array.from({ length: 30 }, (_, i) => storage.add(`alpha prompt ${i}`, "/project", "session-a")));
}

it("repairs a full-text index damaged under an open store on the next write, keeping every prompt", async () => {
	tempDir = TempDir.createSync("omp-history-fts-damage-");
	const dbPath = tempDir.join("history.db");
	const storage = HistoryStorage.open(dbPath);
	await addAlphaPrompts(storage);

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

/** Root page of the table or index `name`, and the page size. */
function rootPage(db: Database, name: string): { rootpage: number; page_size: number } {
	return db
		.query<{ rootpage: number; page_size: number }, [string]>(
			"SELECT rootpage, page_size FROM sqlite_master, pragma_page_size WHERE name = ?",
		)
		.get(name)!;
}

/** The leaf page holding the smallest or the greatest key of the b-tree of `name`. */
function edgeLeaf(db: Database, name: string, edge: "first" | "last"): number {
	const { rootpage, page_size } = rootPage(db, name);
	let page = rootpage;
	const image = db.serialize();
	for (;;) {
		const at = (page - 1) * page_size;
		// Interior pages (types 2 and 5) keep their last child at +8 and the cell pointers from +12.
		if (image[at] !== 2 && image[at] !== 5) return page;
		page = image.readUInt32BE(edge === "last" ? at + 8 : at + image.readUInt16BE(at + 12));
	}
}

/** Overwrites the newest copy of `page` in the log, which an open store reads through the shared index. */
function damagePageInWal(
	dbPath: string,
	page: number,
	pageSize: number,
	content: Uint8Array = Buffer.alloc(pageSize),
): void {
	const wal = fs.readFileSync(`${dbPath}-wal`);
	// A 32-byte header, then frames of a 24-byte header (page number, commit size, salts, checksums) and a page.
	const salts = wal.subarray(16, 24);
	let newest = -1;
	for (let at = 32; at + 24 + pageSize <= wal.length; at += 24 + pageSize) {
		if (wal.readUInt32BE(at) === page && wal.subarray(at + 8, at + 16).equals(salts)) newest = at;
	}
	expect(newest).toBeGreaterThan(0);
	wal.set(content, newest + 24);
	fs.writeFileSync(`${dbPath}-wal`, wal);
}

/** Commits from another connection, which makes the open store drop its cached pages. */
function commitFromPeer(dbPath: string): void {
	const db = new Database(dbPath);
	db.run("CREATE TABLE IF NOT EXISTS peer (id INTEGER)");
	db.run("INSERT INTO peer VALUES (1)");
	db.close();
}

/** Zeroes the newest copy in the log of the last leaf, often the only page, of each table and index in `names`. */
function damageLastLeavesInWal(dbPath: string, names: string[]): void {
	const db = new Database(dbPath);
	const { page_size } = rootPage(db, "history");
	const leaves = names.map(name => edgeLeaf(db, name, "last"));
	db.close();
	commitFromPeer(dbPath);
	for (const leaf of leaves) damagePageInWal(dbPath, leaf, page_size);
}

const ALPHAS = Array.from({ length: 400 }, (_, i) => `alpha ${String(i).padStart(3, "0")} ${"x".repeat(100)}`);

/** Opens a store with ALPHAS in `history.db`, enough that its b-trees have several leaves, and an empty log. */
function openSeeded(dbPath: string): { storage: HistoryStorage; seed: Database; insert: (prompt: string) => void } {
	const storage = HistoryStorage.open(dbPath);
	const seed = new Database(dbPath);
	const insert = (prompt: string) =>
		void seed.query("INSERT INTO history (prompt, created_at, cwd, session_id) VALUES (?, 1, '/p', 'a')").run(prompt);
	seed.transaction(() => ALPHAS.forEach(insert))();
	// Creates the session index tables; there is nothing to salvage.
	salvageSessionIndex(seed, seed);
	for (const session of ["a", "gone"]) {
		seed.run("INSERT INTO session_recaps (session_id, cwd, recap) VALUES (?, '/p', 'recap')", [session]);
		seed.run("INSERT INTO session_titles (session_id, title) VALUES (?, 'title')", [session]);
		seed.run(
			"INSERT INTO composer_prediction_offers (session_path, session_id, turn_id, text) VALUES ('/s', ?, 't', 'x')",
			[session],
		);
	}
	seed.run("PRAGMA wal_checkpoint(TRUNCATE)");
	return { storage, seed, insert };
}

/** Stores ten prompts that sort before every other one, so they leave the last index leaf alone. */
async function addLatePrompts(storage: HistoryStorage): Promise<void> {
	await Promise.all(Array.from({ length: 10 }, (_, i) => storage.add(`aardvark ${i}`, "/p", "b")));
}

/**
 * Opens a seeded store whose log has a damaged page of `target` and, in later frames, the late prompts.
 * `change` runs just before the damage, and `damage` gives the page to put there instead of zeroes. Returns a prompt whose write reads the damaged page.
 */
async function openWithDamageBeforeLatePrompts(
	dbPath: string,
	target: "index" | "history",
	change?: (storage: HistoryStorage, store: Database) => void,
	damage?: (store: Database) => Uint8Array,
): Promise<{ storage: HistoryStorage; trigger: string }> {
	const { storage, seed, insert } = openSeeded(dbPath);
	const { page_size } = rootPage(seed, "history");
	insert("zeta");
	let page: number;
	if (target === "index") page = edgeLeaf(seed, "sqlite_autoindex_history_1", "last");
	else {
		page = edgeLeaf(seed, "history", "last");
		// Fill that leaf up, so later prompts go to another one.
		for (let i = 0; edgeLeaf(seed, "history", "last") === page; i++) insert(`filler ${i} ${"y".repeat(500)}`);
	}
	await addLatePrompts(storage);
	change?.(storage, seed);
	const content = damage?.(seed);
	seed.close();
	commitFromPeer(dbPath);
	damagePageInWal(dbPath, page, page_size, content);
	return { storage, trigger: target === "history" ? ALPHAS[399]! : "zeta trigger" };
}

it("keeps the prompts logged after a damaged history page in the write-ahead log", async () => {
	tempDir = TempDir.createSync("omp-history-wal-late-");
	const dbPath = tempDir.join("history.db");
	const { storage, trigger } = await openWithDamageBeforeLatePrompts(dbPath, "history");
	const failures: unknown[] = [];
	storage.setErrorListener(error => failures.push(error));
	await storage.add(trigger, "/p", "c");

	expect(failures).toEqual([]);
	expect(storage.search("aardvark", 100)).toHaveLength(10);
	expect(storage.search("alpha", 1000)).toHaveLength(400);
	expect(storage.search("aardvark", 100).every(entry => entry.useCount === 1)).toBe(true);
	expect(storage.search(trigger, 1)).toMatchObject([{ sessionId: "c", useCount: 2 }]);
	const db = new Database(dbPath, { readonly: true });
	try {
		expect(db.query("SELECT count(*) AS n FROM session_recaps").get()).toEqual({ n: 2 });
	} finally {
		db.close();
	}
});

/** Which of ALPHAS recall no longer lists, by position. */
function missingAlphas(storage: HistoryStorage): number[] {
	const stored = new Set(storage.search("alpha", 1000).map(entry => entry.prompt));
	return ALPHAS.flatMap((prompt, index) => (stored.has(prompt) ? [] : [index]));
}

it("brings back lost prompts but not deleted ones when a history page in the log is damaged", async () => {
	tempDir = TempDir.createSync("omp-history-wal-deleted-");
	const dbPath = tempDir.join("history.db");
	const { storage, trigger } = await openWithDamageBeforeLatePrompts(dbPath, "history", (store, db) => {
		// One on an intact page, one on the page damaged next, and one deleted and then stored again.
		for (const index of [0, 395, 5]) store.delete(index + 1, ALPHAS[index]!);
		db.run("INSERT INTO history (prompt, created_at, cwd, session_id) VALUES (?, 2, '/p', 'again')", [ALPHAS[5]!]);
	});
	await storage.add(trigger, "/p", "c");

	expect(missingAlphas(storage)).toEqual([0, 395]);
	expect(storage.search(ALPHAS[5]!, 1)).toMatchObject([{ sessionId: "again", useCount: 1 }]);
	expect(storage.search("aardvark", 100)).toHaveLength(10);
});

it("does not bring back a deleted prompt when its page of the unique index is damaged too", async () => {
	tempDir = TempDir.createSync("omp-history-wal-deleted-index-");
	const dbPath = tempDir.join("history.db");
	let indexLeaf = 0;
	let pageSize = 0;
	const { storage, trigger } = await openWithDamageBeforeLatePrompts(dbPath, "history", (store, db) => {
		store.delete(1, ALPHAS[0]!);
		indexLeaf = edgeLeaf(db, "sqlite_autoindex_history_1", "first");
		pageSize = rootPage(db, "history").page_size;
	});
	damagePageInWal(dbPath, indexLeaf, pageSize);
	await storage.add(trigger, "/p", "c");

	expect(missingAlphas(storage)).toEqual([0]);
	expect(storage.search("aardvark", 100)).toHaveLength(10);
});

it("does not bring back the recaps, titles and predictions of a deleted session", async () => {
	tempDir = TempDir.createSync("omp-history-wal-deleted-session-");
	const dbPath = tempDir.join("history.db");
	const { storage, trigger } = await openWithDamageBeforeLatePrompts(dbPath, "history", () => {
		deleteHistoryRowsForSessions(dbPath, ["gone"]);
	});
	await storage.add(trigger, "/p", "c");

	expect(missingAlphas(storage)).toEqual([]);
	const db = new Database(dbPath, { readonly: true });
	try {
		for (const table of ["session_recaps", "session_titles", "composer_prediction_offers"]) {
			expect(db.query(`SELECT session_id FROM ${table}`).all()).toEqual([{ session_id: "a" }]);
		}
	} finally {
		db.close();
	}
});

it("deletes a prompt on a damaged page and keeps the prompts logged after it", async () => {
	tempDir = TempDir.createSync("omp-history-wal-late-quit-");
	const dbPath = tempDir.join("history.db");
	const { storage } = await openWithDamageBeforeLatePrompts(dbPath, "history");
	storage.delete(ALPHAS.length, ALPHAS[399]!);
	expect(missingAlphas(storage)).toEqual([399]);

	HistoryStorage.close();
	const reopened = HistoryStorage.open(dbPath);
	expect(reopened.search("aardvark", 100)).toHaveLength(10);
	expect(missingAlphas(reopened)).toEqual([399]);
});

// Windows cannot move a store aside while a handle holds it.
it.skipIf(process.platform === "win32")(
	"deletes nothing else when another process replaced the damaged store before the delete",
	async () => {
		tempDir = TempDir.createSync("omp-history-wal-delete-replaced-");
		const dbPath = tempDir.join("history.db");
		const { storage } = await openWithDamageBeforeLatePrompts(dbPath, "history");
		for (const suffix of ["", "-wal", "-shm"]) fs.renameSync(dbPath + suffix, `${dbPath}.moved${suffix}`);
		const peer = new Database(dbPath);
		peer.run("PRAGMA journal_mode = WAL");
		peer.run(
			"CREATE TABLE history (id INTEGER PRIMARY KEY AUTOINCREMENT, prompt TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, cwd TEXT, session_id TEXT, use_count INTEGER NOT NULL DEFAULT 1)",
		);
		peer.run("PRAGMA user_version = 1");
		peer.run("INSERT INTO history (id, prompt, created_at) VALUES (?, 'stored by the other process', 1)", [
			ALPHAS.length,
		]);
		peer.close();

		storage.delete(ALPHAS.length, ALPHAS[399]!);

		expect(storage.getRecent(10)).toMatchObject([{ prompt: "stored by the other process" }]);
	},
);

it("restores the prompts of a history page that the log replaced with a page of another table", async () => {
	tempDir = TempDir.createSync("omp-history-wal-foreign-");
	const dbPath = tempDir.join("history.db");
	const { storage, trigger } = await openWithDamageBeforeLatePrompts(dbPath, "history", undefined, store => {
		const { page_size } = rootPage(store, "history");
		const page = edgeLeaf(store, "history_fts_data", "last");
		return Buffer.from(store.serialize().subarray((page - 1) * page_size, page * page_size));
	});
	await storage.add(trigger, "/p", "c");

	expect(missingAlphas(storage)).toEqual([]);
});

it("keeps the prompts logged after a damaged page while another process has the store open", async () => {
	tempDir = TempDir.createSync("omp-history-wal-late-peer-");
	const dbPath = tempDir.join("history.db");
	const { storage, trigger } = await openWithDamageBeforeLatePrompts(dbPath, "index");
	const script = `
		const db = new (require("bun:sqlite").Database)(process.argv[1]);
		db.query("SELECT count(*) FROM history NOT INDEXED").get();
		console.log("open");
		process.stdin.resume();
	`;
	await using peer = Bun.spawn([process.execPath, "-e", script, dbPath], { stdin: "pipe", stdout: "pipe" });
	await peer.stdout.getReader().read();

	await storage.add(trigger, "/p", "c");
	expect(storage.search("aardvark", 100)).toHaveLength(10);
	expect(storage.search("alpha", 1000)).toHaveLength(400);
});

it("salvages prompts from the main file when only the write-ahead log is damaged under an open store", async () => {
	tempDir = TempDir.createSync("omp-history-wal-damage-");
	const dbPath = tempDir.join("history.db");
	const storage = await openWithDamagedLog(dbPath);

	const failures: unknown[] = [];
	storage.setErrorListener(error => failures.push(error));
	await storage.add("gamma prompt after damage", "/project", "session-b");

	expect(failures).toEqual([]);
	expect(storage.search("gamma", 10)).toHaveLength(1);
	expect(storage.search("alpha", 100)).toHaveLength(30);
	expect(fs.readdirSync(tempDir.path()).filter(isQuarantinedStore)).toHaveLength(1);
});

it("salvages prompts on a later write when the first repair of a damaged write-ahead log cannot copy the store", async () => {
	tempDir = TempDir.createSync("omp-history-wal-damage-uncopied-");
	const dbPath = tempDir.join("history.db");
	const storage = await openWithDamagedLog(dbPath);

	const failures: unknown[] = [];
	storage.setErrorListener(error => failures.push(error));
	vi.spyOn(fs, "copyFileSync").mockImplementation(() => {
		throw Object.assign(new Error("ENOSPC: no space left on device, copyfile"), { code: "ENOSPC" });
	});
	try {
		await storage.add("gamma prompt while the disk is full", "/project", "session-b");
		// The picker deletes from its key handler, so a delete the damaged store refuses is skipped.
		storage.delete(1, "alpha prompt 0");
	} finally {
		vi.restoreAllMocks();
	}
	expect(failures).toHaveLength(1);

	await storage.add("delta prompt after space is freed", "/project", "session-c");
	expect(failures).toHaveLength(1);
	expect(storage.search("delta", 10)).toHaveLength(1);
	expect(storage.search("alpha", 100)).toHaveLength(30);
	expect(fs.readdirSync(tempDir.path()).filter(isQuarantinedStore)).toHaveLength(1);
});

/**
 * Opens a store with 30 prompts in `history.db` and newer, damaged copies of the pages of `damaged` in its log.
 * `change` runs just before the damage.
 */
async function openWithDamagedLog(
	dbPath: string,
	damaged = ["history"],
	change?: (storage: HistoryStorage) => void,
): Promise<HistoryStorage> {
	const storage = HistoryStorage.open(dbPath);
	await addAlphaPrompts(storage);
	const peer = new Database(dbPath);
	peer.run("PRAGMA wal_checkpoint(TRUNCATE)");
	peer.close();
	await storage.add("beta prompt in the log", "/project", "session-a");
	change?.(storage);
	damageLastLeavesInWal(dbPath, damaged);
	return storage;
}

it("keeps the prompts of history.db when another process replaces the store during the repair", async () => {
	tempDir = TempDir.createSync("omp-history-wal-damage-raced-");
	const dbPath = tempDir.join("history.db");
	const storage = await openWithDamagedLog(dbPath);
	const script = `
		import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
		const storage = HistoryStorage.open(process.argv[1]);
		await storage.add("stored by the other process", "/project", "session-b");
		HistoryStorage.close();
	`;
	const stat = fs.statSync.bind(fs) as (path: fs.PathLike, options?: fs.StatSyncOptions) => fs.Stats | undefined;
	let peer: Bun.SyncSubprocess | undefined;
	// The first look at history.db after its log was written into it: the repair is about to reopen the store.
	vi.spyOn(fs, "statSync").mockImplementation(((file: fs.PathLike, options?: fs.StatSyncOptions) => {
		if (!peer && file.toString() === dbPath && !stat(`${dbPath}-wal`, { throwIfNoEntry: false })?.size)
			peer = Bun.spawnSync([process.execPath, "-e", script, dbPath], {
				cwd: import.meta.dir,
				env: { ...process.env, PI_TEST_RUNTIME: "1" },
			});
		return stat(file, options);
	}) as typeof fs.statSync);
	try {
		await storage.add("gamma prompt after damage", "/project", "session-c");
	} finally {
		vi.restoreAllMocks();
	}

	expect(peer?.stderr?.toString()).toBe("");
	expect(storage.search("other process", 10)).toHaveLength(1);
	expect(storage.search("gamma", 10)).toHaveLength(1);
	expect(storage.search("alpha", 100)).toHaveLength(30);
});

it("keeps the prompts of history.db when the log also damaged the unique index", async () => {
	tempDir = TempDir.createSync("omp-history-wal-damage-index-");
	const dbPath = tempDir.join("history.db");
	const storage = await openWithDamagedLog(dbPath, ["history", "sqlite_autoindex_history_1"]);
	await storage.add("gamma prompt after damage", "/project", "session-b");

	expect(storage.search("gamma", 10)).toHaveLength(1);
	expect(storage.search("alpha", 100)).toHaveLength(30);
});

const HISTORY_PAGES = ["history", "sqlite_autoindex_history_1", "idx_history_created_at"];

it.each([
	["keeps the other prompts when the full-text index still lists them", HISTORY_PAGES, 29],
	["brings nothing back when no index can be read", [...HISTORY_PAGES, "history_fts_docsize"], 0],
])("does not bring back a prompt whose own deletion the log damaged: %s", async (_, damaged, kept) => {
	tempDir = TempDir.createSync("omp-history-wal-damage-deletion-");
	const dbPath = tempDir.join("history.db");
	const storage = await openWithDamagedLog(dbPath, damaged, store => store.delete(4, "alpha prompt 3"));
	await storage.add("gamma prompt after damage", "/project", "session-b");
	HistoryStorage.close();

	const reopened = HistoryStorage.open(dbPath);
	const prompts = reopened.search("alpha", 100).map(entry => entry.prompt);
	expect(prompts).not.toContain("alpha prompt 3");
	expect(prompts).toHaveLength(kept);
	expect(reopened.search("gamma", 10)).toHaveLength(1);
	// With prompts missing, the store as it was found stays next to the one moved aside.
	expect(fs.readdirSync(tempDir.path()).filter(isQuarantinedStore)).toHaveLength(1);
});

it("does not bring back a deleted prompt that an outdated page of the unique index still lists", async () => {
	tempDir = TempDir.createSync("omp-history-wal-damage-outdated-");
	const dbPath = tempDir.join("history.db");
	let outdated: Uint8Array | undefined;
	const uniqueIndex = (db: Database) => rootPage(db, "sqlite_autoindex_history_1");
	const storage = await openWithDamagedLog(dbPath, ["history"], store => {
		using db = new Database(dbPath);
		const { rootpage, page_size } = uniqueIndex(db);
		outdated = Buffer.from(db.serialize().subarray((rootpage - 1) * page_size, rootpage * page_size));
		store.delete(4, "alpha prompt 3");
	});
	const db = new Database(dbPath);
	const { rootpage, page_size } = uniqueIndex(db);
	db.close();
	damagePageInWal(dbPath, rootpage, page_size, outdated);
	await storage.add("gamma prompt after damage", "/project", "session-b");

	const prompts = storage.search("alpha", 100).map(entry => entry.prompt);
	expect(prompts).not.toContain("alpha prompt 3");
	expect(prompts).toHaveLength(29);
});

it("deletes the selected prompt when the log damaged both its page and the unique index", async () => {
	tempDir = TempDir.createSync("omp-history-wal-damage-delete-both-");
	const dbPath = tempDir.join("history.db");
	const storage = await openWithDamagedLog(dbPath, ["history", "sqlite_autoindex_history_1"]);
	storage.delete(18, "alpha prompt 17");

	expect(storage.search("alpha prompt 17", 1)).toEqual([]);
	expect(storage.search("alpha", 100)).toHaveLength(29);
});

it("deletes the selected prompt when the log damaged the unique index", async () => {
	tempDir = TempDir.createSync("omp-history-wal-damage-delete-");
	const dbPath = tempDir.join("history.db");
	const storage = await openWithDamagedLog(dbPath, ["sqlite_autoindex_history_1"]);
	const [selected] = storage.search("alpha prompt 17", 1);
	storage.delete(selected!.id, selected!.prompt);

	expect(storage.search("alpha prompt 17", 1)).toEqual([]);
	expect(storage.search("alpha", 100)).toHaveLength(29);
});

it.each([
	["an intact store", false],
	["a store whose repair keeps the row", true],
])("deletes a selected prompt whose stored text is not valid UTF-8: %s", async (_, damaged) => {
	tempDir = TempDir.createSync("omp-history-delete-invalid-utf8-");
	const dbPath = tempDir.join("history.db");
	const storage = HistoryStorage.open(dbPath);
	await addAlphaPrompts(storage);
	const db = new Database(dbPath);
	db.run("INSERT INTO history (prompt, created_at) VALUES (CAST(x'61627A80' AS TEXT), 9999999999)");
	db.close();
	if (damaged) {
		hideFtsAveragesRecord(dbPath);
		commitFromPeer(dbPath);
	}

	const [selected] = storage.getRecent(1);
	expect(selected!.prompt).toBe("abz\uFFFD");
	storage.delete(selected!.id, selected!.prompt);

	const kept = storage.getRecent(100).map(entry => entry.prompt);
	expect(kept).not.toContain("abz\uFFFD");
	expect(kept).toHaveLength(30);
});

/** Fills the disk while the main file is copied, leaving a partial copy as a real ENOSPC does. */
function failMainFileCopy(dbPath: string): void {
	const copy = fs.copyFileSync.bind(fs);
	vi.spyOn(fs, "copyFileSync").mockImplementation((source, target, mode) => {
		if (source.toString() !== dbPath) return copy(source, target, mode);
		fs.writeFileSync(target.toString(), "partial");
		throw Object.assign(new Error("ENOSPC: no space left on device, copyfile"), { code: "ENOSPC" });
	});
}

it("stores new prompts when damage that needs no copy meets a full disk", async () => {
	tempDir = TempDir.createSync("omp-history-fts-averages-full-");
	const dbPath = tempDir.join("history.db");
	const storage = HistoryStorage.open(dbPath);
	await addAlphaPrompts(storage);
	hideFtsAveragesRecord(dbPath);
	commitFromPeer(dbPath);
	expect(fs.statSync(`${dbPath}-wal`).size).toBeGreaterThan(0);

	const failures: unknown[] = [];
	storage.setErrorListener(error => failures.push(error));
	failMainFileCopy(dbPath);
	try {
		await storage.add("beta prompt on a full disk", "/project", "session-b");
	} finally {
		vi.restoreAllMocks();
	}
	expect(failures).toEqual([]);
	expect(storage.search("beta", 10)).toHaveLength(1);
	expect(storage.search("alpha", 100)).toHaveLength(30);
	expect(fs.readdirSync(tempDir.path()).filter(name => name.includes(".corrupt-"))).toEqual([]);
});

it("restores the prompts of a damaged log page when the disk has room for one copy of the store", async () => {
	tempDir = TempDir.createSync("omp-history-wal-one-copy-");
	const dir = tempDir.path();
	const dbPath = tempDir.join("history.db");
	const { storage, trigger } = await openWithDamageBeforeLatePrompts(dbPath, "history", store =>
		store.delete(1, ALPHAS[0]!),
	);
	const failures: unknown[] = [];
	storage.setErrorListener(error => failures.push(error));
	const copy = fs.copyFileSync.bind(fs);
	vi.spyOn(fs, "copyFileSync").mockImplementation((source, target, mode) => {
		if (source.toString() === dbPath && fs.readdirSync(dir).some(isQuarantinedStore)) {
			fs.writeFileSync(target.toString(), "partial");
			throw Object.assign(new Error("ENOSPC: no space left on device, copyfile"), { code: "ENOSPC" });
		}
		copy(source, target, mode);
	});
	try {
		await storage.add(trigger, "/p", "c");
	} finally {
		vi.restoreAllMocks();
	}

	expect(failures).toEqual([]);
	expect(missingAlphas(storage)).toEqual([0]);
	expect(storage.search("aardvark", 100)).toHaveLength(10);
	expect(fs.readdirSync(dir).filter(isQuarantinedStore)).toHaveLength(1);
});

// Windows cannot move a store aside while a handle holds it.
it.skipIf(process.platform === "win32")(
	"deletes no other prompt when writing the queue first finds the store replaced",
	async () => {
		tempDir = TempDir.createSync("omp-history-delete-replaced-");
		const dbPath = tempDir.join("history.db");
		const storage = HistoryStorage.open(dbPath);
		await storage.add("selected prompt", "/project", "session-a");
		const [selected] = storage.getRecent(1);
		HistoryStorage.close();
		const replacement = HistoryStorage.open(`${dbPath}.new`);
		await replacement.add("prompt of the other process", "/project", "session-b");
		HistoryStorage.close();

		const reopened = HistoryStorage.open(dbPath);
		void reopened.add("queued prompt", "/project", "session-a");
		for (const suffix of ["", "-wal", "-shm"]) {
			if (fs.existsSync(dbPath + suffix)) fs.renameSync(dbPath + suffix, `${dbPath}.moved${suffix}`);
			if (fs.existsSync(`${dbPath}.new${suffix}`)) fs.renameSync(`${dbPath}.new${suffix}`, dbPath + suffix);
		}
		reopened.delete(selected!.id, selected!.prompt);

		expect(reopened.search("other process", 10)).toHaveLength(1);
	},
);

it("keeps prompts across a restart when omp quits after a repair that could not copy the store", async () => {
	tempDir = TempDir.createSync("omp-history-wal-damage-quit-");
	const dbPath = tempDir.join("history.db");
	const storage = await openWithDamagedLog(dbPath);
	const failures: unknown[] = [];
	storage.setErrorListener(error => failures.push(error));
	failMainFileCopy(dbPath);
	try {
		await storage.add("gamma prompt while the disk is full", "/project", "session-b");
	} finally {
		vi.restoreAllMocks();
	}
	expect(failures).toHaveLength(1);

	HistoryStorage.close();
	const reopened = HistoryStorage.open(dbPath);
	expect(reopened.search("alpha", 100)).toHaveLength(30);
	await reopened.add("delta prompt after the restart", "/project", "session-c");
	expect(reopened.search("delta", 10)).toHaveLength(1);
});

/** Fails the next attempt to add rescued prompts back, as a disk without room for them does. */
function failNextRestore(): { failed: () => boolean } {
	const prepare = Database.prototype.prepare;
	let failed = false;
	vi.spyOn(Database.prototype, "prepare").mockImplementation(function (this: Database, sql: string, ...rest: []) {
		if (!failed && sql.includes("ON CONFLICT(prompt) DO NOTHING")) {
			failed = true;
			throw Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });
		}
		return prepare.call(this, sql, ...rest);
	} as typeof prepare);
	return { failed: () => failed };
}

it.each(["write", "quit"])("adds rescued prompts back on the next %s when the repair could not", async next => {
	tempDir = TempDir.createSync("omp-history-wal-restore-failed-");
	const dbPath = tempDir.join("history.db");
	const { storage, trigger } = await openWithDamageBeforeLatePrompts(dbPath, "history");
	const restore = failNextRestore();
	try {
		await storage.add(trigger, "/p", "c");
	} finally {
		vi.restoreAllMocks();
	}
	expect(restore.failed()).toBe(true);
	expect(missingAlphas(storage)).not.toEqual([]);

	let recalled = storage;
	if (next === "write") await storage.add("written after space is freed", "/p", "c");
	else {
		HistoryStorage.close();
		recalled = HistoryStorage.open(dbPath);
	}
	expect(missingAlphas(recalled)).toEqual([]);
	expect(recalled.search("aardvark", 100)).toHaveLength(10);
});

// Windows cannot move a store aside while a handle holds it.
it.skipIf(process.platform === "win32")(
	"adds rescued prompts to the store at its path when another process replaced it before the quit",
	async () => {
		tempDir = TempDir.createSync("omp-history-wal-restore-replaced-");
		const dbPath = tempDir.join("history.db");
		const { storage, trigger } = await openWithDamageBeforeLatePrompts(dbPath, "history");
		const restore = failNextRestore();
		try {
			await storage.add(trigger, "/p", "c");
		} finally {
			vi.restoreAllMocks();
		}
		expect(restore.failed()).toBe(true);
		const lost = missingAlphas(storage);
		expect(lost).not.toEqual([]);
		for (const suffix of ["", "-wal", "-shm"]) fs.renameSync(dbPath + suffix, `${dbPath}.moved${suffix}`);

		HistoryStorage.close();
		const missing = missingAlphas(HistoryStorage.open(dbPath));
		expect(lost.filter(index => missing.includes(index))).toEqual([]);
	},
);

it("keeps rescued prompts for the quit when a write succeeds on a store that is still damaged", async () => {
	tempDir = TempDir.createSync("omp-history-wal-unrepaired-write-");
	const dbPath = tempDir.join("history.db");
	const { storage, trigger } = await openWithDamageBeforeLatePrompts(dbPath, "history");
	const failures: unknown[] = [];
	storage.setErrorListener(error => failures.push(error));
	failMainFileCopy(dbPath);
	try {
		await storage.add(trigger, "/p", "c");
	} finally {
		vi.restoreAllMocks();
	}
	expect(failures).toHaveLength(1);
	await storage.add("aardvark on an intact page", "/p", "c");
	expect(storage.search("intact page", 10)).toHaveLength(1);

	HistoryStorage.close();
	const reopened = HistoryStorage.open(dbPath);
	expect(missingAlphas(reopened)).toEqual([]);
	expect(reopened.search("aardvark", 100)).toHaveLength(11);
});

it("keeps prompts when a store with a damaged write-ahead log is copied but cannot be moved aside", async () => {
	tempDir = TempDir.createSync("omp-history-wal-damage-held-");
	const dbPath = tempDir.join("history.db");
	const storage = await openWithDamagedLog(dbPath);
	const failures: unknown[] = [];
	storage.setErrorListener(error => failures.push(error));
	holdStoreFiles(dbPath, [""]);
	try {
		await storage.add("gamma prompt while held", "/project", "session-b");
	} finally {
		vi.restoreAllMocks();
	}
	expect(failures).toHaveLength(1);

	await storage.add("delta prompt after release", "/project", "session-c");
	expect(failures).toHaveLength(1);
	expect(storage.search("delta", 10)).toHaveLength(1);
	expect(storage.search("alpha", 100)).toHaveLength(30);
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
	await addAlphaPrompts(storage);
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
	await addAlphaPrompts(storage);
	hideFtsAveragesRecord(dbPath);
	commitFromPeer(dbPath);

	const failures: unknown[] = [];
	storage.setErrorListener(error => failures.push(error));
	await storage.add("beta prompt after damage", "/project", "session-b");

	expect(failures).toEqual([]);
	expect(storage.search("alpha", 100)).toHaveLength(30);
	expect(storage.search("beta", 10)).toMatchObject([{ prompt: "beta prompt after damage" }]);
	// The store was repaired in place, so no copy of it is left behind.
	expect(fs.readdirSync(tempDir.path()).filter(name => name.includes(".corrupt-"))).toEqual([]);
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
	await addAlphaPrompts(storage);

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
	await addAlphaPrompts(storage);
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
		storage.delete(target.id, target.prompt);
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

/** Makes unlinking the store's files fail as on Windows while another process holds them open. */
function holdStoreFiles(dbPath: string, suffixes = ["", "-wal", "-shm", "-journal"]): void {
	const held = new Set(suffixes.map(suffix => `${dbPath}${suffix}`));
	const unlink = fs.unlinkSync.bind(fs);
	vi.spyOn(fs, "unlinkSync").mockImplementation(file => {
		if (held.has(file.toString())) {
			throw Object.assign(new Error(`EBUSY: resource busy or locked, unlink '${file}'`), { code: "EBUSY" });
		}
		return unlink(file);
	});
}
