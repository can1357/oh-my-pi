import { constants, Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	conversationStorePath,
	forkConversation,
	readConversationCheckpoint,
} from "../src/providers/antigravity-cli/conversation-store";

const digest = "a".repeat(64);
const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A closed agy-shaped WAL store: agy exited, so SQLite checkpointed and unlinked `-wal`/`-shm`. */
function closedStore(): { dir: string; id: string; file: string } {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-store-"));
	dirs.push(dir);
	const id = crypto.randomUUID();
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
	// Apple's system SQLite keeps the sidecars by default; agy's does not.
	db.fileControl(constants.SQLITE_FCNTL_PERSIST_WAL, 0);
	db.close();
	return { dir, id, file };
}

describe("agy conversation store after agy exits", () => {
	it("records a checkpoint and forks it without the WAL sidecars", () => {
		const state = closedStore();
		expect(fs.existsSync(`${state.file}-wal`)).toBe(false);
		expect(fs.existsSync(`${state.file}-shm`)).toBe(false);

		const checkpoint = readConversationCheckpoint(state.dir, state.id, digest);
		expect(checkpoint).toEqual({ steps: 2, generations: 2, executions: 2 });
		const forkId = forkConversation(state.dir, state.id, checkpoint, digest);

		const fork = new Database(conversationStorePath(state.dir, forkId), { readonly: true });
		try {
			expect(fork.query("SELECT data FROM steps ORDER BY idx").all()).toEqual([
				{ data: "steps 0" },
				{ data: "steps 1" },
			]);
			expect(fork.query("SELECT cascade_id FROM trajectory_meta").get()).toEqual({ cascade_id: forkId });
		} finally {
			fork.close();
		}
	});
});
