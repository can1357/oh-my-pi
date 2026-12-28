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
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MemorySessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	type SqlSessionStorageAdapter,
	SqlSessionStorage,
	type SqlSessionStorageClient,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getConfigRootDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { RedisClient, SQL } from "bun";
import { createFakeRedis } from "../helpers/session-dirs-2";
import { makeAssistantMessage } from "./helpers";

/** Intercepts backend key moves (SQL `UPDATE … SET path`, Redis `RENAME`), numbered from 1, and transcript appends. */
class MoveHook {
	count = 0;
	/** The error the `n`th move fails with, if any. */
	failWhen: (n: number) => Error | undefined = () => undefined;
	/** Awaited before the `n`th move. */
	gate: ((n: number) => Promise<void> | undefined) | undefined;
	/** Awaited before each append of transcript lines, which fails if this rejects. */
	append: (() => Promise<void>) | undefined;

	async before(): Promise<void> {
		const n = ++this.count;
		await this.gate?.(n);
		const error = this.failWhen(n);
		if (error) throw error;
	}
}

interface Store {
	storage: SessionStorage;
	/** Another storage over the same backend, as a later process opens it: it reads only what the backend holds. */
	reopen(): Promise<SessionStorage>;
	close(): Promise<void>;
	hook: MoveHook;
}

const uniqueName = (): string => Bun.randomUUIDv7().replaceAll("-", "").slice(-12);

async function sqlStore(adapter: SqlSessionStorageAdapter, url: string): Promise<Store> {
	const raw = new SQL(url);
	const table = `omp_move_${uniqueName()}`;
	const hook = new MoveHook();
	const client: SqlSessionStorageClient = {
		options: raw.options,
		async unsafe(query, values) {
			if (query.startsWith(`INSERT INTO ${table} (path, content, mtime_ms) `)) await hook.append?.();
			return raw.unsafe(query, values);
		},
		transaction: callback =>
			raw.transaction(transaction =>
				callback({
					async unsafe(query, values) {
						if (query.startsWith(`UPDATE ${table} SET path =`)) await hook.before();
						return transaction.unsafe(query, values);
					},
				}),
			),
	};
	const open = () => SqlSessionStorage.create({ client, adapter, table });
	return {
		storage: await open(),
		reopen: open,
		async close() {
			if (adapter !== "sqlite") await raw.unsafe(`DROP TABLE IF EXISTS ${table}`);
			await raw.end();
		},
		hook,
	};
}

async function redisStore(client: RedisSessionStorageClient, prefix: string, close: () => Promise<void>) {
	const hook = new MoveHook();
	const hooked: RedisSessionStorageClient = {
		async send(command, args) {
			if (args[0]?.includes("OMP_APPEND")) await hook.append?.();
			return client.send(command, args);
		},
		get: key => client.get(key),
		getrange: (key, start, end) => client.getrange(key, start, end),
		strlen: key => client.strlen(key),
		set: (key, value) => client.set(key, value),
		append: (key, value) => client.append(key, value),
		del: (...keys) => client.del(...keys),
		async rename(src, dst) {
			await hook.before();
			return client.rename(src, dst);
		},
		scan: (cursor, ...args) => client.scan(cursor, ...args),
		hset: (key, field, value) => client.hset(key, field, value),
		hgetall: key => client.hgetall(key),
		hdel: (key, ...fields) => client.hdel(key, ...fields),
	};
	const open = () => RedisSessionStorage.create({ client: hooked, prefix });
	return { storage: await open(), reopen: open, close, hook };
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

/** Only indexed stores have a backend-operation hook; memory renames map entries without remote publication. */
const STORES: ReadonlyArray<{ name: string; open: (() => Promise<Store>) | undefined; indexed: boolean }> = [
	{
		name: "memory",
		open: async () => {
			const storage = new MemorySessionStorage();
			return { storage, reopen: async () => storage, close: async () => {}, hook: new MoveHook() };
		},
		indexed: false,
	},
	{ name: "SQLite", open: () => sqlStore("sqlite", "sqlite::memory:"), indexed: true },
	{ name: "PostgreSQL", open: POSTGRES_URL ? () => sqlStore("postgres", POSTGRES_URL) : undefined, indexed: true },
	{ name: "Redis double", open: () => redisStore(createFakeRedis(), "omp:sessions:", async () => {}), indexed: true },
	{ name: "Redis", open: REDIS_URL ? () => liveRedisStore(REDIS_URL) : undefined, indexed: true },
];

const artifactsOf = (sessionFile: string): string => sessionFile.slice(0, -".jsonl".length);

/** The text `storage` holds at each key, or null where it holds none. */
async function stored(storage: SessionStorage, keys: readonly string[]): Promise<(string | null)[]> {
	const out: (string | null)[] = [];
	for (const key of keys) out.push(storage.existsSync(key) ? await storage.readText(key) : null);
	return out;
}

/** Whether a user message `content` is among `entries`. */
const hasUserMessage = (entries: readonly SessionEntry[], content: string): boolean =>
	entries.some(
		entry => entry.type === "message" && entry.message.role === "user" && entry.message.content === content,
	);

/** Run `body` while a rename of the local directory `artifacts` fails, as one the filesystem denies. */
async function withArtifactsRenameDenied(artifacts: string, body: () => unknown): Promise<void> {
	const rename = fs.promises.rename.bind(fs.promises);
	const renameSpy = spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
		if (path.resolve(from.toString()) === artifacts) {
			throw Object.assign(new Error("artifact move denied"), { code: "EACCES" });
		}
		return rename(from, to);
	});
	try {
		await body();
	} finally {
		renameSpy.mockRestore();
	}
}

