import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { UserMessage } from "@oh-my-pi/pi-ai";
import { buildSessionData, exportSessionToHtml } from "@oh-my-pi/pi-coding-agent/export/html";
import { ColdPayloadStore, isColdStringProperty } from "@oh-my-pi/pi-coding-agent/session/cold-payload-store";
import type { CompactionEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { providerDisplayData } from "@oh-my-pi/pi-coding-agent/ui/transcript/provider-text";
import { TempDir } from "@oh-my-pi/pi-utils";
import { makeAssistantMessage } from "./helpers";

const managers: SessionManager[] = [];
const directories: TempDir[] = [];
function directory(): string {
	const temporary = TempDir.createSync("@pi-cold-history-");
	directories.push(temporary);
	return temporary.path();
}
function track(manager: SessionManager): SessionManager {
	managers.push(manager);
	return manager;
}
afterEach(async () => {
	for (const manager of managers.splice(0)) {
		await manager.close().catch(() => {});
		manager.releaseRetainedEntries();
	}
	for (const temporary of directories.splice(0)) temporary.removeSync();
});
function user(manager: SessionManager, id: string): UserMessage {
	const entry = manager.getEntry(id);
	if (entry?.type !== "message" || entry.message.role !== "user") throw new Error("Missing user entry");
	return entry.message;
}

describe("SessionManager cold history", () => {
	function compactionEntry(manager: SessionManager, id: string): CompactionEntry {
		const entry = manager.getEntry(id);
		if (entry?.type !== "compaction") throw new Error("Missing compaction entry");
		return entry;
	}
	/** Whether anything below this value is a paged string. Reads descriptors only, never values. */
	function holdsColdString(value: unknown): boolean {
		if (typeof value !== "object" || value === null) return false;
		for (const key of Object.keys(value)) {
			const descriptor = Object.getOwnPropertyDescriptor(value, key);
			if (!descriptor) continue;
			if (descriptor.get) {
				if (isColdStringProperty(value, key)) return true;
				continue;
			}
			if (holdsColdString(descriptor.value)) return true;
		}
		return false;
	}

	it("keeps a model context's entries as plain data, pages the rest and releases them when a branch makes them live again", async () => {
		const root = directory();
		const manager = track(SessionManager.create(root, root));
		manager.appendModelChange("anthropic/claude-sonnet-4-20250514");
		manager.appendThinkingLevelChange("high");
		const old: UserMessage = { role: "user", content: "日本語😀\ud800".repeat(80_000), timestamp: 1 };
		const original = old.content;
		const oldId = manager.appendMessage(old);
		manager.appendMessage(makeAssistantMessage());
		const summary = "old summary".repeat(40_000);
		const compaction = manager.appendCompaction(summary, undefined, oldId, 1000);
		manager.branch(oldId);
		const sibling = manager.appendMessage({ role: "user", content: "sibling".repeat(60_000), timestamp: 2 });
		manager.appendMessage(makeAssistantMessage());
		const kept = manager.appendMessage({ role: "user", content: "active tail".repeat(60_000), timestamp: 3 });
		manager.appendMessage(makeAssistantMessage());
		const currentId = manager.appendCompaction("current summary".repeat(60_000), undefined, kept, 2000);
		expect(user(manager, oldId)).toBe(old);
		// Nothing is paged before a model context says which entries it keeps.
		expect(isColdStringProperty(old, "content")).toBe(false);
		const context = manager.buildSessionContext();
		expect(context.messages).toHaveLength(3);
		expect(context.thinkingLevel).toBe("high");
		expect(context.models.default).toBe("anthropic/claude-sonnet-4-20250514");
		// What the model reads is ordinary data: the kept tail and the compaction summary
		// standing in for the history behind it.
		expect(isColdStringProperty(user(manager, kept), "content")).toBe(false);
		expect(isColdStringProperty(compactionEntry(manager, currentId), "summary")).toBe(false);
		// The history the context left out is paged, and so is the branch the leaf left.
		expect(isColdStringProperty(old, "content")).toBe(true);
		expect(isColdStringProperty(user(manager, sibling), "content")).toBe(true);
		expect(isColdStringProperty(compactionEntry(manager, compaction), "summary")).toBe(true);
		const display = providerDisplayData(old);
		expect(display).toBe(old);
		// A display transcript reads that history through the store and leaves the state alone.
		expect(manager.buildSessionContext({ transcript: true, collapseCompactedHistory: true }).messages).toHaveLength(
			3,
		);
		expect(isColdStringProperty(old, "content")).toBe(true);
		expect(isColdStringProperty(user(manager, kept), "content")).toBe(false);
		const snapshot = buildSessionData(manager);
		expect(snapshot.entries.find(entry => entry.id === oldId)).toBe(manager.getEntry(oldId));
		const output = path.join(root, "history.html");
		await exportSessionToHtml(manager, undefined, { outputPath: output, includeSubSessions: false });
		const html = await Bun.file(output).text();
		const encoded = html.match(/<script id="session-data" type="application\/json">([^<]+)<\/script>/)?.[1];
		expect(encoded).toBeDefined();
		const exported: { entries: SessionEntry[] } = JSON.parse(Buffer.from(encoded!, "base64").toString("utf8"));
		expect(exported.entries).toHaveLength(manager.getEntries().length);
		expect(exported.entries.find(entry => entry.id === oldId)).toMatchObject({ message: { content: original } });
		expect(exported.entries.find(entry => entry.id === compaction)).toMatchObject({ summary });
		expect(exported.entries.find(entry => entry.id === sibling)).toBeDefined();
		await manager.flush();
		const file = manager.getSessionFile()!;
		await manager.close();
		const reopened = track(await SessionManager.open(file, root));
		expect(user(reopened, oldId).content).toBe(original);
		expect(reopened.getEntry(compaction)).toMatchObject({ summary });
		// A reopened journal is plain until a build classifies it, then the same
		// split holds: the leaf's own history paged, the other branch paged too.
		expect(isColdStringProperty(user(reopened, sibling), "content")).toBe(false);
		const reopenedContext = reopened.buildSessionContext();
		expect(reopenedContext.models).toEqual(context.models);
		expect(reopenedContext.thinkingLevel).toBe("high");
		expect(isColdStringProperty(user(reopened, sibling), "content")).toBe(true);
		expect(isColdStringProperty(user(reopened, oldId), "content")).toBe(true);
		expect(isColdStringProperty(user(reopened, kept), "content")).toBe(false);
		// Walking back into history makes it live again: the next build releases it
		// before the caller reads it, and the branch left behind is paged instead.
		reopened.branch(compaction);
		const previous = reopened.buildSessionContext().messages[0];
		expect(previous?.role).toBe("compactionSummary");
		if (previous?.role === "compactionSummary") expect(previous.summary).toBe(summary);
		expect(isColdStringProperty(user(reopened, oldId), "content")).toBe(false);
		expect(isColdStringProperty(compactionEntry(reopened, compaction), "summary")).toBe(false);
		expect(isColdStringProperty(user(reopened, sibling), "content")).toBe(true);
		expect(isColdStringProperty(user(reopened, kept), "content")).toBe(true);
	});

	it("persists setters, subtree replacements, new array members and copied journals", async () => {
		const root = directory();
		const manager = track(SessionManager.create(root, root));
		const message: UserMessage = {
			role: "user",
			content: [{ type: "text", text: "initial".repeat(60_000) }],
			timestamp: 1,
		};
		const id = manager.appendMessage(message);
		manager.appendMessage(makeAssistantMessage());
		const kept = manager.appendMessage({ role: "user", content: "tail", timestamp: 2 });
		manager.appendMessage(makeAssistantMessage());
		manager.appendCompaction("summary", undefined, kept, 1000);
		// The message is history now, so its leaves are paged; what a later edit
		// adds to it is paged when the journal persists it.
		manager.buildSessionContext();
		if (!Array.isArray(message.content) || message.content[0]?.type !== "text") throw new Error("Expected text");
		expect(isColdStringProperty(message.content[0], "text")).toBe(true);
		message.content[0].text = "setter".repeat(60_000);
		const replacement: UserMessage["content"] = [{ type: "text", text: "replacement".repeat(40_000) }];
		message.content = replacement;
		message.content.push({ type: "text", text: "pushed".repeat(60_000) });
		await manager.rewriteEntries();
		expect(isColdStringProperty(message.content[1], "text")).toBe(true);
		const copy = track(await manager.persistCopy({ sessionDir: path.join(root, "copy"), suppressBreadcrumb: true }));
		expect(user(copy, id)).not.toBe(message);
		expect(user(copy, id).content).toEqual(message.content);
		// A copy is ordinary data: its own leaves are not paged, and it does not
		// follow the source it was copied from.
		expect(holdsColdString(user(copy, id))).toBe(false);
		if (message.content[0]?.type !== "text") throw new Error("Expected copied text");
		message.content[0].text = "mutated after copy".repeat(25_000);
		expect(user(copy, id).content).not.toEqual(message.content);
		await manager.rewriteEntries();
		const file = manager.getSessionFile()!;
		await manager.close();
		const reopened = track(await SessionManager.open(file, root));
		expect(user(reopened, id).content).toEqual(message.content);
		const retained = user(manager, id);
		manager.releaseRetainedEntries();
		expect(manager.getEntries()).toHaveLength(0);
		expect(retained.content).toEqual(user(reopened, id).content);
		retained.content = "still writable after disposal".repeat(30_000);
		expect(retained.content).toBe("still writable after disposal".repeat(30_000));
	});

	it("keeps one store across reloads, and a message released by a reload stays ordinary data", async () => {
		const stores = new Set<ColdPayloadStore>();
		const adopt = ColdPayloadStore.prototype.adopt;
		const observed = spyOn(ColdPayloadStore.prototype, "adopt").mockImplementation(function (
			this: ColdPayloadStore,
			value: unknown,
		) {
			stores.add(this);
			adopt.call(this, value);
		});
		try {
			const root = directory();
			const manager = track(SessionManager.create(root, root));
			const content = "reload complete history ".repeat(20_000);
			const id = manager.appendMessage({ role: "user", content, timestamp: 1 });
			manager.appendMessage(makeAssistantMessage());
			const kept = manager.appendMessage({ role: "user", content: "tail", timestamp: 2 });
			manager.appendMessage(makeAssistantMessage());
			manager.appendCompaction("summary", undefined, kept, 1000);
			manager.buildSessionContext();
			expect(stores.size).toBe(1);
			const escaped = user(manager, id);
			expect(isColdStringProperty(escaped, "content")).toBe(true);
			const store = [...stores][0]!;
			const written = store.stats.bytesWritten;
			for (let reload = 0; reload < 3; reload++) {
				stores.clear();
				await manager.setSessionFile(manager.getSessionFile()!);
				// The journal reloads as ordinary data under the same store; it is the
				// next build that pages the retired entries again.
				expect(stores.size).toBe(0);
				expect(holdsColdString(user(manager, id))).toBe(false);
				expect(user(manager, id).content).toBe(content);
				// What the previous build paged is still readable, and stays paged until a
				// build keeps it.
				expect(escaped.content).toBe(content);
				manager.buildSessionContext();
				expect([...stores]).toEqual([store]);
				expect(isColdStringProperty(user(manager, id), "content")).toBe(true);
				expect(isColdStringProperty(escaped, "content")).toBe(true);
			}
			expect(store.stats.bytesWritten).toBeGreaterThanOrEqual(written);
		} finally {
			observed.mockRestore();
		}
	});

	it("does not reread old payloads when appending one new entry or rebuilding compacted context", async () => {
		const root = directory();
		const manager = track(SessionManager.create(root, root));
		for (let i = 0; i < 40; i++)
			manager.appendMessage({ role: "user", content: `${i}:` + "x".repeat(80_000), timestamp: i });
		const kept = manager.appendMessage({ role: "user", content: "active", timestamp: 100 });
		manager.appendMessage(makeAssistantMessage());
		manager.appendCompaction("summary", undefined, kept, 1000);
		await manager.flush();
		const read = spyOn(fs, "readSync");
		try {
			manager.appendMessage({ role: "user", content: "next", timestamp: 101 });
			manager.buildSessionContext();
			expect(read).not.toHaveBeenCalled();
		} finally {
			read.mockRestore();
		}
	});

	it("keeps unsaved data recoverable and reports journal storage failure", async () => {
		const root = directory();
		const storage = new FileSessionStorage();
		const manager = track(SessionManager.create(root, root, storage));
		const content = "unsaved".repeat(60_000);
		const id = manager.appendMessage({ role: "user", content, timestamp: 1 });
		expect(user(manager, id).content).toBe(content);
		const failures: Error[] = [];
		manager.onPersistenceError(error => failures.push(error));
		const write = spyOn(storage, "writeLinesSync").mockImplementation(() => {
			throw new Error("synthetic journal ENOSPC");
		});
		const atomic = spyOn(storage, "writeLinesAtomic").mockRejectedValue(new Error("synthetic journal ENOSPC"));
		try {
			manager.appendMessage(makeAssistantMessage());
			expect(failures.some(error => error.message.includes("synthetic journal ENOSPC"))).toBe(true);
			await expect(manager.flush()).rejects.toThrow("synthetic journal ENOSPC");
			expect(user(manager, id).content).toBe(content);
		} finally {
			write.mockRestore();
			atomic.mockRestore();
		}
		await manager.recoverPersistenceFromCurrentState();
		const file = manager.getSessionFile()!;
		await manager.close();
		const reopened = track(await SessionManager.open(file, root));
		expect(user(reopened, id).content).toBe(content);
	});

	it("rewrites the whole journal from paged history with nothing left open", async () => {
		for (const failing of [false, true]) {
			const root = directory();
			const storage = new FileSessionStorage();
			const manager = track(SessionManager.create(root, root, storage));
			const ids: string[] = [];
			for (let i = 0; i < 300; i++)
				ids.push(
					manager.appendMessage({ role: "user", content: `entry ${i} ` + "x".repeat(20_000), timestamp: i }),
				);
			const kept = manager.appendMessage({ role: "user", content: "tail", timestamp: 1000 });
			manager.appendMessage(makeAssistantMessage());
			manager.appendCompaction("summary", undefined, kept, 1000);
			// The compaction retires the 300 entries; the build pages them.
			manager.buildSessionContext();
			expect(holdsColdString(user(manager, ids[0]!))).toBe(true);
			const write = failing
				? spyOn(storage, "writeLinesAtomic").mockRejectedValue(new Error("synthetic journal ENOSPC"))
				: undefined;
			try {
				await manager.rewriteEntries().catch(() => {});
			} finally {
				write?.mockRestore();
			}
			// The rewrite read every retired string back and still wrote the whole file.
			for (const id of ids) expect(user(manager, id).content.length).toBeGreaterThan(20_000);
			expect(user(manager, kept).content).toBe("tail");
			const file = manager.getSessionFile()!;
			await manager.close().catch(() => {});
			const reopened = track(await SessionManager.open(file, root));
			expect(user(reopened, ids[299]!).content).toBe(`entry 299 ` + "x".repeat(20_000));
			expect(reopened.getEntries().length).toBe(303);
		}
	});
});
