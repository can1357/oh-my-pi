/**
 * `SessionManager.moveTo` on session storages whose keys are not local files. The memory storage, SQLite and a
 * Redis double always run; PostgreSQL and Redis run when `OMP_TEST_SQL_POSTGRES_URL` or `OMP_TEST_REDIS_URL`
 * names a server. Each case uses a table, key prefix or double of its own.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	RedisSessionStorage,
	type RedisSessionStorageClient,
} from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MemorySessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	type SqlSessionStorageAdapter,
	SqlSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getConfigRootDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { RedisClient, SQL } from "bun";
import { createFakeRedis } from "../helpers/session-dirs-2";
import { makeAssistantMessage } from "./helpers";

interface Store {
	storage: SessionStorage;
	/** Another storage over the same backend, as a later process opens it: it reads only what the backend holds. */
	reopen(): Promise<SessionStorage>;
	close(): Promise<void>;
}

const uniqueName = (): string => Bun.randomUUIDv7().replaceAll("-", "").slice(-12);

async function sqlStore(adapter: SqlSessionStorageAdapter, url: string): Promise<Store> {
	const client = new SQL(url);
	const table = `omp_move_${uniqueName()}`;
	const open = () => SqlSessionStorage.create({ client, adapter, table });
	return {
		storage: await open(),
		reopen: open,
		async close() {
			if (adapter !== "sqlite") await client.unsafe(`DROP TABLE IF EXISTS ${table}`);
			await client.end();
		},
	};
}

async function redisStore(client: RedisSessionStorageClient, prefix: string, close: () => Promise<void>) {
	const open = () => RedisSessionStorage.create({ client, prefix });
	return { storage: await open(), reopen: open, close };
}

function liveRedisStore(url: string): Promise<Store> {
	const client = new RedisClient(url);
	// The id is hex, so the pattern's only glob syntax is its final `*`.
	const prefix = `omp-test-move-${uniqueName()}:`;
	return redisStore(client, prefix, async () => {
		let cursor = "0";
		do {
			const [next, keys] = await client.scan(cursor, "MATCH", `${prefix}*`, "COUNT", "1000");
			cursor = next;
			if (keys.length > 0) await client.del(...keys);
		} while (cursor !== "0");
		client.close();
	});
}

const POSTGRES_URL = process.env.OMP_TEST_SQL_POSTGRES_URL || undefined;
const REDIS_URL = process.env.OMP_TEST_REDIS_URL || undefined;

const STORES: ReadonlyArray<{ name: string; open: (() => Promise<Store>) | undefined }> = [
	{
		name: "memory",
		open: async () => {
			const storage = new MemorySessionStorage();
			return { storage, reopen: async () => storage, close: async () => {} };
		},
	},
	{ name: "SQLite", open: () => sqlStore("sqlite", "sqlite::memory:") },
	{ name: "PostgreSQL", open: POSTGRES_URL ? () => sqlStore("postgres", POSTGRES_URL) : undefined },
	{ name: "Redis double", open: () => redisStore(createFakeRedis(), "omp:sessions:", async () => {}) },
	{ name: "Redis", open: REDIS_URL ? () => liveRedisStore(REDIS_URL) : undefined },
];

const artifactsOf = (sessionFile: string): string => sessionFile.slice(0, -".jsonl".length);

/** The text `storage` holds at each key, or null where it holds none. */
async function stored(storage: SessionStorage, keys: readonly string[]): Promise<(string | null)[]> {
	const out: (string | null)[] = [];
	for (const key of keys) out.push(storage.existsSync(key) ? await storage.readText(key) : null);
	return out;
}

