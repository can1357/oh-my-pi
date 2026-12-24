import { describe, expect, it } from "bun:test";
import { journalCompletion } from "@oh-my-pi/pi-coding-agent/session/model-usage-journal";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { assistantMsg, userMsg } from "../utilities";

/** Three answered turns: [prompt, reply] ids per turn. */
function threeTurns(session: SessionManager): [string, string][] {
	return [1, 2, 3].map(turn => [
		session.appendMessage(userMsg(`prompt ${turn}`)),
		session.appendMessage(assistantMsg(`reply ${turn}`)),
	]);
}

describe("SessionManager.getTreePosition", () => {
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

	it("stays on the branch of a usage record the next prompt was sent from", () => {
		const session = SessionManager.inMemory();
		session.appendMessage(userMsg("prompt 1"));
		const fork = session.appendMessage(assistantMsg("reply 1"));
		journalCompletion(session, { purpose: "title" })?.(assistantMsg("a title"));
		const usage = session.getLeafId()!;
		expect(usage).not.toBe(fork);
		session.appendMessage(userMsg("prompt 2"));
		session.appendMessage(assistantMsg("reply 2"));

		session.branch(fork);
		for (const turn of [3, 4]) {
			session.appendMessage(userMsg(`prompt ${turn}`));
			session.appendMessage(assistantMsg(`reply ${turn}`));
		}

		// Esc Esc on prompt 2 moves the leaf to its parent, the usage record.
		session.branch(usage);
		const position = { branch: { index: 1, count: 2 }, ahead: 1 };
		expect(session.getTreePosition()).toEqual(position);
		// A record saved there afterwards has no turns below it and changes nothing.
		journalCompletion(session, { purpose: "recap" })?.(assistantMsg("a recap"));
		expect(session.getLeafId()).not.toBe(usage);
		expect(session.getTreePosition()).toEqual(position);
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
