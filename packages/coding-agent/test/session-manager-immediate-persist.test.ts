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
import { getSessionsDir, parseJsonlLenient, TempDir } from "@oh-my-pi/pi-utils";
import { SESSION_LEASES_KIND } from "../src/session/move-control";
import { IsolatedDaemon } from "./fixtures/daemon-harness";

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

	it.each(["flushSync", "flush", "switch", "close", "switch with an open journal"] as const)(
		"rejects %s after a cold write lost its directory",
		async operation => {
			const { manager, sessionDir, sessionFile } = createFileSession();
			manager.appendMessage(user("unpublished turn"));
			if (operation === "switch with an open journal") await manager.ensureOnDisk();
			fs.rmSync(sessionDir, { recursive: true, force: true });
			manager.appendMessage(assistant("unpublished response"));
			try {
				if (operation === "flushSync") expect(() => manager.flushSync()).toThrow();
				else if (operation === "close") await expect(manager.close()).rejects.toThrow();
				else if (operation === "flush") await expect(manager.flush()).rejects.toThrow();
				else await expect(manager.newSession()).rejects.toThrow();
				expect(manager.getSessionFile()).toBe(sessionFile);
				expect(fs.existsSync(sessionDir)).toBe(false);
				expect(manager.getEntries()).toContainEqual(
					expect.objectContaining({ message: expect.objectContaining({ content: "unpublished turn" }) }),
				);
			} finally {
				await manager.close().catch(() => undefined);
			}
		},
	);

	it("cannot resurrect an explicitly dropped assistant transcript during the successor switch", async () => {
		const { manager, sessionFile } = createFileSession();
		manager.appendMessage(assistant("old reply"));
		await manager.flush();
		expect(fs.existsSync(sessionFile)).toBe(true);
		await manager.dropSession(sessionFile);
		const switching = manager.newSession({ drop: true });
		manager.appendCustomEntry("session_exit", { pendingToolCalls: [] });
		manager.flushSync();
		const next = await switching;
		if (!next) throw new Error("Missing allocated successor");
		expect(fs.existsSync(sessionFile)).toBe(false);
		manager.appendMessage(assistant("new reply"));
		await manager.close();
		expect(fs.readFileSync(next, "utf8")).toContain("new reply");
		expect(fs.readFileSync(next, "utf8")).not.toContain("old reply");
	});

	it.each(["before unlink", "after unlink"])(
		"retires a failed drop only when the journal is gone: %s",
		async where => {
			const storage = new FileSessionStorage();
			const { manager, sessionFile } = createFileSession(storage);
			manager.appendMessage(assistant("saved"));
			await manager.flush();
			const failed = new Error("delete interrupted");
			storage.deleteSessionWithArtifacts = async file => {
				if (where === "after unlink") await storage.unlink(file);
				throw failed;
			};
			try {
				await expect(manager.dropSession(sessionFile)).rejects.toBe(failed);
				manager.appendCustomEntry("session_exit", { pendingToolCalls: [] });
				await manager.flush();
				if (where === "after unlink") expect(fs.existsSync(sessionFile)).toBe(false);
				else {
					expect(manager.getSessionFile()).toBe(sessionFile);
					expect(fs.readFileSync(sessionFile, "utf8")).toContain("session_exit");
				}
			} finally {
				await manager.close();
			}
		},
	);

	it("clears a failed journal only after an explicit drop", async () => {
		const { manager, cwd, sessionDir, sessionFile } = createFileSession();
		fs.rmSync(sessionDir, { recursive: true });
		manager.appendMessage(assistant("not saved"));
		await expect(manager.flush()).rejects.toThrow();
		await expect(manager.newSession()).rejects.toThrow();
		await manager.dropSession(sessionFile);
		const successor = await manager.newSession({ sessionDir: cwd });
		if (!successor) throw new Error("Missing new journal");
		manager.appendMessage(user("fresh turn"));
		await manager.close();
		expect(fs.readFileSync(successor, "utf8")).toContain("fresh turn");
		expect(fs.existsSync(sessionDir)).toBe(false);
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

	it("continues exactly once in order when ENOSPC follows a lost session claim", async () => {
		await using daemon = await IsolatedDaemon.running();
		const { manager, sessionDir, sessionFile } = createFileSession(new FileSessionStorage());
		try {
			manager.appendMessage(assistant("seed"));
			manager.appendMessage(user("before"));
			manager.flushSync();
			const original = fs.readFileSync(sessionFile);
			const id = manager.getSessionId();
			const peer = await daemon.restart();
			const claim = { profile: getSessionsDir(), key: `session:${id}` };
			expect(await peer.call(SESSION_LEASES_KIND, "claim", claim)).toBe(true);

			const failures: Error[] = [];
			manager.onPersistenceError(error => failures.push(error));
			let continuation: string;
			const failWrite = () => {
				throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
			};
			const writeSpy = spyOn(fs, "writeSync").mockImplementation(failWrite);
			const writeFileSpy = spyOn(fs, "writeFileSync").mockImplementation(failWrite);
			try {
				manager.appendMessage(user("during-enospc"));
				const target = manager.getSessionFile();
				if (!target) throw new Error("Missing continuation journal");
				continuation = target;
				expect(continuation).not.toBe(sessionFile);
				expect(() => manager.flushSync()).toThrow("ENOSPC");
				expect(fs.readFileSync(sessionFile)).toEqual(original);

				manager.appendMessage(user("still-enospc"));
				expect(manager.getSessionFile()).toBe(continuation);
				expect(() => manager.flushSync()).toThrow("ENOSPC");
				expect(fs.readFileSync(sessionFile)).toEqual(original);
			} finally {
				writeFileSpy.mockRestore();
				writeSpy.mockRestore();
				await peer.call(SESSION_LEASES_KIND, "release", claim);
			}

			manager.appendMessage(user("after-enospc"));
			manager.flushSync();
			expect(manager.getSessionFile()).toBe(continuation);
			const siblings = fs
				.readdirSync(sessionDir)
				.filter(name => name.endsWith(".jsonl"))
				.map(name => path.join(sessionDir, name))
				.filter(file => file !== sessionFile);
			expect(siblings).toEqual([continuation]);
			expect(fs.readFileSync(sessionFile)).toEqual(original);
			const entries = readEntries(continuation);
			expect(entries[0]).toMatchObject({ type: "session", continuationOf: id });
			const users = entries.filter(entry => entry.message?.role === "user").map(entry => entry.message?.content);
			expect(users).toEqual(["before", "during-enospc", "still-enospc", "after-enospc"]);
			expect(failures.length).toBeGreaterThan(0);
		} finally {
			await manager.close();
		}
	}, 30_000);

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
