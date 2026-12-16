import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { parseSessionContent } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import {
	SessionManager,
	SessionPersistenceIndeterminateError,
	type SessionPersistenceNotice,
} from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	MemorySessionStorage,
	type SessionStorageWriter,
	type WriteTextAtomicOptions,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SessionTitleUpdate } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { TempDir } from "@oh-my-pi/pi-utils";

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: ZERO_COST },
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

const userTurn = (content: string) => ({ role: "user" as const, content, timestamp: Date.now() });
const custom = (type: string) => `"customType":"${type}"`;

function fileOf(manager: SessionManager): string {
	const file = manager.getSessionFile();
	if (!file) throw new Error("Expected session file");
	return file;
}

function expectContains(content: string, ...needles: string[]): void {
	for (const needle of needles) expect(content).toContain(needle);
}

/** Materializes the session and opens a persistent hot-path writer. */
async function seededManager(storage: MemorySessionStorage, userText = "before rewrite"): Promise<SessionManager> {
	const manager = SessionManager.create("/cwd", "/sessions", storage);
	manager.appendMessage(assistant("seed response"));
	await manager.flush();
	manager.appendMessage(userTurn(userText));
	await manager.flush();
	return manager;
}

/**
 * Parks the first `pauseLimit` writeTextAtomic calls until released, then publishes unless the commit guard
 * rejects. Publishing detaches every open writer, emulating writers left attached to the moved-aside file.
 */
class RaceStorage extends MemorySessionStorage {
	readonly detachedLines: string[] = [];
	readonly closeStarted = Promise.withResolvers<void>();
	readonly allowClose = Promise.withResolvers<void>();
	pauseLimit = Number.POSITIVE_INFINITY;
	gateClose = false;
	failNextUpdateTitle = false;
	atomicCalls = 0;
	guardRejections = 0;
	writerOpens = 0;
	#released = false;
	readonly #started: PromiseWithResolvers<void>[] = [];
	readonly #allows: PromiseWithResolvers<void>[] = [];
	readonly #detachers = new Set<() => void>();

	pauseStarted(index = 0): Promise<void> {
		this.#started[index] ??= Promise.withResolvers<void>();
		return this.#started[index].promise;
	}

	release(index: number): void {
		this.#allows[index]?.resolve();
	}

	releaseAll(): void {
		this.#released = true;
		for (const allow of this.#allows) allow.resolve();
	}

	override openWriter(
		path: string,
		options?: { flags?: "a" | "w"; onError?: (err: Error) => void },
	): SessionStorageWriter {
		this.writerOpens++;
		const inner = super.openWriter(path, options);
		let detached = false;
		const detach = () => {
			detached = true;
		};
		this.#detachers.add(detach);
		return {
			append: async line => {
				if (detached) this.detachedLines.push(line);
				else await inner.append(line);
			},
			flush: () => inner.flush(),
			isOpen: () => inner.isOpen(),
			getError: () => inner.getError(),
			close: async () => {
				if (this.gateClose) {
					this.closeStarted.resolve();
					await this.allowClose.promise;
				}
				this.#detachers.delete(detach);
				await inner.close();
			},
		};
	}

	override async updateSessionTitle(path: string, update: SessionTitleUpdate): Promise<void> {
		if (this.failNextUpdateTitle) {
			this.failNextUpdateTitle = false;
			throw new Error("updateSessionTitle forced failure");
		}
		return super.updateSessionTitle(path, update);
	}

	override async writeTextAtomic(path: string, content: string, options?: WriteTextAtomicOptions): Promise<void> {
		this.atomicCalls++;
		const index = this.#allows.length;
		if (!this.#released && index < this.pauseLimit) {
			const allow = Promise.withResolvers<void>();
			this.#allows.push(allow);
			this.#started[index] ??= Promise.withResolvers<void>();
			this.#started[index].resolve();
			await allow.promise;
		}
		if (options?.commitGuard && !options.commitGuard()) {
			this.guardRejections++;
			return;
		}
		for (const detach of this.#detachers) detach();
		this.writeTextSync(path, content);
	}
}

function branchTexts(entries: readonly SessionEntry[]): string[] {
	return entries.flatMap(entry => {
		if (entry.type === "compaction") return [entry.summary];
		if (entry.type !== "message" || !("content" in entry.message)) return [];
		const { content } = entry.message;
		if (typeof content === "string") return [content];
		return content.flatMap(part => (part.type === "text" ? [part.text] : []));
	});
}

describe("SessionManager atomic rewrite fencing", () => {
	it("keeps post-compaction appends on the current JSONL path", async () => {
		const storage = new RaceStorage();
		const manager = await seededManager(storage, "before compaction");
		const firstKeptEntryId = manager.getBranch()[0]?.id;
		if (!firstKeptEntryId) throw new Error("Expected seeded branch entry");
		manager.appendCompaction("older summary", "older", firstKeptEntryId, 100);
		await manager.flush();
		manager.appendCompaction("newer summary", "newer", firstKeptEntryId, 80);
		const rewrite = manager.rewriteEntries();
		await storage.pauseStarted();

		manager.appendMessage(userTurn("during rewrite prompt"));
		manager.appendCustomMessageEntry("during_rewrite_custom", "during rewrite custom", false);
		manager.appendCustomEntry("session_exit", { reason: "dispose", kind: "normal" });
		const titlePersisted = manager.setSessionName("Post rewrite title", "user", "test");

		storage.releaseAll();
		await rewrite;
		await titlePersisted;
		await manager.flush();
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "toolu_after_rewrite",
			toolName: "bash",
			content: [{ type: "text", text: "after rewrite tool" }],
			isError: false,
			timestamp: Date.now(),
		});
		manager.appendMessage(assistant("after rewrite assistant"));
		await manager.close();

		const sessionFile = fileOf(manager);
		const content = await storage.readText(sessionFile);
		expect(JSON.parse(content.split("\n")[0] ?? "{}")).toMatchObject({
			type: "title",
			title: "Post rewrite title",
			source: "user",
		});
		expectContains(
			content,
			"newer summary",
			"during rewrite prompt",
			"during rewrite custom",
			custom("session_exit"),
			'"type":"title_change"',
			"after rewrite tool",
			"after rewrite assistant",
		);
		expect(storage.detachedLines).toEqual([]);

		const reloaded = await SessionManager.open(sessionFile, "/sessions", storage, {
			initialCwd: "/cwd",
			suppressBreadcrumb: true,
		});
		expect(branchTexts(reloaded.getBranch())).toEqual(
			expect.arrayContaining(["newer summary", "during rewrite prompt", "after rewrite assistant"]),
		);
		expect(reloaded.getSessionName()).toBe("Post rewrite title");
	});

	it("blocks a fresh writer from opening while an in-flight rewrite awaits writer.close()", async () => {
		const storage = new RaceStorage();
		storage.gateClose = true;
		const manager = SessionManager.create("/cwd", "/sessions", storage);
		// The first append materializes via the cold path; the second opens the writer the rewrite must close.
		manager.appendMessage(assistant("seed response"));
		await manager.flush();
		manager.appendMessage(userTurn("before rewrite"));
		await manager.flush();
		expect(storage.writerOpens).toBeGreaterThan(0);

		const rewrite = manager.rewriteEntries();
		await storage.closeStarted.promise;
		// Fenced appends supersede the parked atomic with a durable synchronous rewrite.
		manager.appendMessage(userTurn("during close"));
		manager.appendCustomEntry("during_close_custom", { reason: "guard" });
		expectContains(await storage.readText(fileOf(manager)), "during close", custom("during_close_custom"));

		storage.allowClose.resolve();
		storage.releaseAll();
		await rewrite;
		await manager.flush();

		expectContains(await storage.readText(fileOf(manager)), "during close", custom("during_close_custom"));
		expect(storage.detachedLines).toEqual([]);
	});

	it("loops the title-change fallback rewrite so fenced appends during it persist", async () => {
		const storage = new RaceStorage();
		const manager = SessionManager.create("/cwd", "/sessions", storage);
		manager.appendMessage(assistant("seed response"));
		await manager.flush();
		// A title slot makes setSessionName take the append-then-updateSessionTitle path.
		await manager.setSessionName("initial title", "user", "seed");
		await manager.flush();
		expect(storage.atomicCalls).toBe(0);

		storage.failNextUpdateTitle = true;
		const rename = manager.setSessionName("second title", "user", "test");
		await storage.pauseStarted();
		manager.appendMessage(userTurn("during title fallback"));
		manager.appendCustomEntry("during_title_fallback_custom", { reason: "test" });
		expectContains(
			await storage.readText(fileOf(manager)),
			"during title fallback",
			custom("during_title_fallback_custom"),
		);

		storage.releaseAll();
		await rename;
		await manager.flush();

		expectContains(
			await storage.readText(fileOf(manager)),
			'"title":"second title"',
			"during title fallback",
			custom("during_title_fallback_custom"),
		);
		expect(storage.atomicCalls).toBeGreaterThanOrEqual(1);
	});

	it("settles simultaneous writer drains without publishing dropped successors", async () => {
		const storage = new MemorySessionStorage();
		const manager = await seededManager(storage);
		const original = fileOf(manager);
		const before = await storage.readText(original);
		const [first, second] = await Promise.all([
			manager.newSession({ drop: true }),
			manager.newSession({ drop: true }),
		]);
		if (!first || !second) throw new Error("Missing successor path");
		expect(first).not.toBe(second);
		expect(storage.existsSync(first)).toBe(false);
		expect(storage.existsSync(second)).toBe(false);
		expect(await storage.readText(original)).toBe(before);
		await manager.close();
	});

	it("finishes the outgoing title queued while a switch is closing its writer", async () => {
		const storage = new RaceStorage();
		storage.pauseLimit = 0;
		const manager = await seededManager(storage);
		const outgoing = fileOf(manager);
		storage.gateClose = true;
		const switching = manager.newSession();
		await storage.closeStarted.promise;
		const rename = manager.setSessionName("Outgoing title", "user");
		storage.allowClose.resolve();
		await Promise.all([switching, rename]);
		await manager.close();
		const previous = parseSessionContent(await storage.readText(outgoing));
		const successor = parseSessionContent(await storage.readText(fileOf(manager)));
		expect(previous.titleSlot?.title).toBe("Outgoing title");
		expect(previous.entries.at(-1)).toMatchObject({ type: "title_change", title: "Outgoing title" });
		expect(successor.titleSlot?.title).toBe("");
		expect(successor.entries.some(entry => entry.type === "title_change")).toBe(false);
	});

	it("does not acknowledge a newer refused edit when a superseded body matches disk", async () => {
		let lostId: string | undefined;
		const storage = Object.assign(new RaceStorage(), {
			claimSession: () => vi.fn(),
			hasSessionClaim: (id: string) => id !== lostId,
		});
		const manager = SessionManager.create("/cwd", "/sessions", storage);
		const file = fileOf(manager);
		const entry = manager.getEntry(manager.appendMessage(userTurn("original")));
		if (entry?.type !== "message" || entry.message.role !== "user") throw new Error("Missing user turn");
		try {
			const stale = manager.ensureOnDisk();
			await storage.pauseStarted(0);
			manager.flushSync();
			const original = await storage.readText(file);
			entry.message.content = "revised after supersession";
			const newer = manager.rewriteEntries();
			await storage.pauseStarted(1);
			lostId = manager.getSessionId();
			storage.release(1);
			await newer;
			storage.release(0);
			await stale;
			await manager.close();
			expect(await storage.readText(file)).toBe(original);
			expect(manager.getHeader()?.continuationOf).toBe(lostId);
			expect(await storage.readText(fileOf(manager))).toContain("revised after supersession");
		} finally {
			storage.releaseAll();
		}
	});

	it("lets flushSync supersede a parked atomic: hot-path appends after it, newer fence survives the stale unwind", async () => {
		const storage = new RaceStorage();
		storage.pauseLimit = 2;
		const manager = await seededManager(storage);
		const stale = manager.rewriteEntries();
		await storage.pauseStarted(0);
		// Fenced into memory, then published durably by flushSync.
		manager.appendCustomEntry("during_stale", { data: "X1" });
		manager.flushSync();
		// Post-flushSync appends must not stay fenced and get dropped when the stale atomic is rejected.
		manager.appendMessage(userTurn("post_flush_sync_prompt"));
		manager.appendCustomEntry("post_flush_sync_custom", { data: "X2" });
		const landed = [custom("during_stale"), "post_flush_sync_prompt", custom("post_flush_sync_custom")];
		expectContains(await storage.readText(fileOf(manager)), ...landed);

		const newer = manager.rewriteEntries();
		await storage.pauseStarted(1);
		const opensBeforeUnwind = storage.writerOpens;

		// The stale rewrite's `finally` must not clear the newer rewrite's fence.
		storage.release(0);
		for (let i = 0; i < 20; i++) await Promise.resolve();
		manager.appendCustomEntry("during_newer", { data: "X3" });
		expect(storage.writerOpens).toBe(opensBeforeUnwind);

		// The newer rewrite's unpaused dirty-loop iteration captures X3.
		storage.release(1);
		await stale;
		await newer;
		await manager.close();

		expectContains(await storage.readText(fileOf(manager)), ...landed, custom("during_newer"));
		expect(storage.guardRejections).toBeGreaterThanOrEqual(1);
		expect(storage.detachedLines).toEqual([]);
	});
});

