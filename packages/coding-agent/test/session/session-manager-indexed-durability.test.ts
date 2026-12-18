/**
 * Durability boundary for indexed backends (`IndexedSessionStorage`), exercised through `SessionManager`.
 * These backends update a local index immediately and queue the remote publish, so the manager's
 * durable-size record must never run ahead of what the backend confirmed: an inflated record feeds the
 * next recovery rewrite an impossible `expectedSize` and the CAS rejects it, losing in-memory entries.
 */

import { describe, expect, it } from "bun:test";
import { setImmediate } from "node:timers/promises";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageIndexEntry,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { parseSessionContent } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { overlayTitleSlotContent } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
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
	readonly writeHeld = Promise.withResolvers<void>();

	async init(): Promise<void> {}
	// The backend starts empty.
	async loadIndex(): Promise<SessionStorageIndexEntry[]> {
		return [];
	}
	async readFull(path: string): Promise<string | null> {
		return this.files.get(path) ?? null;
	}
	async readSlices(path: string, prefixBytes: number, suffixBytes: number): Promise<[string, string]> {
		const current = this.files.get(path);
		if (current === undefined) throw new Error(`missing session: ${path}`);
		const bytes = Buffer.from(current, "utf8");
		return [
			bytes.subarray(0, prefixBytes).toString("utf8"),
			bytes.subarray(Math.max(0, bytes.length - suffixBytes)).toString("utf8"),
		];
	}
	async append(path: string, line: string): Promise<void> {
		if (this.failAppends-- > 0) throw new Error("transient backend append failure");
		this.files.set(path, (this.files.get(path) ?? "") + line);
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
	}
	async updateSessionTitle(path: string, title: Parameters<typeof overlayTitleSlotContent>[1]): Promise<void> {
		const current = this.files.get(path);
		if (current === undefined) throw new Error("missing session");
		this.files.set(path, overlayTitleSlotContent(current, title));
	}
	truncate = unused;
	remove: SessionStorageBackend["remove"] = unused;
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
	return { backend, storage, manager, sessionFile, user, assistant, settle, durableSize, expectDurable };
}

