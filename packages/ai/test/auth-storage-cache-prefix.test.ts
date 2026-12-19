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

// If this regresses, clearing a provider's cached entries on a UTF-16 database leaves them in place.
test("deleteCachePrefix clears every entry under a prefix on a UTF-16 database", () => {
	const db = new Database(":memory:");
	db.run('PRAGMA encoding = "UTF-16le"');
	const store = new SqliteAuthCredentialStore(db);
	const keys = ["sticky:a", "sticky:", "😀:a", "sticky", "sticky;", "usage:a", "😀", "😀;"];
	try {
		for (const key of keys) store.setCache(key, "value", Math.floor(Date.now() / 1000) + 3600);

		store.deleteCachePrefix("sticky:");
		store.deleteCachePrefix("😀:");

		expect(keys.filter(key => store.getCache(key) !== null)).toEqual(["sticky", "sticky;", "usage:a", "😀", "😀;"]);
	} finally {
		store.close();
	}
});

// If this regresses, each clear of a provider's sticky sessions or usage reports reads every cached entry.
test("deleteCachePrefix finds its entries through the cache key index", () => {
	const db = new Database(":memory:");
	const prepare = vi.spyOn(db, "prepare");
	const store = new SqliteAuthCredentialStore(db);
	try {
		store.setCache("sticky:a", "value", Math.floor(Date.now() / 1000) + 3600);
		const statements = prepare.mock.results.flatMap((result, index) =>
			result.type === "return" ? [{ sql: prepare.mock.calls[index][0], run: vi.spyOn(result.value, "run") }] : [],
		);

		store.deleteCachePrefix("sticky:");

		const plans = statements.flatMap(({ sql, run }) =>
			run.mock.calls.flatMap(params =>
				db
					.query<{ detail: string }, SQLQueryBindings[]>(`EXPLAIN QUERY PLAN ${sql}`)
					.all(...params)
					.map(row => row.detail),
			),
		);
		expect(plans.some(detail => /\bINDEX sqlite_autoindex_cache_1 \(key>\? AND key<\?\)/.test(detail))).toBe(true);
		expect(plans.filter(detail => /^SCAN\b/.test(detail))).toEqual([]);
	} finally {
		store.close();
	}
});
