import type { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { initBeam } from "@oh-my-pi/pi-mnemopi/core/beam/schema";
import { openDatabase } from "@oh-my-pi/pi-mnemopi/db";
import { TempDir } from "@oh-my-pi/pi-utils";

/** A replace runs no delete trigger, so it leaves the replaced row's postings in `fts_facts`. */
const EARLIER_STORE_FACT = `INSERT OR REPLACE INTO facts
	(fact_id, session_id, subject, predicate, object, timestamp, source_msg_id, confidence)
	VALUES ('fact-1', 'session-a', 'service', 'uses', ?, NULL, 'wm-1', 0.7)`;

function matches(db: Database, word: string): number[] {
	return db
		.query<{ rowid: number }, [string]>("SELECT rowid FROM fts_facts WHERE fts_facts MATCH ?")
		.all(word)
		.map(row => row.rowid);
}

function integrityCheck(db: Database): void {
	db.run("INSERT INTO fts_facts(fts_facts, rank) VALUES ('integrity-check', 1)");
}

interface ReplacedFact {
	live: number;
	/** The row the second store replaced, whose "amber" postings the index keeps. */
	replaced: number;
}

function replaceFact(db: Database): ReplacedFact {
	using store = db.prepare(EARLIER_STORE_FACT);
	using rowid = db.prepare<{ rowid: number }, []>("SELECT rowid FROM facts WHERE fact_id = 'fact-1'");
	store.run("amber lantern");
	const replaced = rowid.get()?.rowid ?? -1;
	store.run("violet kettle");
	const fact = { live: rowid.get()?.rowid ?? -1, replaced };
	expect(matches(db, "amber")).toEqual([fact.replaced]);
	expect(() => integrityCheck(db)).toThrow();
	return fact;
}

function expectRepaired(db: Database, fact: ReplacedFact): void {
	integrityCheck(db);
	expect({ amber: matches(db, "amber"), violet: matches(db, "violet") }).toEqual({ amber: [], violet: [fact.live] });
}

/** A store at the current schema whose facts index was never rebuilt, as an open that found the lock held left it. */
function makeUnrebuiltStore(db: Database): ReplacedFact {
	initBeam(db);
	db.run("DELETE FROM beam_meta");
	return replaceFact(db);
}

describe("a facts full-text index that holds postings of replaced facts", () => {
	// If this regresses, a store whose facts were stored again by the earlier writer keeps finding them by words they
	// no longer hold, and FTS5's integrity check of the facts index fails.
	it("is rebuilt at the next open of a store the earlier schema and writer left", () => {
		using dir = TempDir.createSync("mnemopi-facts-repair-");
		const dbPath = dir.join("mnemopi.db");
		let fact: ReplacedFact;
		{
			using earlier = openDatabase(dbPath);
			initBeam(earlier);
			earlier.run("DROP TABLE IF EXISTS beam_meta");
			fact = replaceFact(earlier);
		}

		using db = openDatabase(dbPath);
		initBeam(db);

		expectRepaired(db, fact);
	});

	// If this regresses, every open rebuilds the facts index again, holding the write lock for a time that grows with
	// the number of facts.
	it("is not rebuilt again at a later open", () => {
		using dir = TempDir.createSync("mnemopi-facts-repair-");
		const dbPath = dir.join("mnemopi.db");
		{
			using first = openDatabase(dbPath);
			const fact = makeUnrebuiltStore(first);
			initBeam(first);
			expectRepaired(first, fact);
			// Postings that only a rebuild removes.
			replaceFact(first);
		}

		using db = openDatabase(dbPath);
		initBeam(db);

		expect(matches(db, "amber")).not.toEqual([]);
	});

	// If this regresses, opening a store waits on another process's write for the rebuild, or never rebuilds it.
	it("is skipped without waiting while another connection holds the write lock, and rebuilt once it is free", () => {
		using dir = TempDir.createSync("mnemopi-facts-repair-");
		const dbPath = dir.join("mnemopi.db");
		using db = openDatabase(dbPath);
		const fact = makeUnrebuiltStore(db);
		using writer = openDatabase(dbPath);
		writer.run("BEGIN IMMEDIATE");
		try {
			const started = performance.now();
			initBeam(db);
			expect(performance.now() - started).toBeLessThan(1_000);
			// The integrity check is a write, so under the held lock only a read shows the index as it was.
			expect(matches(db, "amber")).toEqual([fact.replaced]);
		} finally {
			writer.run("ROLLBACK");
		}

		initBeam(db);

		expectRepaired(db, fact);
	}, 30_000);

	// If this regresses, a rebuild that fails (here: the disk is full) records that it ran, so no later open repairs the
	// index, or the store no longer opens.
	it("records no rebuild when the rebuild fails, and is rebuilt at a later open", () => {
		using dir = TempDir.createSync("mnemopi-facts-repair-");
		const dbPath = dir.join("mnemopi.db");
		using db = openDatabase(dbPath);
		const fact = makeUnrebuiltStore(db);
		// Facts the index lacks, so its rebuild needs pages the store does not have yet.
		db.run("DROP TRIGGER facts_ai");
		using insert = db.prepare(
			"INSERT INTO facts (fact_id, session_id, subject, predicate, object) VALUES (?, 'session-a', 'team', 'keeps', ?)",
		);
		db.transaction(() => {
			for (let i = 0; i < 2_000; i++) insert.run(`unindexed-${i}`, `pewter compass ${i}`);
		})();
		db.run(`CREATE TRIGGER facts_ai AFTER INSERT ON facts BEGIN
			INSERT INTO fts_facts(rowid, subject, predicate, object) VALUES (new.rowid, new.subject, new.predicate, new.object);
		END`);
		const { page_count } = db.query<{ page_count: number }, []>("PRAGMA page_count").get() ?? { page_count: 0 };
		db.run(`PRAGMA max_page_count = ${page_count}`);

		initBeam(db);
		expect(matches(db, "amber")).toEqual([fact.replaced]);

		db.run("PRAGMA max_page_count = 1073741823");
		initBeam(db);

		expectRepaired(db, fact);
	});

	// If this regresses, an open whose record of the rebuild cannot be written changes the index anyway, so the rebuild
	// and its record no longer succeed or fail together.
	it("keeps the index as it was when the record of the rebuild cannot be written", () => {
		using dir = TempDir.createSync("mnemopi-facts-repair-");
		const dbPath = dir.join("mnemopi.db");
		using db = openDatabase(dbPath);
		const fact = makeUnrebuiltStore(db);
		db.run(
			"CREATE TEMP TRIGGER block_rebuild_record BEFORE INSERT ON beam_meta BEGIN SELECT RAISE(ABORT, 'blocked record'); END",
		);

		initBeam(db);
		expect(matches(db, "amber")).toEqual([fact.replaced]);

		db.run("DROP TRIGGER block_rebuild_record");
		initBeam(db);

		expectRepaired(db, fact);
	});
});
