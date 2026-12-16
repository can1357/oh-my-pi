import { expect, it } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";

// The JSONL path is allocated up front but materialized only at the persistence gate; resume hints must gate on isSessionOnDisk().
it("reports the session on disk only once materialized, and never for in-memory sessions", async () => {
	const session = SessionManager.create("/tmp/omp-on-disk", "/tmp/omp-on-disk/sessions", new MemorySessionStorage());
	expect(session.getSessionFile()).toBeTruthy();
	expect(session.isSessionOnDisk()).toBe(false);
	await session.ensureOnDisk();
	expect(session.isSessionOnDisk()).toBe(true);
	expect(SessionManager.inMemory().isSessionOnDisk()).toBe(false);
});
