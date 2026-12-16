import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { TITLE_CHANGE_ENTRY_TYPE } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SESSION_LEASES_KIND } from "../../src/session/move-control";
import { parseSessionContent } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager, type SessionPersistenceNotice } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { IsolatedDaemon } from "../fixtures/daemon-harness";
import { useTempAgentDir } from "../helpers/session-dirs-3";

class PausedTitleStorage extends FileSessionStorage {
	readonly paused = Promise.withResolvers<void>();
	readonly resume = Promise.withResolvers<void>();

	constructor(readonly pauseAt: "before append" | "after append") {
		super();
	}

	override openWriter(...args: Parameters<FileSessionStorage["openWriter"]>) {
		const writer = super.openWriter(...args);
		const holdAcknowledgement = () => {
			this.paused.resolve();
			return this.resume.promise;
		};
		if (this.pauseAt === "before append") {
			const flush = writer.flush.bind(writer);
			writer.flush = () => flush().then(holdAcknowledgement);
		} else {
			const append = writer.append.bind(writer);
			writer.append = line => append(line).then(holdAcknowledgement);
		}
		return writer;
	}
}

describe("queued session titles across lease loss", () => {
	const dirs = useTempAgentDir("omp-title-lease-");

	it.each(["before append", "after append"] as const)(
		"preserves the replacement journal and continues the title once when ownership is lost %s",
		async pauseAt => {
			await using daemon = await IsolatedDaemon.running();
			const storage = new PausedTitleStorage(pauseAt);
			const manager = SessionManager.create(dirs.cwd, undefined, storage);
			try {
				await manager.setSessionName("Initial title", "auto", "initial");
				await manager.ensureOnDisk();
				const file = manager.getSessionFile();
				if (!file) throw new Error("Expected a session journal");
				const id = manager.getSessionId();
				const turnId = manager.appendMessage({ role: "user", content: "our turn", timestamp: 1 });
				const original = await Bun.file(file).text();
				const foreign = SessionManager.createEmptySessionFile(dirs.cwd);
				const replacement = await Bun.file(foreign).text();
				const notices: SessionPersistenceNotice[] = [];
				manager.onPersistenceNotice(notice => notices.push(notice));
				const change = {
					type: TITLE_CHANGE_ENTRY_TYPE,
					parentId: turnId,
					title: "Our rename",
					previousTitle: "Initial title",
					source: "user",
					trigger: "rename",
				};

				const flush = pauseAt === "before append" ? manager.flush() : undefined;
				const pending = Promise.all([flush, manager.setSessionName("Our rename", "user", "rename")]);
				try {
					await Promise.race([storage.paused.promise, pending]);
					const inFlight = await Bun.file(file).text();
					if (pauseAt === "before append") {
						expect(inFlight).toBe(original);
					} else {
						expect(inFlight.startsWith(original)).toBe(true);
						expect(parseSessionContent(inFlight).entries.at(-1)).toMatchObject(change);
					}

					await daemon.restart(async () => {
						await fs.rename(foreign, file);
					});
				} finally {
					storage.resume.resolve();
					await pending;
				}

				expect(await Bun.file(file).text()).toBe(replacement);
				const sibling = manager.getSessionFile();
				if (!sibling) throw new Error("Expected a continuation journal");
				expect(sibling).not.toBe(file);
				expect(path.dirname(sibling)).toBe(path.dirname(file));
				expect(manager.getSessionId()).not.toBe(id);
				expect(notices).toEqual([{ reason: "lease-lost", from: file, to: sibling }]);
				const saved = parseSessionContent(await Bun.file(sibling).text());
				expect(saved.malformedRecords).toBe(0);
				expect(saved.entries).toEqual([
					expect.objectContaining({ type: "session", id: manager.getSessionId(), continuationOf: id }),
					...parseSessionContent(original).entries.slice(1),
					expect.objectContaining(change),
				]);
				expect(saved.titleSlot?.title).toBe("Our rename");
				expect(saved.titleSlot?.source).toBe("user");
				expect(saved.titleSlot?.updatedAt).toBe(saved.entries.at(-1)?.timestamp);
			} finally {
				await manager.close();
			}
		},
		30_000,
	);

	it.each(["rewrite", "move", "peer edit"])(
		"keeps physical journal order when a message overtakes title acknowledgement before %s",
		async action => {
			await using daemon = await IsolatedDaemon.running();
			const storage = new PausedTitleStorage("after append");
			const manager = SessionManager.create(dirs.cwd, undefined, storage);
			try {
				await manager.ensureOnDisk();
				const file = manager.getSessionFile()!;
				const id = manager.getSessionId();
				const title = manager.setSessionName("Correct title", "user");
				await storage.paused.promise;
				const messageId = manager.appendMessage({ role: "user", content: "original", timestamp: 1 });
				storage.resume.resolve();
				expect(await title).toBe(true);
				await manager.flush();
				const original = await Bun.file(file).text();
				const records = parseSessionContent(original).entries;
				expect(records.slice(1)).toMatchObject([
					{ type: TITLE_CHANGE_ENTRY_TYPE, title: "Correct title" },
					{ id: messageId, type: "message" },
				]);
				const peer = original.replace('"content":"original"', '"content":"revision"');
				if (action === "peer edit") expect(peer).not.toBe(original);
				await daemon.restart(async () => {
					if (action === "peer edit") await fs.writeFile(file, peer);
				});
				if (action === "move") {
					const destination = path.join(dirs.cwd, "moved");
					await fs.mkdir(destination);
					await manager.moveTo(destination, destination);
					expect(manager.getSessionFile()).toBe(path.join(destination, path.basename(file)));
				} else {
					await manager.rewriteEntries();
					if (action === "rewrite") expect(manager.getSessionFile()).toBe(file);
				}
				await manager.flush();
				const active = manager.getSessionFile()!;
				const currentId = manager.getSessionId();
				await manager.close();
				const saved = parseSessionContent(await Bun.file(active).text());
				if (action === "peer edit") {
					expect(active).not.toBe(file);
					expect(currentId).not.toBe(id);
					expect(await Bun.file(file).text()).toBe(peer);
					expect(saved.entries[0]).toMatchObject({ type: "session", id: currentId, continuationOf: id });
				} else expect(saved.entries[0]).toMatchObject({ type: "session", id });
				expect(saved.malformedRecords).toBe(0);
				expect(saved.titleSlot?.title).toBe("Correct title");
				expect(saved.entries.slice(1)).toEqual(records.slice(1));
			} finally {
				storage.resume.resolve();
				await manager.close();
			}
		},
		30_000,
	);

	it.each(["clone", "reopen", "restored", "long title"])(
		"keeps an in-place rename on its journal for a %s writer",
		async mode => {
			const owner = SessionManager.create(dirs.cwd);
			let writer = owner;
			try {
				await owner.setSessionName("earlier name", "auto");
				await owner.ensureOnDisk();
				const file = owner.getSessionFile()!;
				const id = owner.getSessionId();
				const title = mode === "long title" ? "제목".repeat(100) : "updated title";
				expect(await owner.setSessionName(title, "user")).toBe(true);
				await owner.flush();
				const original = await Bun.file(file).text();
				if (mode === "clone") writer = owner.cloneCurrentSession();
				else if (mode === "restored") owner.restoreState(owner.captureState());
				else await owner.close();
				const notices: SessionPersistenceNotice[] = [];
				writer.onPersistenceNotice(notice => notices.push(notice));
				const next = writer.appendMessage({ role: "user", content: "after rename", timestamp: 2 });
				await writer.flush();
				expect(writer.getSessionFile()).toBe(file);
				expect(writer.getSessionId()).toBe(id);
				expect(notices).toEqual([]);
				const saved = await Bun.file(file).text();
				expect(saved.startsWith(original)).toBe(true);
				const parsed = parseSessionContent(saved);
				expect(parsed.entries.at(-1)).toMatchObject({ id: next, message: { content: "after rename" } });
				expect(parsed.entries.at(-2)).toMatchObject({ type: TITLE_CHANGE_ENTRY_TYPE, title, source: "user" });
			} finally {
				if (writer !== owner) await writer.close();
				await owner.close();
			}
		},
	);

	it.each(["in-place", "full rewrite"])("does not acknowledge a title still queued at seal: %s", async mode => {
		const manager = SessionManager.create(dirs.cwd);
		await manager.ensureOnDisk();
		if (mode === "full rewrite") {
			const file = manager.getSessionFile()!;
			const header = manager.getHeader();
			await fs.writeFile(file, JSON.stringify(header) + "\n");
			await manager.setSessionFile(file);
		}
		const file = manager.getSessionFile();
		if (!file) throw new Error("Missing session file");
		const original = await Bun.file(file).text();
		const pending = manager.setSessionName("not published", "user");
		manager.seal();
		try {
			expect(await pending).toBe(false);
			await expect(manager.close()).rejects.toThrow("were not saved");
			expect(await Bun.file(file).text()).toBe(original);
		} finally {
			await manager.close().catch(() => undefined);
		}
	});

	it("does not run an outgoing queued title against a restored journal", async () => {
		const manager = SessionManager.create(dirs.cwd);
		await manager.ensureOnDisk();
		const snapshot = manager.captureState();
		const restored = manager.getSessionFile()!;
		const original = await Bun.file(restored).text();
		await manager.newSession();
		const renamed = manager.setSessionName("abandoned", "user");
		manager.restoreState(snapshot);
		try {
			expect(await renamed).toBe(false);
			await manager.flush();
			expect(await Bun.file(restored).text()).toBe(original);
			expect(manager.getSessionName()).not.toBe("abandoned");
		} finally {
			await manager.close();
		}
	});

	it("an old write failure cannot poison the session restored while it was in flight", async () => {
		const storage = new FileSessionStorage();
		const manager = SessionManager.create(dirs.cwd, undefined, storage);
		await manager.ensureOnDisk();
		const snapshot = manager.captureState();
		await manager.newSession();
		const writing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const original = storage.writeLinesAtomic.bind(storage);
		storage.writeLinesAtomic = async () => {
			writing.resolve();
			await release.promise;
			throw new Error("abandoned write failed");
		};
		const pending = manager.rewriteEntries();
		try {
			await writing.promise;
			manager.restoreState(snapshot);
			storage.writeLinesAtomic = original;
			release.resolve();
			await expect(pending).rejects.toThrow("abandoned write failed");
			await manager.flush();
			expect(await manager.setSessionName("restored title", "user")).toBe(true);
			expect(parseSessionContent(await Bun.file(snapshot.sessionFile!).text()).titleSlot?.title).toBe(
				"restored title",
			);
		} finally {
			release.resolve();
			await manager.close().catch(() => undefined);
		}
	});

	it("acknowledges a full title rewrite sealed after publication", async () => {
		const storage = new FileSessionStorage();
		const manager = SessionManager.create(dirs.cwd, undefined, storage);
		await manager.ensureOnDisk();
		const file = manager.getSessionFile();
		if (!file) throw new Error("Missing session file");
		await fs.writeFile(file, JSON.stringify(manager.getHeader()) + "\n");
		await manager.setSessionFile(file);
		const write = storage.writeLinesAtomic.bind(storage);
		storage.writeLinesAtomic = async (...args) => {
			await write(...args);
			manager.seal();
		};
		try {
			expect(await manager.setSessionName("landed", "user")).toBe(true);
			await manager.close();
			expect(parseSessionContent(await Bun.file(file).text()).titleSlot?.title).toBe("landed");
		} finally {
			await manager.close().catch(() => undefined);
		}
	});

	it("accepts a sealed title already published in a continuation before acknowledgement", async () => {
		await using _daemon = await IsolatedDaemon.running();
		const storage = new PausedTitleStorage("after append");
		const manager = SessionManager.create(dirs.cwd, undefined, storage);
		try {
			await manager.ensureOnDisk();
			const originalId = manager.getSessionId();
			const pending = manager.setSessionName("Saved title", "user");
			await storage.paused.promise;
			const owned = storage.hasSessionClaim.bind(storage);
			storage.hasSessionClaim = (id, file) => id !== originalId && owned(id, file);
			manager.appendMessage({ role: "user", content: "new turn", timestamp: 1 });
			const file = manager.getSessionFile();
			if (!file) throw new Error("Missing continuation");
			expect(manager.getHeader()?.continuationOf).toBe(originalId);
			manager.seal();
			storage.resume.resolve();
			expect(await pending).toBe(true);
			await manager.close();
			expect(parseSessionContent(await Bun.file(file).text()).titleSlot?.title).toBe("Saved title");
		} finally {
			storage.resume.resolve();
			await manager.close().catch(() => undefined);
		}
	}, 30_000);

	it("rejects close without rewriting a stale title slot when sealed before append acknowledgement", async () => {
		await using _daemon = await IsolatedDaemon.running();
		const storage = new PausedTitleStorage("after append");
		const manager = SessionManager.create(dirs.cwd, undefined, storage);
		try {
			await manager.setSessionName("Initial title", "auto", "initial");
			await manager.ensureOnDisk();
			const file = manager.getSessionFile();
			if (!file) throw new Error("Expected a session journal");

			const pending = manager.setSessionName("Our rename", "user", "rename");
			await storage.paused.promise;
			manager.seal();
			const sealed = await Bun.file(file).text();
			storage.resume.resolve();
			expect(await pending).toBe(false);

			const journal = parseSessionContent(sealed);
			expect(journal.entries.at(-1)).toMatchObject({ type: TITLE_CHANGE_ENTRY_TYPE, title: "Our rename" });
			expect(journal.titleSlot?.title).toBe("Initial title");
			await expect(manager.close()).rejects.toThrow("were not saved");
			expect(await Bun.file(file).text()).toBe(sealed);
		} finally {
			storage.resume.resolve();
			await manager.close().catch(() => undefined);
		}
	}, 30_000);

	it("does not let an in-place title write overwrite a peer journal claimed after the ownership check", async () => {
		await using daemon = await IsolatedDaemon.running();
		const storage = new PeerTitleStorage();
		const manager = SessionManager.create(dirs.cwd, undefined, storage);
		try {
			await manager.setSessionName("Initial title", "auto", "initial");
			await manager.ensureOnDisk();
			const file = manager.getSessionFile();
			if (!file) throw new Error("Expected a session journal");
			storage.sessionId = manager.getSessionId();
			storage.daemon = daemon;
			manager.appendMessage({ role: "user", content: "our turn", timestamp: 1 });
			await manager.flush();
			storage.armed = true;

			await manager.setSessionName("Our rename", "user", "rename");
			expect(await Bun.file(file).text()).toBe(storage.peerBody);

			manager.flushSync();
			const sibling = manager.getSessionFile();
			if (!sibling) throw new Error("Expected a continuation journal");
			expect(sibling).not.toBe(file);
			expect(parseSessionContent(await Bun.file(sibling).text()).titleSlot?.title).toBe("Our rename");
			expect(await Bun.file(file).text()).toBe(storage.peerBody);
		} finally {
			await manager.close();
		}
	}, 30_000);
});

class PeerTitleStorage extends FileSessionStorage {
	armed = false;
	daemon: IsolatedDaemon | undefined;
	sessionId = "";
	peerBody = "";

	override async updateSessionTitle(...args: Parameters<FileSessionStorage["updateSessionTitle"]>) {
		if (this.armed) {
			this.armed = false;
			if (!this.daemon) throw new Error("Missing daemon fixture");
			const peer = await this.daemon.restart();
			const granted = await peer.call(SESSION_LEASES_KIND, "claim", {
				profile: getSessionsDir(),
				key: `session:${this.sessionId}`,
				session: { id: this.sessionId, file: args[0] },
			});
			if (granted !== true) throw new Error("Peer claim refused");
			await new FileSessionStorage().updateSessionTitle(args[0], {
				title: "Peer title",
				source: "user",
				updatedAt: new Date().toISOString(),
			});
			this.peerBody = await Bun.file(args[0]).text();
		}
		return super.updateSessionTitle(...args);
	}
}
