import { Database, type SQLQueryBindings } from "bun:sqlite";
import { afterEach, beforeEach, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { removeWithRetries } from "../../utils/src/temp";

let tempDir = "";

beforeEach(async () => {
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ai-cache-prefix-"));
});

afterEach(async () => {
	vi.restoreAllMocks();
	if (tempDir) {
		await removeWithRetries(tempDir);
		tempDir = "";
	}
});

// If this regresses, clearing a provider's cached entries under such a prefix leaves them in place.
test("deleteCachePrefix clears every entry under a prefix that holds a character beyond U+FFFF", async () => {
	const store = await SqliteAuthCredentialStore.open(path.join(tempDir, "agent.db"));
	const keys = ["😀:", "😀:a", "😀:\u{10FFFF}", "😀", "😀;"];
	try {
		for (const key of keys) store.setCache(key, "value", Math.floor(Date.now() / 1000) + 3600);

		store.deleteCachePrefix("😀:");

		expect(keys.filter(key => store.getCache(key) !== null)).toEqual(["😀", "😀;"]);
	} finally {
		store.close();
	}
});

// If this regresses, each clear of a provider's sticky sessions or usage reports reads every cached entry.
test("deleteCachePrefix finds its entries through the cache key index", async () => {
	const dbPath = path.join(tempDir, "agent.db");
	const ran: { sql: string; params: SQLQueryBindings[] }[] = [];
	const prepare = Database.prototype.prepare;
	vi.spyOn(Database.prototype, "prepare").mockImplementation(function (this: Database, sql: string) {
		const statement = prepare.call(this, sql);
		const run = statement.run.bind(statement);
		statement.run = ((...params: SQLQueryBindings[]) => {
			ran.push({ sql, params });
			return run(...params);
		}) as typeof statement.run;
		return statement;
	} as typeof prepare);
	const store = await SqliteAuthCredentialStore.open(dbPath);
	try {
		store.setCache("sticky:a", "value", Math.floor(Date.now() / 1000) + 3600);
		ran.length = 0;
		store.deleteCachePrefix("sticky:");
	} finally {
		store.close();
	}
	vi.restoreAllMocks();

	using reader = new Database(dbPath, { readonly: true });
	const plans = ran.flatMap(({ sql, params }) =>
		(reader.query(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[]).map(row => row.detail),
	);
	expect(plans.some(detail => /\bINDEX sqlite_autoindex_cache_1 \(key>\? AND key<\?\)/.test(detail))).toBe(true);
	expect(plans.filter(detail => /^SCAN\b/.test(detail))).toEqual([]);
});
