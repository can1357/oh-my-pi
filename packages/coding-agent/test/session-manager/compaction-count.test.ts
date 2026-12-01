import { describe, expect, it } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { assistantMsg, userMsg } from "../utilities";

describe("SessionManager.getCompactionCount", () => {
	it("counts the active branch's compactions as it grows and as the leaf moves", () => {
		const session = SessionManager.inMemory();
		const first = session.appendMessage(userMsg("prompt 1"));
		session.appendMessage(assistantMsg("reply 1"));
		expect(session.getCompactionCount()).toBe(0);

		session.appendCompaction("summary 1", undefined, first, 1000);
		const second = session.appendMessage(userMsg("prompt 2"));
		session.appendCompaction("summary 2", undefined, second, 1000);
		expect(session.getCompactionCount()).toBe(2);

		// Rewound above both compactions: the branch shown never compacted.
		session.branch(first);
		expect(session.getCompactionCount()).toBe(0);
		session.appendMessage(assistantMsg("reply 1, again"));
		expect(session.getCompactionCount()).toBe(0);

		// Back between them, then growing past a new one.
		session.branch(second);
		expect(session.getCompactionCount()).toBe(1);
		session.appendCompaction("summary 3", undefined, second, 1000);
		expect(session.getCompactionCount()).toBe(2);
	});
});
