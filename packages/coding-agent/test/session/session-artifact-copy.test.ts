import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as localRootModule from "@oh-my-pi/pi-coding-agent/internal-urls/local-root";
import { SESSION_EXIT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { ChangeJournal } from "@oh-my-pi/pi-coding-agent/commit/selective/journal";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { CHANGE_BLOBS_DIR, CHANGE_JOURNAL_FILE } from "@oh-my-pi/pi-coding-agent/session/artifacts-dir-entries";
import { parseSessionContent } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { copySessionArtifacts, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, SessionLockError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SESSION_LEASES_KIND } from "@oh-my-pi/pi-coding-agent/session/move-control";
import { OutputSink } from "@oh-my-pi/pi-coding-agent/tools/streaming-output";
import { getSessionsDir, TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";
import { openJournal, skewPathIdentity } from "../fixtures/open-journal";
import { writeJsonl } from "../helpers/session-dirs-3";
import { SYMLINKS_USABLE } from "../helpers/symlink-support";

const spill = path.join("local", "1.log");

class ContendedStorage extends FileSessionStorage {
	contested?: string;
	gate: Promise<void> | undefined;
	entered: PromiseWithResolvers<void> | undefined;

	override claimSession(...args: Parameters<FileSessionStorage["claimSession"]>) {
		return args[0] === this.contested ? null : super.claimSession(...args);
	}

	override hasSessionClaim(sessionId: string): boolean {
		return sessionId !== this.contested && super.hasSessionClaim(sessionId);
	}

	override async writeLinesAtomic(...args: Parameters<FileSessionStorage["writeLinesAtomic"]>) {
		if (this.gate) {
			this.entered?.resolve();
			await this.gate;
		}
		return super.writeLinesAtomic(...args);
	}
}

async function openContested(dir: TempDir, link?: string) {
	const storage = new ContendedStorage();
	const id = Bun.randomUUIDv7();
	storage.contested = id;
	const source = await writeJsonl(dir.join("source.jsonl"), [
		{ type: "session", version: CURRENT_SESSION_VERSION, id, timestamp: "2026-10-15T00:00:00Z", cwd: dir.path() },
	]);
	await Bun.write(dir.join("source", spill), "original output");
	if (link) await fs.promises.symlink(source, link, "file");
	const manager = await SessionManager.open(link ?? source, dir.path(), storage, { suppressBreadcrumb: true });
	return { manager, storage, id };
}

function continuationRoot(manager: SessionManager, previousId: string): string {
	expect(manager.getHeader()?.continuationOf).toBe(previousId);
	const root = manager.getArtifactsDir();
	if (!root) throw new Error("Missing continuation artifact directory");
	return root;
}

async function withBlockedContinuation(
	dir: TempDir,
	run: (manager: SessionManager, root: string, release: () => void, storage: ContendedStorage) => Promise<void>,
) {
	const source = path.join(await fs.promises.realpath(dir.path()), "source");
	const { manager, storage, id } = await openContested(dir);
	const release = Promise.withResolvers<void>();
	const cp = fs.promises.cp.bind(fs.promises);
	let firstCopy: Promise<void> | undefined;
	const copy = spyOn(fs.promises, "cp").mockImplementation((from, to, options) => {
		if (from !== source || firstCopy) return cp(from, to, options);
		firstCopy = release.promise.then(() => cp(from, to, options));
		return firstCopy;
	});
	try {
		await manager.rewriteEntries();
		const root = continuationRoot(manager, id);
		await waitFor(() => firstCopy !== undefined, "first artifact copy", 2_000);
		await run(manager, root, release.resolve, storage);
	} finally {
		release.resolve();
		copy.mockRestore();
		await Promise.all([firstCopy, manager.close()]);
	}
}

async function refuseEdit(
	{ manager, storage, entryId }: { manager: SessionManager; storage: ContendedStorage; entryId: string },
	content: string,
	onStaged?: () => void,
) {
	const entry = manager.getEntry(entryId);
	if (entry?.type !== "message" || entry.message.role !== "user") throw new Error("Missing user turn");
	entry.message.content = content;
	const gate = Promise.withResolvers<void>();
	storage.gate = gate.promise;
	storage.entered = Promise.withResolvers<void>();
	const rewriting = manager.rewriteEntries();
	try {
		await withTimeout(storage.entered.promise, 2_000, new Error("Timed out staging user edit"));
		storage.contested = manager.getSessionId();
		onStaged?.();
	} finally {
		gate.resolve();
		await rewriting;
	}
}

async function expectPending<T>(operation: Promise<T>) {
	const pending = new Error("Still waiting for the blocked artifact copy");
	await expect(withTimeout(operation, 250, pending)).rejects.toBe(pending);
}

describe("continuation artifacts", () => {
	it.each(["journal", "adopted draft without a journal"])(
		"serializes draft consumption, clearing and saving against a peer: %s",
		async kind => {
			await using daemon = await IsolatedDaemon.running();
			using dir = TempDir.createSync("omp-consuming-draft-");
			const parent = SessionManager.create(dir.path(), dir.path());
			const child = SessionManager.create(dir.path(), dir.path());
			child.adoptArtifactManager(parent.getArtifactManager());
			const saver = kind === "journal" ? parent : child;
			try {
				await saver.saveDraft("first");
				const file = parent.getSessionFile()!;
				const peer = await daemon.peer();
				const claim = { profile: getSessionsDir(), key: `publish:${file}` };
				expect(await peer.call(SESSION_LEASES_KIND, "claim", claim)).toBe(true);
				try {
					await expect(parent.consumeDraft()).rejects.toBeInstanceOf(SessionLockError);
					await expect(saver.saveDraft("")).rejects.toBeInstanceOf(SessionLockError);
					await expect(saver.saveDraft("second")).rejects.toBeInstanceOf(SessionLockError);
				} finally {
					await peer.call(SESSION_LEASES_KIND, "release", claim);
				}
				expect(await parent.consumeDraft()).toBe("first");
				await saver.saveDraft("second");
				expect(await parent.consumeDraft()).toBe("second");
				expect(await parent.consumeDraft()).toBeNull();
			} finally {
				await child.close();
				await parent.close();
			}
		},
		30_000,
	);

	it.each(["claim", "revalidation"])(
		"fences a continuation that loses its %s while staging",
		async loss => {
			await using _daemon = await IsolatedDaemon.running();
			using dir = TempDir.createSync("omp-staging-loss-");
			const { manager, storage, id } = await openContested(dir);
			const write = storage.writeLinesSync.bind(storage);
			let refusedPath = "";
			let refusedId = "";
			spyOn(storage, "writeLinesSync").mockImplementationOnce((file, lines, options) => {
				refusedPath = file;
				refusedId = manager.getSessionId();
				if (loss === "claim") storage.contested = refusedId;
				else spyOn(storage, "sessionClaimRevalidated").mockReturnValueOnce(false);
				write(file, lines, options);
			});
			try {
				manager.appendMessage({ role: "user", content: "keep this turn", timestamp: 1 });
				manager.flushSync();
				expect(refusedId).not.toBe(id);
				expect(refusedPath).not.toBe("");
				expect(fs.existsSync(refusedPath)).toBe(false);
				expect(manager.getSessionFile()).not.toBe(refusedPath);
				const saved = manager.getSessionFile();
				if (!saved) throw new Error("Missing journal");
				expect(fs.readFileSync(saved, "utf8")).toContain("keep this turn");
			} finally {
				await manager.close();
			}
		},
		30_000,
	);

	it.each(["rewrite", "rename"])("protects a journal when broker revalidation refuses the %s", async operation => {
		using dir = TempDir.createSync("omp-revalidate-owner-");
		const storage = new FileSessionStorage();
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		try {
			const { file, id, original, entryId } = await openJournal(manager);
			const revalidate = storage.sessionClaimRevalidated.bind(storage);
			storage.sessionClaimRevalidated = current => current !== id && revalidate(current);
			if (operation === "rename") await manager.setSessionName("local title", "user");
			else {
				const entry = manager.getEntry(entryId);
				if (entry?.type !== "message" || entry.message.role !== "user") throw new Error("Missing user turn");
				entry.message.content = "local revision";
				await manager.rewriteEntries();
			}
			await manager.flush();
			expect(await Bun.file(file).text()).toBe(original);
			const continued = continuationRoot(manager, id);
			expect(await Bun.file(continued + ".jsonl").text()).toContain(
				operation === "rename" ? "local title" : "local revision",
			);
		} finally {
			await manager.close();
		}
	});

	it("rechecks the selected continuation during authoritative repair", async () => {
		await using _daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-authoritative-continuation-");
		const { manager, storage } = await openContested(dir);
		const gate = Promise.withResolvers<void>();
		try {
			storage.gate = gate.promise;
			storage.entered = Promise.withResolvers<void>();
			const repair = manager.recoverPersistenceFromCurrentState();
			await storage.entered.promise;
			const refused = manager.getSessionFile();
			if (!refused) throw new Error("Expected a continuation");
			storage.contested = manager.getSessionId();
			gate.resolve();
			await repair;
			await manager.close();
			expect(fs.existsSync(refused)).toBe(false);
			expect(manager.getSessionFile()).not.toBe(refused);
			expect(manager.getHeader()?.continuationOf).toBe(storage.contested);
		} finally {
			gate.resolve();
			await manager.close().catch(() => undefined);
		}
	}, 30_000);

	it.each(["flush", "flushSync"] as const)(
		"keeps both halves of an open spill across %s",
		async drain => {
			using dir = TempDir.createSync("omp-open-spill-");
			const { manager } = await openContested(dir);
			const allocated = Promise.withResolvers<string>();
			const sink = new OutputSink({
				spillThreshold: 4,
				artifactMaxBytes: 0,
				allocateArtifact: async () => {
					const allocation = await manager.allocateArtifactPath();
					if (!allocation.path) throw new Error("Missing spill path");
					allocated.resolve(allocation.path);
					return allocation;
				},
			});
			try {
				const prefix = "p".repeat(128 * 1024);
				sink.push(prefix);
				const previous = await allocated.promise;
				await waitFor(() => fs.statSync(previous).size > 0, "prefix to reach disk");
				await manager.rewriteEntries();
				await manager[drain]();
				sink.push("suffix");
				const result = await sink.dump();
				if (!result.artifactId) throw new Error("Missing output ID");
				await manager.close();
				const saved = await manager.getArtifactPath(result.artifactId);
				if (!saved) throw new Error("Missing completed spill");
				expect(saved).not.toBe(previous);
				expect(await Bun.file(saved).text()).toBe(`${prefix}suffix`);
			} finally {
				await sink.dispose();
				await manager.close();
			}
		},
		30_000,
	);

	it.each(["during copy", "after flush", "after rollback", "after child rollback"])(
		"keeps adopted child spills distinct %s",
		async timing => {
			using dir = TempDir.createSync("omp-adopted-spills-");
			const { manager } = await openContested(dir);
			const child = SessionManager.inMemory(dir.path());
			const shared = manager.getArtifactManager();
			child.adoptArtifactManager(shared);
			if (timing === "after child rollback") {
				const snapshot = child.captureState();
				await child.newSession();
				child.restoreState(snapshot);
			}
			const previous = shared.dir;
			const inherited = await shared.save("inherited");
			if (timing === "after rollback") {
				const snapshot = manager.captureState();
				await manager.newSession();
				manager.getArtifactManager();
				manager.restoreState(snapshot);
			}
			const release = Promise.withResolvers<void>();
			const started = Promise.withResolvers<void>();
			const cp = fs.promises.cp.bind(fs.promises);
			const source = await fs.promises.realpath(dir.join("source"));
			const copy = spyOn(fs.promises, "cp").mockImplementation(async (from, to, options) => {
				if (from === source) {
					started.resolve();
					await release.promise;
				}
				return cp(from, to, options);
			});
			try {
				await manager.rewriteEntries();
				await started.promise;
				if (timing !== "during copy") {
					release.resolve();
					await manager.flush();
				}
				const saving = child.saveArtifact("child output");
				if (timing === "during copy") await expectPending(saving);
				release.resolve();
				const [childId, parentId] = await Promise.all([saving, manager.saveArtifact("parent output")]);
				if (!childId || !parentId) throw new Error("Missing spill ID");
				expect(childId).not.toBe(parentId);
				expect(child.getArtifactsDir()).toBe(manager.getArtifactsDir());
				for (const [id, text] of [
					[inherited, "inherited"],
					[childId, "child output"],
					[parentId, "parent output"],
				]) {
					const file = await manager.getArtifactPath(id);
					if (!file) throw new Error(`Missing spill ${id}`);
					expect(await child.getArtifactPath(id)).toBe(file);
					expect(await Bun.file(file).text()).toBe(text);
				}
				expect(fs.existsSync(path.join(previous, `${childId}.log`))).toBe(false);
			} finally {
				release.resolve();
				copy.mockRestore();
				await child.close();
				await manager.close();
			}
		},
		30_000,
	);

	it("detached child output stays in the adopted spill namespace", async () => {
		using dir = TempDir.createSync("omp-detached-child-");
		const parent = SessionManager.create(dir.path(), dir.path());
		const child = SessionManager.create(dir.path(), dir.path());
		child.adoptArtifactManager(parent.getArtifactManager());
		const id = await parent.saveArtifact("parent");
		const detached = child.cloneCurrentSession();
		try {
			await child.newSession();
			const saved = await detached.saveArtifact("late output");
			if (!saved || !id) throw new Error("Missing spill");
			expect(saved).not.toBe(id);
			expect(await Bun.file((await parent.getArtifactPath(saved))!).text()).toBe("late output");
			expect(await Bun.file((await parent.getArtifactPath(id))!).text()).toBe("parent");
		} finally {
			await Promise.all([parent.close(), child.close(), detached.close()]);
		}
	});

	it("a discarded child cannot write late output into its former parent's root", async () => {
		using dir = TempDir.createSync("omp-dropped-child-");
		const parent = SessionManager.create(dir.path(), dir.path());
		const child = SessionManager.create(dir.path(), dir.path());
		child.adoptArtifactManager(parent.getArtifactManager());
		const detached = child.cloneCurrentSession({ persist: false });
		try {
			const id = await detached.saveArtifact("private output");
			if (!id) throw new Error("Missing local spill");
			expect(await parent.getArtifactPath(id)).toBeNull();
			expect(await Bun.file((await detached.getArtifactPath(id))!).text()).toBe("private output");
		} finally {
			await Promise.all([parent.close(), child.close(), detached.close()]);
		}
	});

	it("a clone waits for the outgoing artifact copy before allocating", async () => {
		using dir = TempDir.createSync("omp-clone-copy-");
		await Bun.write(dir.join("source", "local", "0.log"), "previous zero");
		await withBlockedContinuation(dir, async (manager, root, release) => {
			const clone = manager.cloneCurrentSession();
			try {
				const saved = clone.saveArtifact("clone output");
				await expectPending(saved);
				release();
				const id = await saved;
				expect(id).not.toBe("0");
				expect(id).not.toBe("1");
				expect(await Bun.file(path.join(root, "local", "0.log")).text()).toBe("previous zero");
				expect(await Bun.file(path.join(root, spill)).text()).toBe("original output");
				expect(await Bun.file(path.join(root, "local", id + ".log")).text()).toBe("clone output");
			} finally {
				release();
				await clone.close();
			}
		});
	});

	it("restores the first copy barrier before allocating spills after a second fork", async () => {
		using dir = TempDir.createSync("omp-restore-copy-");
		await Bun.write(dir.join("source", "local", "0.log"), "original zero");
		await withBlockedContinuation(dir, async (manager, root, release) => {
			const entry = manager.appendMessage({ role: "user", content: "fork me", timestamp: 1 });
			const snapshot = manager.captureState();
			manager.createBranchedSession(entry, { copyArtifacts: true });
			manager.restoreState(snapshot);
			const saving = manager.saveArtifact("new output");
			await expectPending(saving);
			release();
			const id = await saving;
			expect(await Bun.file(path.join(root, "local", "0.log")).text()).toBe("original zero");
			expect(await Bun.file(path.join(root, "local", id + ".log")).text()).toBe("new output");
		});
	});

	it("notifies location subscribers of the live continuation", async () => {
		using dir = TempDir.createSync("omp-new-location-");
		const { manager, id } = await openContested(dir);
		const locations: (string | undefined)[] = [];
		manager.onLocationChanged(() => locations.push(manager.getSessionFile()));
		try {
			manager.appendMessage({ role: "user", content: "new location", timestamp: 1 });
			await manager.flush();
			expect(locations).toEqual([continuationRoot(manager, id) + ".jsonl"]);
		} finally {
			await manager.close();
		}
	});

	it("orders child change records after inherited history during a continuation copy", async () => {
		using dir = TempDir.createSync("omp-change-copy-");
		const file = dir.join("work.ts");
		const source = ChangeJournal.at(dir.join("source"));
		source.recordChange({ agent: "Main", tool: "write", path: file, before: null, after: "first" });
		await source.flush();
		await withBlockedContinuation(dir, async (manager, root, release) => {
			const child = SessionManager.inMemory(dir.path());
			child.adoptArtifactManager(manager.getArtifactManager());
			const journal = ChangeJournal.at(root);
			journal.recordChange(
				{ agent: "child", parent: "Main", tool: "edit", path: file, before: "first", after: "second" },
				() => child.getArtifactManager().waitForReady?.(),
			);
			const reading = journal.read();
			await expectPending(reading);
			release();
			const records = await reading;
			expect(records.map(record => record.agent)).toEqual(["Main", "child"]);
			expect(await journal.snapshots(records)).toEqual([
				{ agent: "Main", before: null, after: "first" },
				{ agent: "child", before: "first", after: "second" },
			]);
			await child.close();
		});
	});

	it.each(["async", "sync"])(
		"keeps unrelated artifacts when a destination directory is occupied during %s copy",
		async mode => {
			using dir = TempDir.createSync("omp-artifact-overlap-");
			const { manager, id } = await openContested(dir);
			try {
				await Bun.write(dir.join("source", "z-plan.md"), "inherited plan");
				manager.appendMessage({ role: "user", content: "start", timestamp: 1 });
				const root = continuationRoot(manager, id);
				fs.mkdirSync(root, { recursive: true });
				fs.writeFileSync(path.join(root, "local"), "new file");
				if (mode === "sync") manager.flushSync();
				else await manager.flush();
				expect(fs.readFileSync(path.join(root, "local"), "utf8")).toBe("new file");
				expect(fs.readFileSync(path.join(root, "z-plan.md"), "utf8")).toBe("inherited plan");
			} finally {
				await manager.close();
			}
		},
	);

	it("rollback releases the restored spill root from an unrelated destination copy", async () => {
		using dir = TempDir.createSync("omp-rollback-pending-");
		const { manager } = await openContested(dir);
		const shared = manager.getArtifactManager();
		const snapshot = manager.captureState();
		const blocked = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const copy = fs.promises.cp.bind(fs.promises);
		const held = spyOn(fs.promises, "cp").mockImplementation(async (from, to, options) => {
			blocked.resolve();
			await release.promise;
			await copy(from, to, options);
		});
		try {
			await manager.rewriteEntries();
			await blocked.promise;
			manager.restoreState(snapshot);
			const restored = await withTimeout(shared.getPath("1"), 2000, new Error("restored root still waiting"));
			if (!restored) throw new Error("Missing source spill");
			expect(await Bun.file(restored).text()).toBe("original output");
		} finally {
			release.resolve();
			held.mockRestore();
			await manager.close();
		}
	});

	it("rebinds live children when rollback undoes a continuation", async () => {
		using dir = TempDir.createSync("omp-rollback-continuation-");
		const { manager } = await openContested(dir);
		const child = SessionManager.inMemory(dir.path());
		child.adoptArtifactManager(manager.getArtifactManager());
		try {
			const snapshot = manager.captureState();
			await manager.rewriteEntries();
			await manager.flush();
			manager.restoreState(snapshot);
			expect(child.getArtifactsDir()).toBe(manager.getArtifactsDir());
			await manager.rewriteEntries();
			await manager.flush();
			const id = await child.saveArtifact("after rollback");
			if (!id) throw new Error("missing spill");
			const file = await manager.getArtifactPath(id);
			if (!file) throw new Error("unreachable child spill");
			expect(await Bun.file(file).text()).toBe("after rollback");
		} finally {
			await child.close();
			await manager.close();
		}
	});

	it("publishes a normal append without blocking on a recursive copy and makes spills available at flush", async () => {
		using dir = TempDir.createSync("omp-artifacts-append-");
		const { manager, id } = await openContested(dir);
		const copy = spyOn(fs, "cpSync");
		try {
			manager.appendMessage({ role: "user", content: "continue here", timestamp: 1 });
			const root = continuationRoot(manager, id);
			expect(copy).not.toHaveBeenCalled();
			await manager.flush();
			expect(await Bun.file(path.join(root, spill)).text()).toBe("original output");
		} finally {
			copy.mockRestore();
			await manager.close();
		}
	});

	it.each([1, 2])(
		"drains the flush-time refused rewrite retry across %i continuations",
		async hops => {
			using dir = TempDir.createSync("omp-artifacts-flush-retry-");
			const storage = new ContendedStorage();
			const manager = SessionManager.create(dir.path(), dir.path(), storage);
			const release = Promise.withResolvers<void>();
			const started = Promise.withResolvers<void>();
			const { file, id, entryId } = await openJournal(manager);
			const sourceRoot = manager.getArtifactsDir();
			if (!sourceRoot) throw new Error("Missing source artifact directory");
			await Bun.write(path.join(sourceRoot, spill), "original output");
			const source = await fs.promises.realpath(sourceRoot);
			const cp = fs.promises.cp.bind(fs.promises);
			const copy = spyOn(fs.promises, "cp").mockImplementation(async (from, to, options) => {
				if (from === source) {
					started.resolve();
					await release.promise;
				}
				return cp(from, to, options);
			});
			const journal = { manager, storage, entryId };
			let flushing: Promise<void> | undefined;
			try {
				await refuseEdit(journal, "revised at flush", () => {
					flushing = manager.flush();
				});
				if (!flushing) throw new Error("Flush did not start");
				await started.promise;
				await expectPending(flushing);
				const firstRoot = continuationRoot(manager, id);
				const first = manager.getSessionFile();
				if (!first) throw new Error("Missing continuation journal");
				expect(first).not.toBe(file);
				expect(await Bun.file(first).text()).toContain("revised at flush");
				const firstId = manager.getSessionId();
				if (hops === 2) await refuseEdit(journal, "revised during copy");
				release.resolve();
				await flushing;
				expect(await Bun.file(path.join(firstRoot, spill)).text()).toBe("original output");
				if (hops === 2) {
					const nextRoot = continuationRoot(manager, firstId);
					expect(await Bun.file(path.join(nextRoot, spill)).text()).toBe("original output");
					const next = manager.getSessionFile();
					if (!next) throw new Error("Missing second continuation");
					expect(await Bun.file(next).text()).toContain("revised during copy");
				}
			} finally {
				release.resolve();
				copy.mockRestore();
				await Promise.allSettled([flushing, manager.close()]);
			}
		},
		30_000,
	);

	it("does not resurrect a dropped session after a late rewrite refusal", async () => {
		await using _daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-drop-refused-");
		const storage = new ContendedStorage();
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		try {
			const { file, id, entryId } = await openJournal(manager);
			let dropping: Promise<void> | undefined;
			await refuseEdit({ manager, storage, entryId }, "discard this edit", () => {
				dropping = manager.dropSession(file);
			});
			if (!dropping) throw new Error("Drop did not start");
			await dropping;
			expect(fs.existsSync(file)).toBe(false);
			manager.flushSync();
			expect(fs.existsSync(file)).toBe(false);
			await manager.newSession({ drop: true });
			expect(manager.getSessionId()).not.toBe(id);
		} finally {
			await manager.close();
		}
		expect(fs.readdirSync(dir.path()).filter(name => name.endsWith(".jsonl"))).toEqual([]);
	}, 30_000);

	it.each(["clone", "restore"])("flushSync preserves a refused user-only edit after %s", async kind => {
		using dir = TempDir.createSync("omp-user-only-refused-");
		const storage = new ContendedStorage();
		const owner = SessionManager.create(dir.path(), dir.path(), storage);
		let manager = owner;
		try {
			const { file, id, entryId, original } = await openJournal(owner);
			await refuseEdit({ manager: owner, storage, entryId }, "revised user turn");
			expect(await Bun.file(file).text()).toBe(original);
			if (kind === "clone") manager = owner.cloneCurrentSession();
			else manager.restoreState(owner.captureState());

			manager.flushSync();
			const saved = manager.getSessionFile();
			if (!saved) throw new Error("Missing continuation journal");
			expect(saved).not.toBe(file);
			expect(fs.readFileSync(file, "utf8")).toBe(original);
			expect(parseSessionContent(fs.readFileSync(saved, "utf8")).entries).toMatchObject([
				{ type: "session", continuationOf: id },
				{ type: "message", id: entryId, message: { role: "user", content: "revised user turn" } },
			]);
		} finally {
			await Promise.allSettled([owner.close(), manager === owner ? undefined : manager.close()]);
		}
	});

	it("saves a rewrite refused behind the initial close task together with its spill", async () => {
		using dir = TempDir.createSync("omp-close-late-refusal-");
		const storage = new ContendedStorage();
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		const { file, id, entryId, original } = await openJournal(manager);
		const root = manager.getArtifactsDir();
		if (!root) throw new Error("Missing source artifacts");
		await Bun.write(path.join(root, spill), "late spill");
		const entry = manager.getEntry(entryId);
		if (entry?.type !== "message" || entry.message.role !== "user") throw new Error("Missing turn");
		const gate = Promise.withResolvers<void>();
		storage.gate = gate.promise;
		storage.entered = Promise.withResolvers<void>();
		const closing = manager.close();
		entry.message.content = "edited during close";
		const rewriting = manager.rewriteEntries();
		await storage.entered.promise;
		storage.contested = id;
		gate.resolve();
		await Promise.all([closing, rewriting]);
		expect(await Bun.file(file).text()).toBe(original);
		const sibling = manager.getSessionFile();
		if (!sibling) throw new Error("Missing continuation");
		expect(await Bun.file(sibling).text()).toContain("edited during close");
		expect(await Bun.file(path.join(continuationRoot(manager, id), spill)).text()).toBe("late spill");
	});

	it.each(["title", "entries"] as const)("keeps a deleted directory absent during async %s recovery", async kind => {
		using dir = TempDir.createSync("omp-deleted-async-");
		const storage = new ContendedStorage();
		const location = dir.join("sessions");
		const manager = SessionManager.create(dir.path(), location, storage);
		try {
			const { id } = await openJournal(manager);
			await fs.promises.rm(location, { recursive: true });
			storage.contested = id;
			const writing = kind === "title" ? manager.setSessionName("New title", "user") : manager.rewriteEntries();
			await expect(writing).rejects.toThrow();
			expect(manager.getSessionId()).toBe(id);
			expect(fs.existsSync(location)).toBe(false);
		} finally {
			await manager.close().catch(() => undefined);
		}
	});

	it("makes completed spills readable at synchronous exit while a change record waits", async () => {
		using dir = TempDir.createSync("omp-sync-history-");
		const { manager, id } = await openContested(dir);
		const source = ChangeJournal.at(dir.join("source"));
		const input = { agent: "Main", tool: "write", path: dir.join("file.ts"), before: null, after: "first" };
		source.recordChange(input);
		await source.flush();
		const hold = Promise.withResolvers<void>();
		source.recordChange({ ...input, before: "first", after: "latest" }, () => hold.promise);
		try {
			manager.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, { kind: "process_exit" });
			const root = continuationRoot(manager, id);
			manager.flushSync();
			expect(fs.readFileSync(path.join(root, spill), "utf8")).toBe("original output");
			hold.resolve();
			await manager.flush();
			const target = ChangeJournal.at(root);
			expect((await target.snapshots(await target.read()))?.map(change => change.after)).toEqual([
				"first",
				"latest",
			]);
		} finally {
			hold.resolve();
			await manager.close();
		}
	});

	it("drains spills at flushSync even when the exit append already published the continuation", async () => {
		using dir = TempDir.createSync("omp-artifacts-exit-");
		const { manager, id } = await openContested(dir);
		try {
			manager.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, { kind: "process_exit" });
			const root = continuationRoot(manager, id);
			expect(fs.readFileSync(`${root}.jsonl`, "utf8")).toContain(SESSION_EXIT_CUSTOM_TYPE);
			manager.flushSync();
			expect(fs.readFileSync(path.join(root, spill), "utf8")).toBe("original output");
		} finally {
			await manager.close();
		}
	});

	it("keeps the queued handoff when its synchronous copy fails", async () => {
		using dir = TempDir.createSync("omp-sync-copy-retry-");
		await withBlockedContinuation(dir, async (manager, middle, release, storage) => {
			const priorId = manager.getSessionId();
			storage.contested = priorId;
			manager.appendMessage({ role: "user", content: "move again", timestamp: 1 });
			const final = continuationRoot(manager, priorId);
			const copy = fs.cpSync.bind(fs);
			const failed = spyOn(fs, "cpSync").mockImplementation((from, to, options) => {
				if (String(from) === middle) throw Object.assign(new Error("copy interrupted"), { code: "EIO" });
				copy(from, to, options);
			});
			try {
				manager.flushSync();
				expect(fs.existsSync(path.join(final, spill))).toBe(false);
			} finally {
				failed.mockRestore();
				release();
			}
			await manager.flush();
			expect(await Bun.file(path.join(final, spill)).text()).toBe("original output");
		});
	});

	it("carries both generations of artifacts through a second move while the first copy is blocked", async () => {
		using dir = TempDir.createSync("omp-artifacts-chain-");
		await withBlockedContinuation(dir, async (manager, middle, release, storage) => {
			await fs.promises.writeFile(path.join(middle, "plan.md"), "written in the middle session");
			const middleId = manager.getSessionId();
			storage.contested = middleId;
			manager.appendMessage({ role: "user", content: "move again", timestamp: 2 });
			const final = continuationRoot(manager, middleId);
			const flushing = manager.flush();
			await expectPending(flushing);
			release();
			await flushing;
			expect(await Bun.file(path.join(final, "plan.md")).text()).toBe("written in the middle session");
			expect(await Bun.file(path.join(final, spill)).text()).toBe("original output");
		});
	});

	it("moveTo waits for inherited artifacts instead of recreating the vacated directory", async () => {
		await using _daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-artifacts-move-");
		await withBlockedContinuation(dir, async (manager, root, release, storage) => {
			const target = dir.join("moved", "sessions");
			const moving = manager.moveTo(dir.join("moved"), target);
			await expectPending(moving);
			release();
			await moving;

			const moved = path.join(target, path.basename(root));
			expect(manager.getArtifactsDir()).toBe(moved);
			expect(await Bun.file(path.join(moved, spill)).text()).toBe("original output");
			await manager.flush();
			expect(await storage.exists(root)).toBe(false);
		});
	}, 30_000);

	it("dropSession waits for inherited artifacts so the copy cannot recreate the deleted directory", async () => {
		await using _daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-artifacts-drop-");
		await withBlockedContinuation(dir, async (manager, root, release, storage) => {
			const journal = manager.getSessionFile();
			if (!journal) throw new Error("Missing continuation journal");
			const dropping = manager.dropSession(journal);
			await expectPending(dropping);
			release();
			await dropping;
			await manager.flush();

			expect(await storage.exists(journal)).toBe(false);
			expect(await storage.exists(root)).toBe(false);
			expect(await Bun.file(dir.join("source", spill)).text()).toBe("original output");
		});
	}, 30_000);

	it.each(["partial", "peer", "close failure", "busy", "busy twice", "busy peer", "busy twice then peer"])(
		"cleans up only its own failed exclusive copy: %s",
		async state => {
			using dir = TempDir.createSync("omp-raced-copy-");
			const destination = dir.join("dest", "result.log");
			using _skew = skewPathIdentity(destination);
			await Bun.write(dir.join("source", "result.log"), "source");
			const link = spyOn(fs, "linkSync").mockImplementation(() => {
				throw Object.assign(new Error("unsupported"), { code: "ENOTSUP" });
			});
			let writing: number | undefined;
			const unlink = fs.unlinkSync.bind(fs);
			let blocks = state.startsWith("busy twice") ? 2 : state.startsWith("busy") ? 1 : 0;
			const remove = spyOn(fs, "unlinkSync").mockImplementation(file => {
				if (file === destination && blocks > 0) {
					blocks--;
					if (blocks === 0 && state.endsWith("peer")) {
						fs.writeFileSync(destination + ".new", "peer");
						fs.renameSync(destination + ".new", destination);
					}
					throw Object.assign(new Error("busy"), { code: "EBUSY" });
				}
				if (file === destination && writing !== undefined) {
					let open = true;
					try {
						fs.fstatSync(writing);
					} catch {
						open = false;
					}
					if (open) throw Object.assign(new Error("file still open"), { code: "EBUSY" });
				}
				unlink(file);
			});
			const close = fs.closeSync.bind(fs);
			const closing = spyOn(fs, "closeSync").mockImplementation(fd => {
				close(fd);
				if (fd === writing && state === "close failure")
					throw Object.assign(new Error("delayed close error"), { code: "EIO" });
			});
			const write = fs.writeFileSync.bind(fs);
			const copying = spyOn(fs, "writeFileSync").mockImplementation((file, data, options) => {
				if (typeof file !== "number" || !fs.existsSync(destination)) return write(file, data, options);
				writing = file;
				write(file, "incomplete");
				if (state === "peer") {
					write(destination + ".new", "peer");
					fs.renameSync(destination + ".new", destination);
				}
				throw Object.assign(new Error("copy failed"), { code: "EIO" });
			});
			try {
				await copySessionArtifacts(dir.join("source.jsonl"), dir.join("dest.jsonl"));
				if (state.endsWith("peer")) expect(await Bun.file(destination).text()).toBe("peer");
				else expect(fs.existsSync(destination)).toBe(false);
			} finally {
				copying.mockRestore();
				closing.mockRestore();
				link.mockRestore();
				remove.mockRestore();
			}
		},
	);

	it("copies artifacts when hard links are unsupported", async () => {
		using dir = TempDir.createSync("omp-artifacts-nolink-");
		const source = dir.join("source.jsonl");
		const dest = dir.join("dest.jsonl");
		await Bun.write(dir.join("source", "keep.log"), "existing");
		await Bun.write(dir.join("source", "new.log"), "fresh");
		await Bun.write(dir.join("dest", "keep.log"), "original");
		const spy = spyOn(fs, "linkSync").mockImplementation(() => {
			const error = new Error("EPERM: operation not permitted") as NodeJS.ErrnoException;
			error.code = "EPERM";
			throw error;
		});
		try {
			await copySessionArtifacts(source, dest);
		} finally {
			spy.mockRestore();
		}
		expect(await Bun.file(dir.join("dest", "keep.log")).text()).toBe("original");
		expect(await Bun.file(dir.join("dest", "new.log")).text()).toBe("fresh");
	}, 30_000);

	it("keeps a pending copy when the source disappears before staging acknowledges", async () => {
		using dir = TempDir.createSync("omp-artifacts-ack-");
		const { manager, id } = await openContested(dir);
		const copied = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const cp = fs.promises.cp.bind(fs.promises);
		const source = await fs.promises.realpath(dir.join("source"));
		const copy = spyOn(fs.promises, "cp").mockImplementation(async (from, to, options) => {
			await cp(from, to, options);
			if (from === source) {
				copied.resolve();
				await resume.promise;
			}
		});
		try {
			await manager.rewriteEntries();
			const root = continuationRoot(manager, id);
			await copied.promise;
			await fs.promises.rename(source, dir.join("moved"));
			manager.flushSync();
			const closing = manager.close();
			await expectPending(closing);
			resume.resolve();
			await closing;
			expect(await Bun.file(path.join(root, spill)).text()).toBe("original output");
		} finally {
			resume.resolve();
			copy.mockRestore();
			await manager.close();
		}
	}, 30_000);

	it("publishes the staged spill at flushSync after its source moves", async () => {
		using dir = TempDir.createSync("omp-artifacts-staged-");
		const { manager, id } = await openContested(dir);
		await Bun.write(dir.join("source", "plan.md"), "old plan");
		const staged = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const readdir = fs.promises.readdir.bind(fs.promises);
		const listing = spyOn(fs.promises, "readdir").mockImplementation(async (target, options) => {
			if (typeof target === "string" && target.includes(".copy-") && path.dirname(target) === dir.path()) {
				staged.resolve();
				await resume.promise;
			}
			return Reflect.apply(readdir, fs.promises, [target, options]);
		});
		try {
			await manager.rewriteEntries();
			const root = continuationRoot(manager, id);
			await staged.promise;
			await fs.promises.rename(dir.join("source"), dir.join("moved"));
			await Bun.write(path.join(root, "plan.md"), "local plan");
			manager.flushSync();
			expect(fs.readFileSync(path.join(root, spill), "utf8")).toBe("original output");
			resume.resolve();
			await manager.close();
			expect(await Bun.file(path.join(root, spill)).text()).toBe("original output");
			expect(await Bun.file(path.join(root, "plan.md")).text()).toBe("local plan");
		} finally {
			resume.resolve();
			listing.mockRestore();
			await manager.close();
		}
	}, 30_000);

	it("does not let a superseded async copy recreate a draft consumed after flushSync", async () => {
		await using _daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-artifacts-supersede-");
		await Bun.write(dir.join("source", "draft.txt"), "unsent message");
		await withBlockedContinuation(dir, async (manager, root, release) => {
			const flushing = manager.flush();
			manager.flushSync();
			expect(await manager.consumeDraft()).toBe("unsent message");
			release();
			await flushing;
			expect(await Bun.file(path.join(root, "draft.txt")).exists()).toBe(false);
			expect(await manager.consumeDraft()).toBeNull();
		});
	}, 30_000);

	it.each(["consume", "clear", "save"])(
		"keeps a pending draft %s bound to the continuation across setSessionFile",
		async action => {
			await using _daemon = await IsolatedDaemon.running();
			using dir = TempDir.createSync("omp-draft-switch-");
			const id = Bun.randomUUIDv7();
			const other = await writeJsonl(dir.join("other.jsonl"), [
				{
					type: "session",
					version: CURRENT_SESSION_VERSION,
					id,
					timestamp: "2026-10-15T00:00:00Z",
					cwd: dir.path(),
				},
			]);
			await Bun.write(dir.join("source", "draft.txt"), "inherited draft");
			await Bun.write(dir.join("other", "draft.txt"), "unrelated draft");
			await withBlockedContinuation(dir, async (manager, root, release) => {
				const pending =
					action === "consume" ? manager.consumeDraft() : manager.saveDraft(action === "clear" ? "" : "new draft");
				await expectPending<string | null | void>(pending);
				const switching = manager.setSessionFile(other);
				let result: string | null | void;
				try {
					await withTimeout(switching, 2_000, new Error("Session switch blocked on draft copy"));
					expect(manager.getSessionId()).toBe(id);
				} finally {
					release();
					[result] = await Promise.all([pending, switching]);
				}
				await manager.flush();

				expect(await Bun.file(dir.join("other", "draft.txt")).text()).toBe("unrelated draft");
				expect(await Bun.file(dir.join("source", "draft.txt")).text()).toBe("inherited draft");
				const draft = Bun.file(path.join(root, "draft.txt"));
				if (action === "consume") expect(result).toBe("inherited draft");
				if (action === "save") expect(await draft.text()).toBe("new draft");
				else expect(await draft.exists()).toBe(false);
			});
		},
		30_000,
	);

	it("consumeDraft waits for the inherited draft and removes it after one read", async () => {
		await using _daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-artifacts-draft-");
		await Bun.write(dir.join("source", "draft.txt"), "unsent message");
		await withBlockedContinuation(dir, async (manager, root, release) => {
			const reading = manager.consumeDraft();
			await expectPending(reading);
			release();
			expect(await reading).toBe("unsent message");
			expect(await Bun.file(path.join(root, "draft.txt")).exists()).toBe(false);
			expect(await manager.consumeDraft()).toBeNull();
			expect(await Bun.file(dir.join("source", "draft.txt")).text()).toBe("unsent message");
		});
	}, 30_000);

	it.each(["flush", "flushSync", "journal only"])(
		"Windows fallback spill root survives a continuation at %s",
		async operation => {
			using dir = TempDir.createSync("omp-win32-fallback-");
			const sessionDir = dir.join("s".repeat(Math.max(1, 130 - dir.path().length)));
			const storage = new ContendedStorage();
			const resolve = localRootModule.resolveLocalRoot;
			const resolver = spyOn(localRootModule, "resolveLocalRoot").mockImplementation(options =>
				resolve(options, "win32"),
			);
			const temp = spyOn(os, "tmpdir").mockReturnValue(dir.path());
			const manager = SessionManager.create(dir.path(), sessionDir, storage);
			try {
				const { id } = await openJournal(manager);
				const original = manager.getArtifactsDir()!;
				if (operation === "journal only") {
					const changes = ChangeJournal.at(original);
					changes.recordChange({
						agent: "Main",
						tool: "write",
						path: dir.join("code.ts"),
						before: "a",
						after: "b",
					});
					await changes.flush();
					expect(fs.existsSync(manager.getArtifactManager().dir)).toBe(false);
					storage.contested = id;
					manager.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, { kind: "process_exit" });
					const root = continuationRoot(manager, id);
					manager.flushSync();
					const blobs = fs.readdirSync(path.join(original, CHANGE_BLOBS_DIR));
					for (const name of [CHANGE_JOURNAL_FILE, ...blobs.map(blob => path.join(CHANGE_BLOBS_DIR, blob))]) {
						expect(fs.readFileSync(path.join(root, name))).toEqual(fs.readFileSync(path.join(original, name)));
					}
					return;
				}
				const savedId = await manager.getArtifactManager().save("inherited");
				const before = path.join(dir.path(), "omp-local", id, `${savedId}.log`);
				expect(await Bun.file(before).text()).toBe("inherited");
				expect(fs.existsSync(path.join(original, "local", `${savedId}.log`))).toBe(false);
				if (operation === "flushSync") await Bun.write(path.join(original, "notes.txt"), "named");
				storage.contested = id;
				manager.appendMessage({ role: "user", content: "continue", timestamp: 2 });
				const root = continuationRoot(manager, id);
				const carried = path.join(dir.path(), "omp-local", manager.getSessionId(), `${savedId}.log`);
				if (operation === "flushSync") {
					manager.flushSync();
					expect(fs.readFileSync(carried, "utf8")).toBe("inherited");
					expect(fs.readFileSync(path.join(root, "notes.txt"), "utf8")).toBe("named");
				} else await manager.flush();
				expect(await manager.getArtifactPath(savedId)).toBe(carried);
				const next = await manager.getArtifactManager().save("new output");
				expect(next).not.toBe(savedId);
				await manager.close();
				expect(await Bun.file(carried).text()).toBe("inherited");
				expect(await Bun.file(before).text()).toBe("inherited");
			} finally {
				temp.mockRestore();
				resolver.mockRestore();
				await manager.close();
			}
		},
		30_000,
	);
});

