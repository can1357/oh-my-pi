/**
 * Caller-chosen session ids (`--session-id`, RPC `new_session.sessionId`): the id names the new session, and an id
 * that is malformed or that a session already carries is refused before anything changes.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Args } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSessionManager, SessionResolutionError } from "@oh-my-pi/pi-coding-agent/main";
import { handleRpcSessionChange } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	listSessions,
	resolveResumableSession,
	SessionIdError,
} from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { sessionDirForCwd } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { TempDir } from "@oh-my-pi/pi-utils";
import { useTempAgentDir } from "./helpers/session-dirs-3";
import { SYMLINKS_USABLE } from "./helpers/symlink-support";

const ID = "019ea530-5e55-7000-8000-00000000a001";
const OTHER_ID = "019ea530-5e55-7000-8000-00000000a002";

const args = (overrides: Partial<Args>): Args => ({
	messages: [],
	fileArgs: [],
	unknownFlags: new Map(),
	unrecognizedFlags: [],
	invalidFlagValues: [],
	...overrides,
});
const stubSettings = { get: () => undefined } as unknown as Settings;

let temp: TempDir;
let cwd: string;
let sessionDir: string;
const opened: SessionManager[] = [];

beforeEach(() => {
	temp = TempDir.createSync("omp-session-explicit-id-");
	cwd = temp.path();
	sessionDir = path.join(cwd, "sessions");
});

afterEach(async () => {
	for (const manager of opened.splice(0)) await manager.close();
	vi.restoreAllMocks();
	temp.removeSync();
});

/** Saves one turn in `manager` and gives up its ownership lease, as an exited process would. */
async function persistAndClose(manager: SessionManager): Promise<string> {
	manager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
	await manager.rewriteEntries();
	await manager.close();
	return manager.getSessionFile()!;
}

async function launch(overrides: Partial<Args>): Promise<SessionManager> {
	const manager = await createSessionManager(args({ sessionDir, ...overrides }), cwd, stubSettings);
	if (!manager) throw new Error("expected a session manager");
	opened.push(manager);
	return manager;
}

/** Writes a saved session `name` in `dir` whose header carries `id`, with `content` as its title and one turn. */
async function savedSession(dir: string, name: string, id: string, content = name): Promise<string> {
	const file = path.join(dir, name);
	await Bun.write(
		file,
		`${serializeTitleSlot({ title: content, updatedAt: "2025-02-01T00:00:00Z" })}${[
			{ type: "session", version: 3, id, timestamp: "2025-02-01T00:00:00Z", cwd },
			{
				type: "message",
				id: "00000001",
				parentId: null,
				timestamp: "2025-02-01T00:00:01Z",
				message: { role: "user", content, timestamp: 1 },
			},
		]
			.map(entry => JSON.stringify(entry))
			.join("\n")}\n`,
	);
	return file;
}

