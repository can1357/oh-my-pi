import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageIndexEntry,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SESSION_TITLE_SLOT_BYTES } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	FileSessionStorage,
	SessionLockError,
	SessionWriteConflictError,
	type WriteTextAtomicOptions,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { enoent } from "@oh-my-pi/pi-coding-agent/session/session-storage-errors";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";

/** A backend whose every operation is a no-op unless overridden. */
function stubBackend(overrides: Partial<SessionStorageBackend> = {}): SessionStorageBackend {
	const done = async () => {};
	return {
		init: done,
		loadIndex: async () => [],
		readFull: async () => null,
		readSlices: async () => ["", ""],
		writeFull: done,
		append: done,
		updateSessionTitle: done,
		truncate: done,
		remove: done,
		move: done,
		...overrides,
	};
}

/** A backend indexing one session whose content `read` returns. */
function singleSessionBackend(
	entry: SessionStorageIndexEntry,
	read: () => string | null,
	overrides: Partial<SessionStorageBackend> = {},
): SessionStorageBackend {
	return stubBackend({
		loadIndex: async () => [entry],
		readFull: async file => (file === entry.path ? read() : null),
		readSlices: async (file, prefixBytes, suffixBytes) => {
			const content = file === entry.path ? (read() ?? "") : "";
			return [content.slice(0, prefixBytes), suffixBytes > 0 ? content.slice(-suffixBytes) : ""];
		},
		...overrides,
	});
}

const lockedError = (code: string, message: string) => Object.assign(new Error(message), { code });
const header = (id: string, cwd: string, indent?: number) =>
	`${JSON.stringify({ type: "session", id, timestamp: "2025-01-01T00:00:00Z", cwd }, null, indent)}\n`;

let tempDir: string;
let storage: FileSessionStorage;
let sessionPath: string;

beforeEach(async () => {
	tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-session-storage-"));
	storage = new FileSessionStorage();
	sessionPath = path.join(tempDir, "session.jsonl");
});

afterEach(async () => {
	vi.restoreAllMocks();
	await fsp.rm(tempDir, { recursive: true, force: true });
});

const read = (file = sessionPath) => fs.readFileSync(file, "utf8");
const lockPath = () => path.join(tempDir, ".session.jsonl.lock");

/**
 * Every chunk of `chunks`, concatenated once the last has arrived. The chunks are kept as yielded, never copied on
 * receipt, so a reader that reuses a chunk's bytes for a later read changes the result.
 */
async function readAll(chunks: AsyncIterable<Uint8Array>): Promise<Buffer> {
	const parts: Uint8Array[] = [];
	for await (const chunk of chunks) parts.push(chunk);
	return Buffer.concat(parts);
}

/** Opens a writer on the session and returns its synchronous append. */
function openSync(initial?: string) {
	if (initial !== undefined) fs.writeFileSync(sessionPath, initial);
	const writer = storage.openWriter(sessionPath, initial === undefined ? { flags: "w" } : undefined);
	const appendSync = writer.appendSync?.bind(writer);
	if (!appendSync) throw new Error("File writer must expose appendSync");
	return { writer, appendSync };
}

/** Partial write of "par" followed by ENOSPC. */
function failWritesAfterPartial() {
	vi.spyOn(fs, "writeSync")
		.mockImplementationOnce(() => {
			fs.appendFileSync(sessionPath, "par");
			return 3;
		})
		.mockImplementation(() => {
			throw lockedError("ENOSPC", "ENOSPC: no space left on device");
		});
}

