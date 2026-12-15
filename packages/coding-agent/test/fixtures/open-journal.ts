import type { SessionManager } from "../../src/session/session-manager";

/** Materialize a manager's journal with one flushed user turn. */
export async function openJournal(manager: SessionManager, content = "before") {
	await manager.ensureOnDisk();
	const file = manager.getSessionFile();
	if (!file) throw new Error("Expected a session journal");
	const id = manager.getSessionId();
	const entryId = manager.appendMessage({ role: "user", content, timestamp: 1 });
	manager.flushSync();
	const original = await Bun.file(file).text();
	return { file, id, entryId, original };
}
