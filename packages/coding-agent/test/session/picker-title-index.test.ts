import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseSessionFileName } from "@oh-my-pi/pi-coding-agent/session/session-header-id";
import { resolveResumeTarget } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { syncTranscriptIndex } from "@oh-my-pi/pi-coding-agent/session/transcript-index";
import { listPanelPastSessions } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/panel-sessions";
import { useTempAgentDir } from "../helpers/session-dirs-3";
import { makeAssistantMessage } from "../session-manager/helpers";

/**
 * The resume picker opens on rows built from history.db titles, before any session file is read,
 * then completes with the full scan, which backfills the titles the index lacks.
 */
describe("resume picker title index", () => {
	const dirs = useTempAgentDir("omp-picker-titles-");

	async function createSession(title?: string, cwd = dirs.cwd): Promise<string> {
		const session = SessionManager.create(cwd);
		session.appendMessage({ role: "user", content: `prompt for ${title ?? "untitled"}`, timestamp: 1 });
		if (title) await session.setSessionName(title, "user");
		session.appendMessage(makeAssistantMessage());
		await session.flush();
		const file = session.getSessionFile()!;
		await session.close();
		return file;
	}

	it("lists indexed titles without reading session files, then completes with the full scan", async () => {
		const titled = await createSession("Indexed title");
		const untitled = await createSession();
		// Unreadable now: only the index can still name this session.
		fs.truncateSync(titled, 0);
		const listing = await SessionManager.listForPicker(dirs.cwd);
		expect(listing.sessions.map(session => [session.path, session.title])).toEqual([[titled, "Indexed title"]]);
		expect((await listing.complete).map(session => session.path)).toEqual([untitled]);
	});

	it("groups a cold All projects row under its real hyphenated directory before the title scan completes", async () => {
		const cwd = path.join(dirs.cwd, "design-system");
		fs.mkdirSync(cwd);
		const titled = await createSession("Draft guidelines", cwd);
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
		expect(listing.sessions.find(row => row.path === titled)).toMatchObject({
			cwd: dirs.cwd,
			size: fs.statSync(titled).size,
		});
		await listing.complete;
	});

	it("backfills header titles the index lacks, so the next listing starts with them", async () => {
		const sessionDir = SessionManager.getDefaultSessionDir(dirs.cwd);
		fs.mkdirSync(sessionDir, { recursive: true });
		const id = Bun.randomUUIDv7();
		const legacy = path.join(sessionDir, `2024-01-01T00-00-00-000Z_${id}.jsonl`);
		const timestamp = "2024-01-01T00:00:00.000Z";
		fs.writeFileSync(
			legacy,
			`${JSON.stringify({ type: "session", version: 4, id, timestamp, cwd: dirs.cwd, title: "Legacy" })}\n`,
		);

		// Nothing indexed: the first listing reads the recent header.
		const first = await SessionManager.listForPicker(dirs.cwd);
		expect(first.sessions.map(session => session.title)).toEqual(["Legacy"]);
		await first.complete;

		fs.truncateSync(legacy, 0);
		const second = await SessionManager.listForPicker(dirs.cwd);
		expect(second.sessions.map(session => [session.path, session.title, session.created.toISOString()])).toEqual([
			[legacy, "Legacy", timestamp],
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
		const listing = await SessionManager.listForPicker(dirs.cwd);
		expect(listing.sessions.map(session => session.path)).toEqual([terminal]);
		expect((await listing.complete).map(session => session.path)).toEqual([terminal]);
		const resumed = await SessionManager.continueRecent(dirs.cwd);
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

		const past = await listPanelPastSessions([dirs.cwd]);
		expect(past.map(session => [session.path, session.title, session.cwd])).toEqual([
			[newer, "Compare prices", dirs.cwd],
			[older, "Find my orders", dirs.cwd],
		]);
	});

	it("still resumes a side panel chat by explicit id, from its project and from another", async () => {
		process.env.PI_SESSION_ORIGIN = "chrome";
		let panel: string;
		try {
			panel = await createSession("Panel chat");
		} finally {
			delete process.env.PI_SESSION_ORIGIN;
		}
		const id = parseSessionFileName(panel)?.id;
		if (!id) throw new Error("session file name records no id");

		expect((await resolveResumeTarget(id, dirs.cwd))?.session.path).toBe(panel);
		const elsewhere = path.join(dirs.dir, "elsewhere");
		fs.mkdirSync(elsewhere);
		expect((await resolveResumeTarget(id, elsewhere))?.session.path).toBe(panel);
	});
});
