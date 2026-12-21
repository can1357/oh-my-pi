import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { getRecentSessions } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { useTempAgentDir, writeJsonl } from "../helpers/session-dirs-3";
import { makeAssistantMessage } from "../session-manager/helpers";

/** Truncating a file leaves the history.db title index as the only source of its name. */
describe("recent sessions title index", () => {
	const dirs = useTempAgentDir("omp-recent-titles-");

	it("resolves a titled session from the index without reading file contents", async () => {
		const session = SessionManager.create(dirs.cwd);
		session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		await session.setSessionName("Indexed title", "user");
		session.appendMessage(makeAssistantMessage());
		await session.flush();
		const sessionFile = session.getSessionFile()!;
		await session.close();
		fs.truncateSync(sessionFile, 0);

		expect(await getRecentSessions(path.dirname(sessionFile))).toMatchObject([
			{ name: "Indexed title", path: sessionFile },
		]);
	});

	it("header-scans unindexed files in mtime order up to the limit, naming untitled ones by first prompt, and backfills the index", async () => {
		const sessionDir = SessionManager.getDefaultSessionDir(dirs.cwd);
		const writeSession = async (timestamp: string, title: string | undefined, prompt: string) => {
			const id = Bun.randomUUIDv7();
			const file = await writeJsonl(path.join(sessionDir, `${timestamp.replace(/[:.]/g, "-")}_${id}.jsonl`), [
				{ type: "session", version: 4, id, timestamp, cwd: dirs.cwd, title },
				{ type: "message", id: "m1", parentId: null, message: { role: "user", content: prompt, timestamp: 1 } },
			]);
			fs.utimesSync(file, new Date(timestamp), new Date(timestamp));
			return file;
		};
		await writeSession("2024-01-01T00:00:00.000Z", "Oldest", "old prompt");
		const middle = await writeSession("2024-02-01T00:00:00.000Z", undefined, "middle prompt");
		const newest = await writeSession("2024-03-01T00:00:00.000Z", "Newest", "new prompt");

		expect(await getRecentSessions(sessionDir, 2)).toMatchObject([
			{ path: newest, name: "Newest" },
			{ path: middle, name: "middle prompt" },
		]);
		fs.truncateSync(newest, 0);
		expect(await getRecentSessions(sessionDir, 1)).toMatchObject([{ path: newest, name: "Newest" }]);
	});
});