describe("SessionManager + indexed backend durability", () => {
	it.each([false, true])("checks the transcript after interrupted indexed deletion (removed: %s)", async removed => {
		const { backend, storage, manager, sessionFile, user } = await setup(true);
		const other = manager.cloneCurrentSession();
		backend.remove = async () => {
			if (removed) backend.files.delete(sessionFile);
			throw new Error("removal interrupted");
		};
		await expect(manager.dropSession(sessionFile)).rejects.toThrow("removal interrupted");
		if (removed) {
			other.appendMessage({ role: "user", content: "second writer", timestamp: 1 });
			await expect(other.flush()).rejects.toBeInstanceOf(SessionWriteConflictError);
			expect(backend.files.has(sessionFile)).toBe(false);
			user("late entry");
			await expect(manager.flush()).rejects.toBeInstanceOf(SessionWriteConflictError);
			expect(backend.files.has(sessionFile)).toBe(false);
			backend.remove = async () => {
				backend.files.delete(sessionFile);
			};
			await manager.dropSession(sessionFile);
			await other.dropSession(sessionFile);
			expect(storage.existsSync(sessionFile)).toBe(false);
		} else {
			user("late entry");
			await manager.flush();
			expect(backend.files.get(sessionFile)).toContain("late entry");
		}
		await other.close();
		await manager.close();
	});

	it.each(["current", "unrelated"])("scopes a pending writer failure to the %s drop", async target => {
		const { backend, storage, manager, sessionFile, user } = await setup(true);
		const other = "/sessions/proj/saved.jsonl";
		storage.writeTextSync(other, "preserved");
		await storage.drain();
		const gate = Promise.withResolvers<void>();
		backend.append = async () => {
			await gate.promise;
			throw new Error("pending write failed");
		};
		backend.remove = async paths => {
			for (const file of paths) backend.files.delete(file);
		};
		user("discard me");
		const dropping = manager.dropSession(target === "current" ? sessionFile : other);
		gate.resolve();
		if (target === "unrelated") {
			await expect(dropping).rejects.toThrow("pending write failed");
			expect(backend.files.has(sessionFile)).toBe(true);
			await expect(storage.drain()).rejects.toThrow("pending write failed");
			await manager.dropSession(sessionFile);
		} else {
			await dropping;
		}
		expect(backend.files.has(sessionFile)).toBe(false);
		expect(backend.files.get(other)).toBe("preserved");
		await manager.close();
	});

	it("can explicitly discard the current journal after an indexed append fails", async () => {
		const { backend, storage, manager, sessionFile, user } = await setup(true);
		backend.failAppends = 1;
		backend.remove = async () => {
			backend.files.delete(sessionFile);
		};
		user("discarded");
		await expect(manager.flush()).rejects.toThrow("transient backend append failure");
		await manager.dropSession(sessionFile);
		expect(storage.existsSync(sessionFile)).toBe(false);
		expect(backend.files.has(sessionFile)).toBe(false);
		await manager.newSession();
		await manager.ensureOnDisk();
		await manager.close();
		expect(manager.isSessionConfirmedOnDisk()).toBe(true);
	});

	it("repairs an indexed title superseded by sealing without reporting a false failure", async () => {
		const { backend, manager, sessionFile } = await setup(true);
		const errors: Error[] = [];
		manager.onPersistenceError(error => errors.push(error));
		const renaming = manager.setSessionName("last title", "user");
		manager.seal();
		expect(await renaming).toBe(false);
		await manager.close();
		const body = parseSessionContent(backend.files.get(sessionFile)!);
		expect(body.titleSlot?.title).toBe("last title");
		expect(body.entries.filter(entry => entry.type === "title_change")).toHaveLength(1);
		expect(errors).toEqual([]);
	});

	it.each([false, true])(
		"a rejected append to a rolled back session does not poison the restored writer (sealed: %s)",
		async sealed => {
			const { backend, manager, storage, user, sessionFile, expectDurable } = await setup(true);
			const errors: Error[] = [];
			manager.onPersistenceError(error => errors.push(error));
			const snapshot = manager.captureState();
			backend.failAppends = 1;
			user("abandoned turn");
			manager.restoreState(snapshot);
			if (sealed) manager.seal();
			await expect(storage.drain()).rejects.toThrow("transient backend append failure");
			await manager.flush();
			expect(errors).toEqual([]);
			if (sealed) {
				await manager.close();
				expect(backend.files.get(sessionFile)).not.toContain("abandoned turn");
				return;
			}
			user("restored turn");
			await manager.flush();
			expect(backend.files.get(sessionFile)).not.toContain("abandoned turn");
			await expectDurable("restored turn");
		},
	);

	it("keeps the confirmed size after restoring a pending snapshot", async () => {
		const { backend, manager, assistant, settle, expectDurable } = await setup(false);
		const gate = Promise.withResolvers<void>();
		backend.holdNextWrite = gate;
		assistant("pending body");
		await backend.writeHeld.promise;
		const snapshot = manager.captureState();
		manager.restoreState(snapshot);
		gate.resolve();
		await settle();
		assistant("after restore");
		await manager.flush();
		await expectDurable("pending body", "after restore");
	});

	it("does not charge a previous hot append to the restored session", async () => {
		const { backend, manager, user, settle, expectDurable } = await setup(true);
		const snapshot = manager.captureState();
		await manager.newSession();
		await manager.ensureOnDisk();
		await settle();
		const gate = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		const append = backend.append.bind(backend);
		backend.append = async (path, line) => {
			entered.resolve();
			await gate.promise;
			await append(path, line);
		};
		user("other session");
		await entered.promise;
		manager.restoreState(snapshot);
		gate.resolve();
		await settle();
		await manager.rewriteEntries();
		await expectDurable();
	});

	it("does not apply an old deferred acknowledgement to a new session", async () => {
		const { backend, manager, assistant, sessionFile } = await setup(false);
		const gate = Promise.withResolvers<void>();
		backend.holdNextWrite = gate;
		assistant("outgoing body");
		await backend.writeHeld.promise;
		const successor = await manager.newSession().finally(() => gate.resolve());
		if (!successor) throw new Error("Missing successor");
		await manager.flush();
		await manager.rewriteEntries();
		await manager.close();
		expect(backend.files.get(sessionFile)).toContain("outgoing body");
		expect(backend.files.get(successor)).not.toContain("outgoing body");
	});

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

	it("keeps a rewrite racing an unconfirmed publish on the confirmed size (hV-oB)", async () => {
		const { backend, manager, sessionFile, user, assistant, settle, durableSize, expectDurable } = await setup(false);
		// The rejected cold rewrite is only a promise: nothing is recorded or exposed as current.
		backend.failWrites = 1;
		assistant("first turn");
		expect(durableSize()).toBeNull();
		expect(manager.captureState().onDisk).toBe(false);
		// The racing turn's cold rewrite carries the last confirmed token and fail-fasts rather than
		// landing as a bare append on the unconfirmed body.
		user("second turn");
		await settle();
		expect(durableSize()).toBeNull();
		expect(backend.files.get(sessionFile)).toBeUndefined();
		user("third turn");
		await settle();
		await expectDurable("first turn", "second turn", "third turn");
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

	it("does not mark a superseded deferred rewrite current on confirm (rvEW)", async () => {
		const { backend, manager, sessionFile, user, assistant, settle } = await setup(false);
		assistant("first turn");
		user("second turn");
		await settle();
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

	it("honors the commit guard on indexed title writes", async () => {
		const backend = new FakeBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
		await manager.ensureOnDisk();
		await storage.drain();
		const file = manager.getSessionFile();
		if (!file) throw new Error("Expected a session journal");

		await storage.updateSessionTitle(
			file,
			{ title: "Refused", source: "user", updatedAt: "t2" },
			{
				commitGuard: () => false,
			},
		);
		await storage.drain();
		expect(parseSessionContent(backend.files.get(file) ?? "").titleSlot?.title).not.toBe("Refused");

		await storage.updateSessionTitle(
			file,
			{ title: "Allowed", source: "user", updatedAt: "t3" },
			{
				commitGuard: () => true,
			},
		);
		await storage.drain();
		expect(parseSessionContent(backend.files.get(file) ?? "").titleSlot?.title).toBe("Allowed");
		await manager.close();
	});

	it("rechecks the commit guard at publish for a queued indexed title write", async () => {
		const backend = new FakeBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
		await manager.ensureOnDisk();
		await storage.drain();
		const file = manager.getSessionFile()!;
		const backendTitle = () => parseSessionContent(backend.files.get(file) ?? "").titleSlot?.title;
		const indexTitle = async () => parseSessionContent(await storage.readText(file)).titleSlot?.title;
		let allowed = true;
		const commitGuard = () => allowed;
		await storage.updateSessionTitle(
			file,
			{ title: "Before", source: "user", updatedAt: "t2" },
			{
				commitGuard: () => true,
			},
		);
		await storage.drain();
		expect(backendTitle()).toBe("Before");
		const revoked = storage.updateSessionTitle(
			file,
			{ title: "Revoked", source: "user", updatedAt: "t3" },
			{ commitGuard },
		);
		queueMicrotask(() => {
			allowed = false;
		});
		await revoked;
		await storage.drain();
		expect(backendTitle()).toBe("Before");
		expect(await indexTitle()).toBe("Before");
		allowed = true;
		const hold = Promise.withResolvers<void>();
		backend.holdNextWrite = hold;
		const heldBody = backend.files.get(file)!;
		const shadowed = storage.updateSessionTitle(
			file,
			{ title: "Shadowed", source: "user", updatedAt: "t4" },
			{ commitGuard },
		);
		storage.writeTextSync(file, heldBody);
		await backend.writeHeld.promise;
		storage.writeTextSync(
			file,
			overlayTitleSlotContent(heldBody, { title: "Newer", source: "user", updatedAt: "t5" }),
		);
		allowed = false;
		hold.resolve();
		await shadowed;
		await storage.drain();
		expect(backendTitle()).toBe("Newer");
		expect(await indexTitle()).toBe("Newer");
		allowed = true;
		await storage.updateSessionTitle(file, { title: "Allowed", source: "user", updatedAt: "t6" }, { commitGuard });
		await storage.drain();
		expect(backendTitle()).toBe("Allowed");
		expect(await indexTitle()).toBe("Allowed");
		await manager.close();
	});

	it.each(["append", "replace"])("does not inherit a cancelled body across a later %s", async operation => {
		const { backend, storage, manager, sessionFile: file } = await setup(true);
		await storage.updateSessionTitle(file, { title: "Kept", source: "user", updatedAt: "t1" });
		const original = backend.files.get(file)!;
		const discarded =
			overlayTitleSlotContent(original, { title: "Discarded", source: "user", updatedAt: "t2" }) + "extra bytes\n";
		const hold = Promise.withResolvers<void>();
		backend.holdNextWrite = hold;
		let allowed = true;
		const replacing = storage.writeTextAtomic(file, discarded, { commitGuard: () => allowed });
		storage.writeTextSync(file, original);
		await backend.writeHeld.promise;
		const writer = storage.openWriter(file);
		try {
			expect(storage.statSync(file).size).toBe(byteLength(discarded));
			writer.appendSync!("first\n");
			writer.appendSync!("second\n");
			if (operation === "replace")
				storage.writeTextSync(
					file,
					overlayTitleSlotContent(original, { title: "New", source: "user", updatedAt: "t3" }),
				);
			allowed = false;
		} finally {
			hold.resolve();
		}
		await replacing;
		await writer.close();
		await storage.drain();
		const actual = backend.files.get(file)!;
		expect(parseSessionContent(actual).titleSlot?.title).toBe(operation === "replace" ? "New" : "Kept");
		if (operation === "append") expect(actual).toBe(original + "first\nsecond\n");
		expect(await storage.readText(file)).toBe(actual);
		expect((await storage.readTextSlices(file, 512, 0))[0]).toBe(actual.slice(0, 512));
		expect(storage.statSync(file).size).toBe(byteLength(actual));
		await manager.close();
	});

	it("keeps a metadata rename while a replacement awaits readback", async () => {
		const { backend, storage, manager, sessionFile: file } = await setup(true);
		const entered = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const original = await storage.readText(file);
		const replacement = overlayTitleSlotContent(original, { title: "Replacement", source: "user", updatedAt: "t1" });
		const persist = backend.writeFull.bind(backend);
		backend.writeFull = async (...args) => {
			await persist(...args);
			throw new Error("lost receipt");
		};
		const read = backend.readFull.bind(backend);
		backend.readFull = async path => {
			const bytes = await read(path);
			entered.resolve();
			await resume.promise;
			return bytes;
		};
		const replacing = storage.writeTextAtomic(file, replacement);
		await entered.promise;
		let metadata = "";
		backend.updateSessionTitle = async (_path, update) => {
			metadata = update.title ?? "";
		};
		try {
			await storage.updateSessionTitle(file, { title: "Renamed", source: "user", updatedAt: "t2" });
		} finally {
			resume.resolve();
		}
		await replacing;
		expect(metadata).toBe("Renamed");
		expect(parseSessionContent(await storage.readText(file)).titleSlot?.title).toBe(metadata);
		expect(parseSessionContent((await storage.readTextSlices(file, 512, 0))[0]).titleSlot?.title).toBe(metadata);
		await manager.close();
	});

	it.each(["append", "failed replacement"])("keeps an in-flight title across a subsequent %s", async operation => {
		const { backend, storage, manager, sessionFile: file, user } = await setup(true);
		const entered = Promise.withResolvers<void>();
		const hold = Promise.withResolvers<void>();
		const update = backend.updateSessionTitle.bind(backend);
		backend.updateSessionTitle = async (...args) => {
			entered.resolve();
			await hold.promise;
			await update(...args);
		};
		const title = storage.updateSessionTitle(file, { title: "Confirmed", source: "user", updatedAt: "t1" });
		await entered.promise;
		try {
			if (operation === "append") user("appended");
			else {
				backend.failWrites = 1;
				storage.writeTextSync(file, "failed body");
			}
		} finally {
			hold.resolve();
		}
		await title;
		if (operation === "failed replacement")
			await expect(storage.drain()).rejects.toThrow("transient backend write failure");
		else await manager.flush();
		const actual = backend.files.get(file)!;
		expect(parseSessionContent(actual).titleSlot?.title).toBe("Confirmed");
		if (operation === "append") expect(actual).toContain("appended");
		expect(await storage.readText(file)).toBe(actual);
		await manager.close();
	});

	it.each(["allow", "revoke"])("appends inherit only a confirmed indexed title: %s", async outcome => {
		const backend = new FakeBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
		await manager.ensureOnDisk();
		await storage.drain();
		const file = manager.getSessionFile()!;
		await storage.updateSessionTitle(file, { title: "Before", source: "user", updatedAt: "t1" });
		let allowed = true;
		const pending = storage.updateSessionTitle(
			file,
			{ title: "Next", source: "user", updatedAt: "t2" },
			{ commitGuard: () => allowed },
		);
		await Promise.resolve();
		manager.appendMessage({ role: "user", content: "during rename", timestamp: 3 });
		manager.appendMessage({ role: "user", content: "later turn", timestamp: 4 });
		allowed = outcome === "allow";
		await pending;
		await manager.flush();
		const content = await storage.readText(file);
		const expected = allowed ? "Next" : "Before";
		expect(parseSessionContent(backend.files.get(file)!).titleSlot?.title).toBe(expected);
		expect(parseSessionContent(content).titleSlot?.title).toBe(expected);
		expect(parseSessionContent((await storage.readTextSlices(file, 512, 0))[0]).titleSlot?.title).toBe(expected);
		expect(content).toContain("during rename");
		expect(content).toContain("later turn");
		await manager.close();
	});

	it("an indexed read does not wait for a later blocked publish", async () => {
		const backend = new FakeBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const file = "/sessions/proj/ordered.jsonl";
		storage.writeTextSync(file, "before");
		await storage.drain();
		const writer = storage.openWriter(file);
		writer.appendSync!(" admitted");
		const reading = storage.readText(file);
		const hold = Promise.withResolvers<void>();
		backend.holdNextWrite = hold;
		storage.writeTextSync(file, "later");
		await backend.writeHeld.promise;
		try {
			expect(await Promise.race([reading, setImmediate()])).toBe("before admitted");
		} finally {
			hold.resolve();
			await storage.drain();
			await writer.close();
		}
	});

	it("keeps the confirmed title when an intervening full write rolls back", async () => {
		const backend = new FakeBackend();
		const storage = new IndexedSessionStorage(backend);
		await storage.initialize();
		const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
		await manager.ensureOnDisk();
		await storage.drain();
		const file = manager.getSessionFile()!;
		const original = backend.files.get(file)!;
		backend.failWrites = 1;
		const pending = storage.updateSessionTitle(file, { title: "Confirmed", source: "user", updatedAt: "t1" });
		storage.writeTextSync(
			file,
			overlayTitleSlotContent(original, { title: "Failed", source: "user", updatedAt: "t2" }),
		);
		await pending;
		await expect(storage.drain()).rejects.toThrow("transient backend write failure");
		expect(parseSessionContent(backend.files.get(file)!).titleSlot?.title).toBe("Confirmed");
		expect(parseSessionContent(await storage.readText(file)).titleSlot?.title).toBe("Confirmed");
		await manager.close();
	});

	it.each(["after rejection", "through a revoked title", "after replacement"])(
		"refuses a positional append to an unverified body %s",
		async timing => {
			const { backend, storage, manager, sessionFile: file } = await setup(true);
			const entered = Promise.withResolvers<void>();
			const hold = Promise.withResolvers<void>();
			backend.remove = async () => {
				backend.files.delete(file);
				entered.resolve();
				await hold.promise;
				throw new Error("metadata removal failed");
			};
			const removal = storage.unlink(file);
			let admit = true;
			const title =
				timing === "through a revoked title"
					? storage.updateSessionTitle(
							file,
							{ title: "Uncommitted", source: "user", updatedAt: "t1" },
							{ commitGuard: () => admit },
						)
					: undefined;
			await entered.promise;
			admit = false;
			if (!title) {
				hold.resolve();
				await expect(removal).rejects.toThrow("metadata removal failed");
			}
			if (timing === "after replacement") backend.files.set(file, "replacement\n");
			const writer = storage.openWriter(file);
			writer.appendSync!("late entry\n");
			if (title) {
				hold.resolve();
				await expect(removal).rejects.toThrow("metadata removal failed");
				await title;
			}
			await expect(writer.close()).rejects.toBeInstanceOf(SessionWriteConflictError);
			await expect(storage.drain()).rejects.toBeInstanceOf(SessionWriteConflictError);
			expect(backend.files.get(file)).toBe(timing === "after replacement" ? "replacement\n" : undefined);
			await manager.close();
		},
	);

	it("exposes the confirmed takeover while an earlier retained receipt is pending", async () => {
		const { backend, storage, manager, sessionFile: file } = await setup(true);
		backend.remove = async () => {
			throw new Error("removal failed");
		};
		await expect(storage.unlink(file)).rejects.toThrow("removal failed");
		const checking = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const commit = backend.writeFull.bind(backend);
		const read = backend.readFull.bind(backend);
		const successor = backend.files.get(file)! + "newer body\n";
		backend.writeFull = async (...args) => {
			await commit(...args);
			backend.writeFull = commit;
			backend.readFull = async path => {
				backend.readFull = read;
				checking.resolve();
				await release.promise;
				return read(path);
			};
			throw new Error("earlier reply lost");
		};
		const writer = storage.openWriter(file);
		writer.appendSync!("earlier line\n");
		await checking.promise;
		let confirmed: boolean;
		const following = storage.openWriter(file);
		const appended = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const append = backend.append.bind(backend);
		backend.append = async (...args) => {
			appended.resolve();
			await finish.promise;
			await append(...args);
		};
		try {
			storage.writeTextSync(file, successor);
			await storage.confirmWrites(file);
			confirmed = storage.existsConfirmedSync(file);
			following.appendSync!("next line\n");
			await appended.promise;
			release.resolve();
			await expect(writer.close()).rejects.toThrow("earlier reply lost");
		} finally {
			release.resolve();
			finish.resolve();
		}
		await following.close();
		await expect(storage.drain()).rejects.toThrow("earlier reply lost");
		const actual = successor + "next line\n";
		expect(await storage.readText(file)).toBe(actual);
		expect(storage.statSync(file).size).toBe(byteLength(actual));
		expect(confirmed).toBe(true);
		await manager.close();
	});

	it.each(["lands", "fails"])("settles a retained append with a lost receipt when the takeover %s", async outcome => {
		const { backend, storage, manager, sessionFile: file } = await setup(true);
		backend.remove = async () => {
			throw new Error("removal failed");
		};
		await expect(storage.unlink(file)).rejects.toThrow("removal failed");
		const started = Promise.withResolvers<void>();
		const superseded = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const commit = backend.writeFull.bind(backend);
		const read = backend.readFull.bind(backend);
		const original = backend.files.get(file)!;
		const successor = original + "newer body\n";
		backend.writeFull = async (...args) => {
			if (args[1] === successor) {
				try {
					if (outcome === "fails") throw new Error("takeover failed");
					await commit(...args);
				} finally {
					superseded.resolve();
				}
				return;
			}
			await commit(...args);
			started.resolve();
			await release.promise;
			backend.readFull = async path => {
				await superseded.promise;
				return read(path);
			};
			throw new Error("append reply lost");
		};
		const writer = storage.openWriter(file);
		writer.appendSync!("earlier line\n");
		await started.promise;
		storage.writeTextSync(file, successor);
		release.resolve();
		if (outcome === "lands") {
			await expect(writer.close()).rejects.toThrow("append reply lost");
			await expect(storage.drain()).rejects.toThrow("append reply lost");
		} else {
			await writer.close();
			await expect(storage.drain()).rejects.toThrow("takeover failed");
		}
		const expected = outcome === "lands" ? successor : original + "earlier line\n";
		expect(await storage.readText(file)).toBe(expected);
		expect(storage.statSync(file).size).toBe(byteLength(expected));
		expect(storage.existsConfirmedSync(file)).toBe(true);
		await manager.close();
	});

	it.each(["title", "append"])("recovers a lost receipt for a retained %s", async operation => {
		const { backend, storage, manager, sessionFile: file } = await setup(true);
		backend.remove = async () => {
			throw new Error("removal failed");
		};
		await expect(storage.unlink(file)).rejects.toThrow("removal failed");
		const persist = backend.writeFull.bind(backend);
		backend.writeFull = async (...args) => {
			await persist(...args);
			backend.writeFull = persist;
			throw new Error("reply lost");
		};
		const writer = storage.openWriter(file);
		try {
			if (operation === "title") {
				await storage.updateSessionTitle(file, { title: "Recovered", source: "user", updatedAt: "t2" });
			} else await writer.append("first durable line\n");
			await writer.append("following line\n");
			await writer.close();
			await storage.drain();
			const saved = backend.files.get(file)!;
			expect(storage.statSync(file).size).toBe(byteLength(saved));
			expect(storage.existsConfirmedSync(file)).toBe(true);
			expect(await storage.readText(file)).toBe(saved);
			if (operation === "title") expect(parseSessionContent(saved).titleSlot?.title).toBe("Recovered");
			else expect(saved.split("first durable line\n")).toHaveLength(2);
			expect(saved.endsWith("following line\n")).toBe(true);
		} finally {
			await manager.close();
		}
	});

	it.each(["title", "append"])("rejects a removal racing an unconfirmed %s after readback", async operation => {
		const { backend, storage, manager, sessionFile: file } = await setup(true);
		backend.remove = async () => {
			throw new Error("removal failed");
		};
		await expect(storage.unlink(file)).rejects.toThrow("removal failed");
		const read = backend.readFull.bind(backend);
		backend.readFull = async path => {
			const content = await read(path);
			backend.files.delete(path);
			return content;
		};
		if (operation === "append") {
			const writer = storage.openWriter(file);
			writer.appendSync!("late entry\n");
			await expect(writer.close()).rejects.toBeInstanceOf(SessionWriteConflictError);
			await expect(storage.drain()).rejects.toBeInstanceOf(SessionWriteConflictError);
		} else {
			await expect(
				storage.updateSessionTitle(file, { title: "Renamed", source: "user", updatedAt: "t2" }),
			).rejects.toBeInstanceOf(SessionWriteConflictError);
		}
		expect(backend.files.has(file)).toBe(false);
		await manager.close();
	});

	it("rebases the append that outlives a failed removal and a pending title", async () => {
		const { backend, storage, manager, sessionFile: file } = await setup(true);
		const entered = Promise.withResolvers<void>();
		const hold = Promise.withResolvers<void>();
		backend.remove = async () => {
			entered.resolve();
			await hold.promise;
			throw new Error("backend retained the journal");
		};
		const removing = storage.unlink(file);
		const title = storage.updateSessionTitle(file, { title: "Preserved", source: "user", updatedAt: "t1" });
		await entered.promise;
		const writer = storage.openWriter(file);
		writer.appendSync!("retained turn\n");
		hold.resolve();
		await expect(removing).rejects.toThrow("backend retained the journal");
		await title;
		await writer.close();
		await storage.drain();
		const actual = backend.files.get(file)!;
		expect(actual).toContain("retained turn");
		expect(storage.statSync(file).size).toBe(byteLength(actual));
		expect(storage.existsConfirmedSync(file)).toBe(true);
		expect(await storage.readText(file)).toBe(actual);
		storage.writeTextSync(file, actual, { expectedSize: byteLength(actual) });
		await manager.close();
	});

	it("rebases a later writer's append bridged past a failed append by a queued title", async () => {
		const { backend, storage, manager, sessionFile: file } = await setup(true);
		const entered = Promise.withResolvers<void>();
		const hold = Promise.withResolvers<void>();
		const append = backend.append.bind(backend);
		backend.append = async (path, line) => {
			entered.resolve();
			await hold.promise;
			await append(path, line);
		};
		backend.failAppends = 1;
		const writer1 = storage.openWriter(file);
		const title = storage.updateSessionTitle(file, { title: "Bridged", source: "user", updatedAt: "t1" });
		writer1.appendSync!("lost bridge\n");
		await entered.promise;
		const writer2 = storage.openWriter(file);
		writer2.appendSync!("kept bridge\n");
		hold.resolve();
		await title;
		await expect(writer1.close()).rejects.toThrow("transient backend append failure");
		await expect(storage.drain()).rejects.toThrow("transient backend append failure");
		await writer2.close();
		const actual = backend.files.get(file)!;
		expect(actual).not.toContain("lost bridge");
		expect(actual).toContain("kept bridge");
		expect(parseSessionContent(actual).titleSlot?.title).toBe("Bridged");
		const size = byteLength(actual);
		expect(storage.statSync(file).size).toBe(size);
		storage.writeTextSync(file, actual, { expectedSize: size });
		await storage.drain();
		expect(backend.files.get(file)).toBe(actual);
		await manager.close();
	});
	it.each(["before admission", "during publication"])(
		"does not expose a revoked optimistic title through indexed reads: %s",
		async timing => {
			const backend = new FakeBackend();
			const storage = new IndexedSessionStorage(backend);
			await storage.initialize();
			const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
			await manager.ensureOnDisk();
			await storage.drain();
			const file = manager.getSessionFile()!;
			const backendTitle = () => parseSessionContent(backend.files.get(file) ?? "").titleSlot?.title;
			const indexTitle = async () => parseSessionContent(await storage.readText(file)).titleSlot?.title;
			let allowed = true;
			const commitGuard = () => allowed;
			await storage.updateSessionTitle(
				file,
				{ title: "Before", source: "user", updatedAt: "t2" },
				{
					commitGuard: () => true,
				},
			);
			await storage.drain();
			expect(backendTitle()).toBe("Before");
			const revoked = storage.updateSessionTitle(
				file,
				{ title: "Revoked", source: "user", updatedAt: "t3" },
				{ commitGuard },
			);
			if (timing === "during publication") await Promise.resolve();
			const fullRead = storage.readText(file);
			const slicesRead = storage.readTextSlices(file, 512, 8);
			const zeroRead = storage.readTextSlices(file, 0, 0);
			queueMicrotask(() => {
				allowed = false;
			});
			await revoked;
			expect(await zeroRead).toEqual(["", ""]);
			expect(parseSessionContent(await fullRead).titleSlot?.title).toBe("Before");
			const [prefix] = await slicesRead;
			expect(parseSessionContent(prefix).titleSlot?.title).toBe("Before");
			await storage.drain();
			expect(backendTitle()).toBe("Before");
			expect(await indexTitle()).toBe("Before");
			await manager.close();
		},
	);
});
