/**
 * A saved session whose file is removed just before it opens. `--continue` (the newest session, and a moved
 * project's re-root) picked that session itself, so it passes it over, as it passes over one open in another
 * process: it resumes the next session, or starts a new session at its own path. RPC `switch_session` names its
 * session, so it fails with the resume error. No new session starts in the removed `<timestamp>_<id>.jsonl` file.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Args } from "@oh-my-pi/pi-coding-agent/cli/args";
import type { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSessionManager } from "@oh-my-pi/pi-coding-agent/main";
import { handleRpcSessionChange } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { writeTerminalBreadcrumb } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import { isSessionLeaseHeld } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getConfigRootDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import {
	type OpenOutcome,
	openWithFileRemoved,
	outcomeOf,
	sessionFilesUnder,
	storeSession,
	useLiveSessions,
} from "./helpers/removed-session-file";

const stubSettings = { get: () => undefined } as unknown as Settings;

const args = (overrides: Partial<Args>): Args => ({
	messages: [],
	fileArgs: [],
	unknownFlags: new Map(),
	unrecognizedFlags: [],
	invalidFlagValues: [],
	...overrides,
});

const notFound = (file: string) => ({
	error: `SessionFileNotFoundError: Session "${file}" not found.`,
});

/** Whether `outcome` is a new session, with an id other than `removedId`, in a file named by its own id. */
function newSessionOf(outcome: OpenOutcome, removedId: string) {
	const match = "resolved" in outcome ? /^session (\S+) in (\S+)$/.exec(outcome.resolved) : null;
	return {
		error: "error" in outcome ? outcome.error : undefined,
		newId: !!match && match[1] !== removedId,
		nameCarriesId: !!match && match[2].endsWith(`_${match[1]}.jsonl`),
	};
}

describe("--continue", () => {
	let temp: TempDir;
	let cwd: string;
	let sessionDir: string;

	beforeEach(() => {
		temp = TempDir.createSync("@omp-continue-removed-file-");
		cwd = temp.path();
		sessionDir = path.join(cwd, "sessions");
	});
	afterEach(() => temp.removeSync());

	it("resumes the newest session", async () => {
		const stored = await storeSession(cwd, sessionDir);
		const outcome = await outcomeOf(() =>
			createSessionManager(args({ continue: true, sessionDir }), cwd, stubSettings),
		);
		expect(outcome).toEqual({ resolved: `session ${stored.id} in ${path.basename(stored.file)}` });
	});

	it("resumes the next session when the newest session's file is removed before it opens", async () => {
		const older = await storeSession(cwd, sessionDir);
		const past = new Date(Date.now() - 60_000);
		fs.utimesSync(older.file, past, past);
		const newest = await storeSession(cwd, sessionDir);
		const { removed, outcome } = await openWithFileRemoved(newest.file, "setSessionFile", () =>
			createSessionManager(args({ continue: true, sessionDir }), cwd, stubSettings),
		);
		expect({ removed, outcome, sessionFiles: sessionFilesUnder(sessionDir) }).toEqual({
			removed: [path.basename(newest.file)],
			outcome: { resolved: `session ${older.id} in ${path.basename(older.file)}` },
			sessionFiles: [path.basename(older.file)],
		});
	});

	it("starts a new session at its own path when the only session's file is removed before it opens", async () => {
		const stored = await storeSession(cwd, sessionDir);
		const { removed, outcome } = await openWithFileRemoved(stored.file, "setSessionFile", () =>
			createSessionManager(args({ continue: true, sessionDir }), cwd, stubSettings),
		);
		expect({ removed, ...newSessionOf(outcome, stored.id), sessionFiles: sessionFilesUnder(sessionDir) }).toEqual({
			removed: [path.basename(stored.file)],
			error: undefined,
			newId: true,
			nameCarriesId: true,
			sessionFiles: [],
		});
	});
});

