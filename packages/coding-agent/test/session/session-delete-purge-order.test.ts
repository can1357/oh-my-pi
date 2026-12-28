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
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage, type SqlSessionStorageClient } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { isEnoent } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { createFakeRedis } from "../helpers/session-dirs-2";

const sessionId = "purge-order-session";
const marker = "delete-me-marker";
let tempDir: string;
const sqlClients: SQL[] = [];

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
		readFull: target => Promise.resolve(target === sessionPath && content !== "" ? content : null),
		readSlices: () => Promise.resolve(["", ""]),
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

/** Real SQLite-backed store whose DELETE rejects when `failDeletePath.current` matches the bound path. */
async function createFailingSqlStorage(failDeletePath: { current: string | undefined }) {
	const raw = new SQL("sqlite::memory:");
	sqlClients.push(raw);
	const client: SqlSessionStorageClient = {
		options: raw.options,
		unsafe(query, values) {
			const target = failDeletePath.current;
			if (target !== undefined && query.startsWith("DELETE") && values?.[0] === target) {
				return Promise.reject(new Error(`sql delete failed for ${target}`));
			}
			return raw.unsafe(query, values);
		},
		transaction(callback) {
			return raw.transaction(tx => callback(tx));
		},
	};
	return { raw, storage: await SqlSessionStorage.create({ client }) };
}

describe("deleteSessionWithArtifacts purge order", () => {
	afterEach(async () => {
		vi.restoreAllMocks();
		await Promise.all(sqlClients.splice(0).map(client => client.end()));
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

	it("keeps history, stats and every row when SQL removal fails on an artifact, then purges them once it succeeds", async () => {
		const { sessionPath, keepPath, dbs, content, stores } = await setup();
		const artifactPath = path.join(sessionPath.slice(0, -".jsonl".length), "artifact.txt");
		const { raw, storage } = await createFailingSqlStorage({ current: undefined });
		await storage.writeText(sessionPath, content);
		await storage.writeText(artifactPath, "artifact");
		const stored = () => raw.unsafe("SELECT path FROM omp_session_files ORDER BY path");

		await raw.unsafe(
			`CREATE TRIGGER reject_artifact_delete BEFORE DELETE ON omp_session_files ` +
				`WHEN OLD.path = '${artifactPath}' BEGIN SELECT RAISE(ABORT, 'sql delete failed'); END`,
		);
		await expect(storage.deleteSessionWithArtifacts(sessionPath, dbs)).rejects.toThrow("sql delete failed");
		expect(await stored()).toEqual([{ path: sessionPath }, { path: artifactPath }]);
		expect(await storage.readText(sessionPath)).toContain(marker);
		expect(stores()).toEqual({ history: [marker, "other prompt"], stats: [sessionPath, keepPath] });

		await raw.unsafe("DROP TRIGGER reject_artifact_delete");
		await storage.deleteSessionWithArtifacts(sessionPath, dbs);
		expect(await stored()).toEqual([]);
		expect(stores()).toEqual({ history: ["other prompt"], stats: [keepPath] });
	});

	it("keeps history, stats and a live session when SQL removal fails before deleting the transcript row", async () => {
		const { sessionPath, keepPath, dbs, content, stores } = await setup();
		const artifactPath = path.join(sessionPath.slice(0, -".jsonl".length), "artifact.txt");
		const failDeletePath: { current: string | undefined } = { current: undefined };
		const { storage } = await createFailingSqlStorage(failDeletePath);
		await storage.writeText(sessionPath, content);
		await storage.writeText(artifactPath, "artifact");

		failDeletePath.current = sessionPath;
		await expect(storage.deleteSessionWithArtifacts(sessionPath, dbs)).rejects.toThrow("sql delete failed");
		expect(stores()).toEqual({ history: [marker, "other prompt"], stats: [sessionPath, keepPath] });

		const reopened = await SessionManager.open(sessionPath, tempDir, storage, {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		try {
			expect(reopened.getSessionId()).toBe(sessionId);
			expect(await storage.readText(sessionPath)).toContain(marker);
		} finally {
			await reopened.close();
		}
	});

	it("purges history and stats when Redis removal deletes file keys and then fails on metadata", async () => {
		const { sessionPath, keepPath, dbs, content, stores } = await setup();
		const artifactPath = path.join(sessionPath.slice(0, -".jsonl".length), "artifact.txt");
		const redis = createFakeRedis();
		const storage = await RedisSessionStorage.create({ client: redis });
		await storage.writeText(sessionPath, content);
		await storage.writeText(artifactPath, "artifact");

		redis.failNext("hdel", new Error("redis hdel failed"));
		await expect(storage.deleteSessionWithArtifacts(sessionPath, dbs)).rejects.toThrow("redis hdel failed");
		expect(redis.strings.size).toBe(0);
		expect([...redis.hashes.values()].some(hash => hash.has(sessionPath))).toBe(true);
		expect(stores()).toEqual({ history: ["other prompt"], stats: [keepPath] });

		await storage.deleteSessionWithArtifacts(sessionPath, dbs);
		expect([...redis.hashes.values()].every(hash => hash.size === 0)).toBe(true);
		expect(stores()).toEqual({ history: ["other prompt"], stats: [keepPath] });
	});

	it("keeps history, stats and a live session when Redis removal fails before deleting file keys", async () => {
		const { sessionPath, keepPath, dbs, content, stores } = await setup();
		const artifactPath = path.join(sessionPath.slice(0, -".jsonl".length), "artifact.txt");
		const redis = createFakeRedis();
		const storage = await RedisSessionStorage.create({ client: redis });
		await storage.writeText(sessionPath, content);
		await storage.writeText(artifactPath, "artifact");

		redis.failNext("del", new Error("redis del failed"));
		await expect(storage.deleteSessionWithArtifacts(sessionPath, dbs)).rejects.toThrow("redis del failed");
		expect(stores()).toEqual({ history: [marker, "other prompt"], stats: [sessionPath, keepPath] });

		const reopened = await SessionManager.open(sessionPath, tempDir, storage, {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		try {
			expect(reopened.getSessionId()).toBe(sessionId);
			expect(await storage.readText(sessionPath)).toContain(marker);
		} finally {
			await reopened.close();
		}
	});
});
