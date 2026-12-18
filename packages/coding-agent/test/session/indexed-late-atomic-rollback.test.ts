// F1 late-rollback repro: `writeTextAtomic`'s failure path awaits `backend.readFull` outside the
// path queue. A sync write B committing while that readback is parked must stay durable: the old
// frame must not restore the pre-A snapshot, and `statSync` must describe B.
import { expect, it } from "bun:test";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";

const byteLength = (text: string) => Buffer.byteLength(text, "utf8");

/** In-memory backend whose `readFull` parks until released and whose next `writeFull` can fail. */
class GatedBackend implements SessionStorageBackend {
	readonly files = new Map<string, string>();
	failNextWrite = false;
	readonly writeFullAttempted = Promise.withResolvers<void>();
	readonly readFullGated = Promise.withResolvers<void>();
	readonly readGate = Promise.withResolvers<void>();

	async init() {}
	async loadIndex() {
		return [...this.files].map(([path, content]) => ({ path, size: byteLength(content), mtimeMs: 0 }));
	}
	async readFull(path: string) {
		this.readFullGated.resolve();
		await this.readGate.promise;
		return this.files.get(path) ?? null;
	}
	async writeFull(path: string, content: string) {
		this.writeFullAttempted.resolve();
		if (this.failNextWrite) {
			this.failNextWrite = false;
			throw new Error("transient backend write failure");
		}
		this.files.set(path, content);
	}
	async append(path: string, line: string) {
		this.files.set(path, (this.files.get(path) ?? "") + line);
	}
	// Not reached by this repro.
	async readSlices(): Promise<[string, string]> {
		throw new Error("unused");
	}
	async updateSessionTitle() {}
	async truncate() {}
	async remove() {}
	async move() {}
}

it("keeps B durable when A's gated readback settles after B commits", async () => {
	const backend = new GatedBackend();
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	const path = "session.jsonl";
	storage.writeTextSync(path, "base-line\n");
	await storage.drain();

	backend.failNextWrite = true;
	const atomic = storage.writeTextAtomic(path, "atomic-A-body\n", { expectedSize: byteLength("base-line\n") });
	await backend.writeFullAttempted.promise;
	await backend.readFullGated.promise;

	const bBody = "B-replacement-with-a-different-size\n";
	storage.writeTextSync(path, bBody);
	await storage.confirmWrites(path);
	backend.readGate.resolve();
	await expect(atomic).rejects.toThrow("transient backend write failure");

	expect(backend.files.get(path)).toBe(bBody);
	expect(storage.statSync(path).size).toBe(byteLength(bBody));
	storage.writeTextSync(path, "C\n", { expectedSize: byteLength(bBody) });
});