describe("FileSessionStorage writer", () => {
	it("makes each append visible on disk without awaiting a microtask", () => {
		const { writer, appendSync } = openSync();
		// Visibility must not depend on awaiting the returned Promise (or a microtask drain).
		appendSync("one\n");
		expect(read()).toBe("one\n");
		appendSync("two\n");
		expect(read()).toBe("one\ntwo\n");
		void writer.close();
	});

	it("lands a fire-and-forget append before a size-checked rewrite in the same turn", () => {
		fs.writeFileSync(sessionPath, "header\n");
		const writer = storage.openWriter(sessionPath);
		// The session manager counts a line durable once append returns and hands that size to its
		// next synchronous rewrite as the conflict check.
		void writer.append("prompt\n");
		storage.writeTextSync(sessionPath, "header\nprompt\nreply\n", {
			expectedSize: Buffer.byteLength("header\nprompt\n"),
		});
		expect(read()).toBe("header\nprompt\nreply\n");
		void writer.close();
	});

	it("appends without creating or removing a lockfile beside the session", () => {
		const { writer, appendSync } = openSync();
		// The OS gate alone serializes current writers, so appends must not touch `.<session>.lock`.
		const openSpy = vi.spyOn(fs, "openSync");
		const unlinkSpy = vi.spyOn(fs, "unlinkSync");
		for (const line of ["one\n", "two\n", "three\n"]) appendSync(line);
		const touched = [...openSpy.mock.calls, ...unlinkSpy.mock.calls].map(call => String(call[0]));
		vi.restoreAllMocks();
		expect(read()).toBe("one\ntwo\nthree\n");
		expect(touched.filter(file => file.endsWith(".lock"))).toEqual([]);
		void writer.close();
	});

	it("fails an append closed while a previous-binary publisher holds the lockfile", async () => {
		const { writer, appendSync } = openSync("old\n");
		// A binary predating the OS gate publishes under the lockfile alone; its rename would erase the line.
		fs.writeFileSync(lockPath(), `${process.pid}:${Date.now()}\n`);
		expect(() => appendSync("new-entry\n")).toThrow(SessionLockError);
		expect(read()).toBe("old\n");
		await expect(writer.close()).rejects.toBeInstanceOf(SessionLockError);
	});

	it("re-appends a line a previous-binary publisher renamed away mid-append", () => {
		const stagedPath = path.join(tempDir, ".session.jsonl.staged.tmp");
		fs.writeFileSync(stagedPath, "old\nrewrite\n");
		const { writer, appendSync } = openSync("old\n");
		// The previous binary claims the lockfile after our check, sizes the session before our line
		// lands, then publishes its rewrite (moving the old file aside first, as Windows publishers do).
		const existsSync = fs.existsSync;
		let published = false;
		vi.spyOn(fs, "existsSync").mockImplementation((file: fs.PathLike) => {
			if (!published && String(file) === lockPath() && read() === "old\nnew-entry\n") {
				published = true;
				fs.renameSync(sessionPath, path.join(tempDir, "session.jsonl.bak"));
				fs.renameSync(stagedPath, sessionPath);
			}
			return existsSync(file);
		});
		appendSync("new-entry\n");
		vi.restoreAllMocks();
		expect(published).toBe(true);
		expect(read()).toBe("old\nrewrite\nnew-entry\n");
		expect(fs.existsSync(lockPath())).toBe(false);
		void writer.close();
	});

	it("preserves append order through flush and flushes queued appends on close", async () => {
		const writer = storage.openWriter(sessionPath, { flags: "w" });
		await writer.append("one\n");
		await writer.append("two\n");
		await writer.flush();
		expect(read()).toBe("one\ntwo\n");
		await writer.append("three\n");
		await writer.close();
		expect(read()).toBe("one\ntwo\nthree\n");
	});

	it("rejects appendSync and append when the underlying write fails", async () => {
		const { writer, appendSync } = openSync();
		vi.spyOn(fs, "writeSync").mockImplementation(() => {
			throw new Error("disk full");
		});
		expect(() => appendSync("one\n")).toThrow("disk full");
		await expect(writer.append("two\n")).rejects.toThrow("disk full");
		await expect(writer.close()).rejects.toThrow("disk full");
	});

	it.each([false, true])(
		"rolls back bytes from a partial append before surfacing the error (append handle refuses truncation: %p)",
		refuseTruncate => {
			const { appendSync } = openSync("complete\n");
			if (refuseTruncate) {
				// Windows refuses ftruncate on an O_APPEND handle; the reopened handle must succeed.
				const ftruncateSync = fs.ftruncateSync;
				vi.spyOn(fs, "ftruncateSync")
					.mockImplementationOnce(() => {
						throw lockedError("EPERM", "EPERM: operation not permitted, ftruncate");
					})
					.mockImplementation((fd, len) => ftruncateSync(fd, len));
			}
			failWritesAfterPartial();
			expect(() => appendSync("partial entry\n")).toThrow("ENOSPC");
			expect(read()).toBe("complete\n");
		},
	);

	it("does not truncate a replacement session when append rollback reopens the path", async () => {
		const replacementPath = path.join(tempDir, "replacement.jsonl");
		fs.writeFileSync(replacementPath, "replacement session\n");
		const { writer, appendSync } = openSync("old\n");
		const openSyncFs = fs.openSync;
		vi.spyOn(fs, "writeSync").mockImplementation(() => {
			throw new Error("disk full");
		});
		vi.spyOn(fs, "ftruncateSync").mockImplementationOnce(() => {
			throw new Error("append handle cannot truncate");
		});
		vi.spyOn(fs, "openSync").mockImplementation((file, flags, mode) =>
			openSyncFs(file === sessionPath && flags === "r+" ? replacementPath : file, flags, mode),
		);
		expect(() => appendSync("new\n")).toThrow("partial bytes could not be rolled back");
		expect(read(replacementPath)).toBe("replacement session\n");
		await expect(writer.close()).rejects.toThrow("partial bytes could not be rolled back");
	});
});

