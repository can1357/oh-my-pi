/**
 * Durability boundary for indexed backends (`IndexedSessionStorage`), exercised through `SessionManager`.
 * These backends update a local index immediately and queue the remote publish, so the manager's
 * durable-size record must never run ahead of what the backend confirmed: an inflated record feeds the
 * next recovery rewrite an impossible `expectedSize` and the CAS rejects it, losing in-memory entries.
 */

import { describe, expect, it } from "bun:test";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageIndexEntry,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { createAssistantMessage } from "../helpers/agent-session-setup";

const byteLength = (text: string) => Buffer.byteLength(text, "utf8");
const unused = async (): Promise<never> => {
	throw new Error("not exercised by these tests");
};

/** In-memory backend driving the REAL `IndexedSessionStorage` path, with injectable transient failures. */
class FakeBackend implements SessionStorageBackend {
	readonly files = new Map<string, string>();
	failAppends = 0;
	failWrites = 0;
	holdNextWrite: PromiseWithResolvers<void> | undefined;
	/** Whole-body publishes and appends the backend accepted, to measure write volume. */
	writeFullCount = 0;
	appendCount = 0;
	readonly writeHeld = Promise.withResolvers<void>();

	async init(): Promise<void> {}
	// The backend starts empty, and nothing here reads a session back by slices.
	async loadIndex(): Promise<SessionStorageIndexEntry[]> {
		return [];
	}
	async readFull(path: string): Promise<string | null> {
		return this.files.get(path) ?? null;
	}
	readSlices = unused;
	async append(path: string, line: string): Promise<void> {
		if (this.failAppends-- > 0) throw new Error("transient backend append failure");
		this.files.set(path, (this.files.get(path) ?? "") + line);
		this.appendCount += 1;
	}
	async writeFull(path: string, content: string, _mtimeMs: number, _t?: unknown, expectedSize?: number | null) {
		if (this.failWrites-- > 0) throw new Error("transient backend write failure");
		const hold = this.holdNextWrite;
		if (hold) {
			this.holdNextWrite = undefined;
			this.writeHeld.resolve();
			await hold.promise;
		}
		const current = this.files.get(path);
		const actualSize = current === undefined ? null : byteLength(current);
		if (expectedSize !== undefined && actualSize !== expectedSize) {
			throw new SessionWriteConflictError(path, expectedSize, actualSize);
		}
		this.files.set(path, content);
		this.writeFullCount += 1;
	}
	// The manager paths under test never title, truncate, remove, or move a session.
	updateSessionTitle = unused;
	truncate = unused;
	remove = unused;
	move = unused;
}

/** `materialize` puts the file on disk first; otherwise the first assistant message materializes it. */
async function setup(materialize: boolean) {
	const backend = new FakeBackend();
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
	if (materialize) {
		await manager.ensureOnDisk();
		await storage.drain();
	}
	const sessionFile = manager.getSessionFile()!;
	const user = (...texts: string[]) => {
		for (const content of texts) manager.appendMessage({ role: "user", content, timestamp: Date.now() });
	};
	const assistant = (text: string) => manager.appendMessage(createAssistantMessage(text));
	/** Flush and drain, tolerating the injected failures. */
	const settle = async () => {
		await manager.flush().catch(() => {});
		await storage.drain().catch(() => {});
	};
	const durableSize = () => manager.captureState().expectedDiskSize;
	/** The backend holds every `texts` and the durable record describes exactly its bytes. */
	const expectDurable = async (...texts: string[]) => {
		const body = backend.files.get(sessionFile) ?? "";
		for (const text of texts) expect(body).toContain(text);
		expect(durableSize()).toBe(byteLength(body));
		await manager.close();
	};
	return { backend, manager, sessionFile, user, assistant, settle, durableSize, expectDurable };
}

