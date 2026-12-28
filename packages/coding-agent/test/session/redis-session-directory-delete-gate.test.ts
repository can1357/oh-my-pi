import { describe, expect, it } from "bun:test";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { rejectionOf } from "../helpers/rejection";

const session = "/sessions/delete.jsonl";
const prefix = "/sessions/delete/";
const artifact = `${prefix}existing.txt`;
const child = `${prefix}new.txt`;
const outside = "/sessions/other.txt";

/** Let already-queued operations reach their backend or a directory gate. */
async function settleQueued() {
	for (let i = 0; i < 12; i++) await Promise.resolve();
}

async function openStorage(overrides: (files: Map<string, string>) => Partial<SessionStorageBackend>) {
	const files = new Map([
		[session, "transcript\n"],
		[artifact, "artifact\n"],
	]);
	const done = async () => {};
	const backend: SessionStorageBackend = {
		init: done,
		loadIndex: async () =>
			Array.from(files, ([path, content]) => ({ path, size: Buffer.byteLength(content), mtimeMs: 1 })),
		readFull: async path => files.get(path) ?? null,
		readSlices: async () => ["", ""],
		writeFull: async (path, content) => void files.set(path, content),
		append: done,
		updateSessionTitle: done,
		truncate: done,
		remove: async paths => {
			for (const path of paths) files.delete(path);
		},
		move: done,
		...overrides(files),
	};
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	return { storage, files };
}