describe("SessionManager cross-process rewrite freshness", () => {
	const userTurnsOf = (entries: readonly SessionEntry[]) =>
		entries.flatMap(entry =>
			entry.type === "message" && entry.message.role === "user" ? [entry.message.content] : [],
		);
	const before = "our turn before the conflict";
	const ourTurnsAfter = Array.from({ length: 5 }, (_, turn) => `our turn ${turn} after the conflict`);

	function openFile(file: string, dir: string, storage = new FileSessionStorage()): Promise<SessionManager> {
		return SessionManager.open(file, dir, storage, { suppressBreadcrumb: true });
	}

	async function createSession(dir: string, artifact?: string) {
		const creator = SessionManager.create(dir, dir, new FileSessionStorage());
		await creator.ensureOnDisk();
		creator.appendMessage(userTurn(before));
		const artifactId = artifact === undefined ? undefined : await creator.saveArtifact(artifact);
		const file = fileOf(creator);
		const sessionId = creator.getSessionId();
		await creator.close();
		return { file, sessionId, artifactId };
	}

	function watch(manager: SessionManager) {
		const notices: SessionPersistenceNotice[] = [];
		const errors: Error[] = [];
		manager.onPersistenceNotice(notice => notices.push(notice));
		manager.onPersistenceError(error => errors.push(error));
		return { notices, errors };
	}

	/** Runs `act`, then appends our later turns and returns how many full-file writes that took. */
	async function countFullRewrites(
		storage: FileSessionStorage,
		ours: SessionManager,
		act: () => Promise<unknown>,
	): Promise<number> {
		const spies = [vi.spyOn(storage, "writeTextSync"), vi.spyOn(storage, "writeTextAtomic")];
		try {
			await act();
			for (const turn of ourTurnsAfter) ours.appendMessage(userTurn(turn));
			return spies.reduce((calls, spy) => calls + spy.mock.calls.length, 0);
		} finally {
			await ours.flush();
			for (const spy of spies) spy.mockRestore();
		}
	}

	it.each([
		{ path: "an atomic rewrite (compaction, branch, entry discard)", tornTail: false },
		{ path: "the synchronous rewrite an append runs on a session that needs repair", tornTail: true },
	])("keeps another writer's entries in the file it owns after $path", async ({ tornTail }) => {
		using tempDir = TempDir.createSync("omp-session-rewrite-conflict-");
		const { file } = await createSession(tempDir.path());
		// A torn line makes the next append replace the whole file.
		if (tornTail) await fs.promises.appendFile(file, '{"type":"message"\n');
		const storage = new FileSessionStorage();
		const ours = await openFile(file, tempDir.path(), storage);
		// A writer without the ownership lease appends to the same file.
		const theirs = await openFile(file, tempDir.path());
		theirs.appendMessage(userTurn("durable second-writer turn"));
		await theirs.close();
		const { notices, errors } = watch(ours);

		// One attempt meets the other writer's entry and one republishes with it kept.
		expect(await countFullRewrites(storage, ours, async () => (tornTail ? undefined : ours.rewriteEntries()))).toBe(
			2,
		);
		expect(ours.getSessionFile()).toBe(file);
		expect(notices).toEqual([]);
		expect(errors).toEqual([]);
		await ours.close();

		const reopened = await openFile(file, tempDir.path());
		expect(userTurnsOf(reopened.getEntries())).toContain("durable second-writer turn");
		expect(userTurnsOf(reopened.getBranch())).toEqual([before, ...ourTurnsAfter]);
		await reopened.close();
	});

	async function expectResumedBranch(file: string, dir: string, turns: string[]) {
		const resumed = await openFile(file, dir);
		try {
			expect(userTurnsOf(resumed.getBranch())).toEqual(turns);
			expect(resumed.captureState().expectedDiskSize).toBe((await fs.promises.stat(file)).size);
		} finally {
			await resumed.close();
		}
	}

	it.each(["held descriptor", "closed descriptor"])(
		"isolates a different session replacing a %s without a restart",
		async mode => {
			using dir = TempDir.createSync("omp-replaced-claim-");
			const { file, sessionId } = await createSession(dir.path());
			const manager = await openFile(file, dir.path());
			manager.appendMessage(userTurn("my first append"));
			if (mode === "closed descriptor") await manager.rewriteEntries();
			const sibling = await createSession(dir.path());
			const original = await fs.promises.readFile(sibling.file);
			if (mode === "held descriptor") await fs.promises.rename(sibling.file, file);
			else await fs.promises.writeFile(file, original);
			try {
				manager.appendMessage(userTurn("my next append"));
				await manager.flush();
				expect(await fs.promises.readFile(file)).toEqual(original);
				expect(manager.getHeader()?.continuationOf).toBe(sessionId);
				const saved = parseSessionContent(await fs.promises.readFile(fileOf(manager), "utf8"));
				expect(userTurnsOf(saved.entries.slice(1) as SessionEntry[])).toEqual([
					before,
					"my first append",
					"my next append",
				]);
			} finally {
				await manager.close();
			}
			await expectResumedBranch(fileOf(manager), dir.path(), [before, "my first append", "my next append"]);
		},
	);

	it("keeps the same journal after adopting an append-only replacement during synchronous repair", async () => {
		using dir = TempDir.createSync("omp-adopt-swap-");
		const { file, sessionId } = await createSession(dir.path());
		const original = await fs.promises.readFile(file, "utf8");
		await fs.promises.appendFile(file, '{"type":"message"\n');
		const storage = new FileSessionStorage();
		const manager = await openFile(file, dir.path(), storage);
		const { notices, errors } = watch(manager);
		const peer = {
			type: "message",
			id: "peer",
			parentId: manager.getLeafId(),
			timestamp: "2026-01-01T00:00:00Z",
			message: userTurn("peer addition"),
		};
		const replacement = dir.join("next.jsonl");
		await fs.promises.writeFile(replacement, original + JSON.stringify(peer) + "\n");
		const publish = storage.writeTextSync.bind(storage);
		storage.writeTextSync = (...args) => {
			storage.writeTextSync = publish;
			storage.renameSync(replacement, file);
			publish(...args);
		};
		try {
			manager.appendMessage(userTurn("local addition"));
			manager.flushSync();
			expect(manager.getSessionFile()).toBe(file);
			expect(manager.getSessionId()).toBe(sessionId);
			expect(notices).toEqual([]);
			expect(errors).toEqual([]);
		} finally {
			await manager.close();
		}
		const resumed = await openFile(file, dir.path());
		try {
			expect(userTurnsOf(resumed.getEntries())).toEqual([before, "peer addition", "local addition"]);
			expect(userTurnsOf(resumed.getBranch())).toEqual([before, "local addition"]);
		} finally {
			await resumed.close();
		}
	});

	it.each(["replacement", "in-place edit"])(
		"does not publish an older snapshot over a peer %s during conflict recovery",
		async mode => {
			using dir = TempDir.createSync("omp-reread-identity-");
			const { file, sessionId } = await createSession(dir.path());
			const storage = new FileSessionStorage();
			const manager = await openFile(file, dir.path(), storage);
			const first = {
				type: "message",
				id: "peer",
				parentId: manager.getLeafId(),
				timestamp: "2026-01-01T00:00:00Z",
				message: userTurn("version one"),
			};
			await fs.promises.appendFile(file, JSON.stringify(first) + "\n");
			const read = storage.readText.bind(storage);
			const original = await read(file);
			const updated = original.replace("version one", "version two");
			expect(updated).not.toBe(original);
			storage.readText = async p => {
				storage.readText = read;
				const snapshot = await read(p);
				if (mode === "replacement") {
					await fs.promises.writeFile(file + ".new", updated);
					await fs.promises.rename(file + ".new", file);
				} else {
					await fs.promises.writeFile(file, updated);
					await fs.promises.utimes(file, 1, 1);
				}
				return snapshot;
			};
			try {
				await manager.rewriteEntries();
				await manager.flush();
			} finally {
				await manager.close();
			}
			expect(await read(file)).toBe(updated);
			expect(manager.getSessionFile()).not.toBe(file);
			expect(manager.getHeader()?.continuationOf).toBe(sessionId);
			await expectResumedBranch(fileOf(manager), dir.path(), [before]);
		},
	);

	it.each([
		["rewrite", "resume", "edit"],
		["rename", "resume", "edit"],
		["rewrite", "resume", "touch"],
		["rename", "resume", "touch"],
		["rewrite", "append", "edit"],
		["rename", "append", "edit"],
		["rewrite", "append", "touch"],
		["rename", "append", "touch"],
	] as const)("checks the journal before %s after %s and a same-size %s", async (operation, previous, change) => {
		using dir = TempDir.createSync("omp-equal-in-place-");
		const { file, sessionId } = await createSession(dir.path());
		const manager = await openFile(file, dir.path());
		if (previous === "append") {
			manager.appendMessage(userTurn("local turn"));
			await manager.flush();
		}
		const original = await fs.promises.readFile(file, "utf8");
		const peer = original.replace(before, "X".repeat(before.length));
		if (change === "edit") await fs.promises.writeFile(file, peer);
		await fs.promises.utimes(file, 1, 1);
		try {
			if (operation === "rename") await manager.setSessionName("Renamed", "user");
			else await manager.rewriteEntries();
		} finally {
			await manager.close();
		}
		if (change === "touch") {
			expect(manager.getSessionId()).toBe(sessionId);
			expect(fileOf(manager)).toBe(file);
			await expectResumedBranch(file, dir.path(), previous === "append" ? [before, "local turn"] : [before]);
			if (operation === "rename") {
				expect(parseSessionContent(await fs.promises.readFile(file, "utf8")).titleSlot?.title).toBe("Renamed");
			}
		} else {
			expect(await fs.promises.readFile(file, "utf8")).toBe(peer);
			expect(manager.getHeader()?.continuationOf).toBe(sessionId);
			const local = await fs.promises.readFile(fileOf(manager), "utf8");
			expect(local).toContain(before);
			if (previous === "append") expect(local).toContain("local turn");
			if (operation === "rename") expect(parseSessionContent(local).titleSlot?.title).toBe("Renamed");
		}
	});

	it.each(["edited", "unchanged"])("rechecks a resumed journal at atomic commit: %s", async change => {
		using dir = TempDir.createSync("omp-staged-same-time-");
		const { file, sessionId } = await createSession(dir.path());
		await fs.promises.utimes(file, 1, 1);
		const original = await fs.promises.readFile(file, "utf8");
		const peer = change === "edited" ? original.replace(before, "X".repeat(before.length)) : original;
		const storage = new FileSessionStorage();
		const write = storage.writeLinesAtomic.bind(storage);
		storage.writeLinesAtomic = async (path, lines, options) => {
			storage.writeLinesAtomic = write;
			await write(path, lines, {
				...options,
				commitGuard: () => {
					fs.writeFileSync(file, peer);
					fs.utimesSync(file, 1, 1);
					return options?.commitGuard?.() ?? true;
				},
			});
		};
		const manager = await openFile(file, dir.path(), storage);
		try {
			await manager.rewriteEntries();
			manager.appendMessage(userTurn("after staging"));
			await manager.flush();
		} finally {
			await manager.close();
		}
		if (change === "edited") {
			expect(await fs.promises.readFile(file, "utf8")).toBe(peer);
			expect(manager.getHeader()?.continuationOf).toBe(sessionId);
		} else {
			expect(manager.getSessionId()).toBe(sessionId);
			expect(fileOf(manager)).toBe(file);
		}
		await expectResumedBranch(fileOf(manager), dir.path(), [before, "after staging"]);
	});

	it.each(["in-place", "replacement"])(
		"keeps a joined writer's %s title during a pending acknowledgement",
		async mode => {
			using dir = TempDir.createSync("omp-title-joined-publish-");
			const { file, sessionId } = await createSession(dir.path());
			const storage = new FileSessionStorage();
			const open = storage.openWriter.bind(storage);
			let replacement: string | undefined;
			storage.openWriter = (...args) => {
				const writer = open(...args);
				const append = writer.append.bind(writer);
				writer.append = async (...input) => {
					await append(...input);
					const other = await openFile(file, dir.path());
					try {
						other.appendMessage(userTurn("another writer"));
						await other.setSessionName("Other title", "user");
						if (mode === "replacement") await other.rewriteEntries();
					} finally {
						await other.close();
					}
					replacement = await fs.promises.readFile(file, "utf8");
				};
				return writer;
			};
			const manager = await openFile(file, dir.path(), storage);
			try {
				await manager.setSessionName("Local title", "user");
				await manager.flush();
			} finally {
				await manager.close();
			}
			if (replacement === undefined) throw new Error("The joined writer did not publish a title");
			expect(replacement).toContain("another writer");
			expect(parseSessionContent(replacement).titleSlot?.title).toBe("Other title");
			expect(await fs.promises.readFile(file, "utf8")).toBe(replacement);
			expect(manager.getHeader()?.continuationOf).toBe(sessionId);
			expect(parseSessionContent(await fs.promises.readFile(fileOf(manager), "utf8")).titleSlot?.title).toBe(
				"Local title",
			);
		},
	);

	it("keeps intentional entry edits on the journal after a title-slot write", async () => {
		using dir = TempDir.createSync("omp-rename-then-edit-");
		const { file, sessionId } = await createSession(dir.path());
		const manager = await openFile(file, dir.path());
		try {
			await manager.setSessionName("First title", "user");
			await manager.setSessionName("Confirmed title", "user");
			const entry = manager.getEntries().find(entry => entry.type === "message");
			if (entry?.type !== "message" || entry.message.role !== "user") throw new Error("Missing user turn");
			entry.message.content = "intentional edit";
			await manager.rewriteEntries();
		} finally {
			await manager.close();
		}
		expect(manager.getSessionId()).toBe(sessionId);
		const saved = parseSessionContent(await fs.promises.readFile(file, "utf8"));
		expect(saved.titleSlot?.title).toBe("Confirmed title");
		expect(userTurnsOf(saved.entries.slice(1) as SessionEntry[])).toEqual(["intentional edit"]);
	});

	it("keeps the published journal when a rewrite loses only its acknowledgement", async () => {
		using dir = TempDir.createSync("omp-rewrite-receipt-");
		const { file, sessionId } = await createSession(dir.path());
		const storage = new FileSessionStorage();
		const write = storage.writeLinesAtomic.bind(storage);
		storage.writeLinesAtomic = async (...args) => {
			await write(...args);
			storage.writeLinesAtomic = write;
			throw new Error("lost acknowledgement");
		};
		const manager = await openFile(file, dir.path(), storage);
		try {
			const entry = manager.getEntries().find(entry => entry.type === "message");
			if (entry?.type !== "message" || entry.message.role !== "user") throw new Error("Missing user turn");
			entry.message.content = "landed";
			await expect(manager.rewriteEntries()).rejects.toThrow("lost acknowledgement");
			manager.appendMessage(userTurn("following"));
			await manager.flush();
			expect(manager.getSessionId()).toBe(sessionId);
			expect(fileOf(manager)).toBe(file);
		} finally {
			await manager.close();
		}
		await expectResumedBranch(file, dir.path(), ["landed", "following"]);
	});

	it("keeps peer history in order when the first reconciled append fails", async () => {
		using dir = TempDir.createSync("omp-reconciled-order-");
		const { file, sessionId } = await createSession(dir.path());
		const storage = new FileSessionStorage();
		const open = storage.openWriter.bind(storage);
		storage.openWriter = (...args) => {
			const writer = open(...args);
			storage.openWriter = open;
			writer.appendSync = () => {
				throw new Error("first append failed");
			};
			return writer;
		};
		const local = await openFile(file, dir.path(), storage);
		const peer = await openFile(file, dir.path());
		try {
			peer.appendMessage(userTurn("one"));
			peer.appendMessage(userTurn("two"));
			await peer.flush();
			local.appendMessage(userTurn("pending"));
			await expect(local.flush()).rejects.toThrow("first append failed");
			peer.appendMessage(userTurn("three"));
			await peer.flush();
			local.appendMessage(userTurn("retry"));
			await local.flush();
			expect(fileOf(local)).toBe(file);
			const { entries, malformedRecords } = parseSessionContent(await fs.promises.readFile(file, "utf8"));
			expect(malformedRecords).toBe(0);
			expect(entries[0]).toMatchObject({ type: "session", id: sessionId });
			expect(userTurnsOf(entries.slice(1) as SessionEntry[])).toEqual([
				before,
				"one",
				"two",
				"three",
				"pending",
				"retry",
			]);
		} finally {
			await peer.close();
			await local.close();
		}
	});

	it("retains concurrent append-only entries before opening its writer", async () => {
		using dir = TempDir.createSync("omp-reader-append-");
		const { file } = await createSession(dir.path());
		const manager = await openFile(file, dir.path());
		const peer = await openFile(file, dir.path());
		peer.appendMessage(userTurn("concurrent turn"));
		await peer.close();
		try {
			manager.appendMessage(userTurn("my next append"));
			await manager.flush();
			expect(manager.getSessionFile()).toBe(file);
			expect(manager.captureState().expectedDiskSize).toBe((await fs.promises.stat(file)).size);
			const saved = parseSessionContent(await fs.promises.readFile(file, "utf8"));
			expect(userTurnsOf(saved.entries.slice(1) as SessionEntry[])).toEqual([
				before,
				"concurrent turn",
				"my next append",
			]);
		} finally {
			await manager.close();
		}
		await expectResumedBranch(file, dir.path(), [before, "my next append"]);
	});

	it.each([
		["append", "native"],
		["rewrite", "native"],
		["append", "read"],
		["rewrite", "read"],
		["append", "stat"],
		["rewrite", "stat"],
		["rewrite", "racing read"],
		["append", "file subclass"],
		["rewrite", "file subclass"],
	] as const)("reconciles raw bytes after a torn UTF-8 tail on %s (wrapped: %s)", async (operation, wrapped) => {
		using dir = TempDir.createSync("omp-torn-utf8-");
		const { file } = await createSession(dir.path());
		await fs.promises.appendFile(file, Buffer.from([0xc3]));
		class MeasuredStorage extends FileSessionStorage {
			override statSync(file: string) {
				return super.statSync(file);
			}
		}
		const storage = wrapped === "file subclass" ? new MeasuredStorage() : new FileSessionStorage();
		if (wrapped === "stat") storage.statSync = storage.statSync.bind(storage);
		if (wrapped === "read") {
			storage.readText = storage.readText.bind(storage);
			storage.readTextSync = storage.readTextSync.bind(storage);
		}
		const manager = await openFile(file, dir.path(), storage);
		const peer = {
			type: "message",
			id: "peer",
			parentId: null,
			timestamp: "2026-01-01T00:00:00Z",
			message: userTurn("kept peer"),
		};
		await fs.promises.appendFile(file, "\n" + JSON.stringify(peer) + "\n");
		if (wrapped === "racing read") {
			const read = storage.readText.bind(storage);
			storage.readText = async file => {
				storage.readText = read;
				const snapshot = await read(file);
				await fs.promises.appendFile(
					file,
					JSON.stringify({ ...peer, id: "later", message: userTurn("later peer") }) + "\n",
				);
				return snapshot;
			};
		}
		try {
			if (operation === "rewrite") await manager.rewriteEntries();
			else manager.appendMessage(userTurn("local"));
			await manager.flush();
			expect(fileOf(manager)).toBe(file);
			const body = parseSessionContent(await fs.promises.readFile(file, "utf8"));
			expect(body.malformedRecords).toBe(0);
			const expected = operation === "rewrite" ? [before, "kept peer"] : [before, "local", "kept peer"];
			if (wrapped === "racing read") expected.push("later peer");
			expect(userTurnsOf(body.entries.slice(1) as SessionEntry[]).sort()).toEqual(expected.sort());
		} finally {
			await manager.close();
		}
	});

	it.each(["longer", "equal length", "after rewrite", "after close", "replaced", "replaced with extra turn"])(
		"does not append to edited history without a lease rebind: %s",
		async kind => {
			using dir = TempDir.createSync("omp-in-place-append-");
			const { file, sessionId } = await createSession(dir.path());
			const manager = await openFile(file, dir.path());
			if (kind === "after rewrite") await manager.rewriteEntries();
			if (kind === "after close") {
				manager.appendCustomEntry("kept entry", { status: "settled" });
				await manager.close();
			}
			const changed =
				kind !== "longer" && kind !== "replaced with extra turn"
					? "x".repeat(before.length)
					: "the peer expanded this turn in place";
			let peer = (await fs.promises.readFile(file, "utf8")).replace(before, changed);
			if (kind === "replaced with extra turn") {
				peer +=
					JSON.stringify({
						type: "message",
						id: "other",
						parentId: null,
						timestamp: "2026-01-01T00:00:00Z",
						message: userTurn("peer added"),
					}) + "\n";
			}
			if (kind === "replaced" || kind === "replaced with extra turn") {
				await fs.promises.writeFile(file + ".other", peer);
				await fs.promises.rename(file + ".other", file);
			} else {
				await fs.promises.writeFile(file, peer);
				await fs.promises.utimes(file, 1, 1);
			}
			try {
				manager.appendMessage(userTurn("new local turn"));
				await manager.flush();
				expect(await fs.promises.readFile(file, "utf8")).toBe(peer);
				expect(manager.getHeader()?.continuationOf).toBe(sessionId);
				const saved = parseSessionContent(await fs.promises.readFile(fileOf(manager), "utf8"));
				expect(saved.entries[0]).toMatchObject({ type: "session", continuationOf: sessionId });
				expect(userTurnsOf(saved.entries.slice(1) as SessionEntry[])).toEqual([before, "new local turn"]);
			} finally {
				await manager.close();
			}
			await expectResumedBranch(fileOf(manager), dir.path(), [before, "new local turn"]);
		},
	);

	it.each(["rewrite", "append"])("keeps a peer's non-title header changes intact during %s", async operation => {
		using dir = TempDir.createSync("omp-new-workspace-");
		const { file, sessionId } = await createSession(dir.path());
		const reader = await openFile(file, dir.path());
		const lines = (await fs.promises.readFile(file, "utf8")).split("\n");
		lines[1] = JSON.stringify({ ...JSON.parse(lines[1]), additionalDirectories: [dir.join("other")] });
		const changed = lines.join("\n");
		await fs.promises.writeFile(file, changed);
		try {
			if (operation === "append") reader.appendMessage(userTurn("local"));
			else await reader.rewriteEntries();
			await reader.flush();
			expect(await fs.promises.readFile(file, "utf8")).toBe(changed);
			expect(reader.getHeader()?.continuationOf).toBe(sessionId);
		} finally {
			await reader.close();
		}
	});

	it.each(["legacy", "reordered slot", "reordered header", "moved project"])(
		"recognizes its own journal metadata after %s",
		async mode => {
			using dir = TempDir.createSync("omp-journal-layout-");
			const { file } = await createSession(dir.path());
			const lines = (await fs.promises.readFile(file, "utf8")).split("\n");
			if (mode === "legacy") lines.shift();
			else if (mode !== "moved project") {
				const index = mode === "reordered slot" ? 0 : 1;
				lines[index] = JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(lines[index])).reverse()));
			}
			await fs.promises.writeFile(file, lines.join("\n"));
			const reader = await openFile(file, dir.path());
			let journal = file;
			try {
				if (mode === "moved project") {
					const dest = dir.join("moved");
					await fs.promises.mkdir(dest);
					journal = path.join(dest, path.basename(file));
					await reader.freezeProjectJournal();
					try {
						await fs.promises.rename(file, journal);
						reader.adoptProjectJournal([{ from: dir.path(), to: dest }]);
					} finally {
						reader.thawProjectJournal();
					}
				}
				const peer = {
					type: "message",
					id: "other",
					parentId: reader.getLeafId(),
					timestamp: "2026-01-01T00:00:00Z",
					message: userTurn("peer turn"),
				};
				await fs.promises.appendFile(journal, JSON.stringify(peer) + "\n");
				reader.appendMessage(userTurn("ours"));
				await reader.flush();
				expect(fileOf(reader)).toBe(journal);
				expect(userTurnsOf(reader.getEntries())).toEqual([before, "peer turn", "ours"]);
			} finally {
				await reader.close();
			}
			await expectResumedBranch(journal, dir.path(), [before, "ours"]);
		},
	);

	it("preserves peer changes when a journal is revised and grows in place", async () => {
		using dir = TempDir.createSync("omp-in-place-growth-");
		const { file } = await createSession(dir.path());
		const manager = await openFile(file, dir.path());
		const original = await fs.promises.readFile(file, "utf8");
		const inode = (await fs.promises.stat(file)).ino;
		const peer = original.replace(before, "the peer expanded a previously saved turn");
		await fs.promises.writeFile(file, peer);
		expect((await fs.promises.stat(file)).ino).toBe(inode);
		await manager.rewriteEntries();
		await manager.close();
		expect(await fs.promises.readFile(file, "utf8")).toBe(peer);
		expect(fileOf(manager)).not.toBe(file);
		expect(await fs.promises.readFile(fileOf(manager), "utf8")).toContain(before);
	});

	it("leaves a peer replacement that discarded a previously durable turn intact", async () => {
		using dir = TempDir.createSync("omp-peer-discard-");
		const { file } = await createSession(dir.path());
		const manager = await openFile(file, dir.path());
		const original = await fs.promises.readFile(file, "utf8");
		const peer = original
			.split("\n")
			.map(line => {
				if (!line.includes(before)) return line;
				const entry = JSON.parse(line);
				entry.id = "peer-turn";
				entry.message.content = "peer replacement with a different size";
				return JSON.stringify(entry);
			})
			.join("\n");
		await fs.promises.writeFile(file + ".peer", peer);
		await fs.promises.rename(file + ".peer", file);
		await manager.rewriteEntries();
		await manager.close();
		expect(await fs.promises.readFile(file, "utf8")).toBe(peer);
		expect(fileOf(manager)).not.toBe(file);
	});

	it.each(["rewrite", "append"])("retains a peer's in-place title before first %s", async operation => {
		using dir = TempDir.createSync("omp-peer-title-");
		const { file } = await createSession(dir.path());
		const reader = await openFile(file, dir.path());
		const peer = await openFile(file, dir.path());
		const inode = (await fs.promises.stat(file)).ino;
		await peer.setSessionName("peer title", "user");
		await peer.close();
		expect((await fs.promises.stat(file)).ino).toBe(inode);
		if (operation === "append") reader.appendMessage(userTurn("new turn"));
		await reader.rewriteEntries();
		await reader.close();
		expect(parseSessionContent(await fs.promises.readFile(file, "utf8")).titleSlot?.title).toBe("peer title");
		if (operation === "append") expect(await fs.promises.readFile(fileOf(reader), "utf8")).toContain("new turn");
	});

	it("preserves the loaded title across project adoption before a peer changes only the slot", async () => {
		using dir = TempDir.createSync("omp-title-adoption-");
		const { file } = await createSession(dir.path());
		const manager = await openFile(file, dir.path());
		const next = dir.join("moved");
		await fs.promises.mkdir(next);
		const moved = path.join(next, path.basename(file));
		try {
			await manager.freezeProjectJournal();
			try {
				await fs.promises.rename(file, moved);
				manager.adoptProjectJournal([{ from: dir.path(), to: next }]);
			} finally {
				manager.thawProjectJournal();
			}
			await new FileSessionStorage().updateSessionTitle(moved, {
				title: "peer rename",
				source: "user",
				updatedAt: new Date().toISOString(),
			});
			const peer = await fs.promises.readFile(moved, "utf8");
			await manager.rewriteEntries();
			await manager.flush();
			expect(await fs.promises.readFile(moved, "utf8")).toBe(peer);
			expect(fileOf(manager)).not.toBe(moved);
		} finally {
			await manager.close();
		}
	});

	it("preserves a slot-only rename before the reader's first rewrite", async () => {
		using dir = TempDir.createSync("omp-slot-only-");
		const { file } = await createSession(dir.path());
		const reader = await openFile(file, dir.path());
		const size = (await fs.promises.stat(file)).size;
		await new FileSessionStorage().updateSessionTitle(file, {
			title: "peer slot",
			source: "user",
			updatedAt: new Date().toISOString(),
		});
		const peer = await fs.promises.readFile(file, "utf8");
		expect(Buffer.byteLength(peer)).toBe(size);
		await reader.rewriteEntries();
		await reader.close();
		expect(await fs.promises.readFile(file, "utf8")).toBe(peer);
	});

	it("keeps the user source when a peer confirms an automatic title", async () => {
		using dir = TempDir.createSync("omp-peer-source-");
		const { file } = await createSession(dir.path());
		const reader = await openFile(file, dir.path());
		await reader.setSessionName("shared", "auto");
		const peer = await openFile(file, dir.path());
		await peer.setSessionName("shared", "user");
		await peer.close();
		await reader.rewriteEntries();
		await reader.close();
		expect(parseSessionContent(await fs.promises.readFile(file, "utf8")).titleSlot?.source).toBe("user");
	});

	it.each(["append", "rewrite"])(
		"matches normalized assistant usage to its own journal during %s",
		async operation => {
			using dir = TempDir.createSync("omp-normalized-usage-");
			const { file } = await createSession(dir.path());
			const preceding = parseSessionContent(await fs.promises.readFile(file, "utf8")).entries.at(-1)!;
			const reply = {
				type: "message",
				id: "reply",
				parentId: preceding.id,
				timestamp: "2026-01-01T00:00:00Z",
				message: { ...assistant("reply"), usage: { input: 17 } },
			};
			await fs.promises.appendFile(file, JSON.stringify(reply) + "\n");
			const manager = await openFile(file, dir.path());
			const peer = await openFile(file, dir.path());
			const peerId = peer.appendMessage(userTurn("peer"));
			await peer.close();
			try {
				if (operation === "append") manager.appendMessage(userTurn("local"));
				else await manager.rewriteEntries();
				await manager.flush();
				expect(fileOf(manager)).toBe(file);
				expect(manager.getEntry(peerId)).toMatchObject({ message: { content: "peer" } });
				expect(manager.getEntry("reply")).toMatchObject({ message: { usage: { input: 17, totalTokens: 17 } } });
			} finally {
				await manager.close();
			}
		},
	);

	it("rejects genuine changes to normalized usage while retaining the local branch", async () => {
		using dir = TempDir.createSync("omp-usage-mismatch-");
		const { file } = await createSession(dir.path());
		const header = await fs.promises.readFile(file, "utf8");
		const row = (input: number) =>
			JSON.stringify({
				type: "message",
				id: "reply",
				parentId: null,
				timestamp: "2026-01-01T00:00:00Z",
				message: { ...assistant("reply"), usage: { input } },
			}) + "\n";
		await fs.promises.appendFile(file, row(17));
		const reader = await openFile(file, dir.path());
		const peer = header + row(108);
		try {
			await fs.promises.writeFile(file, peer);
			reader.appendMessage(userTurn("ours"));
			await reader.flush();
			expect(await fs.promises.readFile(file, "utf8")).toBe(peer);
			expect(fileOf(reader)).not.toBe(file);
			expect(reader.getEntry("reply")).toMatchObject({ message: { usage: { input: 17 } } });
		} finally {
			await reader.close();
		}
	});

	it("keeps appends on the original path for an unchanged long title", async () => {
		using dir = TempDir.createSync("omp-long-title-");
		const { file } = await createSession(dir.path());
		const reader = await openFile(file, dir.path());
		await reader.setSessionName("long title ".repeat(50), "user");
		const peer = await openFile(file, dir.path());
		peer.appendMessage(userTurn("peer addition"));
		await peer.close();
		await reader.rewriteEntries();
		await reader.close();
		expect(fileOf(reader)).toBe(file);
		expect(await fs.promises.readFile(file, "utf8")).toContain("peer addition");
	});

	it("does not pair bytes from a pending load with a replacement identity", async () => {
		using dir = TempDir.createSync("omp-loading-replacement-");
		const { file } = await createSession(dir.path());
		const storage = new FileSessionStorage();
		const read = storage.readText.bind(storage);
		const original = await read(file);
		const peer = original.replace(before, "X".repeat(before.length));
		vi.spyOn(storage, "readText").mockImplementationOnce(async target => {
			const snapshot = await read(target);
			await fs.promises.writeFile(target + ".new", peer);
			await fs.promises.rename(target + ".new", target);
			return snapshot;
		});
		const manager = await openFile(file, dir.path(), storage);
		await manager.rewriteEntries();
		await manager.close();
		expect(await read(file)).toBe(peer);
	});

	it.each(["rewrite", "append", "rename"])(
		"protects a replacement before the first local claim: %s",
		async operation => {
			using dir = TempDir.createSync("omp-unclaimed-replacement-");
			const { file } = await createSession(dir.path());
			const reader = await openFile(file, dir.path());
			const original = await fs.promises.readFile(file, "utf8");
			const peer = original.replace(before, "X".repeat(before.length));
			expect(peer).not.toBe(original);
			await fs.promises.writeFile(`${file}.new`, peer);
			await fs.promises.rename(`${file}.new`, file);
			if (operation === "append") reader.appendMessage(userTurn("next turn"));
			if (operation === "rename") await reader.setSessionName("new title", "user");
			await reader.rewriteEntries();
			await reader.close();
			const saved = await fs.promises.readFile(file, "utf8");
			expect(userTurnsOf(parseSessionContent(saved).entries.slice(1) as SessionEntry[])[0]).toBe(
				"X".repeat(before.length),
			);
			const local = await fs.promises.readFile(fileOf(reader), "utf8");
			if (operation === "append") expect(local).toContain("next turn");
			if (operation === "rename") expect(parseSessionContent(local).titleSlot?.title).toBe("new title");
		},
	);

	/** Runs `race` just before each atomic publish to `raced`. */
	class RacedStorage extends FileSessionStorage {
		race: (() => void) | undefined;
		raced: string | undefined;

		override writeTextAtomic(fpath: string, content: string, options?: WriteTextAtomicOptions): Promise<void> {
			if (this.raced !== undefined && path.resolve(fpath) === path.resolve(this.raced)) this.race?.();
			return super.writeTextAtomic(fpath, content, options);
		}
	}

	it.each([1, 2])("preserves the active branch on resume after %i peer additions during rewrite", async count => {
		using dir = TempDir.createSync("omp-replay-branch-");
		const { file } = await createSession(dir.path());
		const storage = new RacedStorage();
		const manager = await openFile(file, dir.path(), storage);
		const peer = new FileSessionStorage().openWriter(file);
		let remaining = count;
		let parentId = manager.getLeafId();
		storage.raced = file;
		storage.race = () => {
			if (remaining <= 0) return;
			const id = "peer" + remaining--;
			peer.appendSync!(
				JSON.stringify({
					type: "message",
					id,
					parentId,
					timestamp: "2026-01-01T00:00:00Z",
					message: userTurn(id),
				}) + "\n",
			);
			parentId = id;
		};
		try {
			await manager.rewriteEntries();
			expect(fileOf(manager)).toBe(file);
			expect(userTurnsOf(manager.getBranch())).toEqual([before]);
		} finally {
			await peer.close();
			await manager.close();
		}
		const resumed = await openFile(file, dir.path());
		try {
			expect(userTurnsOf(resumed.getBranch())).toEqual([before]);
			expect(userTurnsOf(resumed.getEntries())).toEqual([
				before,
				...Array.from({ length: count }, (_, i) => "peer" + (count - i)),
			]);
		} finally {
			await resumed.close();
		}
	});

	it("does not count an uncommitted local turn as durable on a second conflict", async () => {
		using dir = TempDir.createSync("omp-two-appends-");
		const { file } = await createSession(dir.path());
		await fs.promises.appendFile(file, "{malformed\n");
		const storage = new FileSessionStorage();
		const manager = await openFile(file, dir.path(), storage);
		const peer = new FileSessionStorage().openWriter(file);
		const write = storage.writeTextSync.bind(storage);
		const racing = ["first peer", "second peer"];
		storage.writeTextSync = (p, body, options) => {
			const next = racing.shift();
			if (next)
				peer.appendSync!(
					JSON.stringify({
						type: "message",
						id: next,
						parentId: null,
						timestamp: "2026-01-01T00:00:00Z",
						message: userTurn(next),
					}) + "\n",
				);
			write(p, body, options);
		};
		try {
			manager.appendMessage(userTurn("pending local"));
			await manager.flush();
			expect(fileOf(manager)).toBe(file);
			const saved = userTurnsOf(
				parseSessionContent(await fs.promises.readFile(file, "utf8")).entries.slice(1) as SessionEntry[],
			);
			expect(saved.sort()).toEqual([before, "pending local", "first peer", "second peer"].sort());
		} finally {
			await peer.close();
			await manager.close();
		}
		const resumed = await openFile(file, dir.path());
		try {
			expect(userTurnsOf(resumed.getBranch())).toEqual([before, "pending local"]);
		} finally {
			await resumed.close();
		}
	});

	it("moves to a sibling instead of re-serializing forever when a writer without the lease races every retry", async () => {
		using tempDir = TempDir.createSync("omp-session-rewrite-raced-");
		const { file } = await createSession(tempDir.path());
		const storage = new RacedStorage();
		const ours = await openFile(file, tempDir.path(), storage);
		const theirs = await openFile(file, tempDir.path());
		const racingTurns: string[] = [];
		storage.raced = file;
		storage.race = () => {
			const turn = `racing turn ${racingTurns.length}`;
			racingTurns.push(turn);
			theirs.appendMessage(userTurn(turn));
		};
		const { notices, errors } = watch(ours);

		// The first attempt and every read-back retry meet a racing turn; one more publishes the sibling.
		expect(await countFullRewrites(storage, ours, () => ours.rewriteEntries())).toBe(5);
		expect(racingTurns).toHaveLength(4);
		const sibling = fileOf(ours);
		expect(sibling).not.toBe(file);
		expect(notices).toEqual([{ reason: "contested", from: file, to: sibling }]);
		expect(errors).toEqual([]);
		await ours.close();
		await theirs.close();

		const left = await openFile(file, tempDir.path());
		expect(userTurnsOf(left.getEntries())).toEqual([before, ...racingTurns]);
		await left.close();
		const moved = await openFile(sibling, tempDir.path());
		expect(userTurnsOf(moved.getBranch())).toEqual([before, ...ourTurnsAfter]);
		await moved.close();
	});

	it("recreates a deleted session file in place on the memory backend instead of moving", async () => {
		const storage = new MemorySessionStorage();
		const manager = SessionManager.create("/cwd", "/sessions", storage);
		manager.appendMessage(userTurn("before the delete"));
		await manager.ensureOnDisk();
		await manager.flush();
		const sessionFile = fileOf(manager);
		const { notices } = watch(manager);

		await storage.unlink(sessionFile);
		await manager.rewriteEntries();

		expect(manager.getSessionFile()).toBe(sessionFile);
		expect(notices).toEqual([]);
		expect(await storage.readText(sessionFile)).toContain("before the delete");
		await manager.close();
	});

	it("recreates a session file deleted under its open append writer instead of appending to the orphan", async () => {
		using tempDir = TempDir.createSync("@omp-session-deleted-under-writer-");
		const { file } = await createSession(tempDir.path());
		const storage = new FileSessionStorage();
		const ours = await openFile(file, tempDir.path(), storage);
		const { notices, errors } = watch(ours);
		// Opens the hot-path append writer on the file's descriptor.
		const held = "our turn before the delete";
		ours.appendMessage(userTurn(held));

		// Something outside omp deletes the live transcript; the writer's descriptor now names an unlinked inode.
		// One attempt meets the stale size and one republishes the whole transcript; later turns append again.
		const rewrites = await countFullRewrites(storage, ours, async () => {
			await fs.promises.unlink(file);
			ours.appendMessage(userTurn(ourTurnsAfter[0]));
			// Durable before any later write or close: the last turn before an exit is not left behind.
			expect(await fs.promises.readFile(file, "utf8")).toContain(ourTurnsAfter[0]);
		});
		expect(rewrites).toBe(2);
		expect(ours.getSessionFile()).toBe(file);
		expect(notices).toEqual([]);
		expect(errors).toEqual([]);
		await ours.close();

		const reopened = await openFile(file, tempDir.path());
		expect(userTurnsOf(reopened.getBranch())).toEqual([before, held, ourTurnsAfter[0], ...ourTurnsAfter]);
		await reopened.close();
	});

	it("does not recreate a journal deleted together with its directory, as `/delete` removes a parent's subagent journals", async () => {
		using tempDir = TempDir.createSync("@omp-session-tree-removed-");
		// A subagent journal lives in its parent session's artifacts directory, which a session delete removes whole.
		const dir = path.join(tempDir.path(), "deleted-parent-artifacts");
		const { file } = await createSession(dir);
		const ours = await openFile(file, dir);
		const { notices, errors } = watch(ours);
		ours.appendMessage(userTurn("our turn before the delete"));

		await fs.promises.rm(dir, { recursive: true });
		ours.appendMessage(userTurn("our turn after the delete"));
		await ours.close();

		expect(await Bun.file(file).exists()).toBe(false);
		expect(notices).toEqual([]);
		expect(errors).toEqual([]);
	});

	/** Reports session `ownedElsewhere` as held by another live process. */
	class OwnedElsewhereStorage extends FileSessionStorage {
		constructor(readonly ownedElsewhere: string) {
			super();
		}

		override claimSession(sessionId: string, sessionPath: string): (() => void) | null {
			return sessionId === this.ownedElsewhere ? null : super.claimSession(sessionId, sessionPath);
		}
	}

	it.each([
		{
			path: "an append",
			firstTurns: ["our first write"],
			firstWrite: async (ours: SessionManager) => ours.appendMessage(userTurn("our first write")),
		},
		{ path: "an atomic rewrite", firstTurns: [], firstWrite: (ours: SessionManager) => ours.rewriteEntries() },
	])(
		"moves to one sibling instead of writing a file another process owns, on $path",
		async ({ firstTurns, firstWrite }) => {
			using tempDir = TempDir.createSync("omp-session-owned-elsewhere-");
			const { file: owned, sessionId: ownedId, artifactId } = await createSession(tempDir.path(), "tool output");
			if (!artifactId) throw new Error("Expected artifact");
			const ownedBytes = await Bun.file(owned).text();
			const storage = new OwnedElsewhereStorage(ownedId);
			const ours = await openFile(owned, tempDir.path(), storage);
			const { notices, errors } = watch(ours);
			let laterArtifactId: string | undefined;

			// The whole transcript is published to the sibling once; later appends go incremental.
			const rewrites = await countFullRewrites(storage, ours, async () => {
				await firstWrite(ours);
				// Saved right after the move, while the background artifact copy may still run.
				laterArtifactId = await ours.saveArtifact("output after the move");
			});
			expect(rewrites).toBe(1);

			const sibling = fileOf(ours);
			expect(await Bun.file(owned).text()).toBe(ownedBytes);
			expect(path.dirname(sibling)).toBe(path.dirname(owned));
			expect(notices).toEqual([{ reason: "open-elsewhere", from: owned, to: sibling }]);
			expect(errors).toEqual([]);
			// A host that subscribes late still hears about the move.
			expect(watch(ours).notices).toEqual(notices);
			// Spill references keep resolving; the spill saved during the copy got a fresh id.
			const artifactPath = await ours.getArtifactPath(artifactId);
			expect(artifactPath && path.dirname(artifactPath)).toBe(
				path.join(sibling.slice(0, -".jsonl".length), "local"),
			);
			expect(artifactPath && (await Bun.file(artifactPath).text())).toBe("tool output");
			if (!laterArtifactId) throw new Error("Expected later artifact");
			expect(laterArtifactId).not.toBe(artifactId);
			const laterArtifactPath = await ours.getArtifactPath(laterArtifactId);
			expect(laterArtifactPath && (await Bun.file(laterArtifactPath).text())).toBe("output after the move");
			// The sibling is a new session pointing back, so one id never names two files.
			const movedSessionId = ours.getSessionId();
			expect(movedSessionId).not.toBe(ownedId);
			expect(path.basename(sibling)).toEndWith(`_${movedSessionId}.jsonl`);
			await ours.close();

			const reopened = await openFile(sibling, tempDir.path());
			expect(userTurnsOf(reopened.getEntries())).toEqual([before, ...firstTurns, ...ourTurnsAfter]);
			expect(reopened.getSessionId()).toBe(movedSessionId);
			expect(reopened.getHeader()?.parentSession).toBe(ownedId);
			await reopened.close();
		},
	);
});