for (const { name, open, indexed } of STORES) {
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

		/**
		 * Move the session to `cwdB` and `dirB`, parked after the transcript's backend move and before the next key's,
		 * and run `duringMove` there.
		 */
		async function moveParked(manager: SessionManager, duringMove: () => unknown): Promise<void> {
			const parked = Promise.withResolvers<void>();
			const resume = Promise.withResolvers<void>();
			store.hook.gate = n => {
				if (n !== 2) return undefined;
				parked.resolve();
				return resume.promise;
			};
			const move = manager.moveTo(cwdB, dirB);
			try {
				// A move that fails before its second key move never parks; its rejection ends the wait.
				await Promise.race([parked.promise, move]);
				await duringMove();
			} finally {
				resume.resolve();
				store.hook.gate = undefined;
			}
			await move;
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
			await withArtifactsRenameDenied(oldArtifacts, () =>
				expect(manager.moveTo(cwdB, dirB)).rejects.toThrow("artifact move denied"),
			);

			expect(manager.getSessionFile()).toBe(oldFile);
			const fresh = await store.reopen();
			expect({
				transcripts: [fresh.existsSync(oldFile), fresh.existsSync(newFile)],
				drafts: await stored(fresh, drafts),
			}).toEqual({ transcripts: [true, false], drafts: ["unsent reply", null] });
			expect(await manager.consumeDraft()).toBe("unsent reply");
		});

		it("keeps a key already at the destination there, and the session's own copy at the source", async () => {
			const manager = await sessionWithDraft();
			const oldFile = manager.getSessionFile()!;
			const keys = (artifacts: string) => [path.join(artifacts, "draft.txt"), path.join(artifacts, "keep.txt")];
			const oldKeys = keys(artifactsOf(oldFile));
			const newKeys = keys(artifactsOf(path.join(dirB, path.basename(oldFile))));
			// Keys stored at the destination before the move: one the session also has, one it lacks.
			await store.storage.writeText(newKeys[0]!, "destination draft");
			await store.storage.writeText(newKeys[1]!, "destination only");

			await manager.moveTo(cwdB, dirB);

			// As file storage merges an artifacts directory: a name taken on both sides stays at the source.
			const fresh = await store.reopen();
			expect({ source: await stored(fresh, oldKeys), destination: await stored(fresh, newKeys) }).toEqual({
				source: ["unsent reply", null],
				destination: ["destination draft", "destination only"],
			});
		});

		it("leaves the destination's own keys where they were when the move rolls back", async () => {
			const manager = await sessionWithDraft();
			const oldFile = manager.getSessionFile()!;
			const oldArtifacts = artifactsOf(oldFile);
			await Bun.write(path.join(oldArtifacts, "local", "1.log"), "saved output");
			const newFile = path.join(dirB, path.basename(oldFile));
			const keys = (artifacts: string) => [path.join(artifacts, "draft.txt"), path.join(artifacts, "keep.txt")];
			const newKeys = keys(artifactsOf(newFile));
			await store.storage.writeText(newKeys[0]!, "destination draft");
			await store.storage.writeText(newKeys[1]!, "destination only");

			await withArtifactsRenameDenied(oldArtifacts, () =>
				expect(manager.moveTo(cwdB, dirB)).rejects.toThrow("artifact move denied"),
			);

			const fresh = await store.reopen();
			expect({
				transcripts: [fresh.existsSync(oldFile), fresh.existsSync(newFile)],
				source: await stored(fresh, keys(oldArtifacts)),
				destination: await stored(fresh, newKeys),
			}).toEqual({
				transcripts: [true, false],
				source: ["unsent reply", null],
				destination: ["destination draft", "destination only"],
			});
		});

		if (indexed) {
			/** A session with a saved draft and a subagent's transcript and draft stored below it. */
			async function sessionWithRows() {
				const manager = await sessionWithDraft();
				const oldFile = manager.getSessionFile()!;
				const newFile = path.join(dirB, path.basename(oldFile));
				await store.storage.writeText(path.join(artifactsOf(oldFile), "0-Task.jsonl"), "child\n");
				await store.storage.writeText(path.join(artifactsOf(oldFile), "0-Task", "draft.txt"), "child draft");
				const rows = (sessionFile: string) =>
					["draft.txt", "0-Task.jsonl", path.join("0-Task", "draft.txt")].map(name =>
						path.join(artifactsOf(sessionFile), name),
					);
				return { manager, oldFile, newFile, rows };
			}

			it("moves each moved key back when a later key's move fails, and moves the whole session on the next try", async () => {
				const { manager, oldFile, newFile, rows } = await sessionWithRows();
				// The transcript's move is the first, the draft's the second.
				store.hook.failWhen = n => (n === 3 ? new Error("backend rejected move 3") : undefined);
				await expect(manager.moveTo(cwdB, dirB)).rejects.toThrow("backend rejected move 3");

				const fresh = await store.reopen();
				expect({
					managerFile: manager.getSessionFile(),
					transcripts: [fresh.existsSync(oldFile), fresh.existsSync(newFile)],
					source: await stored(fresh, rows(oldFile)),
					destination: await stored(fresh, rows(newFile)),
				}).toEqual({
					managerFile: oldFile,
					transcripts: [true, false],
					source: ["unsent reply", "child\n", "child draft"],
					destination: [null, null, null],
				});

				store.hook.failWhen = () => undefined;
				await manager.moveTo(cwdB, dirB);
				const after = await store.reopen();
				expect({
					transcripts: [after.existsSync(oldFile), after.existsSync(newFile)],
					source: await stored(after, rows(oldFile)),
					destination: await stored(after, rows(newFile)),
				}).toEqual({
					transcripts: [false, true],
					source: [null, null, null],
					destination: ["unsent reply", "child\n", "child draft"],
				});
			});

			it("reports a rollback that cannot move the keys back, naming the transcript's two paths", async () => {
				const { manager, oldFile, newFile } = await sessionWithRows();
				// The backend stops answering at the third move: the rollback's moves fail too.
				store.hook.failWhen = n => (n >= 3 ? new Error("backend down") : undefined);
				const error = await manager.moveTo(cwdB, dirB).then(
					() => undefined,
					(err: unknown) => err as Error,
				);
				expect(error?.message).toStartWith("Failed to move session file and rollback: ");
				expect(error?.message).toContain(`${newFile} -> ${oldFile}: backend down`);
			});

			it("keeps the manager on the moved transcript when the rollback cannot move it back, and the next write extends it", async () => {
				const { manager, oldFile, newFile } = await sessionWithRows();
				store.hook.failWhen = n => (n >= 3 ? new Error("backend down") : undefined);
				await expect(manager.moveTo(cwdB, dirB)).rejects.toThrow("Failed to move session file and rollback: ");
				// The backend is back; the session keeps working.
				store.hook.failWhen = () => undefined;
				manager.appendMessage({ role: "user", content: "after failed move", timestamp: 9 });
				await manager.flush();
				const managerFile = manager.getSessionFile();
				const managerDir = manager.getSessionDir();
				const consumedDraft = await manager.consumeDraft();
				await manager.close();

				const fresh = await store.reopen();
				const reopened = await SessionManager.open(newFile, dirB, fresh);
				managers.push(reopened);
				const entries = reopened.getEntries();
				expect({
					managerFile,
					managerDir,
					consumedDraft,
					oldTranscript: fresh.existsSync(oldFile),
					holds: [hasUserMessage(entries, "hello"), hasUserMessage(entries, "after failed move")],
				}).toEqual({
					managerFile: newFile,
					managerDir: dirB,
					consumedDraft: "unsent reply",
					oldTranscript: false,
					holds: [true, true],
				});
			});

			it("keeps an entry made while the move waits for a write that the backend then rejects", async () => {
				const manager = await sessionWithDraft();
				const oldFile = manager.getSessionFile()!;
				const asked = Promise.withResolvers<void>();
				const answer = Promise.withResolvers<void>();
				store.hook.append = () => {
					store.hook.append = undefined;
					asked.resolve();
					return answer.promise;
				};
				manager.appendMessage({ role: "user", content: "before move", timestamp: 2 });
				const move = manager.moveTo(cwdB, dirB);
				await asked.promise;
				manager.appendMessage({ role: "user", content: "during move", timestamp: 3 });
				answer.reject(new Error("backend rejected the append"));
				await expect(move).rejects.toThrow("backend rejected the append");
				await expect(store.storage.drain()).rejects.toThrow("backend rejected the append");

				// Read before the manager's next write or its close, either of which would save the entry too.
				const fresh = await store.reopen();
				const reopened = await SessionManager.open(oldFile, dirA, fresh);
				managers.push(reopened);
				const entries = reopened.getEntries();
				expect({
					managerFile: manager.getSessionFile(),
					moved: fresh.existsSync(path.join(dirB, path.basename(oldFile))),
					holds: [hasUserMessage(entries, "before move"), hasUserMessage(entries, "during move")],
				}).toEqual({ managerFile: oldFile, moved: false, holds: [true, true] });
			});

			it("keeps an entry made while the keys move in the moved transcript when moveTo's undo then fails", async () => {
				const manager = await sessionWithDraft();
				const oldFile = manager.getSessionFile()!;
				const oldArtifacts = artifactsOf(oldFile);
				await Bun.write(path.join(oldArtifacts, "local", "1.log"), "saved output");
				// The transcript's and the draft's moves succeed; the local artifacts cannot move, and the
				// backend fails the undo's moves of the draft and the transcript.
				store.hook.failWhen = n => (n >= 3 ? new Error("backend down") : undefined);
				await withArtifactsRenameDenied(oldArtifacts, () =>
					expect(
						moveParked(manager, () =>
							manager.appendMessage({ role: "user", content: "during move", timestamp: 2 }),
						),
					).rejects.toThrow("Failed to move session file and rollback: "),
				);
				store.hook.failWhen = () => undefined;
				const newFile = manager.getSessionFile()!;
				await manager.close();

				const fresh = await store.reopen();
				const reopened = await SessionManager.open(newFile, dirB, fresh);
				managers.push(reopened);
				expect({
					managerMoved: newFile !== oldFile,
					oldTranscript: fresh.existsSync(oldFile),
					holds: hasUserMessage(reopened.getEntries(), "during move"),
				}).toEqual({ managerMoved: true, oldTranscript: false, holds: true });
			});

			const WINDOW_WRITES: ReadonlyArray<{
				write: string;
				run: (manager: SessionManager) => unknown;
				holds: (entries: readonly SessionEntry[]) => boolean;
			}> = [
				{
					write: "an entry and a flushSync",
					run: manager => {
						manager.appendMessage({ role: "user", content: "during move", timestamp: 2 });
						manager.flushSync();
					},
					holds: entries => hasUserMessage(entries, "during move"),
				},
				{
					write: "a title change",
					run: manager => manager.setSessionName("during move", "user"),
					holds: entries => entries.some(entry => entry.type === "title_change" && entry.title === "during move"),
				},
				{
					write: "a tool call's entries",
					run: manager => {
						manager.appendMessage({ role: "user", content: "during move", timestamp: 2 });
						manager.appendCustomEntry("tool_execution_start", { toolCallId: "move-call", toolName: "bash" });
						manager.appendMessage({
							role: "toolResult",
							toolCallId: "move-call",
							toolName: "bash",
							content: [{ type: "text", text: "ok" }],
							isError: false,
							timestamp: 3,
						});
					},
					holds: entries =>
						hasUserMessage(entries, "during move") &&
						entries.some(entry => entry.type === "message" && entry.message.role === "toolResult"),
				},
			];
			for (const { write, run, holds } of WINDOW_WRITES) {
				it(`keeps ${write} made while the keys move in the moved transcript`, async () => {
					const manager = await sessionWithDraft();
					const oldFile = manager.getSessionFile()!;
					await moveParked(manager, () => run(manager));
					await manager.flush();
					expect(await manager.consumeDraft()).toBe("unsent reply");
					const newFile = manager.getSessionFile()!;
					await manager.close();

					const fresh = await store.reopen();
					const reopened = await SessionManager.open(newFile, dirB, fresh);
					managers.push(reopened);
					expect({ oldTranscript: fresh.existsSync(oldFile), holds: holds(reopened.getEntries()) }).toEqual({
						oldTranscript: false,
						holds: true,
					});
				});
			}

			it("keeps an entry made while the keys move at the source when the move then fails", async () => {
				const { manager, oldFile } = await sessionWithRows();
				store.hook.failWhen = n => (n === 3 ? new Error("backend rejected move 3") : undefined);
				await expect(
					moveParked(manager, () => manager.appendMessage({ role: "user", content: "during move", timestamp: 2 })),
				).rejects.toThrow("backend rejected move 3");
				await manager.close();

				const reopened = await SessionManager.open(oldFile, dirA, await store.reopen());
				managers.push(reopened);
				expect(hasUserMessage(reopened.getEntries(), "during move")).toBe(true);
			});
		}
	});
}