describe("deleteSessionWithArtifacts", () => {
	const artifactsDir = () => sessionPath.slice(0, -".jsonl".length);
	const column = (dbPath: string, sql: string, ...params: string[]) => {
		const db = new Database(dbPath);
		const rows = db.query(sql).values(...params) as string[][];
		db.close();
		return rows.map(row => row[0]);
	};

	/** A session in a project dir whose first message carries `marker`, plus a history db with one other row. */
	async function seedPurge(sessionId: string, marker: string, { indent }: { indent?: number } = {}) {
		const projectDir = path.join(tempDir, "project");
		await fsp.mkdir(projectDir, { recursive: true });
		sessionPath = path.join(projectDir, `20260101_${sessionId}.jsonl`);
		const message = JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: marker } });
		await Bun.write(sessionPath, `${header(sessionId, projectDir, indent)}${message}\n`);
		const historyDbPath = path.join(tempDir, "history.db");
		const db = new Database(historyDbPath);
		db.run("CREATE TABLE history (id INTEGER PRIMARY KEY AUTOINCREMENT, prompt TEXT NOT NULL, session_id TEXT)");
		db.run("INSERT INTO history (prompt, session_id) VALUES (?, ?)", [marker, sessionId]);
		db.run("INSERT INTO history (prompt, session_id) VALUES ('other prompt', 'other-session')");
		return { historyDbPath, statsDbPath: path.join(tempDir, "stats.db"), db };
	}

	function seedStats(statsDbPath: string, tables: string[], files: string[]) {
		const db = new Database(statsDbPath);
		for (const table of tables) {
			db.run(`CREATE TABLE ${table} (session_file TEXT NOT NULL)`);
			for (const file of files) db.query(`INSERT INTO ${table} (session_file) VALUES (?)`).run(file);
		}
		db.close();
	}

	it.each([false, true])(
		"removes the transcript and its artifacts dir (artifacts present: %p)",
		async withArtifacts => {
			await Bun.write(sessionPath, header("session-id", tempDir));
			if (withArtifacts) await Bun.write(path.join(artifactsDir(), "subagent.jsonl"), "{}\n");
			await expect(storage.deleteSessionWithArtifacts(sessionPath)).resolves.toBeUndefined();
			expect(fs.existsSync(sessionPath)).toBe(false);
			expect(fs.existsSync(artifactsDir())).toBe(false);
		},
	);

	it("throws when artifact cleanup fails after the session file is deleted", async () => {
		await Bun.write(sessionPath, header("session-id", tempDir));
		await Bun.write(path.join(artifactsDir(), "artifact.txt"), "artifact payload");
		const rmSpy = vi.spyOn(fsp, "rm").mockRejectedValueOnce(new Error("permission denied"));

		await expect(storage.deleteSessionWithArtifacts(sessionPath)).rejects.toThrow(
			`Session file deleted but failed to remove artifacts directory ${artifactsDir()}: permission denied`,
		);
		expect(rmSpy).toHaveBeenCalledWith(artifactsDir(), { recursive: true, force: true });
		expect(fs.existsSync(sessionPath)).toBe(false);
		expect(fs.existsSync(artifactsDir())).toBe(true);
	});

	it("purges history and stats rows for the deleted session (#18674)", async () => {
		const marker = "delete-me-marker-purge-regression";
		const sessionId = "purge-regression-session";
		const { historyDbPath, statsDbPath, db } = await seedPurge(sessionId, marker);
		db.run("CREATE VIRTUAL TABLE history_fts USING fts5(prompt, content='history', content_rowid='id')");
		db.run("INSERT INTO history_fts(history_fts) VALUES('rebuild')");
		for (const [table, value] of [
			["session_titles (session_id TEXT PRIMARY KEY, title TEXT NOT NULL)", "title"],
			["session_recaps (id INTEGER PRIMARY KEY, session_id TEXT, recap TEXT)", "recap"],
		]) {
			db.run(`CREATE TABLE ${table}`);
			const name = table.split(" ")[0];
			db.run(`INSERT INTO ${name} (session_id, ${value}) VALUES (?, 'old'), ('other-session', 'live')`, [sessionId]);
		}
		db.run(`
CREATE TABLE composer_prediction_offers (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL);
CREATE TABLE composer_prediction_accepts (
	offer_id INTEGER PRIMARY KEY REFERENCES composer_prediction_offers(id) ON DELETE CASCADE
);
		`);
		db.run("INSERT INTO composer_prediction_offers VALUES (1, ?), (2, 'other-session')", [sessionId]);
		db.run("INSERT INTO composer_prediction_accepts VALUES (1), (2)");
		db.close();
		// Nested subagent transcript under the artifacts dir, like a real run leaves.
		const nestedPath = path.join(artifactsDir(), "subagent.jsonl");
		await Bun.write(nestedPath, "{}\n");
		const keep = path.join(tempDir, "keep.jsonl");
		const statsTables = [
			"messages",
			"user_messages",
			"tool_calls",
			"file_offsets",
			"session_rollup",
			"session_dirty",
		];
		seedStats(statsDbPath, statsTables, [sessionPath, nestedPath, keep]);

		await storage.deleteSessionWithArtifacts(sessionPath, { historyDbPath, statsDbPath });

		expect(column(historyDbPath, "SELECT prompt FROM history")).toEqual(["other prompt"]);
		expect(column(historyDbPath, "SELECT session_id FROM session_titles")).toEqual(["other-session"]);
		expect(column(historyDbPath, "SELECT session_id FROM session_recaps")).toEqual(["other-session"]);
		expect(column(historyDbPath, "SELECT session_id FROM composer_prediction_offers")).toEqual(["other-session"]);
		expect(column(historyDbPath, "SELECT CAST(offer_id AS TEXT) FROM composer_prediction_accepts")).toEqual(["2"]);
		const ftsSql = "SELECT h.prompt FROM history_fts f JOIN history h ON h.id = f.rowid WHERE history_fts MATCH ?";
		expect(column(historyDbPath, ftsSql, `"${marker}"`)).toEqual([]);
		for (const table of statsTables) expect(column(statsDbPath, `SELECT session_file FROM ${table}`)).toEqual([keep]);
		expect(fs.existsSync(sessionPath)).toBe(false);
	});

	it("purges history rows for a pretty-printed header (#18674)", async () => {
		const { historyDbPath, statsDbPath, db } = await seedPurge("purge-pretty-only-session", "pretty-marker", {
			indent: 2,
		});
		db.close();
		await storage.deleteSessionWithArtifacts(sessionPath, { historyDbPath, statsDbPath });
		expect(column(historyDbPath, "SELECT prompt FROM history")).toEqual(["other prompt"]);
		expect(fs.existsSync(sessionPath)).toBe(false);
	});

	it("IndexedSessionStorage.deleteSessionWithArtifacts purges history and stats rows (#18674)", async () => {
		const { historyDbPath, statsDbPath, db } = await seedPurge("purge-indexed-session", "indexed-marker");
		db.close();
		const keep = path.join(tempDir, "keep.jsonl");
		seedStats(statsDbPath, ["messages", "session_rollup"], [sessionPath, keep]);
		const backend = singleSessionBackend(
			{ path: sessionPath, size: 1, mtimeMs: 1 },
			() => (fs.existsSync(sessionPath) ? read() : null),
			{
				remove: async paths => {
					for (const target of paths) fs.rmSync(target, { recursive: true, force: true });
				},
			},
		);
		const indexed = new IndexedSessionStorage(backend);
		await indexed.initialize();
		await indexed.deleteSessionWithArtifacts(sessionPath, { historyDbPath, statsDbPath });

		expect(column(historyDbPath, "SELECT prompt FROM history")).toEqual(["other prompt"]);
		for (const table of ["messages", "session_rollup"]) {
			expect(column(statsDbPath, `SELECT session_file FROM ${table}`)).toEqual([keep]);
		}
	});

	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"deletes an unreadable transcript even though its rows cannot be resolved",
		async () => {
			await Bun.write(sessionPath, header("session-id", tempDir));
			const historyDbPath = path.join(tempDir, "history.db");
			new Database(historyDbPath).close();
			await fsp.chmod(sessionPath, 0o000);
			await storage.deleteSessionWithArtifacts(sessionPath, {
				historyDbPath,
				statsDbPath: path.join(tempDir, "stats.db"),
			});
			expect(fs.existsSync(sessionPath)).toBe(false);
		},
	);
});

