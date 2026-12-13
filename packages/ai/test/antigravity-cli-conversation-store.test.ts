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
import { createAgyStore } from "./helpers/agy-store";

const digest = "a".repeat(64);
const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** An open agy-shaped WAL store, as while agy runs. */
function liveStore(): { dir: string; id: string; file: string; db: Database } {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-store-"));
	dirs.push(dir);
	const id = crypto.randomUUID();
	return { dir, id, ...createAgyStore(dir, id) };
}

/** Close the store as agy does on exit: SQLite checkpoints and unlinks `-wal`/`-shm`. */
function exitAgy(state: { file: string; db: Database }): void {
	// Apple's system SQLite keeps the sidecars by default; agy's does not.
	state.db.fileControl(constants.SQLITE_FCNTL_PERSIST_WAL, 0);
	state.db.close();
	expect(fs.existsSync(`${state.file}-wal`)).toBe(false);
	expect(fs.existsSync(`${state.file}-shm`)).toBe(false);
}

describe("agy conversation store after agy exits", () => {
	it("records a checkpoint without the WAL sidecars", () => {
		const state = liveStore();
		exitAgy(state);

		expect(readConversationCheckpoint(state.dir, state.id, digest)).toEqual({
			steps: 2,
			generations: 2,
			executions: 2,
		});
	});

	it("forks a checkpoint recorded while agy ran, without the WAL sidecars", () => {
		const state = liveStore();
		const checkpoint = readConversationCheckpoint(state.dir, state.id, digest);
		exitAgy(state);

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
