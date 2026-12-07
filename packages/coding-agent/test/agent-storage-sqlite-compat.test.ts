import { Database } from "bun:sqlite";
import { afterEach, expect, it, spyOn } from "bun:test";
import { closeMemoryDb, openMemoryDb } from "@oh-my-pi/pi-coding-agent/memories/storage";
import { AgentStorage, SCHEMA_VERSION } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { UsageCounter } from "@oh-my-pi/pi-coding-agent/utils/usage-counter";
import { TempDir } from "@oh-my-pi/pi-utils";
import { readTableSql } from "./helpers/sqlite-inspect";

const LEGACY_TIMESTAMP = 1_700_000_000;
let tempDir: TempDir | undefined;
afterEach(async () => {
	AgentStorage.close();
	await tempDir?.remove();
	tempDir = undefined;
});

function dbPath(): string {
	tempDir = TempDir.createSync("@omp-agent-storage-compat-");
	return tempDir.join("agent.db");
}

function query(path: string, sql: string): unknown[] {
	const db = new Database(path, { readonly: true });
	try {
		return db.prepare(sql).all();
	} finally {
		db.close();
	}
}

/** Current schema version, and both timestamp tables default via `strftime` instead of `unixepoch()`. */
function expectPortableSchema(path: string): void {
	expect(query(path, "SELECT version FROM schema_version ORDER BY version DESC LIMIT 1")).toEqual([
		{ version: SCHEMA_VERSION },
	]);
	for (const table of ["settings", "model_usage"]) {
		expect(readTableSql(path, table)).not.toContain("unixepoch(");
		expect(readTableSql(path, table)).toContain("strftime('%s','now')");
	}
}

it("creates fresh storage without unixepoch defaults", async () => {
	const path = dbPath();
	const storage = await AgentStorage.open(path);
	storage.recordModelUsage("openai/gpt-5");
	expect(storage.getModelUsageOrder()).toEqual(["openai/gpt-5"]);
	expectPortableSchema(path);
});

it("migrates legacy unixepoch schemas, keeps their rows, and clears migrated settings", async () => {
	const path = dbPath();
	const legacy = new Database(path);
	legacy.exec(`
		CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
		INSERT INTO schema_version(version) VALUES (4);
		CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT (unixepoch()));
		CREATE TABLE model_usage (model_key TEXT PRIMARY KEY, last_used_at INTEGER NOT NULL DEFAULT (unixepoch()));
	`);
	legacy
		.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)")
		.run("theme", '"dark"', LEGACY_TIMESTAMP);
	legacy
		.prepare("INSERT INTO model_usage (model_key, last_used_at) VALUES (?, ?)")
		.run("anthropic/claude-sonnet-4-5", LEGACY_TIMESTAMP);
	legacy.close();

	const storage = await AgentStorage.open(path);

	expectPortableSchema(path);
	expect(storage.getSettings()).toEqual({ theme: "dark" });
	expect(storage.getModelUsageOrder()).toEqual(["anthropic/claude-sonnet-4-5"]);
	const settingsRows = "SELECT key, value, updated_at FROM settings";
	expect(query(path, settingsRows)).toEqual([{ key: "theme", value: '"dark"', updated_at: LEGACY_TIMESTAMP }]);
	storage.clearMigratedSettings();
	expect(storage.getSettings()).toBeNull();
	expect(query(path, settingsRows)).toEqual([]);
});

function usageCounts(stats: Map<string, { count: number }>): Record<string, number> {
	return Object.fromEntries([...stats].map(([name, stat]) => [name, stat.count]));
}

