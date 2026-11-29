import { expect, it } from "bun:test";
import { initBeam } from "@oh-my-pi/pi-mnemopi/core/beam/schema";
import { openDatabase } from "@oh-my-pi/pi-mnemopi/db";
import { TempDir } from "@oh-my-pi/pi-utils";

it("repairs an obsolete FTS trigger and then opens without acquiring a write lock", () => {
	using dir = TempDir.createSync();
	const dbPath = dir.join("mnemopi.db");
	using peer = openDatabase(dbPath);
	initBeam(peer);
	peer.run("DROP TRIGGER wm_ai");
	peer.run(`CREATE TRIGGER wm_ai AFTER INSERT ON working_memory BEGIN
		INSERT INTO fts_working(id, content) VALUES (new.id, new.content);
	END`);
	initBeam(peer);
	peer.run("INSERT INTO working_memory (id, content, embed_text) VALUES ('m1', 'raw', 'cleaned')");

	using reader = openDatabase(dbPath);
	reader.run("PRAGMA busy_timeout = 0");
	peer.run("BEGIN IMMEDIATE");
	try {
		peer.run("INSERT INTO scratchpad (id, content) VALUES ('peer', 'writing')");
		initBeam(reader);
		expect(reader.query("SELECT content FROM fts_working WHERE id = 'm1'").get()).toEqual({ content: "cleaned" });
	} finally {
		peer.run("ROLLBACK");
	}
});
