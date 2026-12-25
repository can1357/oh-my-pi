import { describe, expect, it, spyOn } from "bun:test";
import {
	findMostRecentNonEmptySession,
	findMostRecentSession,
	findSessionFiles,
	listAllSessions,
	listSessions,
	listSessionsForPicker,
	listSessionsReadOnly,
	resolveResumableSession,
} from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { MemorySessionStorage, type SessionStorageStat } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils/temp";

const SESSION_DIR = "/sessions/project";

function writeSession(storage: MemorySessionStorage, file: string, firstPrompt: string): void {
	const header = { type: "session", id: "cache-id", cwd: "/repo", title: "T", timestamp: "2026-06-27T00:00:00.000Z" };
	const message = { type: "message", message: { role: "user", content: firstPrompt } };
	storage.writeTextSync(file, `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`);
}

function setup(firstPrompt: string | null) {
	const storage = new MemorySessionStorage();
	const file = `${SESSION_DIR}/a.jsonl`;
	if (firstPrompt === null) storage.writeTextSync(file, "not json at all\n");
	else writeSession(storage, file, firstPrompt);
	return { storage, file, readSpy: spyOn(storage, "readTextSlices") };
}

class TimedStorage extends MemorySessionStorage {
	readonly times = new Map<string, number>();

	put(name: string, time: number, header: { id: string; timestamp?: string; origin?: "chrome" }, body = ""): string {
		const file = `${SESSION_DIR}/${name}.jsonl`;
		this.times.set(file, time);
		this.writeTextSync(file, `${JSON.stringify({ type: "session", timestamp: "2026-01-01", ...header })}\n${body}`);
		return file;
	}

	override statSync(file: string): SessionStorageStat {
		const stat = super.statSync(file);
		const mtimeMs = this.times.get(file) ?? stat.mtimeMs;
		return { size: stat.size, mtimeMs, mtime: new Date(mtimeMs) };
	}
}

