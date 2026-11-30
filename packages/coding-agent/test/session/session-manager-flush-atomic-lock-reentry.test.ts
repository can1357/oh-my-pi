/**
 * `flush()` runs under `#withAtomicPersistenceLock` when called from `appendEntriesAtomically()`;
 * it must never re-acquire that lock (e.g. via `recoverPersistenceFromCurrentState()`) when
 * `#diskFailure` becomes true mid-drain, or the outer call deadlocks on itself. The storage
 * below reports an out-of-band writer `onError` while `drain()` is gated open.
 */
import { describe, expect, it } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MemorySessionStorage, type SessionStorageWriter } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { assistantMessage, sonnet } from "../helpers/agent-session-9";

class BackgroundFailureStorage extends MemorySessionStorage {
	#onError: ((err: Error) => void) | undefined;
	readonly #drainEntered = Promise.withResolvers<void>();
	readonly drainRelease = Promise.withResolvers<void>();
	readonly drainEntered = this.#drainEntered.promise;

	fireBackgroundFailure(): void {
		this.#onError?.(new Error("background durability failure"));
	}

	override openWriter(
		path: string,
		options?: { flags?: "a" | "w"; onError?: (err: Error) => void },
	): SessionStorageWriter {
		this.#onError = options?.onError;
		return super.openWriter(path, options);
	}

	override async drain(): Promise<void> {
		this.#drainEntered.resolve();
		await this.drainRelease.promise;
	}
}

/** A reentrant deadlock never settles; the passing path settles within a handful of microtask turns. */
async function settlesWithinMicrotaskBudget(promise: Promise<unknown>, turns: number): Promise<boolean> {
	let settled = false;
	const done = () => {
		settled = true;
	};
	void promise.then(done, done);
	for (let i = 0; i < turns && !settled; i++) await Promise.resolve();
	return settled;
}

describe("SessionManager.flush() and the atomic persistence lock", () => {
	it("does not deadlock a concurrent appendEntriesAtomically() when a disk failure lands mid-drain", async () => {
		const storage = new BackgroundFailureStorage();
		const manager = SessionManager.create("/cwd", "/sessions/proj", storage);
		manager.appendMessage(assistantMessage(sonnet(), [{ type: "text", text: "first" }]));
		expect(manager.captureState().onDisk).toBe(true);
		// Hot-path append opens the writer, capturing its onError hook.
		manager.appendCustomEntry("marker", {});

		const appendPromise = manager.appendEntriesAtomically(() => manager.appendCustomEntry("probe", {}));
		await storage.drainEntered;
		storage.fireBackgroundFailure();
		storage.drainRelease.resolve();

		expect(await settlesWithinMicrotaskBudget(appendPromise, 500)).toBe(true);
	});
});
