import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import { recordSessionTitle } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { getHistoryDbPath, openSqliteDatabaseSync } from "@oh-my-pi/pi-utils";
import { useTempAgentDir } from "../helpers/session-dirs-3";

/**
 * A peer process quarantining a corrupt history.db unlinks it and recreates a store at the same
 * path while this process's index connection stays cached. Cached on the path alone it stays on
 * the unlinked inode, and titles written after the recovery land nowhere a reader can see.
 */
describe.skipIf(process.platform === "win32")("session index across a peer's store quarantine", () => {
	useTempAgentDir("omp-index-quarantine-");

	it("writes a title visible to a fresh reader after another process recreated history.db", () => {
		const dbPath = getHistoryDbPath();
		recordSessionTitle("session-a", "before quarantine");
		// Corrupt and recover the store the way a peer's opener does, without touching our connection.
		fs.writeFileSync(dbPath, "definitely not a sqlite database");
		for (const suffix of ["-wal", "-shm"]) fs.rmSync(`${dbPath}${suffix}`, { force: true });
		const recover = (db: Database) => {
			db.run("PRAGMA journal_mode=WAL");
			return db;
		};
		openSqliteDatabaseSync(dbPath, recover, { recoverCorruption: true }).close();
		expect(fs.readdirSync(path.dirname(dbPath)).some(name => name.startsWith("history.db.corrupt-"))).toBe(true);

		recordSessionTitle("session-b", "after quarantine");

		using reader = new Database(dbPath);
		const row = reader
			.query<{ title: string }, [string]>("SELECT title FROM session_titles WHERE session_id = ?")
			.get("session-b");
		expect(row?.title).toBe("after quarantine");
	});
});
