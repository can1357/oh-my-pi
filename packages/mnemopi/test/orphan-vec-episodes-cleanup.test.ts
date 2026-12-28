import { expect, it } from "bun:test";
import { BeamMemory } from "@oh-my-pi/pi-mnemopi/core/beam";
import { owned as closing } from "./helpers/Umnemopi1";

it.each(["skip", "overwrite", "replace-vector"] as const)(
	"import %s keeps vectors consistent with the episode rowid",
	mode => {
		using beam = closing(new BeamMemory({ sessionId: "import-session", dbPath: ":memory:" }));
		const { db } = beam;
		db.run("CREATE TABLE vec_episodes (rowid INTEGER PRIMARY KEY, embedding TEXT NOT NULL)");
		db.run(
			"INSERT INTO episodic_memory (rowid, id, content, source, timestamp, importance) VALUES (10, 'em-1', 'original', 'test', datetime('now'), 0.5)",
		);
		db.run("INSERT INTO vec_episodes (rowid, embedding) VALUES (10, '[0.1,0.2]')");
		const timestamp = "2026-05-11T00:00:00.000Z";
		beam.importFromDict(
			{
				version: 1,
				episodic_memory: [
					{
						id: "em-1",
						rowid: 10,
						content: "new content",
						source: "import",
						timestamp,
						session_id: beam.sessionId,
						scope: "session",
						importance: 0.7,
						created_at: timestamp,
					},
				],
				episodic_embeddings: mode === "replace-vector" ? [{ rowid: 10, embedding: [0.9, 0.1] }] : [],
			},
			mode !== "skip",
		);

		const [row] = db
			.query<{ rowid: number; content: string }, []>("SELECT rowid, content FROM episodic_memory")
			.all();
		const vectors = db.query("SELECT rowid FROM vec_episodes").all();
		if (mode === "skip") {
			expect(row).toEqual({ rowid: 10, content: "original" });
			expect(vectors).toEqual([{ rowid: 10 }]);
		} else {
			expect(row?.content).toBe("new content");
			expect(row?.rowid).not.toBe(10);
			expect(vectors).toEqual(mode === "overwrite" ? [] : [{ rowid: row?.rowid }]);
		}
	},
);