interface AtomicBehavior {
	error: Error;
	commit?: boolean;
	started?: PromiseWithResolvers<void>;
	release?: PromiseWithResolvers<void>;
}

/** Consumes one scripted behavior per writeTextAtomic call: optionally gate, optionally commit, then throw. */
class AtomicFailureStorage extends MemorySessionStorage {
	readonly behaviors: AtomicBehavior[] = [];

	failNextGated(error: Error): { started: Promise<void>; release: () => void } {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		this.behaviors.push({ error, started, release });
		return { started: started.promise, release: release.resolve };
	}

	override async writeTextAtomic(path: string, content: string, options?: WriteTextAtomicOptions): Promise<void> {
		const behavior = this.behaviors.shift();
		if (!behavior || behavior.commit) await super.writeTextAtomic(path, content, options);
		if (!behavior) return;
		behavior.started?.resolve();
		await behavior.release?.promise;
		throw behavior.error;
	}
}

async function batchManager(...customTypes: string[]) {
	const storage = new AtomicFailureStorage();
	const manager = SessionManager.create("/cwd", "/sessions", storage);
	const ids = customTypes.map(type => manager.appendCustomEntry(type));
	await manager.ensureOnDisk();
	return { storage, manager, ids, sessionFile: fileOf(manager) };
}

