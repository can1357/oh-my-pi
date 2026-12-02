/**
 * Dispose (`seal()` then `close()`) must not report a durably-recoverable session as lost when
 * `AgentSession#recordSessionExit`'s `flushSync()` raced the previous sync rewrite's deferred
 * publish: `writeTextSync` only queues the backend publish, and `SessionManager`'s
 * `#expectedDiskSize` advances only after the async confirm, so the second rewrite queues nothing
 * and leaves the transcript to the confirmation, whose re-issue `seal()` then refuses. `close()`
 * must publish the whole transcript itself -- not merely the exit record -- or that transcript is lost.
 */
import { describe, expect, it } from "bun:test";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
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
	async readFull(path: string): Promise<string | null> {
		return this.files.get(path) ?? null;
	}
	async readSlices(path: string): Promise<[string, string]> {
		return [this.files.get(path) ?? "", ""];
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

/** Persists the final turn, then recordSessionExit's append+flushSync, then seals; returns any error the flushSync threw. */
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
	return { backend, storage, manager, exitRecordError };
}

describe("SessionManager seal()+close() lands a transcript whose publish raced dispose on a deferred-publish backend", () => {
	it("dispose's seal-then-close still lands the final message and the exit record", async () => {
		const { backend, manager, exitRecordError } = await raceExitRecord();
		// The exit record's rewrite waits for the first publish's
		// confirmation instead of conflicting with it.
		expect(exitRecordError).toBeUndefined();
		await manager.close();

		const body = backend.files.get(manager.getSessionFile()!) ?? "";
		expect(body).toContain("FINAL MESSAGE");
		expect(body).toContain("session_exit");
		expect(manager.captureState().expectedDiskSize).toBe(Buffer.byteLength(body, "utf8"));
	});

	it("still rejects when close()'s publish of the exit record cannot reach the backend", async () => {
		const { backend, storage, manager } = await raceExitRecord();
		const sessionFile = manager.getSessionFile()!;

		// The first publish confirms after the seal, so the exit record is
		// left for close() to publish.
		await storage.drain();
		expect(backend.files.get(sessionFile)).toContain("FINAL MESSAGE");
		expect(backend.files.get(sessionFile)).not.toContain("session_exit");

		// The backend is genuinely gone now: close() must surface the failure
		// of its own publish rather than report the exit record durable.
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
