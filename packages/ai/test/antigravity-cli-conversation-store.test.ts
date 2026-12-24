import { constants, Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	appendLedger,
	configureAgyConversationSweep,
	conversationStorePath,
	forkConversation,
	isConversationAtCheckpoint,
	readConversationCheckpoint,
	readLedger,
	sweepConversations,
} from "../src/providers/antigravity-cli/conversation-store";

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
	return { dir, id, file, db };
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

		const forkId = forkConversation(state.dir, state.id, state.dir, { checkpoint, digest });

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

describe("agy conversation ledger", () => {
	const entry = (digest: string) => ({ digest, role: "user" as const });

	it("keeps reading records appended after a torn one", () => {
		const state = liveStore();
		exitAgy(state);
		appendLedger(state.dir, state.id, { entries: [entry("a")], developers: [] }, 0);
		// An append interrupted mid-write, then a full re-record after it.
		fs.appendFileSync(`${state.file}.ledger`, '{"at":1,"entries":[{"digest":"x"');
		appendLedger(state.dir, state.id, { entries: [entry("a"), entry("b")], developers: [] }, 0);
		appendLedger(
			state.dir,
			state.id,
			{ entries: [entry("a"), entry("b"), entry("c")], developers: [], pendingToolCallId: "call" },
			2,
		);

		expect(readLedger(state.dir, state.id)).toEqual({
			entries: [entry("a"), entry("b"), entry("c")],
			developers: [],
			pendingToolCallId: "call",
		});
	});

	it("round-trips ownerSessionId across incremental appends and resets on an ownerless at=0 rewrite", () => {
		const state = liveStore();
		exitAgy(state);
		appendLedger(state.dir, state.id, { entries: [entry("a")], developers: [], ownerSessionId: "sess-1" }, 0);
		appendLedger(
			state.dir,
			state.id,
			{ entries: [entry("a"), entry("b")], developers: [], ownerSessionId: "sess-1" },
			1,
		);

		expect(readLedger(state.dir, state.id)).toEqual({
			entries: [entry("a"), entry("b")],
			developers: [],
			pendingToolCallId: undefined,
			ownerSessionId: "sess-1",
		});

		appendLedger(state.dir, state.id, { entries: [entry("c")], developers: [] }, 0);
		expect(readLedger(state.dir, state.id)).toEqual({
			entries: [entry("c")],
			developers: [],
			pendingToolCallId: undefined,
		});
	});

	it("detects whether a store still sits cleanly at a recorded checkpoint", () => {
		const state = liveStore();
		const checkpoint = readConversationCheckpoint(state.dir, state.id, digest);
		expect(isConversationAtCheckpoint(state.dir, state.id, { checkpoint, digest })).toBe(true);

		// A trailing row written by a later or failed prompt invalidates in-place reuse.
		state.db.run("INSERT INTO steps VALUES (2, 'dirty failed input')");
		exitAgy(state);
		expect(isConversationAtCheckpoint(state.dir, state.id, { checkpoint, digest })).toBe(false);
	});
});

describe("agy conversation sweep", () => {
	const DAY_MS = 24 * 60 * 60 * 1000;

	function store(geminiDir: string, ageMs: number, now: number): string {
		const id = crypto.randomUUID();
		const file = conversationStorePath(geminiDir, id);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		new Database(file).close();
		fs.writeFileSync(`${file}.ledger`, "");
		const time = new Date(now - ageMs);
		fs.utimesSync(file, time, time);
		fs.utimesSync(`${file}.ledger`, time, time);
		return file;
	}

	it("deletes conversations idle for 14 days in every account, at most once a day", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-sweep-"));
		dirs.push(root);
		const now = Date.now();
		const idle = store(path.join(root, "a"), 15 * DAY_MS, now);
		const recent = store(path.join(root, "b"), 13.5 * DAY_MS, now);

		await sweepConversations(root, now);
		expect(fs.existsSync(idle)).toBe(false);
		expect(fs.existsSync(`${idle}.ledger`)).toBe(false);
		expect(fs.existsSync(recent)).toBe(true);

		// Idle past 14 days by now, but the day since the last sweep has not passed.
		await sweepConversations(root, now + 0.75 * DAY_MS);
		expect(fs.existsSync(recent)).toBe(true);
	});

	it("keeps every conversation while the sweep is turned off", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-sweep-"));
		dirs.push(root);
		const now = Date.now();
		const idle = store(path.join(root, "a"), 15 * DAY_MS, now);
		configureAgyConversationSweep(false);
		try {
			await sweepConversations(root, now);
		} finally {
			configureAgyConversationSweep(true);
		}
		expect(fs.existsSync(idle)).toBe(true);
	});
});
