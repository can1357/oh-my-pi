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
import { readStoredSession } from "../helpers/sql-session-storage";

// Storage keys are platform paths; `/sessions/...` is only drive-relative on Windows,
// so a resolved `open()` would address a different key than `create()` wrote.
const virtualDir = (dir: string): string => path.resolve(dir);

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
	it("persists appended messages into SQL, reloads via open(), and lists sessions for the cwd", async () => {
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

		const stored = await readStoredSession(client, "omp_session_files", files[0]);
		const lines = (stored ?? "")
			.trim()
			.split("\n")
			.map(line => JSON.parse(line));
		// The fixed-width title slot is always the first physical line; the session header follows.
		expect(lines.map(line => line.type)).toEqual(["title", "session", "message"]);
		expect(lines[2].message).toMatchObject({ role: "assistant", content: [{ text: "alpha" }] });

		const reopened = await SessionManager.open(files[0], sessionDir, storage);
		expect(reopened.getLeafEntry()?.type).toBe("message");
		await reopened.close();

		const sessions = await SessionManager.list("/cwd", sessionDir, storage);
		expect(sessions.map(s => s.path).sort()).toEqual(files.sort());
		await client.end();
	});

	it("rejects a stale rewrite after another SQL storage appends", async () => {
		const client = new SQL("sqlite::memory:");
		const sessionDir = virtualDir("/sessions/shared");
		const first = SessionManager.create("/cwd", sessionDir, await SqlSessionStorage.create({ client }));
		await first.ensureOnDisk();
		const sessionFile = first.getSessionFile() as string;

		const secondStorage = await SqlSessionStorage.create({ client });
		const second = await SessionManager.open(sessionFile, sessionDir, secondStorage);
		second.appendMessage({ role: "user", content: "durable SQL peer turn", timestamp: Date.now() });
		await second.close();

		await expect(first.rewriteEntries()).rejects.toBeInstanceOf(SessionWriteConflictError);
		expect(await secondStorage.readText(sessionFile)).toContain("durable SQL peer turn");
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
	// The rewrite's full write: under the row-and-parts layout it upserts the session row (after the size lock of
	// a size-checked write), then rewrites the parts.
	client.holdQueryPrefix = `INSERT INTO ${table} (path, content, mtime_ms, title`;
	const close = async (): Promise<void> => {
		client.allowReplace.resolve();
		if (adapter !== "sqlite") {
			for (const name of [`${table}_parts`, table]) {
				await raw.unsafe(`DROP TABLE IF EXISTS ${name}`).catch(() => undefined);
			}
		}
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
		return {
			client,
			storage,
			manager,
			sessionFile,
			failures,
			/** A full write of the table's rows, stated against a size or not; an append never runs it. */
			fullWrite: new RegExp(`^(UPDATE ${table} SET content|INSERT INTO ${table} \\(path, content, mtime_ms, title)`),
			append: new RegExp(`^(WITH s AS \\()?INSERT INTO ${table} \\(path, content, mtime_ms, byte_len\\) VALUES`),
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
				const body = (await readStoredSession(raw, table, sessionFile, adapter)) ?? "";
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
