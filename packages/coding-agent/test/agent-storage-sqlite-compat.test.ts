import { Database } from "bun:sqlite";
import { afterEach, expect, it } from "bun:test";
import { closeMemoryDb, openMemoryDb } from "@oh-my-pi/pi-coding-agent/memories/storage";
import { AgentStorage, SCHEMA_VERSION } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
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

function usageCounts(stats: Record<string, { count: number }>): Record<string, number> {
	return Object.fromEntries(Object.entries(stats).map(([name, stat]) => [name, stat.count]));
}

it("seeds frecency for v6 usage rows so a recent command outranks an older, more frequent one", async () => {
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
	expect(migrated.recent!.frecency).toBeGreaterThan(migrated.old!.frecency);

	// A fresh use of the old command lifts it above one that was used twice today.
	storage.recordUsage("command", "old");
	storage.recordUsage("command", "old");
	const bumped = storage.listUsage("command");
	expect(bumped.old!.frecency).toBeGreaterThan(bumped.recent!.frecency);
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