describe("--session-id", () => {
	it("starts a new session under an unused id, and opens it when launched with the id again", async () => {
		const file = await persistAndClose(await launch({ sessionId: ID }));
		expect(path.basename(file)).toEndWith(`_${ID}.jsonl`);

		const parsed = args({ sessionDir, sessionId: ID });
		const reopened = await createSessionManager(parsed, cwd, stubSettings);
		if (reopened) opened.push(reopened);
		expect(reopened?.getSessionFile()).toBe(file);
		expect(reopened?.getEntries()).toHaveLength(1);
		// Startup then carries on as `--resume <id>`: it restores the session's model and project.
		expect(parsed).toMatchObject({ resume: ID, sessionId: undefined });
	});

	it("names the --fork copy, keeping the source as its parent", async () => {
		const source = await persistAndClose(SessionManager.create(cwd, sessionDir, undefined, { sessionId: OTHER_ID }));

		const fork = await launch({ fork: source, sessionId: ID });
		expect(fork.getSessionId()).toBe(ID);
		expect(fork.getHeader()?.parentSession).toBe(OTHER_ID);
	});

	it("names a --no-session session", async () => {
		const manager = await launch({ noSession: true, sessionId: ID });
		expect(manager.getSessionId()).toBe(ID);
	});

	const saveUnder = (sessionId: string) =>
		persistAndClose(SessionManager.create(cwd, sessionDir, undefined, { sessionId }));
	const taken = `Session id ${ID} is already in use.`;
	it.each<{ label: string; arrange: () => Promise<Partial<Args>>; sessionId: string; message: string }>([
		{
			label: "an id a live session holds before writing anything",
			arrange: async () => {
				opened.push(SessionManager.create(cwd, sessionDir, undefined, { sessionId: ID }));
				return {};
			},
			sessionId: ID,
			message: taken,
		},
		{
			label: "a --fork into an id a saved session carries",
			arrange: async () => {
				await saveUnder(ID);
				return { fork: await saveUnder(OTHER_ID) };
			},
			sessionId: ID,
			message: taken,
		},
		{
			label: "a --no-session session under an id a saved session carries",
			arrange: async () => {
				await saveUnder(ID);
				return { noSession: true };
			},
			sessionId: ID,
			message: taken,
		},
		{
			label: "an id that is not a lowercase UUID",
			arrange: async () => ({}),
			sessionId: ID.toUpperCase(),
			message: `Session id "${ID.toUpperCase()}" is not a lowercase UUID.`,
		},
		{
			label: "a path-like id",
			arrange: async () => ({}),
			sessionId: "../escape",
			message: 'Session id "../escape" is not a lowercase UUID.',
		},
	])("refuses $label as a hinted CLI error, writing no session", async ({ arrange, sessionId, message }) => {
		const overrides = await arrange();
		const before = await fsp.readdir(sessionDir).catch(() => []);
		const caught = await createSessionManager(args({ sessionDir, sessionId, ...overrides }), cwd, stubSettings).catch(
			(err: unknown) => err,
		);
		expect(caught).toBeInstanceOf(SessionResolutionError);
		expect(caught).toMatchObject({ message, hint: expect.stringContaining("--session-id") });
		expect(await fsp.readdir(sessionDir).catch(() => [])).toEqual(before);
	});

	it.each<Partial<Args>>([{ resume: OTHER_ID }, { resume: true }, { continue: true }])(
		"refuses to resume beside it: %o",
		async overrides => {
			await expect(
				createSessionManager(args({ sessionDir, sessionId: ID, ...overrides }), cwd, stubSettings),
			).rejects.toMatchObject({
				message: "--session-id cannot be combined with --continue, --resume, or --restore",
			});
		},
	);
});

