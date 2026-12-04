/**
 * Integration: `SessionManager` driven by `SqlSessionStorage` (SQLite) instead of the file-backed store.
 * The second block holds the session's own full rewrite at the store while an entry is recorded, on SQLite
 * always and on PostgreSQL when `OMP_TEST_SQL_POSTGRES_URL` names a database.
 */

import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	type SqlSessionStorageAdapter,
	SqlSessionStorage,
	type SqlSessionStorageClient,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";
import { createAssistantMessage as assistant } from "../helpers/agent-session-setup";

// Storage keys are platform paths; `/sessions/...` is only drive-relative on Windows,
// so a resolved `open()` would address a different key than `create()` wrote.
const virtualDir = (dir: string): string => path.resolve(dir);

function fakeUsage(input: number, output: number) {
	return {
		input,
		output,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input + output,
		cost: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
}

/** Records every statement and can hold the next one matching `holdQueryPrefix` until `allowReplace` resolves. */
class HeldSqlClient implements SqlSessionStorageClient {
	readonly options: SqlSessionStorageClient["options"];
	holdNextReplace = false;
	holdQueryPrefix = "INSERT INTO omp_session_files";
	readonly statements: string[] = [];
	readonly replaceStarted = Promise.withResolvers<void>();
	readonly allowReplace = Promise.withResolvers<void>();
	readonly #client: InstanceType<typeof SQL>;

	constructor(client: InstanceType<typeof SQL>) {
		this.#client = client;
		this.options = client.options;
	}

	unsafe(query: string, values?: unknown[]) {
		return this.#run(this.#client, query, values);
	}

	transaction(callback: (transaction: SqlSessionStorageTransaction) => Promise<void>): Promise<void> {
		return this.#client.transaction(transaction =>
			callback({ unsafe: (query, values) => this.#run(transaction, query, values) }),
		);
	}

	#run(executor: SqlSessionStorageTransaction, query: string, values?: unknown[]) {
		this.statements.push(query);
		if (this.holdNextReplace && query.startsWith(this.holdQueryPrefix)) {
			this.holdNextReplace = false;
			this.replaceStarted.resolve();
			return this.allowReplace.promise.then(() => executor.unsafe(query, values));
		}
		return executor.unsafe(query, values);
	}
}

describe("SessionManager + SqlSessionStorage (SQLite)", () => {
	it("persists appended assistant messages as append-only entry rows and reloads via open()", async () => {
		const client = new SQL("sqlite::memory:");
		const storage = await SqlSessionStorage.create({ client });
		const sessionDir = virtualDir("/sessions/proj");
		const files: string[] = [];
		for (const text of ["alpha", "beta"]) {
			const manager = SessionManager.create("/cwd", sessionDir, storage);
			manager.appendMessage(assistant(text));
			await manager.flush();
			await storage.drain();
			await manager.close();
			files.push(manager.getSessionFile() as string);
		}
		expect(files[0].startsWith(sessionDir)).toBe(true);

		const manager = SessionManager.create("/cwd", sessionDir, storage);
		manager.appendMessage({
			role: "assistant",
			provider: "anthropic",
			model: "claude-3-7-sonnet",
			content: [{ type: "text", text: "hi" }],
			usage: fakeUsage(10, 5),
			api: "anthropic-messages",
			stopReason: "stop",
			timestamp: Date.now(),
		});

		const sessionFile = manager.getSessionFile();
		expect(sessionFile).toBeDefined();
		const sessionFilePath = sessionFile as string;
		expect(sessionFilePath.startsWith(sessionDir)).toBe(true);

		// `appendMessage` queues the cold-path rewrite onto SessionManager's
		// internal persist chain via a fire-and-forget call. `flush()` awaits
		// that chain; `drain()` mops up the storage-level pending tail.
		await manager.flush();
		await storage.drain();
		await manager.close();

		const metaRows = (await client.unsafe(
			`SELECT content, byte_len, next_seq FROM omp_session_files WHERE path = ?`,
			[sessionFilePath],
		)) as Array<{ content: string; byte_len: number; next_seq: number }>;
		expect(metaRows).toHaveLength(1);
		expect(metaRows[0]?.content).toBe("");

		const entryRows = (await client.unsafe(
			`SELECT seq, line FROM omp_session_files_entries WHERE path = ? ORDER BY seq ASC`,
			[sessionFilePath],
		)) as Array<{ seq: number; line: string }>;
		expect(entryRows.length).toBeGreaterThanOrEqual(3);
		expect(entryRows.map(r => r.seq)).toEqual(entryRows.map((_, index) => index + 1));
		// The fixed-width title slot is always the first entry row; the session header follows.
		const slot = JSON.parse(entryRows[0]!.line);
		expect(slot.type).toBe("title");
		const header = JSON.parse(entryRows[1]!.line);
		expect(header.type).toBe("session");
		const msg = JSON.parse(entryRows[entryRows.length - 1]!.line);
		expect(msg.type).toBe("message");
		expect(msg.message.role).toBe("assistant");
		expect(msg.message.content[0].text).toBe("hi");

		const reopened = await SessionManager.open(files[0], sessionDir, storage);
		expect(reopened.getLeafEntry()?.type).toBe("message");
		await reopened.close();
		await client.end();
	});

	it("allows three independent SessionManagers to append concurrently into the same session without blob rewrites", async () => {
		const client = new SQL("sqlite::memory:");
		const storage1 = await SqlSessionStorage.create({ client });
		const sessionDir = virtualDir("/sessions/three-peers");

		const m1 = SessionManager.create("/cwd", sessionDir, storage1);
		m1.appendMessage({
			role: "assistant",
			provider: "anthropic",
			model: "claude-3-7-sonnet",
			content: [{ type: "text", text: "seed from peer 1" }],
			usage: fakeUsage(1, 1),
			api: "anthropic-messages",
			stopReason: "stop",
			timestamp: Date.now(),
		});
		await m1.flush();
		await storage1.drain();
		const sessionFile = m1.getSessionFile()!;

		const storage2 = await SqlSessionStorage.create({ client });
		const storage3 = await SqlSessionStorage.create({ client });
		const m2 = await SessionManager.open(sessionFile, sessionDir, storage2);
		const m3 = await SessionManager.open(sessionFile, sessionDir, storage3);

		m1.appendMessage({ role: "user", content: "turn from peer 1", timestamp: Date.now() });
		m2.appendMessage({ role: "user", content: "turn from peer 2", timestamp: Date.now() + 1 });
		m3.appendMessage({ role: "user", content: "turn from peer 3", timestamp: Date.now() + 2 });

		await Promise.all([m1.flush(), m2.flush(), m3.flush()]);
		await Promise.all([storage1.drain(), storage2.drain(), storage3.drain()]);
		await Promise.all([m1.close(), m2.close(), m3.close()]);

		const body = await storage1.readText(sessionFile);
		expect(body).toContain("turn from peer 1");
		expect(body).toContain("turn from peer 2");
		expect(body).toContain("turn from peer 3");

		const metaRows = (await client.unsafe(
			`SELECT content, byte_len, next_seq FROM omp_session_files WHERE path = ?`,
			[sessionFile],
		)) as Array<{ content: string; byte_len: number; next_seq: number }>;
		expect(metaRows[0]?.content).toBe("");
		expect(metaRows[0]?.byte_len).toBe(Buffer.byteLength(body, "utf8"));
		await client.end();
	});

	it("SessionManager.list returns SQL-backed sessions for the cwd", async () => {
		const client = new SQL("sqlite::memory:");
		const storage = await SqlSessionStorage.create({ client });
		const sessionDir = virtualDir("/sessions/list-proj");

		const a = SessionManager.create("/cwd", sessionDir, storage);
		a.appendMessage({
			role: "assistant",
			provider: "anthropic",
			model: "claude-3-7-sonnet",
			content: [{ type: "text", text: "alpha" }],
			usage: fakeUsage(1, 1),
			api: "anthropic-messages",
			stopReason: "stop",
			timestamp: Date.now(),
		});
		await a.flush();
		await storage.drain();
		await a.close();

		const b = SessionManager.create("/cwd", sessionDir, storage);
		b.appendMessage({
			role: "assistant",
			provider: "anthropic",
			model: "claude-3-7-sonnet",
			content: [{ type: "text", text: "beta" }],
			usage: fakeUsage(1, 1),
			api: "anthropic-messages",
			stopReason: "stop",
			timestamp: Date.now(),
		});
		await b.flush();
		await storage.drain();
		await b.close();

		const aFile = a.getSessionFile();
		const bFile = b.getSessionFile();
		expect(aFile).toBeDefined();
		expect(bFile).toBeDefined();

		if (!aFile || !bFile) throw new Error("Expected persisted session files");
		const sessions = await SessionManager.list("/cwd", sessionDir, storage);
		expect(sessions.map(s => s.path).sort()).toEqual([aFile, bFile].sort());
		await client.end();
	});

	it("keeps another SQL storage's appended turns when a stale rewrite conflicts", async () => {
		const client = new SQL("sqlite::memory:");
		const sessionDir = virtualDir("/sessions/shared");
		const firstStorage = await SqlSessionStorage.create({ client });
		const first = SessionManager.create("/cwd", sessionDir, firstStorage);
		const errors: Error[] = [];
		first.onPersistenceError(error => errors.push(error));
		await first.ensureOnDisk();
		const sessionFile = first.getSessionFile() as string;

		// A second omp process (another machine sharing the row) appends.
		const secondStorage = await SqlSessionStorage.create({ client });
		const second = await SessionManager.open(sessionFile, sessionDir, secondStorage);
		second.appendMessage({ role: "user", content: "durable SQL peer turn", timestamp: Date.now() });
		await second.close();

		// The stale rewrite reads the row back, keeps the peer's turn, and publishes both.
		await first.rewriteEntries();
		first.appendMessage({ role: "user", content: "own later turn", timestamp: Date.now() });
		await first.flush();
		await firstStorage.drain();

		expect(errors).toEqual([]);
		const body = await secondStorage.readText(sessionFile);
		expect(body).toContain("durable SQL peer turn");
		expect(body).toContain("own later turn");
		expect(first.captureState().expectedDiskSize).toBe(Buffer.byteLength(body, "utf8"));
		await first.close();
		await client.end();
	});

	it("counts a new session as resumable only once SQL confirms its first write", async () => {
		// The index entry appears before the backend acknowledges the write; an exit-time
		// resume hint read in that window would advertise a session the exit then loses.
		const client = new SQL("sqlite::memory:");
		const heldClient = new HeldSqlClient(client);
		const manager = SessionManager.create(
			"/cwd",
			virtualDir("/sessions/unconfirmed"),
			await SqlSessionStorage.create({ client: heldClient }),
		);
		heldClient.holdNextReplace = true;

		const firstWrite = manager.ensureOnDisk();
		await heldClient.replaceStarted.promise;
		expect(manager.isSessionOnDisk()).toBe(true);
		expect(manager.isSessionConfirmedOnDisk()).toBe(false);

		heldClient.allowReplace.resolve();
		await firstWrite;
		expect(manager.isSessionConfirmedOnDisk()).toBe(true);
		await manager.close();
		await client.end();
	});

	it("does not confirm a new file whose atomic write a synchronous rewrite superseded", async () => {
		// SessionManager's synchronous rewrite fails the pending atomic write's commit guard
		// and queues its own publish; until that publish lands the store holds nothing.
		const client = new SQL("sqlite::memory:");
		const heldClient = new HeldSqlClient(client);
		const storage = await SqlSessionStorage.create({ client: heldClient });
		const sessionFile = path.join(virtualDir("/sessions/superseded"), "s.jsonl");
		let atomicStillCurrent = true;

		const atomic = storage.writeTextAtomic(sessionFile, "atomic\n", { commitGuard: () => atomicStillCurrent });
		await Promise.resolve();
		// The atomic write's optimistic index entry is in place, its publish not yet started.
		expect(storage.existsSync(sessionFile)).toBe(true);
		atomicStillCurrent = false;
		heldClient.holdNextReplace = true;
		storage.writeTextSync(sessionFile, "sync\n");
		await atomic;
		await heldClient.replaceStarted.promise;
		expect(storage.existsConfirmedSync(sessionFile)).toBe(false);

		heldClient.allowReplace.resolve();
		await storage.drain();
		expect(storage.existsConfirmedSync(sessionFile)).toBe(true);
		expect(await storage.readText(sessionFile)).toBe("sync\n");
		await client.end();
	});
});

/** SQLite always; PostgreSQL when `OMP_TEST_SQL_POSTGRES_URL` names a database. Each case uses a table of its own. */
const BACKENDS: ReadonlyArray<{ adapter: SqlSessionStorageAdapter; url: string | undefined }> = [
	{ adapter: "sqlite", url: "sqlite::memory:" },
	{ adapter: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL || undefined },
];

const WAITING_ENTRY = "entry recorded during the rewrite";

/** A session of two stored turns whose SQL statements go through a {@link HeldSqlClient}. */
async function openHeldSession(adapter: SqlSessionStorageAdapter, url: string) {
	const raw = new SQL(url);
	const table = `omp_rewrite_${Bun.randomUUIDv7().replaceAll("-", "").slice(-12)}`;
	const client = new HeldSqlClient(raw);
	client.holdQueryPrefix = `UPDATE ${table} SET content`;
	const close = async (): Promise<void> => {
		client.allowReplace.resolve();
		if (adapter !== "sqlite") await raw.unsafe(`DROP TABLE IF EXISTS ${table}`).catch(() => undefined);
		await raw.end();
	};
	try {
		const storage = await SqlSessionStorage.create({ client, adapter, table });
		const manager = SessionManager.create("/cwd", virtualDir(`/sessions/${table}`), storage);
		const failures: string[] = [];
		manager.onPersistenceError(error => failures.push(error.message));
		await manager.ensureOnDisk();
		const sessionFile = manager.getSessionFile() as string;
		manager.appendMessage(assistant("seed reply"));
		manager.appendMessage({ role: "user", content: "before rewrite", timestamp: Date.now() });
		await manager.flush();
		await storage.drain();
		const placeholder = adapter === "postgres" ? "$1" : "?";
		return {
			client,
			storage,
			manager,
			sessionFile,
			failures,
			/** A full write of the table's rows, stated against a size or not; an append never runs it. */
			fullWrite: new RegExp(
				`^(UPDATE ${table} SET content|INSERT INTO ${table} \\(path, content, mtime_ms, byte_len, next_seq, title)`,
			),
			append: new RegExp(`^INSERT INTO ${table} \\(path, content, mtime_ms, byte_len, next_seq\\) VALUES`),
			/**
			 * Edit an entry in place and start `rewriteEntries()` (as `#markPendingRetryErrors` does); once its full write
			 * is held at the store, record {@link WAITING_ENTRY}. Returns the rewrite, its rejection swallowed.
			 */
			async holdRewriteWithWaitingEntry(): Promise<{ rewrite: Promise<unknown> }> {
				const turn = manager.getEntries().find(entry => entry.type === "message" && entry.message.role === "user");
				if (turn?.type !== "message" || turn.message.role !== "user") throw new Error("Expected user turn");
				turn.message.content = "annotated before rewrite";
				client.holdNextReplace = true;
				const rewrite = manager.rewriteEntries().catch(() => undefined);
				await client.replaceStarted.promise;
				manager.appendMessage({ role: "user", content: WAITING_ENTRY, timestamp: Date.now() });
				return { rewrite };
			},
			appendUser(content: string) {
				manager.appendMessage({ role: "user", content, timestamp: Date.now() });
			},
			closeResult(): Promise<string> {
				return manager.close().then(
					() => "closed",
					(err: unknown) => String(err),
				);
			},
			/** Counts of each text in the stored row (read past the storage index) and whether it matches the journal. */
			async check(texts: string[]) {
				const rows = (await raw.unsafe(
					`SELECT line FROM ${table}_entries WHERE path = ${placeholder} ORDER BY seq`,
					[sessionFile],
				)) as Array<{ line: string }>;
				const body = rows.map(row => row.line).join("");
				const ids = body
					.split("\n")
					.filter(line => line.length > 0)
					.map(line => JSON.parse(line) as { type?: unknown; id?: unknown })
					.filter(record => record.type !== "title" && record.type !== "session")
					.map(record => record.id);
				return {
					copies: texts.map(text => body.split(text).length - 1),
					holdsTheJournal: JSON.stringify(ids) === JSON.stringify(manager.getEntries().map(entry => entry.id)),
					expectsWhatIsStored: manager.captureState().expectedDiskSize === Buffer.byteLength(body, "utf8"),
				};
			},
			async [Symbol.asyncDispose]() {
				client.allowReplace.resolve();
				await manager.close().catch(() => undefined);
				await close();
			},
		};
	} catch (err) {
		await close();
		throw err;
	}
}

for (const { adapter, url } of BACKENDS) {
	describe.skipIf(!url)(
		`SessionManager + SqlSessionStorage: an entry recorded during its own rewrite (${adapter})`,
		() => {
			// Before the fix each case reported "Session file changed before rewrite": the entry replaced the held rewrite
			// with a synchronous full write stated against the size before it, which the storage index, already holding the
			// rewrite's size, refused.
			it("stores the entry with no conflict, and the entries after it", async () => {
				await using s = await openHeldSession(adapter, url ?? "");
				const { rewrite } = await s.holdRewriteWithWaitingEntry();
				s.client.allowReplace.resolve();
				await rewrite;
				s.appendUser("later turn");
				await s.manager.flush().catch(() => undefined);

				const { copies, holdsTheJournal, expectsWhatIsStored } = await s.check([WAITING_ENTRY, "later turn"]);
				expect({ failures: s.failures, copies, holdsTheJournal, expectsWhatIsStored }).toEqual({
					failures: [],
					copies: [1, 1],
					holdsTheJournal: true,
					expectsWhatIsStored: true,
				});
			}, 120_000);

			it("appends the entry once after the landed rewrite, with no second full write", async () => {
				await using s = await openHeldSession(adapter, url ?? "");
				const { rewrite } = await s.holdRewriteWithWaitingEntry();
				const landedAt = s.client.statements.length;
				s.client.allowReplace.resolve();
				await rewrite;
				await s.manager.flush().catch(() => undefined);

				const afterLanding = s.client.statements.slice(landedAt);
				const { copies, holdsTheJournal } = await s.check([WAITING_ENTRY]);
				expect({
					failures: s.failures,
					copies,
					holdsTheJournal,
					fullWritesAfterLanding: afterLanding.filter(query => s.fullWrite.test(query)).length,
					appendsAfterLanding: afterLanding.filter(query => s.append.test(query)).length,
				}).toEqual({
					failures: [],
					copies: [1],
					holdsTheJournal: true,
					fullWritesAfterLanding: 0,
					appendsAfterLanding: 1,
				});
			}, 120_000);

			// Before the fix the entry also moved the disk epoch, so the landed rewrite was recorded only once a read of the
			// whole transcript matched it. That read can fail on a transcript of a few hundred megabytes; the session then
			// kept the size from before the rewrite, and every later full write stated it and was refused. Now the epoch does
			// not move and nothing reads the transcript back: a change that reads it again meets the failure injected here.
			it("records the landed rewrite without reading the transcript back, so a failing read cannot keep the old size", async () => {
				await using s = await openHeldSession(adapter, url ?? "");
				let landed = false;
				let readsAfterLanding = 0;
				const readText = s.storage.readText.bind(s.storage);
				s.storage.readText = async requested => {
					if (landed && requested === s.sessionFile) {
						readsAfterLanding++;
						throw new Error("canceling statement due to statement timeout");
					}
					return readText(requested);
				};
				const { rewrite } = await s.holdRewriteWithWaitingEntry();
				landed = true;
				s.client.allowReplace.resolve();
				await rewrite;
				s.appendUser("later turn");
				await s.manager.rewriteEntries().catch(() => undefined);
				await s.manager.flush().catch(() => undefined);

				const { copies, expectsWhatIsStored } = await s.check([WAITING_ENTRY, "later turn"]);
				expect({ failures: s.failures, readsAfterLanding, copies, expectsWhatIsStored }).toEqual({
					failures: [],
					readsAfterLanding: 0,
					copies: [1, 1],
					expectsWhatIsStored: true,
				});
			}, 120_000);

			// A process that exits while its rewrite publishes seals the session and closes it: the entry that waited on the
			// rewrite the seal superseded goes out with close()'s write of the whole transcript.
			it("stores the entry when the session is sealed and closed during the rewrite", async () => {
				await using s = await openHeldSession(adapter, url ?? "");
				const { rewrite } = await s.holdRewriteWithWaitingEntry();
				s.manager.seal();
				s.client.allowReplace.resolve();
				await rewrite;
				const closed = await s.closeResult();

				const { copies, holdsTheJournal } = await s.check([WAITING_ENTRY]);
				expect({ closed, failures: s.failures, copies, holdsTheJournal }).toEqual({
					closed: "closed",
					failures: [],
					copies: [1],
					holdsTheJournal: true,
				});
			}, 120_000);

			// A title set during the rewrite changes the body's title slot and header, so the landed rewrite publishes the
			// whole transcript again instead of appending the waiting entry. When the seal supersedes that second write before
			// it reaches the store, only the first body, which lacks the entry, has landed: close() must still write it.
			it("stores the entry when the session is sealed before the rewrite's second full write lands", async () => {
				await using s = await openHeldSession(adapter, url ?? "");
				const secondWriteStarted = Promise.withResolvers<void>();
				const sealed = Promise.withResolvers<void>();
				let fullWrites = 0;
				const writeTextAtomic = s.storage.writeTextAtomic.bind(s.storage);
				s.storage.writeTextAtomic = async (requested, content, options) => {
					if (requested === s.sessionFile && ++fullWrites === 2) {
						secondWriteStarted.resolve();
						await sealed.promise;
					}
					return writeTextAtomic(requested, content, options);
				};
				const { rewrite } = await s.holdRewriteWithWaitingEntry();
				// Handled here: a rejection left unhandled until the awaits below would fail whichever test runs then.
				const renamed = s.manager.setSessionName("renamed during the rewrite", "user").catch(() => false);
				s.client.allowReplace.resolve();
				const sealedAtSecondWrite = await Promise.race([
					secondWriteStarted.promise.then(() => true),
					rewrite.then(() => false),
				]);
				s.manager.seal();
				sealed.resolve();
				await rewrite;
				await renamed;
				const closed = await s.closeResult();

				const { copies, holdsTheJournal } = await s.check([WAITING_ENTRY]);
				expect({ closed, failures: s.failures, sealedAtSecondWrite, copies, holdsTheJournal }).toEqual({
					closed: "closed",
					failures: [],
					sealedAtSecondWrite: true,
					copies: [1],
					holdsTheJournal: true,
				});
			}, 120_000);

			// The append that carries the waiting entries can fail before it reaches the store, as preparing an entry does
			// for a blob it cannot write. The failure is reported, and the rewrite publishes the whole transcript again
			// instead of leaving the entries out of a file it marks current.
			it("saves the entry with the rewrite's next full write when its append fails", async () => {
				await using s = await openHeldSession(adapter, url ?? "");
				const failure = "the append of the waiting entries failed";
				let failNextAppend = false;
				const openWriter = s.storage.openWriter.bind(s.storage);
				s.storage.openWriter = (writerPath, options) => {
					const writer = openWriter(writerPath, options);
					const appendSync = writer.appendSync?.bind(writer);
					if (appendSync) {
						writer.appendSync = line => {
							if (!failNextAppend) return appendSync(line);
							failNextAppend = false;
							throw new Error(failure);
						};
					}
					return writer;
				};
				const { rewrite } = await s.holdRewriteWithWaitingEntry();
				failNextAppend = true;
				s.client.allowReplace.resolve();
				await rewrite;

				const { copies, holdsTheJournal } = await s.check([WAITING_ENTRY]);
				expect({ failures: s.failures, copies, holdsTheJournal }).toEqual({
					failures: [failure],
					copies: [1],
					holdsTheJournal: true,
				});
			}, 120_000);

			// The same second full write holds the title's own entry. The title's append, queued behind the rewrite, must not
			// write that entry again: a duplicate ID in the stored transcript.
			it("stores a title set during the rewrite once when the rewrite writes the whole transcript again", async () => {
				await using s = await openHeldSession(adapter, url ?? "");
				const { rewrite } = await s.holdRewriteWithWaitingEntry();
				const renamed = s.manager
					.setSessionName("renamed during the rewrite", "user")
					.then(String, (err: unknown) => String(err));
				const landedAt = s.client.statements.length;
				s.client.allowReplace.resolve();
				await rewrite;
				const named = await renamed;
				await s.manager.flush().catch(() => undefined);

				const titleChange = s.manager.getEntries().find(entry => entry.type === "title_change");
				if (!titleChange) throw new Error("Expected the title's entry in the journal");
				const { copies, holdsTheJournal } = await s.check([WAITING_ENTRY, `"id":"${titleChange.id}"`]);
				expect({
					named,
					failures: s.failures,
					fullWritesAfterLanding: s.client.statements.slice(landedAt).filter(query => s.fullWrite.test(query))
						.length,
					copies,
					holdsTheJournal,
				}).toEqual({
					named: "true",
					failures: [],
					fullWritesAfterLanding: 1,
					copies: [1, 1],
					holdsTheJournal: true,
				});
			}, 120_000);
		},
	);
}
