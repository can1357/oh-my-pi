import { describe, expect, it } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { liveAfterGc } from "../helpers/gc";
import { assistantMsg, userMsg } from "../utilities";

describe("SessionManager compaction tracking", () => {
	it("keeps the count and latest compaction in sync as the branch grows and the leaf moves", () => {
		const session = SessionManager.inMemory();
		const first = session.appendMessage(userMsg("prompt 1"));
		session.appendMessage(assistantMsg("reply 1"));
		expect(session.getCompactionCount()).toBe(0);

		const original = session.appendCompaction("summary 1", undefined, first, 1000);
		const second = session.appendMessage(userMsg("prompt 2"));
		const latest = session.appendCompaction("summary 2", undefined, second, 1000);
		expect(session.getCompactionCount()).toBe(2);
		expect(session.getLatestCompaction()?.id).toBe(latest);

		// Rewound above both compactions: the branch shown never compacted.
		session.branch(first);
		expect(session.getLatestCompaction()).toBeNull();
		expect(session.getCompactionCount()).toBe(0);
		session.appendMessage(assistantMsg("reply 1, again"));
		expect(session.getCompactionCount()).toBe(0);

		// Back between them, then growing past a new one.
		session.branch(second);
		expect(session.getCompactionCount()).toBe(1);
		expect(session.getLatestCompaction()?.id).toBe(original);
		const sibling = session.appendCompaction("summary 3", undefined, second, 1000);
		expect(session.getLatestCompaction()?.id).toBe(sibling);
		expect(session.getCompactionCount()).toBe(2);
	});

	it("releases transcript entries after disposal even when compaction counts were queried", async () => {
		const session = SessionManager.inMemory();
		const refs = Array.from({ length: 8 }, (_, index) => {
			const id = session.appendMessage(userMsg(`prompt ${index}`));
			const entry = session.getEntries().find(entry => entry.id === id);
			if (!entry) throw new Error("Missing appended entry");
			return new WeakRef(entry);
		});
		expect(session.getCompactionCount()).toBe(0);
		session.releaseRetainedEntries();
		expect(await liveAfterGc(refs)).toBeLessThanOrEqual(1);
		expect(session.getEntries()).toHaveLength(0);
	});
});