describe("--session-id project lookup", () => {
	useTempAgentDir("omp-explicit-id-project-");

	it.each([
		{ label: "--resume", flags: { resume: ID } },
		{ label: "--resume with capitals", flags: { resume: ID.toUpperCase() } },
	])("$label prefers local current.jsonl without listing other projects", async ({ flags }) => {
		const local = await savedSession(sessionDirForCwd(cwd), "current.jsonl", ID, "local conversation");
		const other = temp.join("other");
		await fsp.mkdir(other);
		await savedSession(sessionDirForCwd(other), `2025-01-01T00-00-00-000Z_${ID}.jsonl`, ID, "other copy");
		const listed = vi.spyOn(fs.promises, "readdir");

		const reopened = await launch({ ...flags, sessionDir: undefined });
		expect(reopened.getSessionFile()).toBe(local);
		expect(reopened.getEntries()).toMatchObject([{ message: { content: "local conversation" } }]);
		expect(
			listed.mock.calls
				.filter(([, options]) => typeof options === "object" && options?.withFileTypes === true)
				.map(([dir]) => String(dir)),
		).not.toContain(path.dirname(sessionDirForCwd(cwd)));
	});

	it("reads only headers before a whole-id match and skips older sessions", async () => {
		const local = await savedSession(sessionDir, "current.jsonl", ID);
		const older = await savedSession(sessionDir, `2025-01-01T00-00-00-000Z_${OTHER_ID}.jsonl`, OTHER_ID);
		const newer = await savedSession(sessionDir, `2025-01-02T00-00-00-000Z_${OTHER_ID}.jsonl`, OTHER_ID);
		await fsp.utimes(older, 1, 1);
		await fsp.utimes(local, 2, 2);
		await fsp.utimes(newer, 3, 3);
		const slices = vi.spyOn(FileSessionStorage.prototype, "readTextSlices");

		const match = await resolveResumableSession(ID.toUpperCase(), cwd, sessionDir);
		expect(match?.session.path).toBe(local);
		expect(match?.scope).toBe("local");
		expect(slices.mock.calls.filter(([file]) => file !== local)).toEqual([[newer, 4096, 0]]);
	});

	it.each([
		{ currentTime: 2, namedTime: 1, winner: "current" },
		{ currentTime: 1, namedTime: 2, winner: "named" },
		{ currentTime: 2, namedTime: 2, winner: "current" },
	])("keeps local mtime and path precedence: %o", async ({ currentTime, namedTime, winner }) => {
		const current = await savedSession(sessionDir, "current.jsonl", ID);
		const named = await savedSession(sessionDir, `2025-01-01T00-00-00-000Z_${ID}.jsonl`, ID);
		await fsp.utimes(current, currentTime, currentTime);
		await fsp.utimes(named, namedTime, namedTime);

		expect((await resolveResumableSession(ID, cwd, sessionDir))?.session.path).toBe(
			winner === "current" ? current : named,
		);
	});

	it("uses header creation time before path when local mtimes tie", async () => {
		const current = await savedSession(sessionDir, "current.jsonl", ID);
		const named = await savedSession(sessionDir, `2025-01-01T00-00-00-000Z_${ID}.jsonl`, ID);
		const content = await Bun.file(named).text();
		await Bun.write(named, content.replaceAll("2025-02-01", "2025-03-01"));
		await fsp.utimes(current, 2, 2);
		await fsp.utimes(named, 2, 2);

		expect((await resolveResumableSession(ID, cwd, sessionDir))?.session.path).toBe(named);
	});

	it("ties local mtimes that differ only below a millisecond, as listings do", async () => {
		const current = await savedSession(sessionDir, "current.jsonl", ID);
		const named = await savedSession(sessionDir, `2025-01-01T00-00-00-000Z_${ID}.jsonl`, ID);
		const content = await Bun.file(named).text();
		await Bun.write(named, content.replaceAll("2025-02-01", "2025-03-01"));
		// Both stamps fall in the same millisecond, which `modified` (a Date) keeps; current.jsonl is newer below it.
		await fsp.utimes(current, 2.0004, 2.0004);
		await fsp.utimes(named, 2.0001, 2.0001);
		const [currentStat, namedStat] = await Promise.all([fsp.stat(current), fsp.stat(named)]);
		expect(currentStat.mtimeMs).toBeGreaterThan(namedStat.mtimeMs);
		expect(currentStat.mtime.getTime()).toBe(namedStat.mtime.getTime());

		expect((await resolveResumableSession(ID, cwd, sessionDir))?.session.path).toBe(named);
	});

	it("reads a tied group whole when lookup reads headers in parallel batches", async () => {
		// Over 64 files on two cores, lookup reads two headers at a time; the tied pair straddles the first batch's end.
		vi.spyOn(os, "availableParallelism").mockReturnValue(2);
		const newest = await savedSession(sessionDir, `2025-01-03T00-00-00-000Z_${OTHER_ID}.jsonl`, OTHER_ID);
		const current = await savedSession(sessionDir, "current.jsonl", ID);
		const named = await savedSession(sessionDir, `2025-01-01T00-00-00-000Z_${ID}.jsonl`, ID);
		const content = await Bun.file(named).text();
		await Bun.write(named, content.replaceAll("2025-02-01", "2025-03-01"));
		const older = await Promise.all(
			Array.from({ length: 63 }, (_, i) => savedSession(sessionDir, `older-${i}.jsonl`, OTHER_ID)),
		);
		for (const file of older) await fsp.utimes(file, 1, 1);
		await fsp.utimes(newest, 3, 3);
		await fsp.utimes(current, 2.0004, 2.0004);
		await fsp.utimes(named, 2.0001, 2.0001);

		expect((await resolveResumableSession(ID, cwd, sessionDir))?.session.path).toBe(named);
	});

	it("keeps matching a whole id in a differently named generated file's header", async () => {
		const misnamed = await savedSession(sessionDir, `2025-01-01T00-00-00-000Z_${OTHER_ID}.jsonl`, ID);
		expect((await resolveResumableSession(ID, cwd, sessionDir))?.session.path).toBe(misnamed);
	});

	it("skips an unreadable newer local match for an older local copy, not another project's", async () => {
		const localDir = sessionDirForCwd(cwd);
		const readable = await savedSession(localDir, `2025-01-01T00-00-00-000Z_${ID}.jsonl`, ID, "older local copy");
		// Its header reads, but the listing rejects the file for the JSON `null` record after it.
		const unreadable = await savedSession(localDir, "current.jsonl", ID, "newer local copy");
		await fsp.appendFile(unreadable, "null\n");
		const other = temp.join("other");
		await fsp.mkdir(other);
		const elsewhere = await savedSession(sessionDirForCwd(other), `2025-01-02T00-00-00-000Z_${ID}.jsonl`, ID);
		await fsp.utimes(readable, 1, 1);
		await fsp.utimes(unreadable, 2, 2);
		await fsp.utimes(elsewhere, 3, 3);

		expect(await resolveResumableSession(ID, cwd)).toMatchObject({ session: { path: readable }, scope: "local" });
	});

	it("skips a local match that names another session by its scan, for an older local copy", async () => {
		const older = await savedSession(sessionDir, "current.jsonl", ID, "older local copy");
		const changed = await savedSession(sessionDir, `2025-01-02T00-00-00-000Z_${OTHER_ID}.jsonl`, ID);
		const rewritten = (await Bun.file(changed).text()).replace(`"id":"${ID}"`, `"id":"${OTHER_ID}"`);
		await fsp.utimes(older, 1, 1);
		await fsp.utimes(changed, 2, 2);
		// Another writer restores the session its file name records after any header read, before the content scan.
		const readTextSlices = FileSessionStorage.prototype.readTextSlices;
		vi.spyOn(FileSessionStorage.prototype, "readTextSlices").mockImplementation(async function (
			this: FileSessionStorage,
			file,
			prefixBytes,
			suffixBytes,
		) {
			if (file === changed && suffixBytes > 0) await Bun.write(changed, rewritten);
			return readTextSlices.call(this, file, prefixBytes, suffixBytes);
		});

		expect((await resolveResumableSession(ID, cwd, sessionDir))?.session.path).toBe(older);
	});

	it.each([
		{ label: "another id's session", newer: `${JSON.stringify({ type: "session", version: 3, id: OTHER_ID })}\n` },
		{ label: "a file that holds no session", newer: "{}\n" },
	])("matches a whole id behind $label from a warm listing without reading a transcript", async ({ newer }) => {
		const match = await savedSession(sessionDir, `2025-01-01T00-00-00-000Z_${ID}.jsonl`, ID);
		const other = path.join(sessionDir, `2025-01-02T00-00-00-000Z_${OTHER_ID}.jsonl`);
		await Bun.write(other, newer);
		await fsp.utimes(match, 1, 1);
		await fsp.utimes(other, 2, 2);
		// The listing caches both scans, including the finding that a file holds no session.
		await listSessions(sessionDir, new FileSessionStorage());
		const slices = vi.spyOn(FileSessionStorage.prototype, "readTextSlices");

		expect((await resolveResumableSession(ID, cwd, sessionDir))?.session.path).toBe(match);
		expect(slices).not.toHaveBeenCalled();
	});

	it("--resume keeps global mtime order and explicit-directory exclusions", async () => {
		const other = temp.join("other");
		const newest = temp.join("newest");
		await fsp.mkdir(other);
		await fsp.mkdir(newest);
		const named = await savedSession(sessionDirForCwd(other), `2025-01-01T00-00-00-000Z_${ID}.jsonl`, ID);
		const current = await savedSession(sessionDirForCwd(newest), "current.jsonl", ID, "newest global copy");
		await fsp.utimes(named, 1, 1);
		await fsp.utimes(current, 2, 2);

		await expect(launch({ resume: ID })).rejects.toThrow(`Session "${ID}" not found.`);
		const reopened = await launch({ resume: ID, sessionDir: undefined });
		expect(reopened.getSessionFile()).toBe(current);
		expect(reopened.getEntries()).toMatchObject([{ message: { content: "newest global copy" } }]);
	});

	it.skipIf(!SYMLINKS_USABLE)("reopens a session in the launch project's symlinked bucket", async () => {
		const file = await persistAndClose(SessionManager.create(cwd, sessionDir, undefined, { sessionId: ID }));
		const bucket = sessionDirForCwd(cwd);
		await fsp.mkdir(path.dirname(bucket), { recursive: true });
		await fsp.symlink(sessionDir, bucket, "dir");

		const reopened = await launch({ sessionId: ID, sessionDir: undefined });
		expect(await fsp.realpath(reopened.getSessionFile()!)).toBe(await fsp.realpath(file));
		expect(reopened.getEntries()).toHaveLength(1);
	});

	it("reopens another project's id unless an explicit directory excludes it", async () => {
		const other = temp.join("other");
		await fsp.mkdir(other);
		const file = await persistAndClose(
			SessionManager.create(other, sessionDirForCwd(other), undefined, { sessionId: ID }),
		);

		await expect(launch({ sessionId: ID })).rejects.toThrow(`Session id ${ID} is already in use.`);
		const reopened = await launch({ sessionId: ID, sessionDir: undefined });
		expect(reopened.getSessionFile()).toBe(file);
	});
});