describe("FileSessionStorage.writeTextSync", () => {
	const expectOnlySession = async () =>
		expect((await fsp.readdir(tempDir)).filter(file => file !== ".session.jsonl.lock.os")).toEqual(["session.jsonl"]);

	it("replaces the file identity so transcript tailers detect rewrites", () => {
		storage.writeTextSync(sessionPath, "first\n");
		const first = fs.statSync(sessionPath);
		storage.writeTextSync(sessionPath, "second\n");
		expect(fs.statSync(sessionPath).ino).not.toBe(first.ino);
		expect(read()).toBe("second\n");
	});

	it("keeps open readers on the old file when replacement initially fails with EPERM", async () => {
		storage.writeTextSync(sessionPath, "original snapshot\n");
		const reader = fs.openSync(sessionPath, "r");
		const original = fs.fstatSync(reader);
		const rename = fs.renameSync;
		let failed = false;
		vi.spyOn(fs, "renameSync").mockImplementation((source, target) => {
			if (!failed && target === sessionPath) {
				failed = true;
				throw lockedError("EPERM", "replace blocked");
			}
			rename(source, target);
		});
		try {
			storage.writeTextSync(sessionPath, "replacement snapshot\n");
			expect(fs.readFileSync(reader, "utf8")).toBe("original snapshot\n");
			expect(fs.statSync(sessionPath).ino).not.toBe(original.ino);
			expect(read()).toBe("replacement snapshot\n");
			await expectOnlySession();
		} finally {
			fs.closeSync(reader);
		}
	});

	it.each([
		[
			"the EPERM replacement retry fails",
			"retry failed",
			() => {
				const rename = fs.renameSync;
				let attempts = 0;
				vi.spyOn(fs, "renameSync").mockImplementation((source, target) => {
					if (typeof source === "string" && source.endsWith(".tmp") && target === sessionPath) {
						attempts++;
						throw attempts === 1 ? lockedError("EPERM", "replace blocked") : lockedError("EIO", "retry failed");
					}
					rename(source, target);
				});
			},
		],
		[
			"staging the replacement fails with EPERM",
			"staging denied",
			() => {
				const write = fs.writeFileSync;
				vi.spyOn(fs, "writeFileSync").mockImplementation((file, content, options) => {
					if (typeof file === "string" && path.dirname(file) === tempDir && file.endsWith(".tmp")) {
						throw lockedError("EPERM", "staging denied");
					}
					write(file, content, options);
				});
			},
		],
	])("preserves the original identity and content when %s", async (_label, message, sabotage) => {
		storage.writeTextSync(sessionPath, "original\n");
		const original = fs.statSync(sessionPath);
		sabotage();
		expect(() => storage.writeTextSync(sessionPath, "replacement\n")).toThrow(message);
		vi.restoreAllMocks();
		expect(fs.statSync(sessionPath).ino).toBe(original.ino);
		expect(read()).toBe("original\n");
		await expectOnlySession();
	});

	it("rejects a stale expectedSize before staging the replacement", async () => {
		storage.writeTextSync(sessionPath, "original\n");
		// A publish whose freshness token is already wrong can only fail the
		// locked re-check, so it must not stage the full body first: on a
		// multi-hundred-MB transcript every contested attempt would otherwise
		// pay a whole-file temp write.
		const write = fs.writeFileSync;
		let staged = 0;
		vi.spyOn(fs, "writeFileSync").mockImplementation((file, content, options) => {
			if (typeof file === "string" && path.dirname(file) === tempDir && file.endsWith(".tmp")) staged++;
			write(file, content, options);
		});
		expect(() => storage.writeTextSync(sessionPath, "replacement\n", { expectedSize: 1 })).toThrow(
			SessionWriteConflictError,
		);
		vi.restoreAllMocks();
		expect(staged).toBe(0);
		expect(read()).toBe("original\n");
		await expectOnlySession();
	});

	it("rejects a stale expectedSize before staging on the atomic path", async () => {
		storage.writeTextSync(sessionPath, "original\n");
		const write = fs.promises.writeFile;
		let staged = 0;
		vi.spyOn(fs.promises, "writeFile").mockImplementation((file, content, options) => {
			if (typeof file === "string" && path.dirname(file) === tempDir && file.endsWith(".tmp")) staged++;
			return write.call(fs.promises, file, content, options);
		});
		await expect(storage.writeTextAtomic(sessionPath, "replacement\n", { expectedSize: 1 })).rejects.toBeInstanceOf(
			SessionWriteConflictError,
		);
		vi.restoreAllMocks();
		expect(staged).toBe(0);
		expect(read()).toBe("original\n");
		await expectOnlySession();
	});

	it("skips staging when the commit guard is already superseded", async () => {
		storage.writeTextSync(sessionPath, "original\n");
		const write = fs.promises.writeFile;
		let staged = 0;
		vi.spyOn(fs.promises, "writeFile").mockImplementation((file, content, options) => {
			if (typeof file === "string" && path.dirname(file) === tempDir && file.endsWith(".tmp")) staged++;
			return write.call(fs.promises, file, content, options);
		});
		await storage.writeTextAtomic(sessionPath, "replacement\n", { commitGuard: () => false });
		vi.restoreAllMocks();
		expect(staged).toBe(0);
		expect(read()).toBe("original\n");
		await expectOnlySession();
	});

	it("keeps an open writer appending to the replaced file after a rewrite", async () => {
		storage.writeTextSync(sessionPath, "header\n");
		const writer = storage.openWriter(sessionPath);
		try {
			// A rewrite renames a fresh inode over the path; re-opening the live path under the publish
			// lock must place the line in the replaced file, also after an earlier append recorded its identity.
			writer.appendSync!("before\n");
			storage.writeTextSync(sessionPath, "rewritten\n");
			writer.appendSync!("appended\n");
			expect(read()).toBe("rewritten\nappended\n");
			const files = await fsp.readdir(tempDir);
			expect(files).not.toContain(".session.jsonl.lock");
			expect(files.some(file => file.endsWith(".tmp"))).toBe(false);
		} finally {
			await writer.close();
		}
	});

	it("fails closed for a held publish lock instead of writing outside it", async () => {
		storage.writeTextSync(sessionPath, "original\n");
		// A live holder (this process) is never stolen: both paths wait out the retry window, then reject.
		fs.writeFileSync(lockPath(), `${process.pid}:${Date.now()}\n`);
		await expect(storage.writeTextAtomic(sessionPath, "replacement\n")).rejects.toBeInstanceOf(SessionLockError);
		expect(() => storage.writeTextSync(sessionPath, "replacement\n")).toThrow(SessionLockError);
		expect(read()).toBe("original\n");
	});

	it.each([
		// A kill between lock create and holder record leaves a contentless file no live process owns (hV-oE).
		["a contentless lock orphaned by a crash", "", 60_000, 0],
		// A live acquirer may still be between create and record: a contentless lock younger than the
		// 500ms budget is waited out instead of stolen on sight (hV-oE).
		["a sub-budget contentless lock after waiting out the budget", "", 400, 50],
		// 2^30 is above any real PID maximum.
		["a dead holder lock", `${2 ** 30}:${Date.now()}\n`, 0, 0],
	])("steals %s", (_label, content, ageMs, minWaitMs) => {
		storage.writeTextSync(sessionPath, "original\n");
		fs.writeFileSync(lockPath(), content);
		if (ageMs) {
			const aged = new Date(Date.now() - ageMs);
			fs.utimesSync(lockPath(), aged, aged);
		}
		const start = Date.now();
		storage.writeTextSync(sessionPath, "replacement\n");
		expect(Date.now() - start).toBeGreaterThanOrEqual(minWaitMs);
		expect(read()).toBe("replacement\n");
	});

	it("publishes and appends once when by-name stat reports a different identity than the handle", async () => {
		// Windows FSLogix profile disks report a different dev/ino from a path stat than from an fstat.
		const realStat = fs.statSync;
		vi.spyOn(fs, "statSync").mockImplementation(((p: fs.PathLike, opts?: fs.StatSyncOptions) => {
			if (!opts?.bigint) return realStat(p, { ...opts, bigint: false });
			const s = realStat(p, { bigint: true });
			s.dev += 1n;
			return s;
		}) as typeof fs.statSync);
		storage.writeTextSync(sessionPath, "original\n");
		expect(read()).toBe("original\n");
		expect(fs.existsSync(lockPath())).toBe(false);

		const writer = storage.openWriter(sessionPath);
		writer.appendSync!("a\n");
		writer.appendSync!("b\n");
		expect(read()).toBe("original\na\nb\n");
		expect(fs.existsSync(lockPath())).toBe(false);
		await writer.close();
	});
});

