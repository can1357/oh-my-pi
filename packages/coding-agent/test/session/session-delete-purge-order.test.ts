import { afterEach, describe, expect, it, vi } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { isEnoent } from "@oh-my-pi/pi-utils";

const sessionId = "purge-order-session";
const marker = "delete-me-marker";
let tempDir: string;

function column(dbPath: string, sql: string): unknown[] {
	const db = new Database(dbPath);
	try {
		return db
			.query(sql)
			.values()
			.map(row => row[0]);
	} finally {
		db.close();
	}
}

/** Seeds history/stats stores holding one row for the session and one unrelated row each. */
async function setup() {
	tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-delete-purge-order-"));
	const sessionPath = path.join(tempDir, `20260101_${sessionId}.jsonl`);
	const keepPath = path.join(tempDir, "keep.jsonl");
	const dbs = { historyDbPath: path.join(tempDir, "history.db"), statsDbPath: path.join(tempDir, "stats.db") };
	const history = new Database(dbs.historyDbPath);
	history.run("CREATE TABLE history (id INTEGER PRIMARY KEY AUTOINCREMENT, prompt TEXT NOT NULL, session_id TEXT)");
	history.run("INSERT INTO history (prompt, session_id) VALUES (?, ?), ('other prompt', 'other-session')", [
		marker,
		sessionId,
	]);
	history.close();
	const stats = new Database(dbs.statsDbPath);
	stats.run("CREATE TABLE messages (session_file TEXT NOT NULL)");
	stats.run("INSERT INTO messages (session_file) VALUES (?), (?)", [sessionPath, keepPath]);
	stats.close();

	const content = [
		{ type: "session", id: sessionId, timestamp: "2025-01-01T00:00:00Z", cwd: tempDir },
		{ type: "message", id: "m1", message: { role: "user", content: marker } },
	]
		.map(entry => `${JSON.stringify(entry)}\n`)
		.join("");
	const stores = () => ({
		history: column(dbs.historyDbPath, "SELECT prompt FROM history ORDER BY id"),
		stats: column(dbs.statsDbPath, "SELECT session_file FROM messages ORDER BY rowid"),
	});
	return { sessionPath, keepPath, dbs, content, stores };
}

/** Backend whose first removal fails and whose body vanishes once removal succeeds. */
function failOnceRemoveBackend(sessionPath: string, initial: string): SessionStorageBackend {
	let content = initial;
	let removals = 0;
	const unexpected = () => Promise.reject(new Error("unexpected backend call"));
	return {
		init: () => Promise.resolve(),
		loadIndex: () => Promise.resolve([{ path: sessionPath, size: Buffer.byteLength(content), mtimeMs: 1 }]),
		readFull: target =>
			Promise.resolve(target === sessionPath && content !== "" ? { text: content, title: undefined } : null),
		readSlices: () => Promise.resolve(["", "", undefined]),
		writeFull: unexpected,
		append: unexpected,
		updateSessionTitle: unexpected,
		truncate: unexpected,
		move: unexpected,
		remove: () => {
			if (++removals === 1) return Promise.reject(new Error("backend removal failed"));
			content = "";
			return Promise.resolve();
		},
	};
}

describe("deleteSessionWithArtifacts purge order", () => {
	afterEach(async () => {
		vi.restoreAllMocks();
		if (tempDir) await fsp.rm(tempDir, { recursive: true, force: true });
	});

	it.each([
		{
			label: "transcript unlink",
			error: "permission denied",
			async create(sessionPath: string, content: string): Promise<SessionStorage> {
				await Bun.write(sessionPath, content);
				const storage = new FileSessionStorage();
				const denied = Object.assign(new Error("permission denied"), { code: "EACCES" });
				vi.spyOn(storage, "unlink").mockRejectedValueOnce(denied);
				return storage;
			},
		},
		{
			label: "indexed backend removal",
			error: "backend removal failed",
			async create(sessionPath: string, content: string): Promise<SessionStorage> {
				const storage = new IndexedSessionStorage(failOnceRemoveBackend(sessionPath, content));
				await storage.initialize();
				return storage;
			},
		},
	])("keeps history and stats when $label fails, then purges them once it succeeds", async ({ error, create }) => {
		const { sessionPath, keepPath, dbs, content, stores } = await setup();
		const storage = await create(sessionPath, content);

		await expect(storage.deleteSessionWithArtifacts(sessionPath, dbs)).rejects.toThrow(error);
		expect(storage.existsSync(sessionPath)).toBe(true);
		expect(await storage.readText(sessionPath)).toContain(sessionId);
		expect(stores()).toEqual({ history: [marker, "other prompt"], stats: [sessionPath, keepPath] });

		await storage.deleteSessionWithArtifacts(sessionPath, dbs);
		expect(storage.existsSync(sessionPath)).toBe(false);
		expect(stores()).toEqual({ history: ["other prompt"], stats: [keepPath] });
	});

	it("still clears stats for an already-missing transcript and reports that the file is gone", async () => {
		const { sessionPath, keepPath, dbs, stores } = await setup();
		const artifactsDir = sessionPath.slice(0, -".jsonl".length);
		await Bun.write(path.join(artifactsDir, "artifact.txt"), "keep me");

		const thrown = await new FileSessionStorage().deleteSessionWithArtifacts(sessionPath, dbs).catch(err => err);
		expect(isEnoent(thrown)).toBe(true);
		expect(fs.existsSync(artifactsDir)).toBe(true);
		// The id cannot be read from a missing transcript, so history stays.
		expect(stores()).toEqual({ history: [marker, "other prompt"], stats: [keepPath] });
	});
});
