import { describe, expect, it } from "bun:test";

import { initBeam } from "@oh-my-pi/pi-mnemopi/core/beam";
import { remember } from "@oh-my-pi/pi-mnemopi/core/beam/store";
import type { BeamMemoryState } from "@oh-my-pi/pi-mnemopi/core/beam/types";
import { openDatabase } from "@oh-my-pi/pi-mnemopi/db";
import { beamState, owned as closing } from "./helpers/Umnemopi1";

const SESSION = "session-a";
// A row as SQLite's `.recover` rebuilds one: a page of an fts5 index read back as a working_memory
// record, with that page's rowid ((10 << 37) + 1, segment 10 page 1) and a NULL id.
const RECOVERED_ROWID = 10 * 2 ** 37 + 1;
// A rowid a JS number cannot hold: 2^53 + 1 reads back as 2^53 unless it stays text.
const HUGE_ROWID = "9007199254740993";

function addMemory(state: BeamMemoryState, id: string, timestamp: string): void {
	state.db
		.prepare("INSERT INTO working_memory (id, content, source, timestamp, session_id) VALUES (?, ?, 'test', ?, ?)")
		.run(id, `content of ${id}`, timestamp, SESSION);
}

/** A recovered row: a rowid, content, this session, and the timestamp `.recover` left (none by default). */
function addRecoveredRow(state: BeamMemoryState, rowid: number | string, timestamp: string | null = null): void {
	state.db.run(`INSERT INTO working_memory (rowid, content, timestamp, session_id) VALUES (${rowid}, ?, ?, ?)`, [
		"an fts5 index page read back as a memory",
		timestamp,
		SESSION,
	]);
}

function ids(state: BeamMemoryState): (string | null)[] {
	return (state.db.query("SELECT id FROM working_memory ORDER BY rowid").all() as { id: string | null }[]).map(
		row => row.id,
	);
}

function searchIds(state: BeamMemoryState): (string | null)[] {
	return (state.db.query("SELECT id FROM fts_working ORDER BY rowid").all() as { id: string | null }[]).map(
		row => row.id,
	);
}

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();

describe("working-memory trim with recovered NULL ids", () => {
	it.each([false, true])("keeps only newest rows when the recovered row is recent: %s", recent => {
		using db = closing(openDatabase(":memory:"));
		initBeam(db);
		const state = beamState(SESSION, db, { workingMemoryLimit: 2 });
		for (const [index, id] of ["wm-1", "wm-2", "wm-3"].entries()) addMemory(state, id, hoursAgo(3 - index));
		// NULL in the keep set used to make id NOT IN (...) false for every row.
		addRecoveredRow(state, RECOVERED_ROWID, recent ? hoursAgo(0.5) : null);
		const kept = remember(state, "the write that runs the trim");
		expect(ids(state)).toEqual([recent ? null : "wm-3", kept]);
	});

	it.each([RECOVERED_ROWID, HUGE_ROWID])(
		"expires recovered row %s by exact rowid and purges only its artifacts",
		rowid => {
			using db = closing(openDatabase(":memory:"));
			initBeam(db);
			const state = beamState(SESSION, db);
			addMemory(state, "wm-old", hoursAgo(72));
			addRecoveredRow(state, rowid, hoursAgo(72));
			addRecoveredRow(state, RECOVERED_ROWID + 1, hoursAgo(1));
			db.run("INSERT INTO memory_embeddings (memory_id, embedding_json, model) VALUES ('wm-old', '[1,0]', 'test')");
			db.run("INSERT INTO annotations (memory_id, kind, value) VALUES ('wm-old', 'occurred_on', '2026-01-01')");
			const kept = remember(state, "the write that runs the trim");
			expect(ids(state)).toEqual([null, kept]);
			expect(searchIds(state)).toEqual([null, kept]);
			expect(db.query("SELECT 1 FROM memory_embeddings WHERE memory_id = 'wm-old'").get()).toBeNull();
			expect(db.query("SELECT 1 FROM annotations WHERE memory_id = 'wm-old'").get()).toBeNull();
		},
	);
});