describe("RPC new_session sessionId", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let shared: TempDir;
	const sessions: AgentSession[] = [];

	beforeAll(async () => {
		shared = TempDir.createSync("omp-session-explicit-id-shared-");
		authStorage = await AuthStorage.create(path.join(shared.path(), "auth.db"));
		modelRegistry = new ModelRegistry(authStorage, path.join(shared.path(), "models.yml"));
	});
	afterAll(() => {
		authStorage.close();
		shared.removeSync();
	});
	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose();
	});

	/** A live session under `sessionId` whose agent holds one message, so a teardown would show. */
	function liveSession(sessionId?: string): AgentSession {
		const agent = new Agent({
			initialState: {
				systemPrompt: ["Test"],
				tools: [],
				messages: [{ role: "user", content: "keep me", timestamp: Date.now() }],
			},
		});
		const sessionManager = SessionManager.create(cwd, sessionDir, undefined, { sessionId });
		const session = new AgentSession({ agent, sessionManager, settings: Settings.isolated(), modelRegistry });
		sessions.push(session);
		return session;
	}

	it("starts the new session under the id", async () => {
		const session = liveSession();
		const result = await handleRpcSessionChange(session, { type: "new_session", sessionId: ID });
		expect(result).toEqual({ type: "new_session", data: { cancelled: false } });
		expect(session.sessionId).toBe(ID);
		expect(path.basename(session.sessionFile!)).toEndWith(`_${ID}.jsonl`);
	});

	it.each([
		{ label: "the id the current session carries", sessionId: ID },
		{ label: "a malformed id", sessionId: "not-a-uuid" },
	])("refuses $label and keeps the current session", async ({ sessionId }) => {
		const session = liveSession(ID);
		const sessionFile = session.sessionFile;
		await expect(handleRpcSessionChange(session, { type: "new_session", sessionId })).rejects.toBeInstanceOf(
			SessionIdError,
		);
		expect(session.sessionId).toBe(ID);
		expect(session.sessionFile).toBe(sessionFile);
		expect(session.messages).toHaveLength(1);
	});
});