for (const { name, open } of STORES) {
	describe.skipIf(!open)(`SessionManager.moveTo on ${name} session storage`, () => {
		const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
		let root: string;
		let cwdA: string;
		let cwdB: string;
		let dirA: string;
		let dirB: string;
		let store: Store;
		const managers: SessionManager[] = [];

		beforeEach(async () => {
			root = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-move-storage-"));
			setAgentDir(root);
			cwdA = path.join(root, "cwd-a");
			cwdB = path.join(root, "cwd-b");
			dirA = path.join(root, "sessions-a");
			dirB = path.join(root, "sessions-b");
			fs.mkdirSync(cwdA, { recursive: true });
			fs.mkdirSync(cwdB, { recursive: true });
			store = await open!();
		});

		afterEach(async () => {
			for (const manager of managers.splice(0)) await manager.close().catch(() => undefined);
			await store.close();
			// Title changes open history.db under the agent dir; Windows cannot delete an open file.
			closeSessionIndex();
			setAgentDir(originalAgentDir || path.join(getConfigRootDir(), "agent"));
			if (!originalAgentDir) delete process.env.PI_CODING_AGENT_DIR;
			await fsp.rm(root, { recursive: true, force: true });
		});

		/** A session in `dirA` holding a stored user + assistant turn and a saved draft. */
		async function sessionWithDraft(): Promise<SessionManager> {
			const manager = SessionManager.create(cwdA, dirA, store.storage);
			managers.push(manager);
			manager.appendMessage({ role: "user", content: "hello", timestamp: 1 });
			manager.appendMessage(makeAssistantMessage());
			await manager.flush();
			await manager.saveDraft("unsent reply");
			return manager;
		}

		it("moves the transcript, its saved draft and every other stored row of the session", async () => {
			const manager = await sessionWithDraft();
			const oldFile = manager.getSessionFile()!;
			const oldArtifacts = artifactsOf(oldFile);
			// A subagent's transcript and that transcript's own draft, kept below the session as a task's are.
			await store.storage.writeText(path.join(oldArtifacts, "0-Task.jsonl"), "child\n");
			await store.storage.writeText(path.join(oldArtifacts, "0-Task", "draft.txt"), "child draft");
			// A key that only shares the artifacts directory's name as a prefix belongs to no part of the session.
			const neighbor = path.join(`${oldArtifacts}-neighbor`, "draft.txt");
			await store.storage.writeText(neighbor, "neighbor");

			await manager.moveTo(cwdB, dirB);

			const newFile = manager.getSessionFile()!;
			expect(newFile).toBe(path.join(dirB, path.basename(oldFile)));
			const newArtifacts = artifactsOf(newFile);
			const rows = (artifacts: string) => [
				path.join(artifacts, "draft.txt"),
				path.join(artifacts, "0-Task.jsonl"),
				path.join(artifacts, "0-Task", "draft.txt"),
			];
			const fresh = await store.reopen();
			const moved = {
				transcripts: [fresh.existsSync(oldFile), fresh.existsSync(newFile)],
				source: await stored(fresh, rows(oldArtifacts)),
				destination: await stored(fresh, rows(newArtifacts)),
				neighbor: await fresh.readText(neighbor),
			};
			// What the moved session hands back to its composer, read after the stored rows above.
			expect({ ...moved, consumedDraft: await manager.consumeDraft() }).toEqual({
				transcripts: [false, true],
				source: [null, null, null],
				destination: ["unsent reply", "child\n", "child draft"],
				neighbor: "neighbor",
				consumedDraft: "unsent reply",
			});
			await manager.close();

			const reopened = await SessionManager.open(newFile, dirB, fresh);
			managers.push(reopened);
			expect(reopened.getHeader()).toMatchObject({ cwd: cwdB, previousSessionFiles: [oldFile] });
			expect(reopened.getEntries().map(entry => entry.type === "message" && entry.message.role)).toEqual([
				"user",
				"assistant",
			]);
		});

		it("leaves the session and its stored rows at the source when its local artifacts cannot move", async () => {
			const manager = await sessionWithDraft();
			const oldFile = manager.getSessionFile()!;
			const oldArtifacts = artifactsOf(oldFile);
			// `local://` spills live on the local disk whichever storage keeps the transcript.
			await Bun.write(path.join(oldArtifacts, "local", "1.log"), "saved output");
			const newFile = path.join(dirB, path.basename(oldFile));
			const drafts = [path.join(oldArtifacts, "draft.txt"), path.join(artifactsOf(newFile), "draft.txt")];
			const rename = fs.promises.rename.bind(fs.promises);
			const renameSpy = spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
				if (path.resolve(from.toString()) === oldArtifacts) {
					throw Object.assign(new Error("artifact move denied"), { code: "EACCES" });
				}
				return rename(from, to);
			});
			try {
				await expect(manager.moveTo(cwdB, dirB)).rejects.toThrow("artifact move denied");
			} finally {
				renameSpy.mockRestore();
			}

			expect(manager.getSessionFile()).toBe(oldFile);
			const fresh = await store.reopen();
			expect({
				transcripts: [fresh.existsSync(oldFile), fresh.existsSync(newFile)],
				drafts: await stored(fresh, drafts),
			}).toEqual({ transcripts: [true, false], drafts: ["unsent reply", null] });
			expect(await manager.consumeDraft()).toBe("unsent reply");
		});
	});
}