describe("FileSessionStorage line streaming", () => {
	// Multi-byte text and a line past the 1 MiB chunk size cross every chunk boundary.
	const lines = ['{"title":"é 😀"}\n', `${"x".repeat((1 << 20) + 7)}\n`, '{"tail":"ü"}\n'];
	const body = lines.join("");

	it("publishes the joined lines under the same size check as text", async () => {
		storage.writeLinesSync(sessionPath, lines, { expectedSize: null });
		expect(read()).toBe(body);
		await storage.writeLinesAtomic(sessionPath, [...lines].reverse(), { expectedSize: Buffer.byteLength(body) });
		expect(read()).toBe([...lines].reverse().join(""));
		expect(() => storage.writeLinesSync(sessionPath, ["stale\n"], { expectedSize: 1 })).toThrow(
			SessionWriteConflictError,
		);
		expect(fs.readdirSync(tempDir).filter(name => name.endsWith(".tmp"))).toEqual([]);
	});

	it("routes streamed rewrites through overridden text writers", async () => {
		const seen: string[] = [];
		class InterceptingStorage extends FileSessionStorage {
			override writeTextSync(fpath: string, content: string): void {
				seen.push(`sync:${content}`);
				super.writeTextSync(fpath, content);
			}
			override async writeTextAtomic(fpath: string, content: string, options?: WriteTextAtomicOptions) {
				seen.push(`atomic:${content}`);
				await super.writeTextAtomic(fpath, content, options);
			}
		}
		const intercepting = new InterceptingStorage();
		intercepting.writeLinesSync(sessionPath, ["a\n", "b\n"]);
		await intercepting.writeLinesAtomic(sessionPath, ["c\n", "d\n"]);
		expect(seen).toEqual(["sync:a\nb\n", "atomic:c\nd\n"]);
		expect(read()).toBe("c\nd\n");
	});
});

