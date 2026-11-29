import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

function unansweredSession(tempDir: TempDir): SessionManager {
	const session = SessionManager.create(tempDir.path(), tempDir.path());
	session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
	return session;
}

describe("SessionManager draft", () => {
	it("is consumed once, and saving an empty string clears it", async () => {
		using tempDir = TempDir.createSync("@pi-session-draft-");
		const session = unansweredSession(tempDir);
		await session.saveDraft("stale");
		await session.saveDraft("");
		expect(await session.consumeDraft()).toBeNull();
		await session.saveDraft("unsent text");
		expect(await session.consumeDraft()).toBe("unsent text");
		expect(await session.consumeDraft()).toBeNull();
	});

	it("forces the session onto disk and lives in the artifacts dir so dropSession cleans it", async () => {
		using tempDir = TempDir.createSync("@pi-session-draft-");
		// Unanswered: without ensureOnDisk no session file exists and --resume could never reach the draft.
		const session = unansweredSession(tempDir);
		await session.saveDraft("queued for next time");
		const sessionFile = session.getSessionFile()!;
		const draft = path.join(session.getArtifactsDir()!, "draft.txt");
		expect(fs.existsSync(sessionFile)).toBe(true);
		expect(fs.existsSync(draft)).toBe(true);
		await session.dropSession(sessionFile);
		expect(fs.existsSync(draft)).toBe(false);
	});

	it("is a no-op for in-memory sessions", async () => {
		const session = SessionManager.inMemory();
		await session.saveDraft("ignored");
		expect(await session.consumeDraft()).toBeNull();
	});
});
