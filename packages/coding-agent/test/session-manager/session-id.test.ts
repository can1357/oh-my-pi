import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { writeJsonl } from "../helpers/session-dirs-3";

const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function uuidV7SessionId(session: SessionManager): string {
	const sessionId = session.getSessionId();
	expect(sessionId).toMatch(UUID_V7_RE);
	expect(session.getHeader()?.id).toBe(sessionId);
	return sessionId;
}

describe("SessionManager session ids", () => {
	it("mints a fresh UUIDv7 header id on create, newSession, and branch", async () => {
		const session = SessionManager.inMemory();
		const ids = [uuidV7SessionId(session)];
		await session.newSession();
		ids.push(uuidV7SessionId(session));
		session.createBranchedSession(session.appendMessage({ role: "user", content: "hello", timestamp: 1 }), "rewind");
		ids.push(uuidV7SessionId(session));
		expect(new Set(ids).size).toBe(3);
	});

	it("mints a UUIDv7 when forking a persisted session, linking the parent", async () => {
		using tempDir = TempDir.createSync("@pi-session-id-fork-");
		const session = SessionManager.create(tempDir.path(), tempDir.path());
		session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		await session.flush();
		const firstId = uuidV7SessionId(session);
		expect(await session.fork()).toBeTruthy();
		expect(uuidV7SessionId(session)).not.toBe(firstId);
		expect(session.getHeader()?.parentSession).toBe(firstId);
	});

	it("preserves existing session ids when reopening a saved session", async () => {
		using tempDir = TempDir.createSync("@pi-session-id-open-");
		const file = await writeJsonl(path.join(tempDir.path(), "existing.jsonl"), [
			{ type: "session", id: "existing-session-id", timestamp: new Date().toISOString(), cwd: tempDir.path() },
		]);
		const session = await SessionManager.open(file, tempDir.path());
		expect(session.getSessionId()).toBe("existing-session-id");
		expect(session.getHeader()?.id).toBe("existing-session-id");
	});
});