describe("--continue after the project directory moved", () => {
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	const originalTmuxPane = process.env.TMUX_PANE;
	let root: string;
	let cwdA: string;
	let cwdB: string;

	beforeEach(async () => {
		// A deterministic, non-TTY terminal id, so the breadcrumb is read back.
		process.env.TMUX_PANE = "%removed-file-test";
		root = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-continue-moved-removed-"));
		setAgentDir(root);
		cwdA = path.join(root, "project-old");
		cwdB = path.join(root, "project-new");
		fs.mkdirSync(cwdA, { recursive: true });
	});
	afterEach(async () => {
		if (originalTmuxPane === undefined) delete process.env.TMUX_PANE;
		else process.env.TMUX_PANE = originalTmuxPane;
		setAgentDir(originalAgentDir ?? path.join(getConfigRootDir(), "agent"));
		if (!originalAgentDir) delete process.env.PI_CODING_AGENT_DIR;
		await fsp.rm(root, { recursive: true, force: true });
	});

	/** This terminal's session was in `cwdA`, which then moved to `cwdB` (`mv`: same inode). */
	async function storeAndMove(): Promise<{ file: string; id: string }> {
		const stored = await storeSession(cwdA);
		writeTerminalBreadcrumb(cwdA, stored.file);
		await fsp.rename(cwdA, cwdB);
		return stored;
	}

	it("re-roots the moved session", async () => {
		const stored = await storeAndMove();
		const outcome = await outcomeOf(() => createSessionManager(args({ continue: true }), cwdB, stubSettings));
		expect(outcome).toEqual({ resolved: `session ${stored.id} in ${path.basename(stored.file)}` });
	});

	it("starts a new session when the moved session's file is removed before it opens", async () => {
		const stored = await storeAndMove();
		const { removed, outcome } = await openWithFileRemoved(stored.file, "open", () =>
			createSessionManager(args({ continue: true }), cwdB, stubSettings),
		);
		expect({ removed, ...newSessionOf(outcome, stored.id), sessionFiles: sessionFilesUnder(root) }).toEqual({
			removed: [path.basename(stored.file)],
			error: undefined,
			newId: true,
			nameCarriesId: true,
			sessionFiles: [],
		});
	});
});

describe("RPC switch_session", () => {
	const live = useLiveSessions();
	let temp: TempDir;
	let cwd: string;
	let sessionDir: string;

	beforeEach(() => {
		temp = TempDir.createSync("@omp-switch-removed-file-");
		cwd = temp.path();
		sessionDir = path.join(cwd, "sessions");
	});
	afterEach(() => temp.removeSync());

	it("switches to the saved session", async () => {
		const stored = await storeSession(cwd, sessionDir);
		const session = live.create(cwd);
		const outcome = await outcomeOf(() =>
			handleRpcSessionChange(session, { type: "switch_session", sessionPath: stored.file }),
		);
		expect({ outcome, sessionId: session.sessionId, modelRequests: live.modelRequests() }).toEqual({
			outcome: { resolved: JSON.stringify({ type: "switch_session", data: { cancelled: false } }) },
			sessionId: stored.id,
			modelRequests: 0,
		});
	});

	it("fails and keeps the current session when the file is removed before it opens", async () => {
		const stored = await storeSession(cwd, sessionDir);
		const session = live.create(cwd);
		const current = session.sessionFile;
		const { removed, outcome } = await openWithFileRemoved(stored.file, "setSessionFile", () =>
			handleRpcSessionChange(session, { type: "switch_session", sessionPath: stored.file }),
		);
		expect({
			removed,
			outcome,
			sessionFile: session.sessionFile,
			sessionFiles: sessionFilesUnder(sessionDir),
			modelRequests: live.modelRequests(),
		}).toEqual({
			removed: [path.basename(stored.file)],
			outcome: notFound(stored.file),
			sessionFile: current,
			sessionFiles: [],
			modelRequests: 0,
		});
	});
});

describe("switchSession to a removed file", () => {
	const live = useLiveSessions();
	let temp: TempDir;
	let cwd: string;
	let sessionDir: string;

	beforeEach(() => {
		temp = TempDir.createSync("@omp-switch-removed-lease-");
		cwd = temp.path();
		sessionDir = path.join(cwd, "sessions");
	});
	afterEach(() => temp.removeSync());

	it("keeps this process's ownership of the current session", async () => {
		const stored = await storeSession(cwd, sessionDir);
		const session = live.create(cwd);
		// The current session is written, so this process owns it.
		session.sessionManager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
		await session.sessionManager.rewriteEntries();
		const currentId = session.sessionId;
		const ownedBefore = isSessionLeaseHeld(currentId);
		const { removed, outcome } = await openWithFileRemoved(stored.file, "setSessionFile", () =>
			session.switchSession(stored.file),
		);
		// Another omp process could take a session whose lease is free, and this process's next write would then
		// move the session it kept to a sibling.
		expect({
			removed,
			outcome,
			sessionId: session.sessionId,
			ownedBefore,
			ownedAfter: isSessionLeaseHeld(currentId),
		}).toEqual({
			removed: [path.basename(stored.file)],
			outcome: notFound(stored.file),
			sessionId: currentId,
			ownedBefore: true,
			ownedAfter: true,
		});
	});
});