describe("FileSessionStorage.readChunks", () => {
	it("keeps retained chunks unchanged after later reads", async () => {
		const original =
			"a".repeat(64 * 1024) +
			"b".repeat(128 * 1024) +
			"c".repeat(256 * 1024) +
			"d".repeat(512 * 1024) +
			"e".repeat(1024 * 1024) +
			"tail";
		await Bun.write(sessionPath, original);

		// readAll keeps the yielded views themselves, as storage consumers may, until the last read is done.
		expect(await readAll(storage.readChunks(sessionPath))).toEqual(Buffer.from(original));
	});

	it("grows reads from 64 KiB to a sustained 1 MiB cap", async () => {
		const expectedSizes = [64, 128, 256, 512, 1024, 1024].map(kib => kib * 1024);
		expectedSizes.push(17);
		const size = expectedSizes.reduce((total, bytes) => total + bytes, 0);
		await Bun.write(sessionPath, "x".repeat(size));
		const sizes: number[] = [];
		for await (const chunk of storage.readChunks(sessionPath)) sizes.push(chunk.byteLength);

		expect(sizes).toEqual(expectedSizes);
		expect(sizes.reduce((total, bytes) => total + bytes, 0)).toBe(size);
	});

	it("excludes records appended after the first chunk of a multi-chunk read", async () => {
		const original = `${header("opened", "/cwd")}${" ".repeat(2 * 1024 * 1024)}\n`;
		const appended = header("appended", "/cwd");
		await Bun.write(sessionPath, original);
		const expected = Buffer.from(original);
		let bytes = 0;
		let chunks = 0;
		for await (const chunk of storage.readChunks(sessionPath)) {
			expect(chunk).toEqual(expected.subarray(bytes, bytes + chunk.byteLength));
			bytes += chunk.byteLength;
			if (++chunks === 1) fs.appendFileSync(sessionPath, appended);
		}

		expect(chunks).toBeGreaterThan(1);
		expect(bytes).toBe(expected.byteLength);
		expect(await storage.readText(sessionPath)).toBe(original + appended);
	});

	it("streams the body it opened when another storage's atomic rewrite lands after the first chunk", async () => {
		// If this regresses, a long file-backed session that another process compacts while it is loaded,
		// copied or exported reads as the old transcript's first chunk followed by the new one's rest.
		const original = `${"a".repeat((1 << 20) - 1)}\n`.repeat(4);
		const replacement = `${"b".repeat((1 << 20) - 1)}\n`.repeat(4) + "appended\n";
		const expected = Buffer.from(original);
		const reader = new FileSessionStorage();
		const writer = new FileSessionStorage();
		await writer.writeTextAtomic(sessionPath, original);

		let offset = 0;
		let chunks = 0;
		for await (const chunk of reader.readChunks(sessionPath)) {
			const end = offset + chunk.byteLength;
			expect(expected.subarray(offset, end).equals(chunk)).toBe(true);
			offset = end;
			if (++chunks === 1) await writer.writeTextAtomic(sessionPath, replacement);
		}

		expect(chunks).toBeGreaterThan(1);
		expect(offset).toBe(expected.byteLength);
		expect((await Bun.file(sessionPath).text()) === replacement).toBe(true);
	});

	it("reads an exact byte suffix starting inside multibyte UTF-8 beyond the first read window", async () => {
		const prefix = "p".repeat(64 * 1024 + 1);
		const original = Buffer.from(`${prefix}🚀${"café ".repeat(32 * 1024)}`);
		await Bun.write(sessionPath, original);
		const fromByte = Buffer.byteLength(prefix) + 1;

		expect(await readAll(storage.readChunks(sessionPath, fromByte))).toEqual(original.subarray(fromByte));
		const atEnd = storage.readChunks(sessionPath, original.byteLength);
		expect((await atEnd.next()).done).toBe(true);
	});

	it.each(["EOF", "iterator return", "read error"] as const)(
		"releases its opened descriptor after %s",
		async ending => {
			await Bun.write(sessionPath, "x".repeat(128 * 1024));
			const handle = await fsp.open(sessionPath, "r");
			vi.spyOn(fsp, "open").mockResolvedValueOnce(handle);
			try {
				const chunks = storage.readChunks(sessionPath);
				expect((await chunks.next()).value).toEqual(Buffer.alloc(64 * 1024, "x"));
				if (ending === "read error") {
					const failure = lockedError("EIO", "read failed");
					vi.spyOn(handle, "read").mockRejectedValueOnce(failure);
					await expect(chunks.next()).rejects.toBe(failure);
				} else if (ending === "iterator return") {
					await chunks.return(undefined);
				} else {
					for await (const _chunk of chunks) {
						// Drain to EOF without retaining the remainder.
					}
				}

				await expect(handle.stat()).rejects.toMatchObject({ code: "EBADF" });
			} finally {
				await handle.close();
			}
		},
	);
});