it("seeds frecency for v6 usage rows and keeps uses a still-running v6 window records", async () => {
	const path = dbPath();
	const now = Math.floor(Date.now() / 1000);
	const legacy = new Database(path);
	legacy.run(`
		CREATE TABLE command_usage (name TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0, last_used_at INTEGER NOT NULL);
		CREATE TABLE hint_usage (name TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0, last_used_at INTEGER NOT NULL);
		CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
		INSERT INTO schema_version (version) VALUES (6);
	`);
	legacy
		.prepare("INSERT INTO command_usage (name, count, last_used_at) VALUES (?, ?, ?)")
		.run("old", 20, now - 90 * 86_400);
	legacy.prepare("INSERT INTO command_usage (name, count, last_used_at) VALUES (?, ?, ?)").run("recent", 2, now);
	legacy.close();

	const storage = await AgentStorage.open(path);
	const migrated = storage.listUsage("command");
	expect(usageCounts(migrated)).toEqual({ old: 20, recent: 2 });
	// A command used twice today outranks one used 20 times three months ago.
	expect(migrated.get("recent")!.frecency).toBeGreaterThan(migrated.get("old")!.frecency);
	const oldSeed = migrated.get("old")!.frecency;

	// A v6 window still open after the upgrade writes counts without frecency.
	const v6 = new Database(path);
	v6.prepare("UPDATE command_usage SET count = count + 3, last_used_at = ? WHERE name = 'old'").run(now);
	v6.prepare("INSERT INTO command_usage (name, count, last_used_at) VALUES ('v6-only', 1, ?)").run(now);
	v6.close();

	const mixed = storage.listUsage("command");
	expect(mixed.get("v6-only")!.frecency).toBeCloseTo(1, 3);
	// The v6 uses join the seed, which keeps its pre-upgrade dating.
	expect(mixed.get("old")!.frecency).toBeCloseTo(oldSeed + 3, 3);

	// A v7 write folds the v6 uses in once, then adds its own.
	storage.recordUsage("command", "old");
	const folded = storage.listUsage("command").get("old")!;
	expect(folded.count).toBe(24);
	expect(folded.frecency).toBeCloseTo(oldSeed + 4, 3);
});

it("adds frecency_at to v7 usage tables an earlier build created without it", async () => {
	const path = dbPath();
	const now = Math.floor(Date.now() / 1000);
	const legacy = new Database(path);
	legacy.run(`
		CREATE TABLE command_usage (name TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0, last_used_at INTEGER NOT NULL,
			frecency REAL NOT NULL DEFAULT 0, frecency_count INTEGER NOT NULL DEFAULT 0);
		CREATE TABLE hint_usage (name TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0, last_used_at INTEGER NOT NULL,
			frecency REAL NOT NULL DEFAULT 0, frecency_count INTEGER NOT NULL DEFAULT 0);
		CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
		INSERT INTO schema_version (version) VALUES (7);
	`);
	const insert = legacy.prepare(
		"INSERT INTO command_usage (name, count, last_used_at, frecency, frecency_count) VALUES (?, ?, ?, ?, ?)",
	);
	insert.run("old", 20, now - 90 * 86_400, 1e300, 20);
	insert.run("recent", 2, now, 1e300, 2);
	legacy.close();

	const storage = await AgentStorage.open(path);
	const migrated = storage.listUsage("command");
	expect(usageCounts(migrated)).toEqual({ old: 20, recent: 2 });
	expect(migrated.get("recent")!.frecency).toBeCloseTo(2, 3);
	expect(migrated.get("recent")!.frecency).toBeGreaterThan(migrated.get("old")!.frecency);
	storage.recordUsage("command", "recent");
	expect(storage.listUsage("command").get("recent")!.frecency).toBeCloseTo(3, 3);
});

// The column set of a v7 usage table grew in steps without a version bump, so a table can be missing
// frecency_count as well as frecency_at. Only the latter was repaired, and the reseed then threw
// `no such column: frecency_count` inside the migration, which failed the whole open.
it("adds every frecency column a v7 usage table lacks, not just frecency_at", async () => {
	const path = dbPath();
	const now = Math.floor(Date.now() / 1000);
	const legacy = new Database(path);
	legacy.run(`
		CREATE TABLE command_usage (name TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0, last_used_at INTEGER NOT NULL,
			frecency REAL NOT NULL DEFAULT 0);
		CREATE TABLE hint_usage (name TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0, last_used_at INTEGER NOT NULL,
			frecency REAL NOT NULL DEFAULT 0, frecency_count INTEGER NOT NULL DEFAULT 0);
		CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
		INSERT INTO schema_version (version) VALUES (7);
	`);
	const insertCommand = legacy.prepare(
		"INSERT INTO command_usage (name, count, last_used_at, frecency) VALUES (?, ?, ?, ?)",
	);
	insertCommand.run("old", 20, now - 90 * 86_400, 1e300);
	insertCommand.run("recent", 2, now, 1e300);
	legacy
		.prepare("INSERT INTO hint_usage (name, count, last_used_at, frecency, frecency_count) VALUES (?, ?, ?, ?, ?)")
		.run("agents", 3, now, 1e300, 3);
	legacy.close();

	const storage = await AgentStorage.open(path);
	const migrated = storage.listUsage("command");
	expect(usageCounts(migrated)).toEqual({ old: 20, recent: 2 });
	// The absolute-exponential sums are replaced by a decayed count, so ranking works again.
	expect(migrated.get("recent")!.frecency).toBeCloseTo(2, 3);
	expect(migrated.get("recent")!.frecency).toBeGreaterThan(migrated.get("old")!.frecency);
	expect(storage.listUsage("hint").get("agents")!.frecency).toBeCloseTo(3, 3);

	storage.recordUsage("command", "recent");
	storage.recordUsage("hint", "agents");
	expect(storage.listUsage("command").get("recent")!.frecency).toBeCloseTo(3, 3);
	expect(storage.listUsage("hint").get("agents")!.frecency).toBeCloseTo(4, 3);
});

