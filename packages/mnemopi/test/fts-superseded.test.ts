import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { recall } from "@oh-my-pi/pi-mnemopi/core/beam/recall";
import { beamState } from "./helpers/Umnemopi1";

const LIVE = "live0000000000aa";
const QUERY = "vindral deployment runbook";
const LIVE_TEXT = `${QUERY} lives here`;
const RETIRED_TEXT = "vindral vindral vindral deployment deployment runbook runbook details";

function seed(db: Database, tier: "working" | "episodic", id: string, content: string): void {
	const time = new Date().toISOString();
	db.run(
		`INSERT INTO ${tier}_memory (id, content, source, timestamp, session_id, importance, scope)
		VALUES (?, ?, 'test', ?, 'bank-a', 0.5, 'bank')`,
		[id, content, time],
	);
}

function retire(db: Database, tier: "working" | "episodic", id: string, field: "superseded_by" | "valid_until"): void {
	const value = field === "superseded_by" ? LIVE : "2000-01-01T00:00:00.000Z";
	db.run(`UPDATE ${tier}_memory SET ${field} = ? WHERE id = ?`, [value, id]);
}

describe("retired memories do not occupy FTS candidate slots", () => {
	it.each(["superseded_by", "valid_until"] as const)(
		"linear recall filters a flood of rows retired via %s",
		async field => {
			using db = new Database(":memory:");
			const beam = beamState("bank-a", db);
			seed(db, "working", LIVE, LIVE_TEXT);
			// The unfiltered inner pool would be filled entirely with stronger but retired hits.
			for (let index = 0; index < 55; index++) {
				const id = `dead-${index}`;
				seed(db, "working", id, RETIRED_TEXT);
				retire(db, "working", id, field);
			}
			expect((await recall(beam, QUERY, 1, {})).map(hit => hit.id)).toEqual([LIVE]);
		},
	);
});
