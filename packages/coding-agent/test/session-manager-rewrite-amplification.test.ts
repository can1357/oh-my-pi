import * as fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	type SessionStorageWriteOptions,
	type WriteTextAtomicOptions,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";

const SEED_USAGE = {
	input: 10,
	output: 2,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 12,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** Counts whole-file publishes and can fail the next atomic publish after a delay. */
class CountingStorage extends FileSessionStorage {
	/** Whole-file publishes started, sync and async. */
	publishes = 0;
	/** When set, the next atomic publish waits `delayMs`, then throws. */
	failNextAtomic: { delayMs: number; started: PromiseWithResolvers<void> } | undefined;

	// Count in the line variants only: the base class routes an overridden
	// `writeText*` through itself, so counting both would count each publish twice.
	override writeLinesSync(fpath: string, lines: readonly string[], options?: SessionStorageWriteOptions): void {
		this.publishes++;
		super.writeLinesSync(fpath, lines, options);
	}

	override async writeLinesAtomic(
		fpath: string,
		lines: readonly string[],
		options?: WriteTextAtomicOptions,
	): Promise<void> {
		this.publishes++;
		const failure = this.failNextAtomic;
		if (failure) {
			this.failNextAtomic = undefined;
			failure.started.resolve();
			await Bun.sleep(failure.delayMs);
			throw new Error("EIO injected");
		}
		await super.writeLinesAtomic(fpath, lines, options);
	}
}

describe("session rewrite amplification", () => {
	let tempDir: TempDir;
	let storage: CountingStorage;
	let manager: SessionManager;

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-rewrite-amplification-");
		storage = new CountingStorage();
		manager = SessionManager.create(tempDir.path(), tempDir.path(), storage);
		manager.appendMessage({ role: "user", content: "Seed the session.", timestamp: Date.now() - 2 });
		manager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "Seeded." }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			stopReason: "stop",
			usage: SEED_USAGE,
			timestamp: Date.now() - 1,
		});
		for (let i = 0; i < 3; i++) manager.appendCustomEntry("bulk", { index: i, note: "before" });
		await manager.flush();
	});

	afterEach(async () => {
		try {
			await manager?.close();
		} finally {
			await tempDir?.remove();
		}
	});

	it("publishes once when two rewrites are requested in the same turn and keeps the later change", async () => {
		storage.publishes = 0;
		const first = manager.rewriteEntries();
		// An in-place change made after the first request is queued must still
		// reach the file the single publish writes.
		const entry = manager.getEntries().find(e => e.type === "custom");
		if (entry?.type !== "custom") throw new Error("seed custom entry missing");
		entry.data = { index: -1, note: "after" };
		const second = manager.rewriteEntries();
		await Promise.all([first, second]);
		expect(storage.publishes).toBe(1);

		const reopened = await SessionManager.open(manager.getSessionFile()!, tempDir.path(), storage);
		try {
			const custom = reopened.getEntries().filter(e => e.type === "custom");
			expect(custom.some(e => e.type === "custom" && (e.data as { note?: string })?.note === "after")).toBe(true);
		} finally {
			await reopened.close();
		}
	});

	it("does not leave a failed queued rewrite for later rewrites to join", async () => {
		storage.publishes = 0;
		const started = Promise.withResolvers<void>();
		storage.failNextAtomic = { delayMs: 20, started };
		const first = manager.rewriteEntries();
		const firstSettled = first.then(
			() => undefined,
			(error: unknown) => error,
		);
		await started.promise;
		// R1's publish is in flight, so R2 queues behind it in the same epoch.
		const second = manager.rewriteEntries();
		const secondSettled = second.then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(await firstSettled).toBeInstanceOf(Error);
		await secondSettled;

		const forked = await manager.fork();
		expect(forked).toBeDefined();
		expect(fs.existsSync(forked!.newSessionFile)).toBe(true);
	});
});
