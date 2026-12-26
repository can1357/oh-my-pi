import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	MemorySessionStorage,
	type WriteTextAtomicOptions,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SessionTitleUpdate } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { parseJsonlLenient, TempDir } from "@oh-my-pi/pi-utils";

const tempDirs: TempDir[] = [];

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map(dir => dir.remove()));
});

const model = getBundledModel("anthropic", "claude-sonnet-4-5");
if (!model) throw new Error("Expected built-in anthropic model to exist");
const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

const user = (content: string) => ({ role: "user" as const, content, timestamp: Date.now() });

function assistant(text: string) {
	return {
		role: "assistant" as const,
		content: [{ type: "text" as const, text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: zeroCost },
		stopReason: "stop" as const,
		timestamp: Date.now(),
	};
}

const TURN_KINDS = ["user", "assistant", "custom:tool_execution_start", "toolResult"];

/** Appends one user → assistant → tool start → tool result turn (kinds: TURN_KINDS). */
function appendTurn(manager: SessionManager, tag: string): void {
	manager.appendMessage(user(`${tag}-user`));
	manager.appendMessage(assistant(`${tag}-assistant`));
	manager.appendCustomEntry("tool_execution_start", { toolCallId: `${tag}-call`, toolName: "bash" });
	manager.appendMessage({
		role: "toolResult",
		toolCallId: `${tag}-call`,
		toolName: "bash",
		content: [{ type: "text", text: "hi" }],
		isError: false,
		timestamp: Date.now(),
	});
}

type RawEntry = { type: string; customType?: string; message?: { role: string; content: unknown } };

function parseEntries(text: string): RawEntry[] {
	return parseJsonlLenient<RawEntry>(text).filter(entry => entry.type !== "title");
}

const readEntries = (file: string) => parseEntries(fs.readFileSync(file, "utf8"));

function entryKind(entry: RawEntry): string {
	if (entry.type === "message") return entry.message?.role ?? "message";
	return entry.type === "custom" ? `custom:${entry.customType}` : entry.type;
}

const readKinds = (file: string) => readEntries(file).map(entryKind);

function createFileSession(storage?: FileSessionStorage) {
	const dir = TempDir.createSync("pi-immediate-persist-");
	tempDirs.push(dir);
	const cwd = dir.path();
	const sessionDir = path.join(cwd, "sessions");
	const manager = SessionManager.create(cwd, sessionDir, storage);
	const sessionFile = manager.getSessionFile();
	if (!sessionFile) throw new Error("Expected a persisted session file path");
	return { cwd, sessionDir, manager, sessionFile };
}

describe("SessionManager JSONL software-crash durability", () => {
	it("puts completed entries on disk before append returns, so a crash snapshot reopens them", async () => {
		const { cwd, manager, sessionFile } = createFileSession();

		manager.appendMessage(user("queued before assistant"));
		expect(fs.existsSync(sessionFile)).toBe(false);
		manager.appendMessage(assistant("hello"));
		expect(readKinds(sessionFile)).toEqual(["session", "user", "assistant"]);

		// No flush, await, or microtask: a SIGKILL right after append must not drop these.
		manager.appendMessage(user("written immediately"));
		expect(readEntries(sessionFile)[3]?.message?.content).toBe("written immediately");
		appendTurn(manager, "post");
		expect(readKinds(sessionFile)).toEqual(["session", "user", "assistant", "user", ...TURN_KINDS]);

		const crashPath = path.join(cwd, "crashed-session.jsonl");
		fs.writeFileSync(crashPath, fs.readFileSync(sessionFile));
		const reopened = await SessionManager.open(crashPath);
		expect(
			reopened.getEntries().map(entry => {
				if (entry.type === "message") return entry.message.role;
				return entry.type === "custom" ? `custom:${entry.customType}` : entry.type;
			}),
		).toEqual(["user", "assistant", "user", ...TURN_KINDS]);
	});

	it("rewrites a malformed resumed tail before appending another entry", async () => {
		const { manager, sessionFile } = createFileSession();
		manager.appendMessage(assistant("seed"));
		await manager.close();

		fs.appendFileSync(sessionFile, '{"type":"message","id":"torn","message":{"role":"user","content":"lost');
		const resumed = await SessionManager.open(sessionFile);
		resumed.appendMessage(user("after resume"));

		const entries = readEntries(sessionFile);
		expect(entries.map(entryKind)).toEqual(["session", "assistant", "user"]);
		expect(entries[2]?.message?.content).toBe("after resume");
		await resumed.close();
	});

	it("writes to the opened session's file after an entry was recorded while it loaded", async () => {
		const target = createFileSession();
		target.manager.appendMessage(assistant("target"));
		await target.manager.close();
		const { manager, sessionFile } = createFileSession();
		manager.appendMessage(assistant("seed"));
		await manager.flush();

		const switched = manager.setSessionFile(target.sessionFile);
		await Bun.sleep(0);
		// Still loading.
		expect(manager.getSessionFile()).toBe(sessionFile);
		manager.appendMessage(user("late entry of the old session"));
		await switched;
		manager.appendMessage(user("after the switch"));
		expect(readEntries(target.sessionFile).at(-1)?.message?.content).toBe("after the switch");
		expect(readEntries(sessionFile).at(-1)?.message?.content).toBe("late entry of the old session");
	});

	it("rejects a corrupt session header without overwriting recoverable transcript bytes", async () => {
		const { cwd } = createFileSession();
		const sessionFile = path.join(cwd, "corrupt-session.jsonl");
		const original = `{broken header\n${JSON.stringify({ type: "message", id: "m1", parentId: null, message: user("recover me") })}\n`;
		fs.writeFileSync(sessionFile, original);

		await expect(SessionManager.open(sessionFile, undefined, undefined, { initialCwd: cwd })).rejects.toThrow(
			"session header is missing or malformed",
		);
		expect(fs.readFileSync(sessionFile, "utf8")).toBe(original);
	});

	it("keeps pre-assistant sessions out of history through flush and shutdown", async () => {
		const { cwd, sessionDir, manager, sessionFile } = createFileSession();
		const expectAbsent = async () => {
			expect(fs.existsSync(sessionFile)).toBe(false);
			expect(await SessionManager.list(cwd, sessionDir)).toHaveLength(0);
		};

		manager.flushSync();
		await manager.close();
		await expectAbsent();

		manager.appendMessage(user("queued before assistant"));
		manager.flushSync();
		await expectAbsent();
	});

	it("lets explicit rewrites materialize pre-assistant entries", async () => {
		const { manager, sessionFile } = createFileSession();
		manager.appendMessage(user("persist me"));
		await manager.rewriteEntries();

		const entries = readEntries(sessionFile);
		expect(entries.map(entryKind)).toEqual(["session", "user"]);
		expect(entries[1]?.message?.content).toBe("persist me");
	});

	it("makes fenced appends durable while an atomic rewrite is paused", async () => {
		// Regression: the in-place atomic fence once marked entries dirty without writing, so a crash before the
		// paused publish resumed lost them; the abandoned atomic must also not clobber the superseding write.
		class PausedRewriteStorage extends MemorySessionStorage {
			readonly rewriteStarted = Promise.withResolvers<void>();
			readonly allowRewrite = Promise.withResolvers<void>();

			override async writeTextAtomic(filePath: string, content: string, options?: WriteTextAtomicOptions) {
				this.rewriteStarted.resolve();
				await this.allowRewrite.promise;
				if (options?.commitGuard && !options.commitGuard()) return;
				this.writeTextSync(filePath, content);
			}
		}

		const storage = new PausedRewriteStorage();
		const manager = SessionManager.create("/cwd", "/sessions", storage);
		manager.appendMessage(assistant("seed"));
		await manager.flush();
		manager.appendMessage(user("checkpoint"));
		await manager.flush();
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected session file");
		const storedKinds = async () => parseEntries(await storage.readText(sessionFile)).map(entryKind);

		const rewrite = manager.rewriteEntries();
		await storage.rewriteStarted.promise;
		appendTurn(manager, "fenced");

		const expected = ["session", "assistant", "user", ...TURN_KINDS];
		expect(await storedKinds()).toEqual(expected);
		storage.allowRewrite.resolve();
		await rewrite;
		await manager.flush();
		expect(await storedKinds()).toEqual(expected);
	});

	it("replaces a paused rewrite with a synchronous full write on file storage", async () => {
		// Stores that defer publishes (SQL, Redis) wait for the rewrite instead; sql-session-storage-manager.test.ts.
		const storage = new FileSessionStorage();
		const { manager, sessionFile } = createFileSession(storage);
		manager.appendMessage(assistant("seed"));
		await manager.flush();

		const rewriteStarted = Promise.withResolvers<void>();
		const allowRewrite = Promise.withResolvers<void>();
		const writeLinesAtomic = storage.writeLinesAtomic.bind(storage);
		storage.writeLinesAtomic = async (filePath, lines, options) => {
			rewriteStarted.resolve();
			await allowRewrite.promise;
			return writeLinesAtomic(filePath, lines, options);
		};
		const syncWrite = spyOn(storage, "writeLinesSync");

		const rewrite = manager.rewriteEntries();
		await rewriteStarted.promise;
		manager.appendMessage(user("fenced-user"));
		expect(syncWrite).toHaveBeenCalledTimes(1);
		expect(readKinds(sessionFile)).toEqual(["session", "assistant", "user"]);
		allowRewrite.resolve();
		await rewrite;
		await manager.flush();
		expect(readKinds(sessionFile)).toEqual(["session", "assistant", "user"]);
	});

	it("alerts once and retries all in-memory entries after a transient write failure", () => {
		const { manager, sessionFile } = createFileSession();
		manager.appendMessage(assistant("seed"));
		manager.appendMessage(user("ok-user"));

		const writeSpy = spyOn(fs, "writeSync").mockImplementation(() => {
			throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
		});
		const failures: Error[] = [];
		manager.onPersistenceError(error => failures.push(error));
		try {
			manager.appendMessage(user("failed-user"));
			expect(() => manager.flushSync()).toThrow("ENOSPC");
			writeSpy.mockRestore();
			manager.appendMessage(user("recovered-user"));
			manager.flushSync();
		} finally {
			writeSpy.mockRestore();
		}

		const users = readEntries(sessionFile)
			.filter(entry => entry.message?.role === "user")
			.map(entry => entry.message?.content);
		expect(users).toEqual(["ok-user", "failed-user", "recovered-user"]);
		expect(failures).toHaveLength(1);
	});

	describe("discardEntryDurably", () => {
		async function discardAfter(appendChildren: (manager: SessionManager) => string) {
			const { manager, sessionFile, sessionDir } = createFileSession();
			const priorId = manager.appendMessage(assistant("prior turn"));
			const discarded = assistant("");
			const discardedId = manager.appendMessage(discarded);
			const childId = appendChildren(manager);
			const usageBefore = manager.getUsageStatistics();
			await manager.discardEntryDurably(discardedId);
			await manager.close();
			const reloaded = await SessionManager.open(sessionFile, sessionDir);
			const branch = reloaded.getBranch();
			const marker = {
				type: "branch_summary",
				summary: "",
				details: { kind: "discarded-entry-branch", discardedEntryId: discardedId },
			};
			return { reloaded, branch, priorId, discarded, discardedId, childId, usageBefore, marker };
		}

		it("reparents metadata children and keeps billed usage", async () => {
			const r = await discardAfter(manager => manager.appendServiceTierChange(null));
			expect(r.branch.some(entry => entry.id === r.discardedId || entry.type === "model_usage")).toBe(false);
			expect(r.branch).toContainEqual(expect.objectContaining({ id: r.childId, parentId: r.priorId }));
			expect(r.reloaded.getEntries()).toContainEqual(
				expect.objectContaining({
					type: "model_usage",
					parentId: r.childId,
					provider: r.discarded.provider,
					model: r.discarded.model,
					usage: r.discarded.usage,
				}),
			);
			expect(r.branch.at(-1)).toMatchObject({ ...r.marker, parentId: r.childId });
			expect(r.reloaded.getUsageStatistics()).toEqual(r.usageBefore);
			await r.reloaded.close();
		});

		it("keeps content children off-branch behind a branch marker", async () => {
			const r = await discardAfter(manager => manager.appendMessage(user("preserve off branch")));
			const ids = r.reloaded.getEntries().map(entry => entry.id);
			expect(ids).toEqual(expect.arrayContaining([r.discardedId, r.childId]));
			expect(r.branch.some(entry => entry.id === r.discardedId || entry.id === r.childId)).toBe(false);
			expect(r.branch.at(-1)).toMatchObject({ ...r.marker, parentId: r.priorId });
			await r.reloaded.close();
		});
	});
});

/**
 * `pendingSaves()` on a file store. An append is on disk when it returns, except while an atomic batch or a
 * title change goes through the async disk queue.
 */
describe("SessionManager.pendingSaves on a file store", () => {
	const saved = (file: string, text: string) => fs.readFileSync(file, "utf8").includes(text);
	const isPending = async (wait: Promise<void>) =>
		(await Promise.race([wait.then(() => "done"), Bun.sleep(20).then(() => "pending")])) === "pending";

	/** Full rewrites of the session wait for `release(n)`, then publish, or fail when listed in `failing`. */
	class HeldRewrites extends FileSessionStorage {
		holding = false;
		failing: number[] = [];
		afterPublish: ((index: number) => unknown) | undefined;
		#count = 0;
		readonly #gates: { reached: PromiseWithResolvers<void>; released: PromiseWithResolvers<void> }[] = [];

		#gate(index: number) {
			this.#gates[index] ??= { reached: Promise.withResolvers<void>(), released: Promise.withResolvers<void>() };
			return this.#gates[index];
		}
		reached = (index: number) => this.#gate(index).reached.promise;
		release = (index: number) => this.#gate(index).released.resolve();

		override async writeTextAtomic(filePath: string, content: string, options?: WriteTextAtomicOptions) {
			if (!this.holding) return super.writeTextAtomic(filePath, content, options);
			const index = this.#count++;
			this.#gate(index).reached.resolve();
			await this.#gate(index).released.promise;
			if (this.failing.includes(index)) throw new Error(`rewrite ${index} failed`);
			await super.writeTextAtomic(filePath, content, options);
			this.afterPublish?.(index);
		}
	}

	async function heldSession(failing: number[] = []) {
		const storage = new HeldRewrites();
		const session = createFileSession(storage);
		session.manager.appendMessage(assistant("seed"));
		await session.manager.flush();
		storage.holding = true;
		storage.failing = failing;
		return { storage, ...session };
	}

	it("has nothing to wait for after an ordinary append", async () => {
		const { manager } = await heldSession();
		manager.appendMessage(user("plain"));
		expect(manager.pendingSaves()).toBeUndefined();
	});

	it("waits for the rewrite that holds a message recorded while an atomic batch is written", async () => {
		const { storage, manager, sessionFile } = await heldSession();
		const batch = manager.appendEntriesAtomically(() => manager.appendCustomEntry("staged"));
		await storage.reached(0);
		manager.appendMessage(user("during the batch"));
		const wait = manager.pendingSaves();
		expect(wait).toBeDefined();
		// The first rewrite was serialized before the message.
		storage.release(0);
		await storage.reached(1);
		expect(saved(sessionFile, "during the batch")).toBe(false);
		expect(await isPending(wait!)).toBe(true);
		storage.release(1);
		await wait;
		expect(saved(sessionFile, "during the batch")).toBe(true);
		await batch;
		expect(manager.pendingSaves()).toBeUndefined();
	});

	it("waits for the repair after a failed atomic batch", async () => {
		const { storage, manager, sessionFile } = await heldSession([0]);
		const batch = manager.appendEntriesAtomically(() => manager.appendCustomEntry("staged"));
		const outcome = batch.catch((error: unknown) => String(error));
		await storage.reached(0);
		manager.appendMessage(user("during the batch"));
		const wait = manager.pendingSaves()!;
		storage.release(0);
		await storage.reached(1);
		manager.appendMessage(user("during the repair"));
		const repairWait = manager.pendingSaves()!;
		expect(await isPending(wait)).toBe(true);
		expect(await isPending(repairWait)).toBe(true);
		storage.release(1);
		storage.release(2);
		await Promise.all([wait, repairWait]);
		expect(saved(sessionFile, "during the batch")).toBe(true);
		expect(saved(sessionFile, "during the repair")).toBe(true);
		expect(await outcome).toContain("rewrite 0 failed");
	});

	it("ends the wait and reports the error when the repair fails too", async () => {
		const { storage, manager } = await heldSession([0, 1]);
		const reported: Error[] = [];
		manager.onPersistenceError(error => reported.push(error));
		const batch = manager.appendEntriesAtomically(() => manager.appendCustomEntry("staged"));
		const outcome = batch.catch(() => "failed");
		await storage.reached(0);
		manager.appendMessage(user("during the batch"));
		const wait = manager.pendingSaves()!;
		storage.release(0);
		storage.release(1);
		await wait;
		expect(reported).toHaveLength(1);
		expect(await outcome).toBe("failed");
	});

	it("waits for a title change", async () => {
		const { storage, manager, sessionFile } = createHeldTitle();
		manager.appendMessage(assistant("seed"));
		await manager.flush();
		const rename = manager.setSessionName("A new title", "user");
		const wait = manager.pendingSaves();
		expect(wait).toBeDefined();
		await storage.reached.promise;
		expect(await isPending(wait!)).toBe(true);
		storage.released.resolve();
		await wait;
		expect(saved(sessionFile, "title_change")).toBe(true);
		await rename;
		await Bun.sleep(0);
		expect(manager.pendingSaves()).toBeUndefined();
	});

	class HeldTitle extends FileSessionStorage {
		readonly reached = Promise.withResolvers<void>();
		readonly released = Promise.withResolvers<void>();
		override async updateSessionTitle(filePath: string, update: SessionTitleUpdate): Promise<void> {
			this.reached.resolve();
			await this.released.promise;
			return super.updateSessionTitle(filePath, update);
		}
	}
	function createHeldTitle() {
		const storage = new HeldTitle();
		return { storage, ...createFileSession(storage) };
	}

	// The batch closes a few microtasks after its last rewrite was published: no entry may slip in between.
	it.each([
		{ after: "its rewrite", failing: [] as number[], last: 0 },
		{ after: "its repair", failing: [0] as number[], last: 1 },
	])("saves a message recorded just as a batch closes after $after", async ({ failing, last }) => {
		const unsaved: number[] = [];
		for (let ticks = 0; ticks < 40; ticks++) {
			const { storage, manager, sessionFile } = await heldSession(failing);
			const recorded = Promise.withResolvers<void>();
			storage.afterPublish = async index => {
				if (index !== last) return;
				for (let tick = 0; tick < ticks; tick++) await Promise.resolve();
				manager.appendMessage(user("just in time"));
				recorded.resolve(manager.pendingSaves());
			};
			for (let index = 0; index < 5; index++) storage.release(index);
			const batch = manager.appendEntriesAtomically(() => manager.appendCustomEntry("staged"));
			const settled = batch.catch(() => {});
			await recorded.promise;
			if (!saved(sessionFile, "just in time")) unsaved.push(ticks);
			await settled;
		}
		expect(unsaved).toEqual([]);
	});
});
