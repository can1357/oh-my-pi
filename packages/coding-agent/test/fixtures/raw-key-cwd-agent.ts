import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";

// This child owns process cwd. Its parent only receives results from the real listing and resume consumers.
const launchCwd = process.cwd();
const root = process.argv[2];
const adopt = process.argv[3] === "true";
const recordedCwd = path.join(launchCwd, "recorded-project");
await fs.mkdir(recordedCwd, { recursive: true });
const storage = new MemorySessionStorage();
const bucket = path.relative(launchCwd, path.join(root, "raw-sessions"));
const raw = [bucket, "sub", "..", "raw.jsonl"].join(path.sep);
const absolute = path.resolve(raw);
const intendedDir = path.dirname(absolute);
const rawId = "019ea530-5e55-7000-8000-00000000a301";
const siblingId = "019ea530-5e55-7000-8000-00000000a302";
const body = (id: string, content: string): string =>
	`${JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id, cwd: recordedCwd, timestamp: "2026-12-01T00:00:00.000Z" })}\n${JSON.stringify({ type: "message", id: "u1", parentId: null, timestamp: "2026-12-01T00:00:01.000Z", message: { role: "user", content, timestamp: 1 } })}\n`;
const siblingBody = body(siblingId, "absolute sibling question");
await storage.writeText(raw, body(rawId, "raw question"));
await storage.writeText(absolute, siblingBody);
const manager = SessionManager.create(launchCwd, path.join(root, "launch-sessions"), storage);
const texts = (messages: readonly AgentMessage[]): string[] =>
	messages.flatMap(message =>
		message.role === "user" && typeof message.content === "string" ? [message.content] : [],
	);
try {
	await manager.setSessionFile(raw);
	if (adopt) {
		const snapshot = manager.captureState();
		await manager.setSessionFile(absolute);
		manager.restoreState(snapshot);
		manager.setCwdWithoutRelocation(launchCwd);
	}
	process.chdir(recordedCwd);
	if (adopt) manager.adoptRecordedCwd();
	const adoptedKey = manager.getSessionFile();
	const adoptedCwd = manager.getCwd();
	const leaf = manager.appendMessage({ role: "user", content: "raw follow-up", timestamp: Date.now() });
	await manager.flush();
	manager.createBranchedSession(leaf, { trigger: "edit" });
	const forkId = manager.getSessionId();
	await manager.flush();
	await manager.newSession();
	const freshId = manager.getSessionId();
	manager.appendMessage({ role: "user", content: "new question", timestamp: Date.now() });
	await manager.flush();
	const listed = await SessionManager.list(recordedCwd, intendedDir, storage);
	const readListed = async (id: string): Promise<string[] | null> => {
		const found = listed.find(session => session.id === id);
		if (!found) return null;
		const reopened = await SessionManager.open(found.path, undefined, storage, { suppressBreadcrumb: true });
		try {
			return texts(reopened.buildSessionContext().messages);
		} finally {
			await reopened.close();
		}
	};
	const reopenedRaw = await SessionManager.open(raw, undefined, storage, { suppressBreadcrumb: true });
	let rawMessages: string[];
	try {
		rawMessages = texts(reopenedRaw.buildSessionContext().messages);
	} finally {
		await reopenedRaw.close();
	}
	process.stdout.write(
		JSON.stringify({
			adoptedKey,
			raw,
			adoptedCwd,
			recordedCwd,
			forkMessages: await readListed(forkId),
			freshMessages: await readListed(freshId),
			rawMessages,
			siblingBody: await storage.readText(absolute),
			expectedSiblingBody: siblingBody,
		}),
	);
} finally {
	await manager.close();
}
