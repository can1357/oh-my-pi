// F1 late-rollback repro: `writeTextAtomic`'s failure path awaits `backend.readFull` outside the
// path queue. A sync write B committing while that readback is parked must stay durable: the old
// frame must not restore the pre-A snapshot, and `statSync` must describe B. That readback compares
// the stored bytes, not the title another store laid over them.
import { expect, it } from "bun:test";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageFullRead,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { type SessionTitleUpdate, serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";

const byteLength = (text: string) => Buffer.byteLength(text, "utf8");

/** How a storage takes `readFull`'s answer: `{ text, title }`, or the text alone. */
type FullReadForm = "text and title" | "text";

/**
 * In-memory backend whose `readFull` parks until released and whose next `writeFull` can fail, either before it
 * stores or after it stores the body, as a lost answer does, while another store's title update lands right after
 * the body. `readFull` answers in `fullReadForm` (see {@link storageFullReadForm}).
 */
class GatedBackend implements SessionStorageBackend {
	readonly files = new Map<string, string>();
	readonly titles = new Map<string, SessionTitleUpdate>();
	failNextWrite = false;
	/** The next full write stores, then answers with a failure, after setting the session's title to {@link titleAfterStore}. */
	storeThenFailNextWrite = false;
	titleAfterStore: SessionTitleUpdate | undefined;
	readonly writeFullAttempted = Promise.withResolvers<void>();
	readonly readFullGated = Promise.withResolvers<void>();
	readonly readGate = Promise.withResolvers<void>();

	constructor(readonly fullReadForm: FullReadForm) {}

	async init() {}
	async loadIndex() {
		return [...this.files].map(([path, content]) => ({ path, size: byteLength(content), mtimeMs: 0 }));
	}
	async readFull(path: string): Promise<SessionStorageFullRead | null> {
		this.readFullGated.resolve();
		await this.readGate.promise;
		const text = this.files.get(path);
		if (text === undefined) return null;
		const read: SessionStorageFullRead = { text, title: this.titles.get(path) };
		// A storage of the earlier revision takes the text itself, and compares it with `===` on a failed publish.
		return this.fullReadForm === "text" ? (text as unknown as SessionStorageFullRead) : read;
	}
	async writeFull(path: string, content: string, _mtimeMs: number, title?: SessionTitleUpdate) {
		this.writeFullAttempted.resolve();
		if (this.failNextWrite) {
			this.failNextWrite = false;
			throw new Error("transient backend write failure");
		}
		this.files.set(path, content);
		if (title) this.titles.set(path, title);
		else this.titles.delete(path);
		if (this.storeThenFailNextWrite) {
			this.storeThenFailNextWrite = false;
			if (this.titleAfterStore) this.titles.set(path, this.titleAfterStore);
			throw new Error("the stored write's answer was lost");
		}
	}
	async append(path: string, line: string) {
		this.files.set(path, (this.files.get(path) ?? "") + line);
	}
	// Not reached by these repros.
	async readSlices(): Promise<[string, string, undefined]> {
		throw new Error("unused");
	}
	async updateSessionTitle() {}
	async truncate() {}
	async remove() {}
	async move() {}
}

/**
 * The form the storage under test takes `readFull`'s answer in: `{ text, title }` (this revision), or the text alone
 * (the revision before the title moved into the read). A probe storage reads a session whose answer is the object:
 * a storage of that earlier revision returns the object itself from `readText`. The tests' backends answer in that
 * form, so a run of this file against that revision fails where its behavior differs, not where it cannot read them.
 */
async function storageFullReadForm(): Promise<FullReadForm> {
	const backend = new GatedBackend("text and title");
	backend.readGate.resolve();
	backend.files.set("probe.jsonl", "probe\n");
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	return typeof (await storage.readText("probe.jsonl")) === "string" ? "text and title" : "text";
}

it("keeps B durable when A's gated readback settles after B commits", async () => {
	const backend = new GatedBackend(await storageFullReadForm());
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	const path = "session.jsonl";
	storage.writeTextSync(path, "base-line\n");
	await storage.drain();

	backend.failNextWrite = true;
	// Never rejects, so the case waits for the write however it ends, after its read-back is let through.
	const outcome = storage.writeTextAtomic(path, "atomic-A-body\n", { expectedSize: byteLength("base-line\n") }).then(
		() => "landed",
		(err: unknown) => (err instanceof Error ? err.message : String(err)),
	);
	const bBody = "B-replacement-with-a-different-size\n";
	try {
		await backend.writeFullAttempted.promise;
		await backend.readFullGated.promise;
		storage.writeTextSync(path, bBody);
		await storage.confirmWrites(path);
	} finally {
		backend.readGate.resolve();
	}
	expect(await outcome).toBe("transient backend write failure");

	expect(backend.files.get(path)).toBe(bBody);
	expect(storage.statSync(path).size).toBe(byteLength(bBody));
	storage.writeTextSync(path, "C\n", { expectedSize: byteLength(bBody) });
}, 10_000);

// If this regresses, an atomic rewrite whose answer is lost after it stored its body (a dropped connection)
// counts as failed whenever the session's title metadata differs from the title slot the body carries (another
// store renamed the session meanwhile): the index rolls back to the old size, and the next guarded write of the
// session is refused as a conflict with what is stored.
it("keeps the stored body of writeTextAtomic when the session was renamed right after it stored", async () => {
	const backend = new GatedBackend(await storageFullReadForm());
	// No read is held in this case.
	backend.readGate.resolve();
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	const path = "titled.jsonl";
	const base = "base-line\n";
	await storage.writeText(path, base);
	const body = [
		serializeTitleSlot({ title: "Title in the body", source: "auto", updatedAt: "2026-11-01T00:00:00.000Z" }),
		`${JSON.stringify({ type: "session", version: 3, id: "rollback", timestamp: "t0", cwd: "/cwd" })}\n`,
		`${JSON.stringify({ type: "custom", customType: "pad", id: "p", parentId: null, data: "x".repeat(300) })}\n`,
	].join("");
	const renamed: SessionTitleUpdate = {
		title: "Renamed by a peer",
		source: "user",
		updatedAt: "2026-11-02T00:00:00.000Z",
	};

	backend.storeThenFailNextWrite = true;
	backend.titleAfterStore = renamed;
	const outcome = await storage.writeTextAtomic(path, body, { expectedSize: byteLength(base) }).then(
		() => "landed",
		(err: unknown) => `failed: ${err instanceof Error ? err.message : String(err)}`,
	);

	const size = byteLength(body);
	expect({
		outcome,
		stored: backend.files.get(path) === body,
		size: storage.statSync(path).size,
		// Every reader lays the peer's title over the stored body.
		title: (await storage.readText(path)).slice(0, serializeTitleSlot(renamed).length),
	}).toEqual({ outcome: "landed", stored: true, size, title: serializeTitleSlot(renamed) });
	storage.writeTextSync(path, "next\n", { expectedSize: size });
	await storage.drain();
	expect(backend.files.get(path)).toBe("next\n");
}, 10_000);