describe("updateSessionTitle", () => {
	const oldSlot = serializeTitleSlot({ title: "Old", source: "auto", updatedAt: "t1" });

	it("updates the fixed title slot without truncating the tail", async () => {
		const tail = header("s", tempDir);
		storage.writeTextSync(sessionPath, `${oldSlot}${tail}`);
		await storage.updateSessionTitle(sessionPath, { title: "New", source: "user", updatedAt: "t2" });

		const [slotLine, ...rest] = read().split("\n");
		expect(JSON.parse(slotLine)).toMatchObject({ type: "title", title: "New", source: "user", updatedAt: "t2" });
		expect(rest.join("\n")).toBe(tail);
		expect(fs.statSync(sessionPath).size).toBe(Buffer.byteLength(`${oldSlot}${tail}`, "utf-8"));
	});

	it("uses the existing file-open error for missing paths", async () => {
		await expect(
			storage.updateSessionTitle(path.join(tempDir, "missing.jsonl"), {
				title: "New",
				source: "user",
				updatedAt: "t2",
			}),
		).rejects.toThrow(/ENOENT|no such file/i);
	});

	it("IndexedSessionStorage does not roll a newer optimistic title back when an older backend write fails", async () => {
		const file = "/sessions/session.jsonl";
		let content = `${oldSlot}${header("session-id", "/cwd")}`;
		const firstUpdate = Promise.withResolvers<void>();
		let updates = 0;
		const backend = singleSessionBackend(
			{ path: file, size: content.length, mtimeMs: 1, title: "Old", titleSource: "auto", titleUpdatedAt: "t0" },
			() => content,
			{
				writeFull: async (_path, next) => {
					content = next;
				},
				updateSessionTitle: () => (++updates === 1 ? firstUpdate.promise : Promise.resolve()),
			},
		);
		const indexed = new IndexedSessionStorage(backend);
		await indexed.initialize();

		const first = indexed.updateSessionTitle(file, { title: "First", source: "auto", updatedAt: "t1" });
		const second = indexed.updateSessionTitle(file, { title: "Second", source: "user", updatedAt: "t2" });
		for (let i = 0; i < 10; i++) await Promise.resolve();

		firstUpdate.reject(new Error("first title write failed"));
		await expect(first).rejects.toThrow("first title write failed");
		await expect(second).resolves.toBeUndefined();
		const [slotLine] = (await indexed.readText(file)).split("\n");
		expect(JSON.parse(slotLine)).toMatchObject({ type: "title", title: "Second", source: "user", updatedAt: "t2" });
	});
});

