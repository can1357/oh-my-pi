/** Integration: `SessionManager` driven by `RedisSessionStorage` over an in-memory Redis double. */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { createFakeRedis } from "../helpers/session-dirs-2";

// `path.resolve` makes the virtual dirs absolute on every platform: on Windows
// `/sessions/x` is drive-relative, and `SessionManager` resolves it when reopening.
const sessionRoot = path.resolve("/sessions");

async function setup(dir: string, redis = createFakeRedis()) {
	const storage = await RedisSessionStorage.create({ client: redis });
	const sessionDir = path.join(sessionRoot, dir);
	return { redis, storage, sessionDir };
}

async function createOnDisk(storage: RedisSessionStorage, sessionDir: string) {
	const manager = SessionManager.create("/cwd", sessionDir, storage);
	await manager.ensureOnDisk();
	const sessionFile = manager.getSessionFile();
	if (!sessionFile) throw new Error("Expected session file");
	return { manager, sessionFile };
}

describe("SessionManager + RedisSessionStorage", () => {
	it("persists appended messages into Redis, lists them, and reloads via open()", async () => {
		const { redis, storage, sessionDir } = await setup("proj");
		const files: string[] = [];
		for (const text of ["alpha", "beta"]) {
			const manager = SessionManager.create("/cwd", sessionDir, storage);
			manager.appendMessage({
				role: "assistant",
				provider: "anthropic",
				model: "claude-3-7-sonnet",
				content: [{ type: "text", text }],
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				},
				api: "anthropic-messages",
				stopReason: "stop",
				timestamp: Date.now(),
			});
			// `flush()` awaits the manager's persist chain; `drain()` the storage-level pending tail.
			await manager.flush();
			await storage.drain();
			await manager.close();
			const sessionFile = manager.getSessionFile();
			expect(sessionFile?.startsWith(sessionDir)).toBe(true);
			files.push(sessionFile as string);
		}

		// Title slot + header + message entry.
		const lines = (redis.strings.get(`omp:sessions:file:${files[0]}`) ?? "")
			.trim()
			.split("\n")
			.map(l => JSON.parse(l));
		expect(lines.map(l => l.type)).toEqual(["title", "session", "message"]);
		expect(lines[2].message).toMatchObject({ role: "assistant", content: [{ text: "alpha" }] });

		const sessions = await SessionManager.list("/cwd", sessionDir, storage);
		expect(sessions.map(s => s.path).sort()).toEqual([...files].sort());

		const reopened = await SessionManager.open(files[0], sessionDir, storage);
		expect(reopened.getLeafEntry()?.type).toBe("message");
		await reopened.close();
	});

	it("rejects a stale rewrite after another Redis storage appends", async () => {
		const { redis, storage, sessionDir } = await setup("shared");
		const { manager: first, sessionFile } = await createOnDisk(storage, sessionDir);

		const secondStorage = await RedisSessionStorage.create({ client: redis });
		const second = await SessionManager.open(sessionFile, sessionDir, secondStorage);
		second.appendMessage({ role: "user", content: "durable Redis peer turn", timestamp: Date.now() });
		await second.close();

		// The stale rewrite reads the key back, keeps the peer's turn, and publishes both.
		await first.rewriteEntries();
		await first.flush();
		const body = redis.strings.get(`omp:sessions:file:${sessionFile}`) ?? "";
		expect(body).toContain("durable Redis peer turn");
		expect(first.captureState().expectedDiskSize).toBe(Buffer.byteLength(body, "utf8"));
		await first.close();
	});

	it("does not count a session as resumable while its Redis removal is in flight", async () => {
		// remove() deletes the file key before the metadata HDEL; an exit-time resume hint read
		// while the HDEL is stalled would advertise a session whose content is already gone.
		const redis = createFakeRedis();
		const hdelStarted = Promise.withResolvers<void>();
		const allowHdel = Promise.withResolvers<void>();
		const hdel = redis.hdel.bind(redis);
		redis.hdel = async (key, ...fields) => {
			hdelStarted.resolve();
			await allowHdel.promise;
			return hdel(key, ...fields);
		};
		const { storage, sessionDir } = await setup("removing", redis);
		const { manager, sessionFile } = await createOnDisk(storage, sessionDir);
		expect(manager.isSessionConfirmedOnDisk()).toBe(true);

		const removal = manager.dropSession(sessionFile);
		await hdelStarted.promise;
		expect(redis.strings.has(`omp:sessions:file:${sessionFile}`)).toBe(false);
		expect(manager.isSessionConfirmedOnDisk()).toBe(false);

		allowHdel.resolve();
		await removal;
		expect(manager.isSessionConfirmedOnDisk()).toBe(false);
	});

	it("keeps a session unconfirmed after a Redis removal fails past its file delete", async () => {
		// remove() deletes the file key, then the metadata HDEL rejects: the rollback restores the
		// index entry, but the content is gone, so an exit-time resume hint must not offer it.
		const { redis, storage, sessionDir } = await setup("failed-removal");
		const { manager, sessionFile } = await createOnDisk(storage, sessionDir);
		redis.hdel = async () => {
			throw new Error("connection lost");
		};

		await expect(manager.dropSession(sessionFile)).rejects.toThrow("connection lost");
		expect(redis.strings.has(`omp:sessions:file:${sessionFile}`)).toBe(false);
		expect(storage.existsSync(sessionFile)).toBe(true);
		expect(manager.isSessionConfirmedOnDisk()).toBe(false);

		// An append extends whatever the backend holds, which no longer includes the header.
		const writer = storage.openWriter(sessionFile);
		await writer.append("{}\n");
		await writer.close();
		expect(manager.isSessionConfirmedOnDisk()).toBe(false);

		// A later full write replaces the content, so the backend confirms the path again.
		storage.writeTextSync(sessionFile, "rewritten\n");
		await storage.drain();
		expect(manager.isSessionConfirmedOnDisk()).toBe(true);
	});
});