const hasCustom = (manager: SessionManager, type: string) =>
	manager.getEntries().some(entry => entry.type === "custom" && entry.customType === type);

describe("SessionManager atomic entry batches", () => {
	it("rolls back a shake whose append reached storage but reported failure", async () => {
		const storage = new MemorySessionStorage();
		const manager = SessionManager.create("/cwd", "/sessions", storage);
		const last = manager.appendMessage({
			...assistant("answer"),
			content: [
				{ type: "thinking", thinking: "reasoning" },
				{ type: "text", text: "answer" },
			],
		});
		await manager.ensureOnDisk();
		const file = fileOf(manager);
		const original = await storage.readText(file);
		const delta = { at: Date.now(), ops: [{ kind: "thinking" as const, entryId: last }] };
		const append = storage.appendSync.bind(storage);
		vi.spyOn(storage, "appendSync").mockImplementationOnce((file, text) => {
			append(file, text);
			throw new Error("could not confirm append");
		});
		try {
			await expect(manager.appendShakeDelta(delta)).rejects.toThrow("could not confirm append");
			expect(manager.getLeafId()).toBe(last);
			expect(await storage.readText(file)).toEqual(original);

			await manager.appendShakeDelta(delta);
			expect(manager.buildSessionContext().messages[0]).toMatchObject({
				content: [{ type: "text", text: "answer" }],
			});
			expect(manager.buildSessionContext({ transcript: true }).messages[0]).toMatchObject({
				content: [
					{ type: "thinking", thinking: "reasoning" },
					{ type: "text", text: "answer" },
				],
			});
			expect((await storage.readText(file)).startsWith(original)).toBe(true);
		} finally {
			await manager.close();
		}
	});

	it("restores the exact active branch when an atomic batch publish fails", async () => {
		const { storage, manager, ids, sessionFile } = await batchManager("root", "abandoned-tail");
		manager.branch(ids[0]);
		const before = await storage.readText(sessionFile);
		const failure = storage.failNextGated(new Error("batch publish failed"));
		const commit = manager.appendEntriesAtomically(() => manager.appendCustomEntry("staged-terminal"));
		await failure.started;
		failure.release();

		await expect(commit).rejects.toThrow("batch publish failed");
		expect(manager.getBranch().map(entry => entry.id)).toEqual([ids[0]]);
		expect(hasCustom(manager, "staged-terminal")).toBe(false);
		expect(await storage.readText(sessionFile)).toBe(before);

		await manager.appendEntriesAtomically(() => manager.appendCustomEntry("committed-terminal"));
		expect(manager.getBranch().at(-1)).toMatchObject({ type: "custom", customType: "committed-terminal" });
		await manager.close();
	});

	it("reparents and durably preserves a concurrent append when the staged batch rolls back", async () => {
		const { storage, manager, ids, sessionFile } = await batchManager("root");
		const notifiedIds: string[] = [];
		manager.onEntryAppended = entry => notifiedIds.push(entry.id);
		const failure = storage.failNextGated(new Error("batch publish failed"));
		let stagedId = "";
		const commit = manager.appendEntriesAtomically(() => {
			stagedId = manager.appendCustomEntry("staged-terminal");
		});
		await failure.started;
		const concurrentId = manager.appendCustomEntry("concurrent-survivor");
		failure.release();

		await expect(commit).rejects.toThrow("batch publish failed");
		expect(manager.getEntries().some(entry => entry.id === stagedId)).toBe(false);
		expect(manager.getEntries().find(entry => entry.id === concurrentId)?.parentId).toBe(ids[0]);
		expect(manager.getBranch().at(-1)?.id).toBe(concurrentId);
		expect(notifiedIds).toEqual([concurrentId]);
		const content = await storage.readText(sessionFile);
		expect(content).not.toContain(custom("staged-terminal"));
		expect(content).toContain(custom("concurrent-survivor"));
		await manager.close();
	});

	it("keeps a late usage marker on a surviving leaf when the staged batch rolls back", async () => {
		const { storage, manager, ids, sessionFile } = await batchManager("root", "active-tail");
		const [rootId, activeId] = ids;
		const failure = storage.failNextGated(new Error("batch publish failed"));
		const commit = manager.appendEntriesAtomically(() => manager.appendCustomEntry("staged-terminal"));
		await failure.started;
		// A late probe for an older turn lands while the staged leaf is still current.
		const usageId = manager.appendModelUsage(
			{
				purpose: "task-completion-probe",
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { ...ZERO_COST, total: 0.01 },
				},
				stopReason: "stop",
			},
			{ sessionId: manager.getSessionId(), parentId: rootId },
		);
		if (!usageId) throw new Error("Expected late usage to be recorded");
		failure.release();

		await expect(commit).rejects.toThrow("batch publish failed");
		expect(manager.getLeafId()).toBe(activeId);
		expect(manager.getEntry(usageId)).toMatchObject({ parentId: rootId, activeLeafId: activeId });
		await manager.close();

		const reopened = await SessionManager.open(sessionFile, "/sessions", storage, {
			initialCwd: "/cwd",
			suppressBreadcrumb: true,
		});
		expect(reopened.getLeafId()).toBe(activeId);
		expect(reopened.getEntry(reopened.appendCustomEntry("after-reopen"))?.parentId).toBe(activeId);
		await reopened.close();
	});

	it("repairs authoritative rollback after commit-then-throw, including a rejecting repair acknowledgement", async () => {
		const { storage, manager, sessionFile } = await batchManager("root");
		const before = await storage.readText(sessionFile);
		storage.behaviors.push(
			{ commit: true, error: new Error("batch committed but acknowledgement failed") },
			{ commit: true, error: new Error("repair committed but acknowledgement failed") },
		);

		await expect(manager.appendEntriesAtomically(() => manager.appendCustomEntry("staged-terminal"))).rejects.toThrow(
			"batch committed but acknowledgement failed",
		);
		expect(await storage.readText(sessionFile)).toBe(before);
		expect(hasCustom(manager, "staged-terminal")).toBe(false);
		await manager.appendEntriesAtomically(() => manager.appendCustomEntry("retry-terminal"));
		expect(await storage.readText(sessionFile)).toContain(custom("retry-terminal"));
		await manager.close();
	});

	it("reserves concurrent atomic batches FIFO before their first await", async () => {
		const { storage, manager, sessionFile } = await batchManager("root");
		const failure = storage.failNextGated(new Error("first batch failed"));
		const first = manager.appendEntriesAtomically(() => manager.appendCustomEntry("batch-a"));
		await failure.started;
		let secondCallbackRan = false;
		const second = manager.appendEntriesAtomically(() => {
			secondCallbackRan = true;
			return manager.appendCustomEntry("batch-b");
		});
		await Promise.resolve();
		expect(secondCallbackRan).toBe(false);
		failure.release();

		await expect(first).rejects.toThrow("first batch failed");
		await second;
		expect(secondCallbackRan).toBe(true);
		const content = await storage.readText(sessionFile);
		expect(content).not.toContain(custom("batch-a"));
		expect(content).toContain(custom("batch-b"));
		await manager.close();
	});

	it("latches a typed indeterminate error when rollback repair cannot be verified", async () => {
		const { storage, manager, sessionFile } = await batchManager("root");
		storage.behaviors.push(
			{ commit: true, error: new Error("batch committed but acknowledgement failed") },
			{ commit: false, error: new Error("authoritative repair failed before commit") },
		);

		const failure = await manager
			.appendEntriesAtomically(() => manager.appendCustomEntry("possibly-durable-terminal"))
			.catch(error => error);

		expect(failure).toBeInstanceOf(SessionPersistenceIndeterminateError);
		expect((failure as SessionPersistenceIndeterminateError).errors).toHaveLength(3);
		expect(await storage.readText(sessionFile)).toContain(custom("possibly-durable-terminal"));
		expect(hasCustom(manager, "possibly-durable-terminal")).toBe(false);
		await expect(manager.flush()).rejects.toBeInstanceOf(SessionPersistenceIndeterminateError);

		await manager.recoverPersistenceFromCurrentState();
		expect(await storage.readText(sessionFile)).not.toContain(custom("possibly-durable-terminal"));
		await manager.close();
	});

	it("names the first failure in every later failed repair instead of nesting the previous report", async () => {
		const { storage, manager } = await batchManager("root");
		storage.behaviors.push(
			{ commit: true, error: new Error("batch committed but acknowledgement failed") },
			{ commit: false, error: new Error("authoritative repair failed before commit") },
			{ commit: false, error: new Error("second repair failed") },
			{ commit: false, error: new Error("third repair failed") },
		);
		const first = await manager
			.appendEntriesAtomically(() => manager.appendCustomEntry("possibly-durable-terminal"))
			.catch(error => error);
		expect(first).toBeInstanceOf(SessionPersistenceIndeterminateError);
		for (const repair of ["second", "third"]) {
			const failure = await manager.recoverPersistenceFromCurrentState().catch(error => error);
			expect(failure, repair).toBeInstanceOf(SessionPersistenceIndeterminateError);
			expect(failure.message, repair).toBe(first.message);
		}
		await expect(manager.close()).rejects.toMatchObject({ message: first.message });
	});
});