describe("IndexedSessionStorage.readChunks", () => {
	const sessionPath = "/sessions/chunked.jsonl";
	// The stored body carries an older title slot; every read lays the index row's newer title over it.
	const indexedSlot = serializeTitleSlot({ title: "Indexed", source: "user", updatedAt: "t1" });
	const stored =
		serializeTitleSlot({ title: "Stored", source: "auto", updatedAt: "t0" }) +
		`${JSON.stringify({ type: "session", id: "session-id", timestamp: "t0", cwd: "/cwd" })}\n` +
		`${JSON.stringify({ type: "custom", id: "c1", data: "café ".repeat(60) })}\n`;
	const row: SessionStorageIndexEntry = {
		path: sessionPath,
		size: Buffer.byteLength(stored, "utf-8"),
		mtimeMs: 1,
		title: "Indexed",
		titleSource: "user",
		titleUpdatedAt: "t1",
	};

	/**
	 * A backend indexing {@link row} that reads `body`, the stored bytes, in 100-byte chunks, each a view of it.
	 * Without a body nothing is stored at the indexed path: each read fails with ENOENT before its first byte.
	 */
	function chunkedBackend(body?: Buffer): SessionStorageBackend {
		return singleSessionBackend(row, () => (body ? stored : null), {
			async *readChunks(file, fromByte) {
				if (!body) throw enoent(file);
				for (let start = fromByte; start < body.byteLength; start += 100) yield body.subarray(start, start + 100);
			},
		});
	}

	it("reads the bytes readText reads from each offset when 100-byte chunks split the title slot", async () => {
		const bytes = Buffer.from(stored, "utf-8");
		const storage = new IndexedSessionStorage(chunkedBackend(bytes));
		await storage.initialize();
		const readChunks = storage.readChunks;
		if (!readChunks) throw new Error("Expected readChunks on storage whose backend reads in chunks");
		const text = Buffer.from(await storage.readText(sessionPath), "utf-8");
		// From the start, inside the slot, at its end, inside a two-byte character of the body, and at the end.
		const offsets = [0, 150, SESSION_TITLE_SLOT_BYTES, text.indexOf("é") + 1, text.byteLength];

		const read = await Promise.all(offsets.map(offset => readAll(readChunks(sessionPath, offset))));

		expect(text.subarray(0, SESSION_TITLE_SLOT_BYTES).toString("utf-8")).toBe(indexedSlot);
		expect(read).toEqual(offsets.map(offset => text.subarray(offset)));
		// The overlay writes into no chunk the backend handed out: they keep the stored slot.
		expect(bytes.toString("utf-8")).toBe(stored);
	});

	it("rejects its first read with ENOENT, yielding no title slot, when the backend stores nothing at an indexed path", async () => {
		// If this regresses, a long session whose index row outlived its stored body reads as a title line cut short:
		// each load fails as a read conflict after its retries instead of finding the session missing.
		const storage = new IndexedSessionStorage(chunkedBackend());
		await storage.initialize();
		const readChunks = storage.readChunks;
		if (!readChunks) throw new Error("Expected readChunks on storage whose backend reads in chunks");

		await expect(readChunks(sessionPath)[Symbol.asyncIterator]().next()).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("is absent when the backend reads whole only, so callers read the text", async () => {
		const storage = new IndexedSessionStorage(singleSessionBackend(row, () => stored));
		await storage.initialize();

		expect(storage.readChunks).toBeUndefined();
	});
});

describe("IndexedSessionStorage.writeTextAtomic commitGuard", () => {
	const file = "/sessions/s.jsonl";

	/** The first backend write parks until `release()`. */
	async function pausableStorage() {
		const written: string[] = [];
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let paused = false;
		const indexed = new IndexedSessionStorage(
			stubBackend({
				writeFull: async (_path, content) => {
					if (!paused) {
						paused = true;
						started.resolve();
						await release.promise;
					}
					written.push(content);
				},
			}),
		);
		await indexed.initialize();
		return { indexed, written, started: started.promise, release: () => release.resolve() };
	}

	it("aborts before touching the backend when the guard rejects up front", async () => {
		const { indexed, written } = await pausableStorage();
		await indexed.writeTextAtomic(file, "stale", { commitGuard: () => false });
		expect(written).toEqual([]);
		expect(indexed.existsSync(file)).toBe(false);
	});

	it("re-checks the guard inside the enqueued task so a concurrent write cannot be overwritten", async () => {
		const { indexed, written, started, release } = await pausableStorage();
		// The first write holds the per-path tail; by the time the second resumes, the guard has
		// flipped (simulated flushSync epoch bump) and the backend must not see the stale body.
		const first = indexed.writeTextAtomic(file, "seed", {});
		let epochBumped = false;
		const second = indexed.writeTextAtomic(file, "stale", { commitGuard: () => !epochBumped });
		await started;
		epochBumped = true;
		release();
		await Promise.all([first, second]);
		expect(written).toEqual(["seed"]);
	});

	it("drain waits for an in-flight atomic publish that passed its guard before the seal", async () => {
		const { indexed, written, started, release } = await pausableStorage();
		// A terminal seal lands while the publish is on the wire; drain() (what SessionManager.close()
		// awaits) must not resolve until it settles, or a revival could be overwritten afterwards.
		let sealed = false;
		const write = indexed.writeTextAtomic(file, "pre-seal body", { commitGuard: () => !sealed });
		await started;
		sealed = true;
		let drained = false;
		const drain = indexed.drain().then(() => {
			drained = true;
		});
		for (let i = 0; i < 10; i++) await Promise.resolve();
		expect(drained).toBe(false);

		release();
		await Promise.all([drain, write]);
		expect(drained).toBe(true);
		expect(written).toEqual(["pre-seal body"]);
	});
});
