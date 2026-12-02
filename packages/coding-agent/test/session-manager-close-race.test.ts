/**
 * Regression for the "Writer closed" race: a synchronous `appendMessage()` landing while `close()` awaits the
 * persist writer's inner close used to hit the cached, closing writer, stash `Error("Writer closed")` as the
 * persist error, and rethrow it from the next `flush()`/append. Mid-close writers must route to the cold path.
 * Each writer `close()` parks on a gate here so the race window is deterministic.
 */
import { describe, expect, it } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MemorySessionStorage, type SessionStorageWriter } from "@oh-my-pi/pi-coding-agent/session/session-storage";

class CloseHoldingStorage extends MemorySessionStorage {
	readonly closeGates: Array<PromiseWithResolvers<void>> = [];

	override openWriter(path: string, options?: { flags?: "a" | "w"; onError?: (err: Error) => void }) {
		const inner = super.openWriter(path, options);
		const gates = this.closeGates;
		const writer: SessionStorageWriter = {
			append: line => inner.append(line),
			flush: () => inner.flush(),
			isOpen: () => inner.isOpen(),
			getError: () => inner.getError(),
			async close() {
				const gate = Promise.withResolvers<void>();
				gates.push(gate);
				await gate.promise;
				return inner.close();
			},
		};
		return writer;
	}
}

/** Drive microtasks while releasing every parked close until `promise` settles. */
async function settle<T>(promise: Promise<T>, storage: CloseHoldingStorage): Promise<T> {
	let settled = false;
	const tracked = promise.finally(() => {
		settled = true;
	});
	for (let i = 0; i < 1000 && !settled; i++) {
		storage.closeGates.shift()?.resolve();
		await Promise.resolve();
	}
	if (!settled) throw new Error("settle() did not converge — promise stayed pending");
	return tracked;
}

const user = (content: string) => ({ role: "user" as const, content, timestamp: Date.now() });

describe("SessionManager close/appendMessage race", () => {
	it("appendMessage during in-flight close() does not stash a persistError", async () => {
		const storage = new CloseHoldingStorage();
		const sm = SessionManager.create("/cwd", "/sessions", storage);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected built-in anthropic model to exist");
		const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

		// The first assistant append activates persistence via the cold rewrite; the next one caches the hot writer.
		sm.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "hello" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } },
			stopReason: "stop",
			timestamp: Date.now(),
		});
		await settle(sm.flush(), storage);
		sm.appendMessage(user("prime"));
		await settle(sm.flush(), storage);

		const closePromise = sm.close();
		for (let i = 0; i < 200 && storage.closeGates.length === 0; i++) await Promise.resolve();
		expect(storage.closeGates.length).toBeGreaterThan(0);

		sm.appendMessage(user("during-close"));
		const sessionFile = sm.getSessionFile();
		if (!sessionFile) throw new Error("Expected session file");
		expect(await storage.readText(sessionFile)).toContain('"content":"during-close"');

		await settle(closePromise, storage);
		await expect(settle(sm.flush(), storage)).resolves.toBeUndefined();
		sm.appendMessage(user("after-close"));
		await expect(settle(sm.flush(), storage)).resolves.toBeUndefined();
	});
});
