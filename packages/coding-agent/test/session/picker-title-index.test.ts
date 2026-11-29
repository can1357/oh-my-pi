import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { closeTranscriptIndex, syncTranscriptIndex } from "@oh-my-pi/pi-coding-agent/session/transcript-index";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { listPanelPastSessions } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/panel-sessions";
import { getConfigRootDir, removeSyncWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { makeAssistantMessage } from "../session-manager/helpers";

/**
 * The resume picker opens on rows built from history.db titles, before any
 * session file is read, then completes with the full scan, which backfills
 * the titles the index lacks.
 */
describe("resume picker title index", () => {
	let testAgentDir: string;
	let cwd: string;
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;

	beforeEach(() => {
		testAgentDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-picker-titles-"));
		cwd = path.join(testAgentDir, "cwd");
		fs.mkdirSync(cwd, { recursive: true });
		setAgentDir(testAgentDir);
	});

	afterEach(() => {
		// Windows cannot delete the open history.db.
		closeSessionIndex();
		closeTranscriptIndex();
		if (originalAgentDir) {
			setAgentDir(originalAgentDir);
		} else {
			setAgentDir(path.join(getConfigRootDir(), "agent"));
			delete process.env.PI_CODING_AGENT_DIR;
		}
		removeSyncWithRetries(testAgentDir);
	});

	async function createSession(title?: string): Promise<string> {
		const session = SessionManager.create(cwd);
		session.appendMessage({ role: "user", content: `prompt for ${title ?? "untitled"}`, timestamp: 1 });
		if (title) await session.setSessionName(title, "user");
		session.appendMessage(makeAssistantMessage());
		await session.flush();
		const file = session.getSessionFile();
		if (!file) throw new Error("session did not materialize");
		await session.close();
		return file;
	}

	it("lists indexed titles without reading session files, then completes with the full scan", async () => {
		const titled = await createSession("Indexed title");
		const untitled = await createSession();
		// Unreadable now: only the index can still name this session.
		fs.truncateSync(titled, 0);

		const listing = await SessionManager.listForPicker(cwd);

		expect(listing.sessions.map(session => [session.path, session.title])).toEqual([[titled, "Indexed title"]]);
		expect((await listing.complete).map(session => session.path)).toEqual([untitled]);
	});

	it("groups a cold All projects row under its real hyphenated directory before the title scan completes", async () => {
		cwd = path.join(cwd, "design-system");
		fs.mkdirSync(cwd);
		const titled = await createSession("Draft guidelines");
		await syncTranscriptIndex();
		// Only the indexed header can supply the original cwd at first paint.
		fs.truncateSync(titled, 0);
		const listing = await SessionManager.listAllForPicker();
		expect(listing.sessions.find(row => row.path === titled)?.cwd).toBe(cwd);
		expect(await listing.complete).toEqual([]);
	});

	it("reads a real project header for the first All projects rows when no transcript index exists", async () => {
		const titled = await createSession("Draft guidelines");
		const listing = await SessionManager.listAllForPicker();
		const row = listing.sessions.find(row => row.path === titled);
		expect(row?.cwd).toBe(cwd);
		expect(row?.size).toBe(fs.statSync(titled).size);
		await listing.complete;
	});

	it("backfills header titles the index lacks, so the next listing starts with them", async () => {
		const sessionDir = SessionManager.getDefaultSessionDir(cwd);
		fs.mkdirSync(sessionDir, { recursive: true });
		const id = Bun.randomUUIDv7();
		const legacy = path.join(sessionDir, `2024-01-01T00-00-00-000Z_${id}.jsonl`);
		const header = { type: "session", version: 4, id, timestamp: "2024-01-01T00:00:00.000Z", cwd, title: "Legacy" };
		fs.writeFileSync(legacy, `${JSON.stringify(header)}\n`);

		// Nothing indexed: the first listing reads the recent header.
		const first = await SessionManager.listForPicker(cwd);
		expect(first.sessions.map(session => session.title)).toEqual(["Legacy"]);
		await first.complete;

		fs.truncateSync(legacy, 0);
		const second = await SessionManager.listForPicker(cwd);
		expect(second.sessions.map(session => [session.path, session.title, session.created.toISOString()])).toEqual([
			[legacy, "Legacy", "2024-01-01T00:00:00.000Z"],
		]);
	});

	it("leaves side panel chats out of both picker passes and out of --continue", async () => {
		const terminal = await createSession("Terminal chat");
		process.env.PI_SESSION_ORIGIN = "chrome";
		try {
			await createSession("Panel chat");
		} finally {
			delete process.env.PI_SESSION_ORIGIN;
		}

		const listing = await SessionManager.listForPicker(cwd);
		expect(listing.sessions.map(session => session.path)).toEqual([terminal]);
		expect((await listing.complete).map(session => session.path)).toEqual([terminal]);
		const resumed = await SessionManager.continueRecent(cwd);
		expect(resumed.getSessionFile()).toBe(terminal);
		await resumed.close();
	});

	it("lists only side panel chats as the panel's past sessions, newest first", async () => {
		await createSession("Terminal chat");
		process.env.PI_SESSION_ORIGIN = "chrome";
		let older: string;
		let newer: string;
		try {
			older = await createSession("Find my orders");
			newer = await createSession("Compare prices");
		} finally {
			delete process.env.PI_SESSION_ORIGIN;
		}
		fs.utimesSync(older, new Date(1_000_000), new Date(1_000_000));

		const past = await listPanelPastSessions([cwd]);
		expect(past.map(session => [session.path, session.title, session.cwd])).toEqual([
			[newer, "Compare prices", cwd],
			[older, "Find my orders", cwd],
		]);
	});
});