describe("session artifact copy paths", () => {
	it("leaves the existing spill untouched when the source and destination resolve to the same directory", async () => {
		using dir = TempDir.createSync("omp-artifacts-same-");
		const file = dir.join("source", spill);
		await Bun.write(file, "keep this spill");
		const before = await fs.promises.stat(file, { bigint: true });
		await copySessionArtifacts(dir.join("source.jsonl"), `${dir.path()}/./source.jsonl`);
		const after = await fs.promises.stat(file, { bigint: true });
		expect([after.ino, after.mtimeNs]).toEqual([before.ino, before.mtimeNs]);
		expect(await Bun.file(file).text()).toBe("keep this spill");
	});

	it("lets a writer use the destination directory as soon as copying starts, including during exit", async () => {
		using dir = TempDir.createSync("omp-artifacts-merge-");
		const { manager, id } = await openContested(dir);
		const cp = fs.promises.cp.bind(fs.promises);
		const cpSync = fs.cpSync;
		const asyncCopy = spyOn(fs.promises, "cp").mockImplementation(async (from, to, options) => {
			if (typeof to === "string" && to.startsWith(dir.join("copy"))) {
				await fs.promises.writeFile(dir.join("copy", "plan.md"), "new plan");
			}
			return cp(from, to, options);
		});
		const syncCopy = spyOn(fs, "cpSync").mockImplementation((from, to, options) => {
			if (typeof to === "string" && path.dirname(to) === dir.path()) {
				fs.mkdirSync(to, { recursive: true });
				fs.writeFileSync(path.join(to, "plan.md"), "exit plan");
			}
			cpSync(from, to, options);
		});
		try {
			await Bun.write(dir.join("source", "plan.md"), "superseded plan");
			await copySessionArtifacts(dir.join("source.jsonl"), dir.join("copy.jsonl"));
			expect(await Bun.file(dir.join("copy", "plan.md")).text()).toBe("new plan");
			expect(await Bun.file(dir.join("copy", spill)).text()).toBe("original output");

			manager.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, { kind: "process_exit" });
			manager.flushSync();
			const root = continuationRoot(manager, id);
			expect(fs.readFileSync(path.join(root, "plan.md"), "utf8")).toBe("exit plan");
			expect(fs.readFileSync(path.join(root, spill), "utf8")).toBe("original output");
		} finally {
			syncCopy.mockRestore();
			asyncCopy.mockRestore();
			await manager.close();
		}
	});

	it.skipIf(!SYMLINKS_USABLE)("copies from the real journal, not its link, on both async and exit paths", async () => {
		using dir = TempDir.createSync("omp-artifacts-link-");
		const link = dir.join("alias.jsonl");
		const { manager, id } = await openContested(dir, link);
		try {
			await Bun.write(dir.join("alias", spill), "wrong output");
			await copySessionArtifacts(link, dir.join("copy.jsonl"));
			expect(await Bun.file(dir.join("copy", spill)).text()).toBe("original output");

			manager.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, { kind: "process_exit" });
			manager.flushSync();
			const root = continuationRoot(manager, id);
			expect(fs.readFileSync(path.join(root, spill), "utf8")).toBe("original output");
		} finally {
			await manager.close();
		}
	});
});
