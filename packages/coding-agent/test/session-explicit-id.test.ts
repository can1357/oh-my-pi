/**
 * Caller-chosen session ids (`--session-id`, RPC `new_session.sessionId`): the id names the new session, and an id
 * that is malformed, that a session already carries, or that another process claims or saves first is refused before
 * anything changes.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Args } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSessionManager, SessionResolutionError } from "@oh-my-pi/pi-coding-agent/main";
import { handleRpcSessionChange } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { resolveExplicitSessionId, SessionIdError } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { readTerminalBreadcrumbEntry, sessionDirForCwd } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import { FileSessionStorage, isSessionLeaseHeld } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getTerminalId } from "@oh-my-pi/pi-coding-agent/utils/ttyid";
import { getCustomSessionFilesDir, getTerminalSessionsDir, TempDir } from "@oh-my-pi/pi-utils";
import { rejectionOf } from "./helpers/rejection";
import { useTempAgentDir } from "./helpers/session-dirs-3";
import { SYMLINKS_USABLE } from "./helpers/symlink-support";

const holdLease = path.join(import.meta.dir, "fixtures", "hold-session-lease.ts");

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
	temp = TempDir.createSync("@omp-session-explicit-id-");
	cwd = temp.path();
	sessionDir = path.join(cwd, "sessions");
});

afterEach(async () => {
	for (const manager of opened.splice(0)) await manager.close();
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

/**
 * Launches with `--session-id` {@link ID}, and `--fork <fork>` when given, while another launch saves a session under
 * the id once this launch's last check passed, just before this launch claims it, and exits: the id's lease is free
 * again, and the file it wrote names another path. Returns this launch's refusal and the other launch's file.
 */
