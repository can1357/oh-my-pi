import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { loadEntriesFromFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { writeTerminalBreadcrumb } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getTerminalId } from "@oh-my-pi/pi-coding-agent/utils/ttyid";
import { getConfigRootDir, getTerminalSessionsDir, setAgentDir } from "@oh-my-pi/pi-utils";

import { makeAssistantMessage } from "./helpers";

let root: string;
let cwdA: string;
let cwdB: string;

/** Persist a one-turn session for `cwd`, its turn sent at `timestamp`; returns its file. */
async function persist(cwd: string, sessionDir?: string, timestamp = 1): Promise<string> {
	const session = SessionManager.create(cwd, sessionDir);
	session.appendMessage({ role: "user", content: "turn", timestamp });
	session.appendMessage(makeAssistantMessage());
	await session.flush();
	const file = session.getSessionFile();
	if (!file) throw new Error("Expected persisted session file");
	await session.close();
	return file;
}

/** Record `file` as this terminal's session in cwdA, then move cwdA to cwdB (`mv`: same inode) or delete it. */
async function leaveA(file: string, how: "move" | "delete"): Promise<void> {
	writeTerminalBreadcrumb(cwdA, file);
	await fsp.rm(how === "move" ? cwdB : cwdA, { recursive: true, force: true });
	if (how === "move") await fsp.rename(cwdA, cwdB);
}

/** `continueRecent` from `cwd`; returns what it opened, already closed. */
async function continueFrom(cwd: string, sessionDir?: string, storage?: FileSessionStorage, followed?: string[]) {
	const resumed = await SessionManager.continueRecent(cwd, sessionDir, storage, {
		onSessionContinuation: c => followed?.push(c.session.path),
	});
	const opened = {
		file: resumed.getSessionFile(),
		cwd: resumed.getCwd(),
		id: resumed.getSessionId(),
		entries: resumed.getEntries(),
	};
	await resumed.close();
	return opened;
}

/** Order sessions by mtime: a later `day` is newer. */
function setMtime(file: string, day: number): void {
	const time = new Date(`2026-02-0${day}T00:00:00.000Z`);
	fs.utimesSync(file, time, time);
}

async function header(file: string | undefined) {
	const entry = (await loadEntriesFromFile(file ?? "")).find(e => e.type === "session");
	return entry?.type === "session" ? entry : undefined;
}
const headerCwd = async (file: string | undefined) => (await header(file))?.cwd;
const headerId = async (file: string) => (await header(file))?.id;

/** Storage on which another live process owns session `ownedId`. */
function ownedElsewhere(ownedId: string | undefined): FileSessionStorage {
	return new (class extends FileSessionStorage {
		override claimSession(sessionId: string, sessionPath: string): (() => void) | null {
			return sessionId === ownedId ? null : super.claimSession(sessionId, sessionPath);
		}
	})();
}

