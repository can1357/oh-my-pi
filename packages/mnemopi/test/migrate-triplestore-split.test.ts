import { describe, expect, it } from "bun:test";
import { hasPendingMigration, migrate } from "@oh-my-pi/pi-mnemopi/core/migrations/e6-triplestore-split";
import { TripleStore } from "@oh-my-pi/pi-mnemopi/core/triples";
import { openDatabase } from "@oh-my-pi/pi-mnemopi/db";
import { TempDir } from "@oh-my-pi/pi-utils";
import { owned } from "./helpers/Umnemopi1";

const seed = (dbPath: string, rows: readonly (readonly [string, string, string, string, number])[]) => {
	using triples = owned(new TripleStore(dbPath));
	for (const [subject, predicate, object, source, confidence] of rows) {
		triples.conn.run(
			"INSERT INTO triples (subject, predicate, object, valid_from, source, confidence) VALUES (?, ?, ?, '2026-05-10', ?, ?)",
			[subject, predicate, object, source, confidence],
		);
	}
};

function annotations(dbPath: string) {
	using db = openDatabase(dbPath);
	return db.query("SELECT 1 FROM sqlite_master WHERE name = 'annotations'").get() === null
		? []
		: db.query("SELECT memory_id, kind, value, source, confidence FROM annotations ORDER BY id").all();
}

function pending(dbPath: string): boolean {
	using db = openDatabase(dbPath);
	return hasPendingMigration(db);
}

const ALICE = ["mem-1", "mentions", "Alice", "extraction", 0.9] as const;
const TEMPORAL = ["user", "prefers", "concise", "stated", 1] as const;
const noop = () => {};

describe("E6 triplestore split migration", () => {
	it("migrates annotation kinds and preserves original triples", () => {
		using dir = TempDir.createSync();
		const dbPath = dir.join("triples.db");
		seed(dbPath, [
			ALICE,
			["mem-1", "mentions", "Bob", "extraction", 0.9],
			["mem-1", "fact", "The user enjoys coffee", "test", 0.7],
			["mem-2", "occurred_on", "2026-01-15", "ingest", 1],
			["mem-3", "has_source", "tool:cron", "ingest", 1],
			TEMPORAL,
		]);
		expect(migrate({ dbPath, backup: false, logFn: noop })).toBe(5);
		using db = openDatabase(dbPath);
		expect(db.query("SELECT COUNT(*) AS count FROM triples").get()).toEqual({ count: 6 });
		expect(annotations(dbPath)).toEqual([
			{ memory_id: "mem-1", kind: "mentions", value: "Alice", source: "extraction", confidence: 0.9 },
			{ memory_id: "mem-1", kind: "mentions", value: "Bob", source: "extraction", confidence: 0.9 },
			{ memory_id: "mem-1", kind: "fact", value: "The user enjoys coffee", source: "test", confidence: 0.7 },
			{ memory_id: "mem-2", kind: "occurred_on", value: "2026-01-15", source: "ingest", confidence: 1 },
			{ memory_id: "mem-3", kind: "has_source", value: "tool:cron", source: "ingest", confidence: 1 },
		]);
	});

	it("reports pending changes only for new annotation rows and ignores duplicates", () => {
		using dir = TempDir.createSync();
		const dbPath = dir.join("triples.db");
		openDatabase(dbPath).close();
		const run = () => migrate(dbPath, false, false, noop);
		expect(pending(dbPath)).toBe(false);
		expect(run()).toBe(0);
		seed(dbPath, [TEMPORAL]);
		expect(pending(dbPath)).toBe(false);
		expect(run()).toBe(0);
		seed(dbPath, [ALICE, ALICE]);
		expect(pending(dbPath)).toBe(true);
		expect(run()).toBe(1);
		expect(pending(dbPath)).toBe(false);
		expect(run()).toBe(0);
		seed(dbPath, [["mem-1", "mentions", "Bob", "extraction", 0.9]]);
		expect(run()).toBe(1);
		expect(annotations(dbPath)).toMatchObject([{ value: "Alice" }, { value: "Bob" }]);
	});

	it("reports dry-run counts and writes a backup once when requested", async () => {
		using dir = TempDir.createSync();
		const dbPath = dir.join("triples.db");
		const backupPath = `${dbPath}.pre_e6_backup`;
		seed(dbPath, [ALICE]);
		expect(migrate({ dbPath, dryRun: true, backup: false, logFn: noop })).toBe(1);
		expect(annotations(dbPath)).toEqual([]);
		expect(await Bun.file(backupPath).exists()).toBe(false);

		const run = () => migrate({ dbPath, backup: true, logFn: noop });
		expect(run()).toBe(1);
		expect(await Bun.file(backupPath).exists()).toBe(true);
		await Bun.write(backupPath, "sentinel");
		seed(dbPath, [["mem-2", "mentions", "Carol", "extraction", 0.8]]);
		expect(run()).toBe(1);
		expect(await Bun.file(backupPath).text()).toBe("sentinel");
	});
});