async function launchRacedBySavedSession(fork: string | undefined): Promise<{ refusal: unknown; winnerFile: string }> {
	const winnerFile = path.join(sessionDir, `2026-12-04T00-00-00-000Z_${ID}.jsonl`);
	const saveWinner = () => {
		fs.mkdirSync(sessionDir, { recursive: true });
		const header = { type: "session", version: 3, id: ID, timestamp: new Date().toISOString(), cwd };
		fs.writeFileSync(winnerFile, `${JSON.stringify(header)}\n`);
	};
	const createWithSessionId = SessionManager.createWithSessionId.bind(SessionManager);
	const forkFrom = SessionManager.forkFrom.bind(SessionManager);
	vi.spyOn(SessionManager, "createWithSessionId").mockImplementation((createCwd, dir, id, storage) => {
		if (id === ID) saveWinner();
		return createWithSessionId(createCwd, dir, id, storage);
	});
	vi.spyOn(SessionManager, "forkFrom").mockImplementation((sourcePath, forkCwd, dir, storage, options) => {
		if (options?.sessionId === ID) saveWinner();
		return forkFrom(sourcePath, forkCwd, dir, storage, options);
	});
	try {
		return { refusal: await rejectionOf(launch({ sessionId: ID, fork })), winnerFile };
	} finally {
		vi.restoreAllMocks();
	}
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

	it.each([
		{ label: "a new session", fork: false },
		{ label: "a --fork", fork: true },
	])("refuses $label under an id another launch saved a session under after the check", async ({ fork }) => {
		const source = fork ? await saveUnder(OTHER_ID) : undefined;
		const before = await fsp.readdir(sessionDir).catch(() => []);
		const { refusal, winnerFile } = await launchRacedBySavedSession(source);
		expect(refusal).toBeInstanceOf(SessionResolutionError);
		// Nothing of this launch is left: only the other launch's file carries the id, and the id's lease is free.
		expect({
			message: (refusal as Error).message,
			files: (await fsp.readdir(sessionDir)).sort(),
			leaseHeld: isSessionLeaseHeld(ID),
		}).toEqual({ message: taken, files: [...before, path.basename(winnerFile)].sort(), leaseHeld: false });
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

describe("caller-chosen session ids and the terminal's breadcrumb", () => {
	useTempAgentDir("omp-explicit-id-crumb-");
	const paneBefore = process.env.ZELLIJ_PANE_ID;
	let stdinIsTTYBefore: PropertyDescriptor | undefined;
	beforeEach(() => {
		// A test process has no terminal of its own, and without one no breadcrumb is written. The terminal id comes from
		// `ZELLIJ_PANE_ID` only while stdin is no TTY: run from a terminal, the TTY device would name it.
		stdinIsTTYBefore = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
		Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
		process.env.ZELLIJ_PANE_ID = "omp-explicit-id-crumb";
	});
	afterEach(() => {
		if (stdinIsTTYBefore) Object.defineProperty(process.stdin, "isTTY", stdinIsTTYBefore);
		else Reflect.deleteProperty(process.stdin, "isTTY");
		if (paneBefore === undefined) delete process.env.ZELLIJ_PANE_ID;
		else process.env.ZELLIJ_PANE_ID = paneBefore;
	});

	/** The custom-files registry: each record's name and the session file it names. */
	const customRecords = async () => {
		const dir = getCustomSessionFilesDir();
		const names = (await fsp.readdir(dir).catch(() => [])).sort();
		return Promise.all(names.map(async name => [name, await Bun.file(path.join(dir, name)).text()]));
	};

	it.each([
		{ label: "a new session", fork: false },
		{ label: "a --fork", fork: true },
	])("refuses $label and leaves the terminal's --continue on its last session", async ({ fork }) => {
		const terminalId = getTerminalId();
		expect(terminalId).not.toBeNull();
		const breadcrumbFile = path.join(getTerminalSessionsDir(), terminalId!);
		// The terminal's last session, outside the managed root, so it also has a custom-file record.
		const last = await persistAndClose(SessionManager.create(cwd, sessionDir));
		const before = { breadcrumb: await Bun.file(breadcrumbFile).text(), records: await customRecords() };
		expect(before.breadcrumb).toContain(last);
		expect(before.records).toEqual([[expect.any(String), last]]);

		const { refusal } = await launchRacedBySavedSession(fork ? last : undefined);
		expect(refusal).toBeInstanceOf(SessionResolutionError);
		// The refused launch wrote no breadcrumb and no custom-file record, so --continue still resumes the last session.
		const after = {
			breadcrumb: await Bun.file(breadcrumbFile).text(),
			records: await customRecords(),
			breadcrumbSession: (await readTerminalBreadcrumbEntry())?.sessionFile,
		};
		const resumed = await SessionManager.continueRecent(cwd, sessionDir);
		const resumedSession = { sessionFile: resumed.getSessionFile(), entries: resumed.getEntries().length };
		await resumed.close();
		expect({ ...after, resumedSession }).toEqual({
			...before,
			breadcrumbSession: last,
			resumedSession: { sessionFile: last, entries: 1 },
		});
	});

	it("writes the breadcrumb of a session created under a caller-chosen id, so --continue in its terminal resumes it", async () => {
		expect(getTerminalId()).not.toBeNull();
		const manager = SessionManager.create(cwd, sessionDir, undefined, { sessionId: ID });
		const file = manager.getSessionFile();
		const named = (await readTerminalBreadcrumbEntry())?.sessionFile;
		await persistAndClose(manager);
		// A newer session saved in another terminal: without this terminal's breadcrumb, --continue would resume it.
		process.env.ZELLIJ_PANE_ID = "omp-explicit-id-crumb-other";
		await persistAndClose(SessionManager.create(cwd, sessionDir));
		process.env.ZELLIJ_PANE_ID = "omp-explicit-id-crumb";
		const resumed = await SessionManager.continueRecent(cwd, sessionDir);
		const resumedSession = { sessionFile: resumed.getSessionFile(), entries: resumed.getEntries().length };
		await resumed.close();
		expect({ named, resumedSession }).toEqual({ named: file, resumedSession: { sessionFile: file, entries: 1 } });
	});
});

describe("a caller-chosen id whose saved-session lookup fails after the claim", () => {
	/** File storage whose listing of the sessions saved under `failingId` fails, as an I/O error would. */
	class FailingLookupStorage extends FileSessionStorage {
		#failingId: string;
		constructor(failingId: string) {
			super();
			this.#failingId = failingId;
		}
		override listFilesSync(dir: string, pattern: string): string[] {
			if (pattern === `*_${this.#failingId}.jsonl`) {
				throw Object.assign(new Error(`EIO: i/o error, scandir '${dir}'`), { code: "EIO" });
			}
			return super.listFilesSync(dir, pattern);
		}
	}

	it("gives up the launch's claim, so a later launch can use the id", async () => {
		const id = crypto.randomUUID();
		const failure = await rejectionOf(
			SessionManager.createWithSessionId(cwd, sessionDir, id, new FailingLookupStorage(id)),
		);
		expect({ failure, leaseHeld: isSessionLeaseHeld(id) }).toMatchObject({
			failure: { code: "EIO" },
			leaseHeld: false,
		});
		expect((await launch({ sessionId: id })).getSessionId()).toBe(id);
	});

	it("gives up a direct claim, so the id stays available", async () => {
		const id = crypto.randomUUID();
		const manager = SessionManager.create(cwd, sessionDir, new FailingLookupStorage(id));
		opened.push(manager);
		const failure = await rejectionOf(manager.claimSessionIdForNewSession(id, { sessionDir }));
		expect({ failure, leaseHeld: isSessionLeaseHeld(id) }).toMatchObject({
			failure: { code: "EIO" },
			leaseHeld: false,
		});
		expect(await resolveExplicitSessionId(id, { sessionDir, resume: "never" })).toBe("create");
	});
});

describe("RPC new_session sessionId", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let shared: TempDir;
	const sessions: AgentSession[] = [];

	beforeAll(async () => {
		shared = TempDir.createSync("@omp-session-explicit-id-shared-");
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

	it("refuses a direct newSession whose new id another process claims after the check", async () => {
		const session = liveSession();
		session.sessionManager.appendMessage({ role: "user", content: "keep me", timestamp: Date.now() });
		await session.sessionManager.rewriteEntries();
		const former = { sessionId: session.sessionId, sessionFile: session.sessionFile! };
		const formerText = await Bun.file(former.sessionFile).text();
		const id = crypto.randomUUID();
		// Another process claims the id once the check passed, before this session claims it. It gets this test's env, so
		// it meets the same session-owner directory.
		let holder: Bun.Subprocess<"pipe", "pipe", "pipe"> | undefined;
		const check = session.sessionManager.assertSessionIdAvailable.bind(session.sessionManager);
		session.sessionManager.assertSessionIdAvailable = async (sessionId, dir) => {
			await check(sessionId, dir);
			const proc = Bun.spawn([process.execPath, holdLease, sessionId], {
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
				env: process.env,
			});
			holder = proc;
			let printed = "";
			for await (const chunk of proc.stdout) {
				printed += new TextDecoder().decode(chunk);
				if (printed.includes("held\n")) return;
			}
			throw new Error(`hold-session-lease exited: ${await new Response(proc.stderr).text()}`);
		};
		try {
			const refusal = await rejectionOf(session.newSession({ sessionId: id }));
			expect(refusal).toBeInstanceOf(SessionIdError);
			expect({
				message: (refusal as Error).message,
				sessionId: session.sessionId,
				sessionFile: session.sessionFile,
				formerLeaseHeld: isSessionLeaseHeld(former.sessionId),
				formerFileUnchanged: (await Bun.file(former.sessionFile).text()) === formerText,
				messages: session.messages.length,
			}).toEqual({
				message: `Session id ${id} is already in use.`,
				...former,
				formerLeaseHeld: true,
				formerFileUnchanged: true,
				messages: 1,
			});
		} finally {
			holder?.stdin.end();
			await holder?.exited;
		}
	});

	it("refuses a direct newSession whose new id another process saves a session under after the check", async () => {
		const session = liveSession();
		session.sessionManager.appendMessage({ role: "user", content: "keep me", timestamp: Date.now() });
		await session.sessionManager.rewriteEntries();
		const former = { sessionId: session.sessionId, sessionFile: session.sessionFile! };
		const formerText = await Bun.file(former.sessionFile).text();
		const id = crypto.randomUUID();
		// Another process saves a session under the id once the check passed, before this session claims it, and exits:
		// it leaves the id's lease free.
		let winnerFile: string | undefined;
		const check = session.sessionManager.assertSessionIdAvailable.bind(session.sessionManager);
		session.sessionManager.assertSessionIdAvailable = async (sessionId, dir) => {
			await check(sessionId, dir);
			winnerFile = await persistAndClose(SessionManager.create(cwd, sessionDir, undefined, { sessionId }));
		};
		const refusal = await rejectionOf(session.newSession({ sessionId: id }));
		expect(refusal).toBeInstanceOf(SessionIdError);
		expect({
			message: (refusal as Error).message,
			sessionId: session.sessionId,
			sessionFile: session.sessionFile,
			formerLeaseHeld: isSessionLeaseHeld(former.sessionId),
			formerFileUnchanged: (await Bun.file(former.sessionFile).text()) === formerText,
			messages: session.messages.length,
			filesUnderId: (await fsp.readdir(sessionDir)).filter(name => name.endsWith(`_${id}.jsonl`)),
			leaseHeld: isSessionLeaseHeld(id),
		}).toEqual({
			message: `Session id ${id} is already in use.`,
			...former,
			formerLeaseHeld: true,
			formerFileUnchanged: true,
			messages: 1,
			filesUnderId: [path.basename(winnerFile!)],
			leaseHeld: false,
		});
	});
});
