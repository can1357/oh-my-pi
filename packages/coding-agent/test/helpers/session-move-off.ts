import * as fs from "node:fs/promises";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

/** Has another writer replace the saved session's file, so its next write moves the conversation to a new file and id. */
export async function moveOffSessionFile(manager: SessionManager): Promise<void> {
	await manager.ensureOnDisk();
	const file = manager.getSessionFile();
	if (!file) throw new Error("Expected a saved session");
	await fs.writeFile(file, "another writer's file\n");
	await manager.rewriteEntries();
	if (manager.getSessionFile() === file) throw new Error("Expected the session to move off its file");
}
