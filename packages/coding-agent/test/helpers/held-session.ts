/** A real AgentSession over a store whose writes the test holds back. */
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageIndexEntry,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createTestSession, onDispose, type TestSessionOptions } from "./t-agent-session-7";

const unused = async (): Promise<never> => {
	throw new Error("not exercised by these tests");
};

/** Holds the first write whose text contains `needle` until `release()`. */
export class HeldBackend implements SessionStorageBackend {
	readonly files = new Map<string, string>();
	readonly held = Promise.withResolvers<void>();
	readonly #gate = Promise.withResolvers<void>();
	needle: string | undefined;

	release(): void {
		this.#gate.resolve();
	}
	async #hold(text: string): Promise<void> {
		if (this.needle === undefined || !text.includes(this.needle)) return;
		this.needle = undefined;
		this.held.resolve();
		await this.#gate.promise;
	}
	async init(): Promise<void> {}
	async loadIndex(): Promise<SessionStorageIndexEntry[]> {
		return [];
	}
	async readFull(path: string): Promise<string | null> {
		return this.files.get(path) ?? null;
	}
	async readSlices(path: string, prefixBytes: number, suffixBytes: number): Promise<[string, string]> {
		const content = Buffer.from(this.files.get(path) ?? "");
		return [
			content.subarray(0, prefixBytes).toString(),
			suffixBytes > 0 ? content.subarray(-suffixBytes).toString() : "",
		];
	}
	async append(path: string, line: string): Promise<void> {
		await this.#hold(line);
		this.files.set(path, (this.files.get(path) ?? "") + line);
	}
	async writeFull(path: string, content: string): Promise<void> {
		await this.#hold(content);
		this.files.set(path, content);
	}
	updateSessionTitle = unused;
	truncate = unused;
	remove = unused;
	move = unused;

	get text(): string {
		return [...this.files.values()].join("");
	}
}

/** The session is disposed, and its store released, by `disposeTestSessions`. */
export async function heldSession(needle: string | undefined, options: TestSessionOptions) {
	const backend = new HeldBackend();
	const storage = new IndexedSessionStorage(backend);
	await storage.initialize();
	const sessionManager = SessionManager.create("/cwd", "/sessions/proj", storage);
	await sessionManager.ensureOnDisk();
	await storage.drain();
	const test = createTestSession({ ...options, sessionManager });
	// Runs before the session's own dispose, which waits for the store.
	onDispose(() => backend.release());
	backend.needle = needle;
	return { ...test, storage, backend };
}