/** Second writeFull commits then throws; readback of that failure waits until the third (newer) write lands. */
class CommitThenThrowIndexedBackend implements SessionStorageBackend {
	content: string | null = null;
	readonly atomicWriteStarted = Promise.withResolvers<void>();
	readonly releaseAtomicWrite = Promise.withResolvers<void>();
	readonly newerWriteFinished = Promise.withResolvers<void>();
	#writeCount = 0;
	#atomicWriteFailed = false;

	async init(): Promise<void> {}
	async loadIndex(): Promise<[]> {
		return [];
	}
	async readFull(): Promise<string | null> {
		if (this.#atomicWriteFailed) await this.newerWriteFinished.promise;
		return this.content;
	}
	async readSlices(): Promise<[string, string]> {
		return [this.content ?? "", this.content ?? ""];
	}
	async writeFull(_path: string, content: string): Promise<void> {
		this.#writeCount++;
		if (this.#writeCount === 2) {
			this.atomicWriteStarted.resolve();
			await this.releaseAtomicWrite.promise;
			this.content = content;
			this.#atomicWriteFailed = true;
			throw new Error("atomic write committed but acknowledgement failed");
		}
		this.content = content;
		if (this.#writeCount === 3) this.newerWriteFinished.resolve();
	}
	async append(_path: string, line: string): Promise<void> {
		this.content = (this.content ?? "") + line;
	}
	async updateSessionTitle(): Promise<void> {}
	async truncate(): Promise<void> {
		this.content = "";
	}
	async remove(): Promise<void> {
		this.content = null;
	}
	async move(): Promise<void> {}
}

describe("IndexedSessionStorage atomic readback", () => {
	it("preserves a newer synchronous takeover when failed-write readback sees its body", async () => {
		const backend = new CommitThenThrowIndexedBackend();
		const storage = new IndexedSessionStorage(backend);
		const sessionPath = "/sessions/current.jsonl";
		const newerBody = "newer-body-that-is-long";
		await storage.initialize();
		await storage.writeText(sessionPath, "old");

		const failure = storage.writeTextAtomic(sessionPath, "atomic-body").catch(error => error);
		await backend.atomicWriteStarted.promise;
		storage.writeTextSync(sessionPath, newerBody);
		backend.releaseAtomicWrite.resolve();

		expect(await failure).toMatchObject({ message: "atomic write committed but acknowledgement failed" });
		await storage.drain();
		expect(await storage.readText(sessionPath)).toBe(newerBody);
		expect(storage.statSync(sessionPath).size).toBe(Buffer.byteLength(newerBody));
	});
});