describe("newest matching session", () => {
	const prompt = '{"type":"message","message":{"role":"user","content":"hello"}}\n';

	it("leaves older transcripts unopened on a recent hit, but reaches the oldest match and a miss", async () => {
		const storage = new TimedStorage();
		const oldest = storage.put("first", 0, { id: "old" }, prompt);
		for (let i = 1; i < 128; i++) storage.put(`s${i}`, i, { id: `other-${i}` }, prompt);
		const newest = storage.put("last", 128, { id: "recent" }, prompt);
		const reads = spyOn(storage, "readTextSlices");
		const stats = spyOn(storage, "statSync");
		const recent = await resolveResumableSession("REC", "/repo", SESSION_DIR, storage);
		expect(recent?.session.path).toBe(newest);
		expect(stats).toHaveBeenCalledTimes(storage.times.size);
		expect(await findMostRecentNonEmptySession(SESSION_DIR, storage)).toBe(newest);
		expect(await findMostRecentSession(SESSION_DIR, storage)).toBe(newest);
		expect(reads.mock.calls.some(([file]) => file === oldest)).toBe(false);

		const old = await resolveResumableSession("old", "/repo", SESSION_DIR, storage);
		expect(old?.session.path).toBe(oldest);
		expect(await resolveResumableSession("absent", "/repo", SESSION_DIR, storage)).toBeUndefined();
		const all = await listSessions(SESSION_DIR, storage);
		expect(recent).toEqual({ session: all[0], scope: "local" });
		expect(old).toEqual({ session: all[all.length - 1], scope: "local" });
	});

	it("breaks equal Date ties by creation time and then descending path, not fractional mtime", async () => {
		const storage = new TimedStorage();
		storage.put("zzz", 9.9, { id: "same-first" });
		storage.put("aaa", 9.7, { id: "same-second", timestamp: "2026-02-01" });
		const winner = storage.put("bbb", 9.1, { id: "same-last", timestamp: "2026-02-01" });
		const match = await resolveResumableSession("same", "/repo", SESSION_DIR, storage);
		expect(match?.session.path).toBe(winner);
		expect(match?.session).toEqual((await listSessions(SESSION_DIR, storage))[0]);
	});

	it("finishes a tie spanning the scan boundary before accepting a matching prefix", async () => {
		const storage = new TimedStorage();
		for (let i = 0; i < 64; i++) storage.put(`a${i}`, 10, { id: `same-${i}` }, prompt);
		const winner = storage.put("z", 10, { id: "same-winner" }, prompt);
		expect(await findMostRecentSession(SESSION_DIR, storage)).toBe(winner);
		expect(await findMostRecentNonEmptySession(SESSION_DIR, storage)).toBe(winner);
		const match = await resolveResumableSession("same", "/repo", SESSION_DIR, storage);
		expect(match?.session.path).toBe(winner);
		expect(match?.session).toEqual((await listSessions(SESSION_DIR, storage))[0]);
	});

	it("keeps foreign and empty rows for explicit resume and finds assistant evidence between windows", async () => {
		const storage = new TimedStorage();
		const padding = `${JSON.stringify({ type: "custom", data: "x".repeat(33_000) })}\n`;
		const reply = '{"type":"message","message":{"role":"assistant","content":"answer"}}\n';
		const foreign = storage.put("moved_original", 3, { id: "replacement", origin: "chrome" });
		const empty = storage.put("empty", 2, { id: "stub" });
		const answered = storage.put("answered", 1, { id: "reply" }, padding + reply + padding);
		expect(await findMostRecentSession(SESSION_DIR, storage)).toBe(empty);
		expect(await findMostRecentNonEmptySession(SESSION_DIR, storage)).toBe(answered);
		const moved = await resolveResumableSession("ORIG", "/repo", SESSION_DIR, storage);
		expect(moved?.session.path).toBe(foreign);
		expect((await resolveResumableSession("moved", "/repo", SESSION_DIR, storage))?.session).toEqual(moved?.session);
		expect((await resolveResumableSession("stub", "/repo", SESSION_DIR, storage))?.session.path).toBe(empty);
		expect(moved?.session).toEqual((await listSessionsReadOnly(SESSION_DIR, storage))[0]);
	});

	it("treats listing failures as misses without hiding errors from explicit ID checks", async () => {
		class StrictStorage extends MemorySessionStorage {
			override listFilesSync(dir: string, pattern: string): string[] {
				return Array.from(new Bun.Glob(pattern).scanSync({ cwd: dir, absolute: true }));
			}
		}
		const storage = new StrictStorage();
		const invalidDir = "invalid\0dir";
		expect(await listSessions(invalidDir, storage)).toEqual([]);
		expect(await findMostRecentSession(invalidDir, storage)).toBeNull();
		expect(await findMostRecentNonEmptySession(invalidDir, storage)).toBeNull();
		expect(await resolveResumableSession("match", "/repo", invalidDir, storage)).toBeUndefined();
		expect(await listAllSessions(storage, invalidDir)).toEqual([]);
		await expect(findSessionFiles("match", invalidDir)).rejects.toThrow(TypeError);
	});

	it("skips a transcript that disappears between stat and read", async () => {
		const storage = new TimedStorage();
		const gone = storage.put("gone", 2, { id: "match-new" });
		const older = storage.put("other", 1, { id: "match-old" });
		const read = storage.readTextSlices.bind(storage);
		spyOn(storage, "readTextSlices").mockImplementationOnce(async (...args) => {
			await storage.unlink(gone);
			return read(...args);
		});
		expect((await resolveResumableSession("match", "/repo", SESSION_DIR, storage))?.session.path).toBe(older);
	});

	it("rechecks negative and positive cache entries after size and same-size mtime changes", async () => {
		const storage = new TimedStorage();
		const file = storage.put("current", 1, { id: "before" });
		storage.writeTextSync(file, "not JSON\n");
		const reads = spyOn(storage, "readTextSlices");
		expect(await findMostRecentNonEmptySession(SESSION_DIR, storage)).toBeNull();
		expect(await findMostRecentNonEmptySession(SESSION_DIR, storage)).toBeNull();
		expect(reads).toHaveBeenCalledTimes(1);
		storage.put("current", 1, { id: "before" }, prompt);
		expect(await findMostRecentNonEmptySession(SESSION_DIR, storage)).toBe(file);
		storage.put("current", 2, { id: "edited" }, prompt);
		expect((await resolveResumableSession("edited", "/repo", SESSION_DIR, storage))?.session.path).toBe(file);
		expect(await resolveResumableSession("before", "/repo", SESSION_DIR, storage)).toBeUndefined();
		expect(reads).toHaveBeenCalledTimes(3);
	});

	it("recovers an orphaned backup before looking for the newest session", async () => {
		await using dir = await TempDir.create("session-recovery-");
		const file = dir.join("lost.jsonl");
		await Bun.write(`${file}.123.bak`, '{"type":"session","id":"recovered"}\n');
		expect(await findMostRecentSession(dir.path())).toBe(file);
		expect((await resolveResumableSession("recovered", "/repo", dir.path()))?.session.path).toBe(file);
	});
});