it("keeps frecency finite and ranking when the clock jumps far ahead and back", async () => {
	const storage = await AgentStorage.open(dbPath());
	const clock = spyOn(Date, "now").mockReturnValue(Date.UTC(2200, 0, 1));
	try {
		storage.recordUsage("command", "future");
	} finally {
		clock.mockRestore();
	}
	storage.recordUsage("command", "today");
	storage.recordUsage("command", "today");
	storage.recordUsage("command", "future");

	const stats = storage.listUsage("command");
	// A use stamped in the future decays nothing, so a score stays at most its use count.
	expect(stats.get("future")!.frecency).toBeCloseTo(2, 6);
	expect(stats.get("today")!.frecency).toBeCloseTo(2, 3);
	storage.recordUsage("command", "today");
	expect(storage.listUsage("command").get("today")!.frecency).toBeGreaterThan(2.9);
});

it("keeps a `__proto__` command an ordinary usage key in storage and in the counter", async () => {
	const path = dbPath();
	const storage = await AgentStorage.open(path);
	storage.recordUsage("command", "__proto__");
	storage.recordUsage("command", "__proto__");
	AgentStorage.close();
	const reopened = await AgentStorage.open(path);
	expect(usageCounts(reopened.listUsage("command"))).toEqual({ ["__proto__"]: 2 });

	const counter = new UsageCounter("command");
	counter.record("__proto__");
	expect(counter.get("__proto__")).toBe(1);
	expect(counter.frecency("__proto__")).toBeGreaterThan(0);
	expect(Object.hasOwn(Object.prototype, "count")).toBe(false);
});

it("accumulates per-name usage counts per kind and survives a reopen", async () => {
	const path = dbPath();
	const storage = await AgentStorage.open(path);
	storage.recordUsage("command", "model");
	storage.recordUsage("command", "model");
	storage.recordUsage("command", "skill:review");
	storage.recordUsage("hint", "agents");
	// Kinds are separate namespaces: hint gestures never skew command ranking.
	expect(usageCounts(storage.listUsage("command"))).toEqual({ model: 2, "skill:review": 1 });
	expect(usageCounts(storage.listUsage("hint"))).toEqual({ agents: 1 });

	// Counts are a cross-session contract: a fresh handle must see them.
	AgentStorage.close();
	const reopened = await AgentStorage.open(path);
	reopened.recordUsage("command", "model");
	expect(usageCounts(reopened.listUsage("command"))).toEqual({ model: 3, "skill:review": 1 });
	expect(usageCounts(reopened.listUsage("hint"))).toEqual({ agents: 1 });
});

// An omp start must not fail because another omp process holds agent.db's write lock: a start that
// finds the schema current only reads it. AgentStorage.open's auth-store init used to run an
// `INSERT OR IGNORE` on every open, so a peer's long write exhausted the BUSY retries.
it("opens a current AgentStorage and memory schema under a peer's write lock without waiting", async () => {
	const path = dbPath();
	const created = await AgentStorage.open(path);
	created.recordModelUsage("anthropic/claude-test");
	// The credential store opens lazily; create its schema now so the locked open below finds it current.
	expect(await created.listAuthCredentials()).toEqual([]);
	AgentStorage.close();
	closeMemoryDb(openMemoryDb(path));

	const peer = new Database(path);
	try {
		peer.run("PRAGMA busy_timeout = 0");
		peer.run("BEGIN IMMEDIATE");
		peer.run("INSERT INTO meta (key, value) VALUES ('peer', 'writing')");

		const storage = await AgentStorage.open(path);
		expect(storage.getModelUsageOrder()).toEqual(["anthropic/claude-test"]);
		expect(await storage.listAuthCredentials()).toEqual([]);
		closeMemoryDb(openMemoryDb(path));
	} finally {
		peer.run("ROLLBACK");
		peer.close();
	}
}, 20_000);
