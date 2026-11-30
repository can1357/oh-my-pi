/**
 * Dispose (`seal()` then `close()`) must not report a durably-recoverable session as lost when
 * `AgentSession#recordSessionExit`'s `flushSync()` raced the previous sync rewrite's deferred
 * publish: the indexed storage's local index advances synchronously, but `SessionManager`'s
 * `#expectedDiskSize` only after the async confirm, so the second rewrite conflicts locally.
 * `close()` must drain and retry the terminal rewrite instead of refusing on the latched failure.
 */
import { describe, expect, it } from "bun:test";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageFullRead,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MemorySessionStorage, SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { assistantMessage, sonnet } from "../helpers/agent-session-9";

/** Empty-at-start backend enforcing `expectedSize` the way SQL/Redis backends do. */
class FakeIndexedBackend implements SessionStorageBackend {
	readonly files = new Map<string, string>();

	async init(): Promise<void> {}
	async loadIndex(): Promise<[]> {
		return [];
	}
	async readFull(path: string): Promise<SessionStorageFullRead | null> {
		const text = this.files.get(path);
		return text === undefined ? null : { text, title: undefined };
	}
	async readSlices(path: string): Promise<[string, string, undefined]> {
		return [this.files.get(path) ?? "", "", undefined];
	}
	async append(path: string, line: string): Promise<void> {
		this.files.set(path, (this.files.get(path) ?? "") + line);
	}
	async writeFull(path: string, content: string, _mtimeMs: number, _title?: unknown, expectedSize?: number | null) {
		const current = this.files.get(path);
		const actualSize = current === undefined ? null : Buffer.byteLength(current, "utf8");
		if (expectedSize !== undefined && actualSize !== expectedSize) {
			throw new SessionWriteConflictError(path, expectedSize, actualSize);
		}
		this.files.set(path, content);
	}
	async updateSessionTitle(): Promise<void> {}
	async truncate(path: string): Promise<void> {
		this.files.set(path, "");
	}
	async remove(paths: string[]): Promise<void> {
		for (const path of paths) this.files.delete(path);
	}
	async move(): Promise<void> {
		throw new Error("unexpected move");
	}
}

const message = (text: string) => assistantMessage(sonnet(), [{ type: "text", text }]);

/** Persists the final turn, then reproduces recordSessionExit's conflicting append+flushSync; returns that error. */
async function raceExitRecord() {
	const backend = new FakeIndexedBackend();
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
	manager.appendMessage(message("FINAL MESSAGE"));
	let exitRecordError: unknown;
	try {
		manager.appendCustomEntry("session_exit", { reason: "dispose" });
		manager.flushSync();
	} catch (err) {
		exitRecordError = err;
	}
	manager.seal();
	return { backend, manager, exitRecordError };
}

describe("SessionManager seal()+close() recovers a sync-rewrite conflict against a deferred-publish backend", () => {
	it("dispose's seal-then-close still lands the final message and the exit record", async () => {
		const { backend, manager, exitRecordError } = await raceExitRecord();
		// The bug's own fingerprint: the exit-record rewrite conflicted locally.
		expect(exitRecordError).toBeInstanceOf(SessionWriteConflictError);
		await manager.close();

		const body = backend.files.get(manager.getSessionFile()!) ?? "";
		expect(body).toContain("FINAL MESSAGE");
		expect(body).toContain("session_exit");
		expect(manager.captureState().expectedDiskSize).toBe(Buffer.byteLength(body, "utf8"));
	});

	it("still throws when the retried rewrite itself cannot reach the backend", async () => {
		const { backend, manager } = await raceExitRecord();
		backend.writeFull = (): Promise<void> => {
			throw new Error("connection reset");
		};
		await expect(manager.close()).rejects.toThrow();
	});

	it("close()'s terminal rewrite tolerates an ack-lost write that landed durably anyway", async () => {
		// Memory storage has no readback of its own, so the ack-loss tolerance is SessionManager's.
		const storage = new (class extends MemorySessionStorage {
			readonly defersSyncPublish = true;
		})();
		const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
		manager.appendMessage(message("FINAL MESSAGE"));
		manager.appendCustomEntry("session_exit", { reason: "dispose" });

		// Latch `#diskFailure` via an unresolvable outage (write fails, readback is stale).
		const { readText } = storage;
		storage.writeTextAtomic = async () => {
			throw new Error("transient backend outage");
		};
		storage.readText = async () => "stale content that does not match";
		await manager.recoverPersistenceFromCurrentState().catch(() => undefined);
		storage.readText = readText;

		// close()'s retry lands, but its acknowledgment is lost once.
		let ackLost = true;
		storage.writeTextAtomic = async (path, content) => {
			storage.writeTextSync(path, content);
			if (ackLost) {
				ackLost = false;
				throw new Error("connection reset after commit");
			}
		};

		manager.seal();
		await manager.close();
		const body = await storage.readText(manager.getSessionFile()!);
		expect(body).toContain("FINAL MESSAGE");
		expect(body).toContain("session_exit");
	});
});