/** A well-formed assistant message: the lazy gate materializes the file for it. */
function assistantMessage(text: string) {
	return {
		role: "assistant" as const,
		provider: "anthropic",
		model: "claude-3-7-sonnet",
		content: [{ type: "text" as const, text }],
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		},
		api: "anthropic-messages" as const,
		stopReason: "stop" as const,
		timestamp: Date.now(),
	};
}

async function makeManager(): Promise<{
	backend: FakeBackend;
	storage: IndexedSessionStorage;
	manager: SessionManager;
}> {
	const backend = new FakeBackend();
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
	await manager.ensureOnDisk();
	await storage.drain();
	return { backend, storage, manager };
}

describe("SessionManager + indexed backend durability", () => {
	it("counts an append durable only once the backend confirms it, recovering a failed one", async () => {
		const { backend, user, settle, durableSize, expectDurable } = await setup(true);
		const before = durableSize();
		backend.failAppends = 1;
		user("lost turn");
		// The publish is still on the wire: the durable record must not lead it.
		expect(durableSize()).toBe(before);
		await settle();
		expect(durableSize()).toBe(before);
		// The next entry retries the whole in-memory transcript.
		user("recovered turn");
		await settle();
		await expectDurable("lost turn", "recovered turn");
	});

	it("keeps a hot append durable through a following atomic batch", async () => {
		const { manager, user, settle, expectDurable } = await setup(true);
		user("hot turn");
		await manager.appendEntriesAtomically(() => manager.appendCustomEntry("probe", { ok: true }));
		await settle();
		await expectDurable("hot turn", "probe");
	});

	it("recovers a rejected indexed full rewrite instead of staying on an unpublished size", async () => {
		const { backend, user, assistant, settle, expectDurable } = await setup(false);
		backend.failWrites = 1;
		assistant("first turn");
		await settle();
		user("second turn");
		await settle();
		await expectDurable("first turn", "second turn");
	});

	it("drops a turn queued behind a rejected unconfirmed rewrite and keeps the confirmed size", async () => {
		const backend = new FakeBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("expected a session file");

		// The first cold rewrite is rejected by the backend while a second turn
		// races it: the queued publish is only a promise, so the manager records
		// nothing durable until the backend confirms.
		backend.failWrites = 1;
		manager.appendMessage(assistantMessage("first turn"));
		expect(manager.captureState().expectedDiskSize).toBeNull();

		// The racing turn queues as an append behind the unconfirmed rewrite;
		// the store drops it when that rewrite fails, so it never lands as a
		// bare append on a body the backend refused.
		manager.appendMessage({ role: "user", content: "second turn", timestamp: Date.now() });
		await manager.flush().catch(() => {});
		await storage.drain().catch(() => {});

		// The rejected publish realigns to confirmed state, and the backend
		// holds no bare append from the race.
		expect(manager.captureState().onDisk).toBe(false);
		expect(manager.captureState().expectedDiskSize).toBeNull();
		expect(backend.files.get(sessionFile)).toBeUndefined();

		// Recovery converges: the full transcript publishes once the backend
		// accepts, with the durable record describing exactly those bytes.
		manager.appendMessage({ role: "user", content: "third turn", timestamp: Date.now() });
		await manager.flush().catch(() => {});
		await storage.drain().catch(() => {});

		const body = backend.files.get(sessionFile) ?? "";
		expect(body).toContain("first turn");
		expect(body).toContain("second turn");
		expect(body).toContain("third turn");
		expect(manager.captureState().expectedDiskSize).toBe(Buffer.byteLength(body, "utf8"));
		await manager.close();
	});

	it("rolls back a chained indexed append failure instead of stranding later rewrites (rJDg)", async () => {
		const { backend, user, assistant, settle, expectDurable } = await setup(false);
		assistant("base turn");
		await settle();
		// Two hot appends queue before the first publish fails: the second must not land without the first.
		backend.failAppends = 1;
		user("first queued turn", "second queued turn");
		await settle();
		user("healer turn");
		await settle();
		await expectDurable("base turn", "first queued turn", "second queued turn", "healer turn");
	});

	it("does not mark a superseded deferred rewrite current on confirm", async () => {
		const backend = new FakeBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("expected a session file");

		// The first cold rewrite queues its publish; a second turn races it.
		// When the first publish confirms, close must still have persisted the
		// whole transcript (rvEW).
		manager.appendMessage(assistantMessage("first turn"));
		manager.appendMessage({ role: "user", content: "second turn", timestamp: Date.now() });
		await manager.flush().catch(() => {});
		await storage.drain().catch(() => {});
		await manager.close();

		const body = backend.files.get(sessionFile) ?? "";
		expect(body).toContain("first turn");
		expect(body).toContain("second turn");
	});

	// Entries recorded during a held rewrite follow it as one append (real SQL backends:
	// sql-session-storage-manager.test.ts). Here the store rejects that append.
	it("recovers after the store rejects the append of entries recorded during a rewrite", async () => {
		const { backend, manager, user, assistant, settle, expectDurable } = await setup(true);
		assistant("seed reply");
		user("before rewrite");
		await settle();
		const hold = Promise.withResolvers<void>();
		backend.holdNextWrite = hold;
		const rewritePublished = manager.rewriteEntries();
		await backend.writeHeld.promise;
		backend.failAppends = 1;
		user("fenced append", "after fenced append");
		hold.resolve();
		await rewritePublished.catch(() => {});
		await settle();
		user("later turn 1", "later turn 2");
		await settle();
		// The rejected append this test is named for ran.
		expect(backend.failAppends).toBeLessThanOrEqual(0);
		await expectDurable("fenced append", "after fenced append", "later turn 1", "later turn 2");
	});

	it("publishes turns racing an unconfirmed rewrite as appends, without a persistence error", async () => {
		const backend = new FakeBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
		const errors: Error[] = [];
		manager.onPersistenceError(error => errors.push(error));
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("expected a session file");

		// The cold rewrite is queued, not confirmed, when the next turns arrive:
		// the normal shape of a turn on a remote store (one round trip per publish).
		manager.appendMessage(assistantMessage("first turn"));
		manager.appendMessage({ role: "user", content: "second turn", timestamp: Date.now() });
		manager.appendMessage({ role: "user", content: "third turn", timestamp: Date.now() });
		await manager.flush();
		await storage.drain();

		expect(errors).toEqual([]);
		const body = backend.files.get(sessionFile) ?? "";
		for (const turn of ["first turn", "second turn", "third turn"]) expect(body).toContain(turn);
		// One whole-body publish creates the row; the racing turns ride on it as appends.
		expect(backend.writeFullCount).toBe(1);
		expect(backend.appendCount).toBe(2);
		expect(manager.captureState().expectedDiskSize).toBe(Buffer.byteLength(body, "utf8"));
		await manager.close();
	});

	it("adopts a peer process's turns on a rewrite conflict instead of latching it", async () => {
		const { backend, storage, manager } = await makeManager();
		const errors: Error[] = [];
		manager.onPersistenceError(error => errors.push(error));
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("expected a session file");
		manager.appendMessage(assistantMessage("own turn"));
		await manager.flush();
		await storage.drain();

		// Another omp process (a second machine sharing the row) appends.
		const peerStorage = new IndexedSessionStorage(backend);
		await peerStorage.initialize();
		const peer = await SessionManager.open(sessionFile, "/sessions/proj", peerStorage);
		peer.appendMessage({ role: "user", content: "peer turn", timestamp: Date.now() });
		await peer.close();

		await manager.rewriteEntries();
		manager.appendMessage({ role: "user", content: "later turn", timestamp: Date.now() });
		await manager.flush();
		await storage.drain();

		expect(errors).toEqual([]);
		const body = backend.files.get(sessionFile) ?? "";
		for (const turn of ["own turn", "peer turn", "later turn"]) expect(body).toContain(turn);
		expect(manager.captureState().expectedDiskSize).toBe(Buffer.byteLength(body, "utf8"));
		await manager.close();
	});
});
