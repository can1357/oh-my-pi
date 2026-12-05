import { describe, expect, it, spyOn } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { assistantMsg, userMsg } from "../utilities";

/** Appends alternating user/assistant messages; returns their ids. */
function appendAlternating(session: SessionManager, ...texts: string[]): string[] {
	return texts.map((text, i) => session.appendMessage(i % 2 === 0 ? userMsg(text) : assistantMsg(text)));
}

describe("SessionManager append and tree traversal", () => {
	it("chains parentIds, advances the leaf, walks root-to-entry branches, and starts empty", () => {
		const session = SessionManager.inMemory();
		expect(session.getLeafId()).toBeNull();
		expect(session.getLeafEntry()).toBeUndefined();
		expect(session.getBranch()).toEqual([]);
		expect(session.getTree()).toEqual([]);
		expect(session.getEntry("nonexistent")).toBeUndefined();

		const id1 = session.appendMessage(userMsg("first"));
		const id2 = session.appendMessage(assistantMsg("second"));
		expect(session.getLeafEntry()?.id).toBe(id2);
		const id3 = session.appendThinkingLevelChange("high");
		expect(session.getLeafId()).toBe(id3);

		const entries = session.getEntries();
		expect(entries.map(e => [e.id, e.parentId])).toEqual([
			[id1, null],
			[id2, id1],
			[id3, id2],
		]);
		expect(session.getBranch().map(e => e.id)).toEqual([id1, id2, id3]);
		expect(session.getBranch(id2).map(e => e.id)).toEqual([id1, id2]);
		expect(session.getEntry(id1)).toMatchObject({ type: "message", message: { content: "first" } });
		expect(session.getEntry(id2)).toMatchObject({ type: "message", message: { content: [{ text: "second" }] } });
	});

	it("appendCompaction integrates into tree", () => {
		const session = SessionManager.inMemory();
		const [id1, id2] = appendAlternating(session, "1", "2");
		const compactionId = session.appendCompaction("summary", undefined, id1, 1000);
		const id3 = session.appendMessage(userMsg("3"));

		expect(session.getEntry(compactionId)).toMatchObject({
			type: "compaction",
			parentId: id2,
			firstKeptEntryId: id1,
		});
		expect(session.getEntry(compactionId)).toMatchObject({ summary: "summary", tokensBefore: 1000 });
		expect(session.getEntry(id3)!.parentId).toBe(compactionId);
	});

	it("returns deep branch paths without quadratic unshift work", () => {
		const session = SessionManager.inMemory();
		const ids = Array.from({ length: 1000 }, (_, i) => session.appendMessage(userMsg(`message-${i}`)));

		const unshift = spyOn(Array.prototype, "unshift");
		try {
			expect(session.getBranch().map(entry => entry.id)).toEqual(ids);
			expect(unshift).not.toHaveBeenCalled();
		} finally {
			unshift.mockRestore();
		}
	});

	it("builds the tree with siblings and nested branches; appends after branch() hang off the branch point", () => {
		const session = SessionManager.inMemory();
		// Main: 1 -> 2 -> 3 -> 4; branch 2 -> 5 -> 6; branch 5 -> 7; branch 2 -> 8
		const [id1, id2, id3, id4] = appendAlternating(session, "1", "2", "3", "4");
		session.branch(id2);
		expect(session.getLeafId()).toBe(id2);
		const [id5, id6] = appendAlternating(session, "5", "6");
		expect(session.getEntry(id5)!.parentId).toBe(id2);
		session.branch(id5);
		const id7 = session.appendMessage(userMsg("7"));
		session.branch(id2);
		const id8 = session.appendMessage(userMsg("8"));

		const tree = session.getTree();
		expect(tree.map(root => root.entry.id)).toEqual([id1]);
		const node2 = tree[0].children[0];
		expect(node2.entry.id).toBe(id2);
		expect(node2.children.map(c => c.entry.id).sort()).toEqual([id3, id5, id8].sort());
		const childIds = (id: string) => node2.children.find(c => c.entry.id === id)!.children.map(c => c.entry.id);
		expect(childIds(id3)).toEqual([id4]);
		expect(childIds(id5).sort()).toEqual([id6, id7].sort());
		expect(childIds(id8)).toEqual([]);
		// Context replays only the current (root-to-leaf) branch.
		const { messages } = session.buildSessionContext();
		expect(messages).toMatchObject([{ content: "1" }, { content: [{ text: "2" }] }, { content: "8" }]);
	});

	it("branchWithSummary inserts branch summary and advances leaf", () => {
		const session = SessionManager.inMemory();
		const [id1] = appendAlternating(session, "1", "2", "3");

		const summaryId = session.branchWithSummary(id1, "Summary of abandoned work");
		expect(session.getLeafId()).toBe(summaryId);
		expect(session.getEntries().find(e => e.type === "branch_summary")).toMatchObject({
			parentId: id1,
			summary: "Summary of abandoned work",
		});
	});

	it.each([
		["branch", (s: SessionManager) => s.branch("nonexistent")],
		["branchWithSummary", (s: SessionManager) => s.branchWithSummary("nonexistent", "summary")],
		["createBranchedSession", (s: SessionManager) => s.createBranchedSession("nonexistent", "rewind")],
	])("%s throws for non-existent entry", (_name, act) => {
		const session = SessionManager.inMemory();
		session.appendMessage(userMsg("hello"));
		expect(() => act(session)).toThrow("Entry nonexistent not found");
	});
});

describe("createBranchedSession", () => {
	it("keeps only the root-to-leaf path, including across branches", () => {
		const session = SessionManager.inMemory();
		// 1 -> 2 -> 3 -> 4; branch 2 -> 5 -> 6
		const [id1, id2] = appendAlternating(session, "1", "2", "3", "4");
		session.branch(id2);
		const [id5, id6] = appendAlternating(session, "5", "6");

		expect(session.createBranchedSession(id6, "rewind")).toBeUndefined();
		expect(session.getEntries().map(e => e.id)).toEqual([id1, id2, id5, id6]);
		session.createBranchedSession(id2, "rewind");
		expect(session.getEntries().map(e => e.id)).toEqual([id1, id2]);
	});

	it("preserves the session title when creating a branch", async () => {
		const session = SessionManager.inMemory();
		const leafId = session.appendMessage(userMsg("hello"));
		await session.setSessionName("new-ds", "user");

		session.createBranchedSession(leafId, "rewind");

		expect(session.getSessionName()).toBe("new-ds");
		expect(session.titleSource).toBe("user");
		expect(await session.setSessionName("automatic", "auto")).toBe(false);
		expect(session.getSessionName()).toBe("new-ds");
	});
});
