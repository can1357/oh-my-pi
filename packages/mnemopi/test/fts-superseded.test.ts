import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { ftsSearch, ftsSearchWorking } from "@oh-my-pi/pi-mnemopi/core/beam/helpers";
import { recall } from "@oh-my-pi/pi-mnemopi/core/beam/recall";
import { initBeam } from "@oh-my-pi/pi-mnemopi/core/beam/schema";
import { beamState } from "./helpers/Umnemopi1";

const LIVE = "live0000000000aa";
const DEAD = "dead0000000000bb";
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
	it.each([
		["superseded working", QUERY, LIVE_TEXT, RETIRED_TEXT, "superseded_by"],
		["expired working", QUERY, LIVE_TEXT, RETIRED_TEXT, "valid_until"],
		["superseded CJK fallback", "部署手册说明", "部署 手册", "部署 手册 说明", "superseded_by"],
	] as const)("filters %s candidates before LIMIT", (_name, query, live, dead, field) => {
		using db = new Database(":memory:");
		initBeam(db);
		seed(db, "working", LIVE, live);
		seed(db, "working", DEAD, dead);
		retire(db, "working", DEAD, field);
		for (const limit of [1, 20]) {
			expect(ftsSearchWorking(db, query, limit).map(hit => hit.id)).toEqual([LIVE]);
		}
	});

	it("filters superseded episodic candidates before LIMIT", () => {
		using db = new Database(":memory:");
		initBeam(db);
		seed(db, "episodic", LIVE, LIVE_TEXT);
		seed(db, "episodic", DEAD, RETIRED_TEXT);
		retire(db, "episodic", DEAD, "superseded_by");
		const row = db.query<{ rowid: number }, [string]>("SELECT rowid FROM episodic_memory WHERE id = ?").get(LIVE);
		expect(ftsSearch(db, QUERY, 1).map(hit => hit.rowid)).toEqual([row!.rowid]);
	});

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