describe("IndexedSessionStorage directory delete gates", () => {
	it("publishes a new child only after directory removal completes", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const events: string[] = [];
		const { storage, files } = await openStorage(files => ({
			removeDirectory: async (paths, directoryPrefix) => {
				expect(paths).toEqual([session, artifact]);
				expect(directoryPrefix).toBe(prefix);
				events.push("remove:start");
				started.resolve();
				await release.promise;
				for (const path of files.keys()) {
					if (paths.includes(path) || path.startsWith(directoryPrefix)) files.delete(path);
				}
				events.push("remove:done");
			},
			writeFull: async (path, content) => {
				events.push(path === child ? "child:write" : "outside:write");
				files.set(path, content);
			},
		}));
		const deleting = storage.deleteSessionWithArtifacts(session);
		await started.promise;
		storage.writeTextSync(child, "new child\n");
		await storage.writeText(outside, "sibling\n");
		expect(events).toEqual(["remove:start", "outside:write"]);
		release.resolve();
		await deleting;
		await storage.drain();
		expect(events).toEqual(["remove:start", "outside:write", "remove:done", "child:write"]);
		expect(files.get(child)).toBe("new child\n");
		expect(storage.existsSync(child)).toBe(true);
		expect(files.has(session)).toBe(false);
		expect(files.has(artifact)).toBe(false);
	});

	it("a mixed rename waits before changing the local index and then reports ENOENT", async () => {
		const writing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const blocker = `${prefix}blocker.txt`;
		let moves = 0;
		const { storage, files } = await openStorage(files => ({
			writeFull: async (path, content) => {
				if (path === blocker) {
					writing.resolve();
					await release.promise;
				}
				files.set(path, content);
			},
			removeDirectory: async paths => {
				for (const path of paths) files.delete(path);
			},
			move: async () => void moves++,
		}));
		storage.writeTextSync(blocker, "pending\n");
		await writing.promise;
		const deleting = storage.deleteSessionWithArtifacts(session);
		await settleQueued();
		const renamed = rejectionOf(storage.rename(artifact, child));
		await settleQueued();
		expect(moves).toBe(0);
		expect(storage.existsSync(artifact)).toBe(true);
		expect(storage.existsSync(child)).toBe(false);
		release.resolve();
		await deleting;
		expect(await renamed).toMatchObject({ code: "ENOENT" });
		expect(moves).toBe(0);
		expect(files.has(child)).toBe(false);
		expect(storage.existsSync(child)).toBe(false);
		await storage.drain();
	});

	it("releases waiting children when a declared path fails before removeDirectory is queued", async () => {
		const writing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let removals = 0;
		const { storage, files } = await openStorage(files => ({
			writeFull: async (path, content) => {
				if (path === artifact) {
					writing.resolve();
					await release.promise;
				}
				files.set(path, content);
			},
			removeDirectory: async () => void removals++,
		}));
		const failedWrite = rejectionOf(storage.writeText(artifact, "failed replacement\n"));
		await writing.promise;
		const deleted = rejectionOf(storage.deleteSessionWithArtifacts(session));
		await settleQueued();
		storage.writeTextSync(child, "surviving child\n");
		await storage.writeText(outside, "outside\n");
		expect(files.has(child)).toBe(false);
		const failure = new Error("artifact publish failed");
		release.reject(failure);
		expect(await failedWrite).toBe(failure);
		expect(await deleted).toBe(failure);
		await storage.drain();
		expect(removals).toBe(0);
		expect(files.get(child)).toBe("surviving child\n");
		expect(files.has(session)).toBe(true);
	});

	it("releases waiting children after removeDirectory rejects", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { storage, files } = await openStorage(() => ({
			removeDirectory: async () => {
				started.resolve();
				await release.promise;
			},
		}));
		const deleted = rejectionOf(storage.deleteSessionWithArtifacts(session));
		await started.promise;
		storage.writeTextSync(child, "surviving child\n");
		await storage.writeText(outside, "outside\n");
		expect(files.has(child)).toBe(false);
		const failure = new Error("directory removal failed");
		release.reject(failure);
		expect(await deleted).toBe(failure);
		await storage.drain();
		expect(files.get(child)).toBe("surviving child\n");
		expect(storage.existsSync(child)).toBe(true);
		expect(files.has(session)).toBe(true);
	});

	it("uses remove without holding new children for a backend without directory discovery", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { storage, files } = await openStorage(files => ({
			remove: async paths => {
				expect(paths).toEqual([session, artifact]);
				started.resolve();
				await release.promise;
				for (const path of paths) files.delete(path);
			},
		}));
		const deleting = storage.deleteSessionWithArtifacts(session);
		await started.promise;
		await storage.writeText(child, "published during remove\n");
		expect(files.get(child)).toBe("published during remove\n");
		release.resolve();
		await deleting;
		expect(files.has(session)).toBe(false);
		expect(files.get(child)).toBe("published during remove\n");
	});

	it("does not gate a declared path that the delete must await", async () => {
		const writing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const blocker = `${prefix}blocker.txt`;
		const { storage, files } = await openStorage(files => ({
			writeFull: async (path, content) => {
				if (path === blocker) {
					writing.resolve();
					await release.promise;
				}
				files.set(path, content);
			},
			removeDirectory: async paths => {
				for (const path of paths) files.delete(path);
			},
		}));
		storage.writeTextSync(blocker, "pending artifact\n");
		await writing.promise;
		const deleting = storage.deleteSessionWithArtifacts(session);
		await settleQueued();
		storage.writeTextSync(artifact, "replacement artifact\n");
		await storage.confirmWrites(artifact);
		expect(files.get(artifact)).toBe("replacement artifact\n");
		release.resolve();
		await deleting;
		await storage.drain();
		expect(files.has(session)).toBe(false);
		expect(files.has(artifact)).toBe(false);
	});

	it("keeps the second same-prefix gate after the first concurrent delete releases", async () => {
		const captured = Promise.withResolvers<void>();
		const readRelease = Promise.withResolvers<void>();
		const firstStarted = Promise.withResolvers<void>();
		const firstRelease = Promise.withResolvers<void>();
		const secondStarted = Promise.withResolvers<void>();
		const secondRelease = Promise.withResolvers<void>();
		let reads = 0;
		let removals = 0;
		const { storage, files } = await openStorage(files => ({
			readFull: async path => {
				if (path === session && ++reads <= 2) {
					if (reads === 2) captured.resolve();
					await readRelease.promise;
				}
				return files.get(path) ?? null;
			},
			removeDirectory: async paths => {
				if (++removals === 1) {
					firstStarted.resolve();
					await firstRelease.promise;
				} else {
					secondStarted.resolve();
					await secondRelease.promise;
				}
				for (const path of paths) files.delete(path);
			},
		}));
		const first = storage.deleteSessionWithArtifacts(session);
		const second = storage.deleteSessionWithArtifacts(session);
		await captured.promise;
		readRelease.resolve();
		await firstStarted.promise;
		firstRelease.resolve();
		await first;
		await secondStarted.promise;
		storage.writeTextSync(child, "after both deletes\n");
		await storage.writeText(outside, "outside\n");
		expect(files.has(child)).toBe(false);
		secondRelease.resolve();
		await second;
		await storage.drain();
		expect(files.get(child)).toBe("after both deletes\n");
	});
});
