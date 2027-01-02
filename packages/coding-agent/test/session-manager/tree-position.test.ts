import { describe, expect, it } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistantMsg, userMsg } from "../utilities";

/** Three answered turns: [prompt, reply] ids per turn. */
function threeTurns(session: SessionManager): [string, string][] {
	return [1, 2, 3].map(turn => [
		session.appendMessage(userMsg(`prompt ${turn}`)),
		session.appendMessage(assistantMsg(`reply ${turn}`)),
	]);
}

describe("SessionManager.getTreePosition", () => {
	it("keeps the same fork without rereading ancestors when replies extend the tip", () => {
		const session = SessionManager.inMemory();
		const timestamp = "2026-01-01T00:00:00.000Z";
		let ancestorReads = 0;
		session.ingestReplicatedEntry({ type: "message", id: "a", parentId: null, timestamp, message: userMsg("first") });
		session.ingestReplicatedEntry({
			type: "message",
			id: "b",
			get parentId() {
				ancestorReads++;
				return null;
			},
			timestamp,
			message: userMsg("second"),
		});
		const fork = session.getTreePosition();
		expect(fork).toEqual({ branch: { index: 2, count: 2 }, ahead: 0 });
		ancestorReads = 0;
		session.appendMessage(assistantMsg("reply"));
		session.appendCustomEntry("note");
		expect(session.getTreePosition()).toBe(fork);
		expect(ancestorReads).toBe(0);

		// Replication can select the other root's first child without a separate leaf move.
		session.ingestReplicatedEntry({ type: "thinking_level_change", id: "c", parentId: "a", timestamp });
		expect(session.getTreePosition()).toEqual({ branch: { index: 1, count: 2 }, ahead: 0 });
	});

	it("replaces a rewind count with a compaction fork and restores that fork on reload", async () => {
		using dir = TempDir.createSync("omp-tree-position-");
		const session = SessionManager.create(dir.path(), dir.path());
		try {
			const turns = threeTurns(session);
			session.branch(turns[0]![1]);
			expect(session.getTreePosition()).toEqual({ ahead: 2 });
			session.appendCompaction("summary", undefined, turns[0]![0], 1000);
			const fork = { branch: { index: 2, count: 2 }, ahead: 0 };
			expect(session.getTreePosition()).toEqual(fork);
			await session.ensureOnDisk();

			// From the original tip the compaction has no user turn, so it does not count as a sibling.
			session.branch(turns[2]![1]);
			expect(session.getTreePosition()).toBeUndefined();
			await session.setSessionFile(session.getSessionFile()!);
			expect(session.getCompactionCount()).toBe(1);
			session.appendThinkingLevelChange("low");
			expect(session.getTreePosition()).toEqual(fork);
		} finally {
			await session.close();
		}
	});

	it("counts a user turn delivered before its parent when that parent extends the tip", () => {
		const session = SessionManager.inMemory();
		const root = session.appendMessage(userMsg("start"));
		const timestamp = "2026-01-01T00:00:00.000Z";
		session.ingestReplicatedEntry({
			type: "message",
			id: "child",
			parentId: "pending",
			activeLeafId: root,
			timestamp,
			message: userMsg("later"),
		});
		expect(session.getTreePosition()).toBeUndefined();
		session.ingestReplicatedEntry({ type: "thinking_level_change", id: "pending", parentId: root, timestamp });
		expect(session.getTreePosition()).toEqual({ ahead: 1 });
	});

	it("counts the turns a rewind left past the leaf", () => {
		const session = SessionManager.inMemory();
		const turns = threeTurns(session);
		// Esc Esc on the second prompt moves the leaf to the reply before it.
		session.branch(turns[0]![1]);
		expect(session.getTreePosition()).toEqual({ ahead: 2 });
	});

	it("shows the branch at a fork, from either side, and keeps one object while it holds", () => {
		const session = SessionManager.inMemory();
		const turns = threeTurns(session);
		session.branch(turns[0]![1]);
		session.appendMessage(userMsg("prompt 2, asked again"));
		const fork = session.getTreePosition();
		expect(fork).toEqual({ branch: { index: 2, count: 2 }, ahead: 0 });

		// Entries that do not move between branches leave the same position object
		// (the status line compares it by identity).
		session.appendThinkingLevelChange("low");
		expect(session.getTreePosition()).toBe(fork);

		// Back on the older branch's tip: first of two, nothing ahead.
		session.branch(turns[2]![1]);
		expect(session.getTreePosition()).toEqual({ branch: { index: 1, count: 2 }, ahead: 0 });
		// Rewound on it: the deepest fork above stays named alongside the turns ahead.
		session.branch(turns[1]![1]);
		expect(session.getTreePosition()).toEqual({ branch: { index: 1, count: 2 }, ahead: 1 });
	});

	it("has none on a single line, nor for branches without a user turn such as a dropped failed reply", () => {
		const line = SessionManager.inMemory();
		threeTurns(line);
		line.appendThinkingLevelChange("high");
		expect(line.getTreePosition()).toBeUndefined();

		const session = SessionManager.inMemory();
		const prompt = session.appendMessage(userMsg("prompt"));
		session.appendMessage(assistantMsg("failed reply"));
		// Recovery moves the leaf back to the prompt and answers again.
		session.branch(prompt);
		expect(session.getTreePosition()).toBeUndefined();
		session.appendMessage(assistantMsg("retried reply"));
		expect(session.getTreePosition()).toBeUndefined();
	});
});