describe("SessionManager.continueRecent relocation", () => {
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	const originalTmuxPane = process.env.TMUX_PANE;

	beforeEach(async () => {
		// Force a deterministic, non-TTY terminal id so breadcrumb read/write is stable.
		process.env.TMUX_PANE = "%relocation-test";
		root = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-reloc-test-"));
		setAgentDir(root);
		cwdA = path.join(root, "worktree-old");
		cwdB = path.join(root, "worktree-new");
		fs.mkdirSync(cwdA, { recursive: true });
		fs.mkdirSync(cwdB, { recursive: true });
	});

	afterEach(async () => {
		if (originalTmuxPane === undefined) delete process.env.TMUX_PANE;
		else process.env.TMUX_PANE = originalTmuxPane;
		setAgentDir(originalAgentDir ?? path.join(getConfigRootDir(), "agent"));
		if (!originalAgentDir) delete process.env.PI_CODING_AGENT_DIR;
		await fsp.rm(root, { recursive: true, force: true });
	});

	it.each<[string, () => Promise<{ oldFile: string; from: string; storage?: FileSessionStorage }>]>([
		[
			"does not re-root into an unrelated cwd when the breadcrumb directory is merely missing",
			async () => {
				const unrelated = path.join(root, "elsewhere", "unrelated-project");
				fs.mkdirSync(unrelated, { recursive: true });
				const oldFile = await persist(cwdA);
				// Deleted / offline / never-mounted: absence is not evidence of a move.
				await leaveA(oldFile, "delete");
				return { oldFile, from: unrelated };
			},
		],
		[
			"does not re-root from a two-line breadcrumb that recorded no directory identity",
			async () => {
				const oldFile = await persist(cwdA);
				const terminalId = getTerminalId();
				if (!terminalId) throw new Error("Expected a terminal id");
				fs.writeFileSync(path.join(getTerminalSessionsDir(), terminalId), `${cwdA}\n${oldFile}\n`);
				await fsp.rename(cwdA, cwdB);
				return { oldFile, from: cwdB };
			},
		],
		[
			"does not hijack the session when the recorded directory still exists (plain cd)",
			async () => {
				const oldFile = await persist(cwdA);
				writeTerminalBreadcrumb(cwdA, oldFile);
				return { oldFile, from: cwdB };
			},
		],
		[
			"starts without re-rooting when another live process still writes the moved session",
			async () => {
				const oldFile = await persist(cwdA);
				const storage = ownedElsewhere(await headerId(oldFile));
				await leaveA(oldFile, "move");
				// The omp that was running in the renamed directory still holds the session.
				return { oldFile, from: cwdB, storage };
			},
		],
	])("%s", async (_name, setup) => {
		const { oldFile, from, storage } = await setup();
		const resumed = await continueFrom(from, undefined, storage);
		expect(resumed.file).not.toBe(oldFile);
		expect(resumed.cwd).toBe(path.resolve(from));
		expect(resumed.entries).toHaveLength(0);
		// The old session is left where it was, still rooted in its recorded directory.
		expect(fs.existsSync(oldFile)).toBe(true);
		expect(await headerCwd(oldFile)).toBe(path.resolve(cwdA));
	});

	it.each([
		["keeps a same-cwd breadcrumb to a foreign sessionDir out of", "foreign-sessions", "existing"],
		["ignores a foreign fresh breadcrumb with", "foreign-sessions", "fresh"],
		["honors an in-directory fresh breadcrumb with", "intended-sessions", "fresh"],
	] as const)("%s an explicit sessionDir", async (_name, crumbDir, crumb) => {
		const explicitDir = path.join(root, "intended-sessions");
		const intendedFile = await persist(cwdB, explicitDir);
		if (crumb === "existing") {
			writeTerminalBreadcrumb(cwdB, await persist(cwdB, path.join(root, crumbDir)));
		} else {
			fs.mkdirSync(path.join(root, crumbDir), { recursive: true });
			writeTerminalBreadcrumb(cwdB, path.join(root, crumbDir, "missing.jsonl"), true);
		}
		const resumed = await continueFrom(cwdB, explicitDir);
		if (crumbDir === "intended-sessions") {
			// A fresh breadcrumb inside the sessionDir records a deliberately new session.
			expect(resumed.file).not.toBe(intendedFile);
			expect(resumed.entries).toHaveLength(0);
		} else {
			expect(resumed.file).toBe(intendedFile);
		}
	});

	it.each<[string, string | undefined, (dir?: string) => Promise<{ movedFile: string; localFile: string }>]>([
		[
			"does not re-root when the new directory already has its own sessions",
			undefined,
			async () => ({ movedFile: await persist(cwdA), localFile: await persist(cwdB) }),
		],
		[
			"prefers an existing current-cwd session over a newer moved one in a shared explicit sessionDir",
			"shared-sessions",
			async dir => ({ localFile: await persist(cwdB, dir), movedFile: await persist(cwdA, dir, 2) }),
		],
		[
			"skips an empty local stub when the breadcrumb file is newest",
			"shared-sessions",
			async dir => {
				const files = { movedFile: await persist(cwdA, dir), localFile: await persist(cwdB, dir) };
				const stub = SessionManager.create(cwdB, dir);
				await stub.ensureOnDisk();
				const stubFile = stub.getSessionFile();
				if (!stubFile) throw new Error("Expected materialized stub file");
				await stub.close();
				// Newest first: breadcrumb target, then the empty stub, then the answered local transcript.
				setMtime(files.movedFile, 3);
				setMtime(stubFile, 2);
				setMtime(files.localFile, 1);
				return files;
			},
		],
	])("%s", async (_name, sharedDir, setup) => {
		const dir = sharedDir && path.join(root, sharedDir);
		const { movedFile, localFile } = await setup(dir);
		await leaveA(movedFile, "delete");
		const resumed = await continueFrom(cwdB, dir);
		expect(resumed.file).toBe(path.resolve(localFile));
		expect(resumed.cwd).toBe(path.resolve(cwdB));
		expect(fs.existsSync(movedFile)).toBe(true);
	});

	it.each<
		[
			string,
			string | undefined,
			(dir?: string) => Promise<string | string[]>,
			(file: string, oldFile: string) => void,
		]
	>([
		[
			"re-roots the terminal's session when its directory was moved/renamed",
			undefined,
			dir => persist(cwdA, dir),
			(file, oldFile) => {
				expect(file).not.toBe(oldFile);
				expect(fs.existsSync(oldFile)).toBe(false);
			},
		],
		[
			"moves a relocated breadcrumb session into an explicit sessionDir",
			"custom-sessions",
			() => persist(cwdA),
			(file, oldFile) => {
				expect(path.dirname(file)).toBe(path.join(root, "custom-sessions"));
				expect(fs.existsSync(oldFile)).toBe(false);
			},
		],
		[
			"re-roots in place when the stale breadcrumb file is already in the explicit sessionDir",
			"custom-sessions",
			dir => persist(cwdA, dir),
			(file, oldFile) => expect(file).toBe(oldFile),
		],
		[
			"re-roots past a cwd-less legacy session in a shared explicit sessionDir",
			"custom-sessions",
			async dir => {
				const legacyFile = await persist(cwdB, dir);
				const legacy = fs
					.readFileSync(legacyFile, "utf8")
					.trim()
					.split("\n")
					.map(line => JSON.parse(line));
				for (const record of legacy) if (record.type === "session") delete record.cwd;
				fs.writeFileSync(legacyFile, `${legacy.map(record => JSON.stringify(record)).join("\n")}\n`);
				return [await persist(cwdA, dir, 2), legacyFile];
			},
			(file, oldFile) => expect(file).toBe(oldFile),
		],
	])("%s", async (_name, sessionDir, setup, expectFile) => {
		const dir = sessionDir && path.join(root, sessionDir);
		// Files after the first are other sessions the re-root must leave alone.
		const [oldFile, ...untouched] = [await setup(dir)].flat();
		await leaveA(oldFile, "move");
		const resumed = await continueFrom(cwdB, dir);
		if (!resumed.file) throw new Error("Expected re-rooted session file");
		expectFile(resumed.file, oldFile);
		for (const file of untouched) expect(fs.existsSync(file)).toBe(true);
		expect(resumed.cwd).toBe(path.resolve(cwdB));
		const entries = await loadEntriesFromFile(resumed.file);
		expect(await headerCwd(resumed.file)).toBe(path.resolve(cwdB));
		expect(entries.filter(e => e.type === "message" && e.message.role === "user")).toHaveLength(1);
	});

	it("re-roots the copy the breadcrumb session went on in, not the file it names", async () => {
		// Both files' last turns land in the same millisecond, as on a fast machine.
		setSystemTime(new Date("2026-02-01T00:00:00.000Z"));
		try {
			await reRootsContinuation();
		} finally {
			setSystemTime();
		}
	});

	async function reRootsContinuation(): Promise<void> {
		const oldFile = await persist(cwdA);
		// A write while another live process owns the session moves it off to a sibling that continues it.
		const owner = await SessionManager.open(oldFile, undefined, ownedElsewhere(await headerId(oldFile)));
		owner.appendMessage({ role: "user", content: "after the move-off", timestamp: 2 });
		await owner.close();
		const sibling = owner.getSessionFile() ?? "";
		const newId = owner.getSessionId();
		expect(sibling).not.toBe(oldFile);
		await leaveA(oldFile, "move");

		const followed: string[] = [];
		const resumed = await continueFrom(cwdB, undefined, undefined, followed);
		expect(followed).toEqual([sibling]);
		expect(resumed.id).toBe(newId);
		expect(resumed.cwd).toBe(path.resolve(cwdB));
		expect(JSON.stringify(resumed.entries)).toContain("after the move-off");
		expect(fs.existsSync(oldFile)).toBe(true);
	}
});
