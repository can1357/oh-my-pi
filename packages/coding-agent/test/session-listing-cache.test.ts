import { describe, expect, it, spyOn } from "bun:test";
import { listSessions, listSessionsForPicker } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";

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
