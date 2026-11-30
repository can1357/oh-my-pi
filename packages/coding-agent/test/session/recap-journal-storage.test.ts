/**
 * The idle recap journal under each session store. A session journals its recaps in history.db, which the
 * archive prelude's `recaps()` view and a resumed session's recap line read, whichever store keeps the session:
 * file storage and `SqlSessionStorage` on SQLite. File storage is the control. An in-memory session journals none.
 *
 * PostgreSQL and MySQL take the same class-check branch; upstream's SQL tests intentionally use no live database
 * (or environment database URL) in CI, so the SQLite row is the regression test for this condition.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { createArchivePrelude } from "@oh-my-pi/pi-coding-agent/archive/prelude-definition";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import { listSessionRecaps } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { SQL } from "bun";
import { useTempAgentDir } from "../helpers/session-dirs-3";
import { makeAssistantMessage } from "../session-manager/helpers";

const RECAP = "Fixed the login form validation; its tests pass.";
const dirs = useTempAgentDir("omp-recap-journal-");
let sqliteClient: SQL | undefined;

beforeEach(() => HistoryStorage.close());
afterEach(async () => {
	HistoryStorage.close();
	await sqliteClient?.end();
	sqliteClient = undefined;
});

describe("the idle recap journal", () => {
	it.each<{ name: string; journals: boolean; open: () => Promise<SessionManager> }>([
		{
			name: "a file-stored session",
			journals: true,
			open: async () => SessionManager.create(dirs.cwd, undefined, new FileSessionStorage()),
		},
		{
			name: "a session in SqlSessionStorage on SQLite",
			journals: true,
			open: async () => {
				sqliteClient = new SQL(`sqlite://${path.join(dirs.dir, "s.db")}`);
				return SessionManager.create(dirs.cwd, undefined, await SqlSessionStorage.create({ client: sqliteClient }));
			},
		},
		{
			name: "an in-memory session, even on a file store",
			journals: false,
			open: async () => SessionManager.inMemory(dirs.cwd, new FileSessionStorage()),
		},
		{
			name: "a session kept in a memory store",
			journals: false,
			open: async () => SessionManager.create(dirs.cwd, path.join(dirs.dir, "sessions"), new MemorySessionStorage()),
		},
	])("journals and lists in archive.recaps() the recap of $name only if it persists", async ({ journals, open }) => {
		const manager = await open();
		manager.appendMessage({ role: "user", content: "fix the login form", timestamp: Date.now() });
		manager.appendMessage(makeAssistantMessage());
		await manager.flush();
		manager.recordRecap(RECAP);
		const journal = listSessionRecaps({ sessionIds: [manager.getSessionId()] }).map(recap => recap.recap);
		await manager.close();
		const session = { cwd: dirs.cwd, settings: Settings.isolated() } as unknown as ToolSession;
		const result = await createArchivePrelude(session).invoke({ action: "recaps" }, {
			session,
			toolCallId: "recap-journal",
		} as never);
		const listed = (result.details as Array<{ text: string }>).map(recap => recap.text);
		const expected = journals ? [RECAP] : [];
		expect({ journal, listed }).toEqual({ journal: expected, listed: expected });
	});
});
