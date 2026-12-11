import { expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

const draft: AssistantMessage = {
	role: "assistant",
	content: [{ type: "text", text: "Draft the advisor replaced" }],
	api: "anthropic-messages",
	provider: "anthropic",
	model: "claude-sonnet-4-5",
	stopReason: "stop",
	usage: {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	timestamp: 2,
};

// A session's first reply can be replaced, and its rewrite interrupted before any assistant `message`
// lands: the draft is then the only reply the session has, and it must reach disk like one.
it("writes a session whose only reply is a replaced draft to disk", async () => {
	using tempDir = TempDir.createSync("@pi-replaced-draft-on-disk-");
	const session = SessionManager.create(tempDir.path(), tempDir.path());
	session.appendMessage({ role: "user", content: "question", timestamp: 1 });
	session.appendReplacedDraft(draft);
	await session.flush();
	const file = session.getSessionFile();
	if (!file) throw new Error("Expected a session file path");
	expect(session.isSessionOnDisk()).toBe(true);
	await session.close();

	const opened = await SessionManager.open(file, tempDir.path());
	try {
		expect(opened.getEntries().map(entry => entry.type)).toContain("replaced_draft");
	} finally {
		await opened.close();
	}
});
