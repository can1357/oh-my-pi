import { describe, expect, it } from "bun:test";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

const resolved = () => Promise.resolve();

describe("SessionManager persistence latch on drain-only failures", () => {
	// A fire-and-forget publish failure surfaces only when drain() rejects (the Redis/SQL headless condition).
	it.each(["close", "flush"] as const)(
		"latches a %s() drain failure and notifies observers before rejecting",
		async method => {
			const failure = new Error("backend publish failed");
			const backend: SessionStorageBackend = {
				init: resolved,
				loadIndex: () => Promise.resolve([]),
				readFull: () => Promise.resolve(null),
				readSlices: () => Promise.resolve(["", "", undefined]),
				writeFull: () => Promise.reject(failure),
				append: resolved,
				updateSessionTitle: resolved,
				truncate: resolved,
				remove: resolved,
				move: resolved,
			};
			const storage = new IndexedSessionStorage(backend);
			await storage.initialize();
			const manager = SessionManager.create("/cwd", "/sessions", storage);
			const observed: Error[] = [];
			manager.onPersistenceError(error => observed.push(error));

			storage.writeTextSync("/sessions/headless.jsonl", '{"type":"session"}\n');

			await expect(manager[method]()).rejects.toBe(failure);
			expect(observed).toEqual([failure]);
		},
	);
});
