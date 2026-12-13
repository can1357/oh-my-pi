import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import { conversationStorePath } from "@oh-my-pi/pi-ai/providers/antigravity-cli/conversation-store";

/** Open an agy-shaped WAL store with two recorded steps. The caller owns the database and directory. */
export function createAgyStore(dir: string, id: string): { file: string; db: Database } {
	const file = conversationStorePath(dir, id);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const db = new Database(file);
	db.run("PRAGMA journal_mode = wal");
	db.run("CREATE TABLE trajectory_meta (cascade_id TEXT, trajectory_id TEXT)");
	for (const table of ["steps", "parent_references", "gen_metadata", "executor_metadata"]) {
		db.run(`CREATE TABLE ${table} (idx INTEGER PRIMARY KEY, data TEXT)`);
		db.run(`INSERT INTO ${table} VALUES (0, '${table} 0'), (1, '${table} 1')`);
	}
	db.run("INSERT INTO trajectory_meta VALUES (?, ?)", [id, crypto.randomUUID()]);
	return { file, db };
}