describe("session listing scan cache", () => {
	it("serves an unchanged file from cache without re-reading it", async () => {
		const { storage, readSpy } = setup("first prompt");
		const first = await listSessions(SESSION_DIR, storage);
		expect(first.map(s => s.id)).toEqual(["cache-id"]);
		expect(await listSessions(SESSION_DIR, storage)).toEqual(first);
		expect(readSpy).toHaveBeenCalledTimes(1);
	});

	it("caches negative results for unparseable files", async () => {
		const { storage, readSpy } = setup(null);
		expect(await listSessions(SESSION_DIR, storage)).toEqual([]);
		expect(await listSessions(SESSION_DIR, storage)).toEqual([]);
		expect(readSpy).toHaveBeenCalledTimes(1);
	});

	// Size change: the active session growing. Same size, newer mtime: updateSessionTitle's in-place slot rewrite
	// (MemorySessionStorage stamps Date.now on write; advance the clock instead of sleeping).
	it.each([
		["size changes", "short", "a much longer replacement prompt"],
		["mtime changes even at identical size", "same-length", "SAME-LENGTH"],
	])("invalidates when the file's %s", async (_name, before, after) => {
		const { storage, file, readSpy } = setup(before);
		await listSessions(SESSION_DIR, storage);
		const nowSpy = spyOn(Date, "now").mockReturnValue(Date.now() + 10);
		writeSession(storage, file, after);
		nowSpy.mockRestore();
		expect((await listSessions(SESSION_DIR, storage))[0]?.firstMessage).toBe(after);
		expect(readSpy).toHaveBeenCalledTimes(2);
	});

	it("opens on recent unindexed rows, then reuses a large directory's prompts on reopen", async () => {
		const storage = new MemorySessionStorage();
		const pinned = new Set<string>();
		// Just over the old cache's 4096-file limit.
		const count = 4100;
		for (let i = 0; i < count; i++) writeSession(storage, `${SESSION_DIR}/${i}.jsonl`, `prompt ${i}`);
		const readSpy = spyOn(storage, "readTextSlices");
		const first = await listSessionsForPicker(SESSION_DIR, storage, pinned);
		expect(first.sessions.length).toBeGreaterThan(0);
		expect(first.sessions.length).toBeLessThan(count);
		expect(await first.complete).toHaveLength(count);
		expect(readSpy).toHaveBeenCalledTimes(count);

		const revisedPath = `${SESSION_DIR}/0.jsonl`;
		writeSession(storage, revisedPath, "update this session");
		const reopened = await listSessionsForPicker(SESSION_DIR, storage, pinned);
		expect(reopened.sessions.find(s => s.path === `${SESSION_DIR}/17.jsonl`)?.firstMessage).toBe("prompt 17");
		const revised = await reopened.complete;
		expect(revised.find(s => s.path === revisedPath)?.firstMessage).toBe("update this session");
		expect(revised).toHaveLength(count);
		expect(readSpy).toHaveBeenCalledTimes(count + 1);
	});

	it("does not report an empty scope when recent files are all hidden", async () => {
		const storage = new MemorySessionStorage();
		const older = `${SESSION_DIR}/older.jsonl`;
		const clock = spyOn(Date, "now").mockReturnValue(1);
		writeSession(storage, older, "still resumable");
		clock.mockReturnValue(2);
		for (let i = 0; i < 64; i++) {
			storage.writeTextSync(
				`${SESSION_DIR}/${i}.jsonl`,
				`${JSON.stringify({ type: "session", id: `stub-${i}` })}\n`,
			);
		}
		clock.mockRestore();

		const listing = await listSessionsForPicker(SESSION_DIR, storage, new Set());
		expect(listing.sessions.map(s => s.path)).toEqual([older]);
		expect((await listing.complete).map(s => s.path)).toEqual([older]);
	});
});
