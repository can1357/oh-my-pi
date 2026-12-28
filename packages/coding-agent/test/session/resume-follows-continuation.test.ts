import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Args } from "@oh-my-pi/pi-coding-agent/cli/args";
import type { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EVAL_STATE_CONTEXT_TYPE } from "@oh-my-pi/pi-coding-agent/eval/state";
import { createSessionManager } from "@oh-my-pi/pi-coding-agent/main";
import {
	findRpcOpenSessionTarget,
	openRpcSession,
	type RpcOpenSessionSession,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { SESSION_EXIT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { findSessionContinuation, type SessionContinuation } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { readSessionHeaderId } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager, type SessionPersistenceNotice } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { writeTerminalBreadcrumb } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { __resetDirsFromEnvForTests, getTerminalSessionsDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { IsolatedDaemon } from "../fixtures/daemon-harness";

const SESSION_MANAGER_MODULE = path.join(import.meta.dir, "../../src/session/session-manager.ts");
const EXIT_DIAGNOSTICS_MODULE = path.join(import.meta.dir, "../../src/session/exit-diagnostics.ts");

/**
 * Another live omp process that resumed the session file in argv. Each stdin line makes one write and replies with
 * the file it saved to: `append <text>` a user turn (the first write makes it the file's owner); `warm` the usage of
 * an idle cache refresh; `compact` an idle compaction and the eval-state snapshot after it; `clear` the reset
 * boundary `/clear` leaves; `exit` the `session_exit` marker every omp process appends on its way out, then closes.
 */
const HOLDER_SCRIPT = `
import { SessionManager } from ${JSON.stringify(SESSION_MANAGER_MODULE)};
import { SESSION_EXIT_CUSTOM_TYPE } from ${JSON.stringify(EXIT_DIAGNOSTICS_MODULE)};
const manager = await SessionManager.open(process.argv[2], undefined, undefined, { suppressBreadcrumb: true });
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const writes = {
	exit: () => manager.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, { reason: "dispose", kind: "normal", recordedAt: new Date().toISOString() }),
	warm: () => manager.appendModelUsage({ purpose: "cache-warm", api: "openai-completions", provider: "stub", model: "stub", usage, stopReason: "stop" }, { sessionId: manager.getSessionId(), parentId: manager.getLeafId() }),
	compact: () => {
		manager.appendCompaction("summary", undefined, manager.getLeafId(), 0);
		manager.appendMessage({ role: "custom", customType: ${JSON.stringify(EVAL_STATE_CONTEXT_TYPE)}, content: "eval state", display: false, attribution: "agent", timestamp: Date.now() });
	},
	clear: () => manager.appendResetBoundary(),
};
process.stdout.write(manager.getSessionFile() + "\\n");
for await (const line of console) {
	(writes[line] ?? (() => manager.appendMessage({ role: "user", content: line.slice("append ".length), timestamp: Date.now() })))();
	await manager.flush();
	if (line === "exit") break;
	process.stdout.write(manager.getSessionFile() + "\\n");
}
await manager.close();
`;

const stubSettings = { get: () => undefined } as unknown as Settings;

// Resume writes breadcrumbs and the custom-session-file registry under the agent dir.
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
let agentDir: TempDir;
let tempDir: TempDir;
// Session ownership is a daemon lease; this process and every holder share one isolated daemon.
let daemon: IsolatedDaemon;
beforeAll(async () => {
	daemon = await IsolatedDaemon.running();
});
afterAll(() => daemon.dispose());

beforeEach(() => {
	agentDir = TempDir.createSync("omp-resume-continuation-agent-");
	tempDir = TempDir.createSync("omp-resume-continuation-");
	setAgentDir(agentDir.join("agent"));
});

afterEach(() => {
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	__resetDirsFromEnvForTests();
	agentDir.removeSync();
	tempDir.removeSync();
});

interface Holder {
	/** Send one HOLDER_SCRIPT command; resolves to the file the write was saved to. */
	send(command: string): Promise<string>;
	exit(): Promise<void>;
}

async function holdElsewhere(sessionFile: string): Promise<Holder> {
	const script = tempDir.join("holder-process.ts");
	await Bun.write(script, HOLDER_SCRIPT);
	// The live `process.env`, so the holder meets this process's session-owner leases.
	const child = Bun.spawn([process.execPath, script, sessionFile], {
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		env: process.env,
	});
	const reader = child.stdout.getReader();
	const decoder = new TextDecoder();
	let buffered = "";
	const nextLine = async () => {
		while (!buffered.includes("\n")) {
			const { done, value } = await reader.read();
			if (done) throw new Error(`The holder exited early: ${await new Response(child.stderr).text()}`);
			buffered += decoder.decode(value);
		}
		const [line] = buffered.split("\n", 1);
		buffered = buffered.slice(line.length + 1);
		return line;
	};
	await nextLine();
	return {
		send(command) {
			child.stdin.write(`${command}\n`);
			child.stdin.flush();
			return nextLine();
		},
		async exit() {
			child.stdin.write("exit\n");
			child.stdin.end();
			await child.exited;
		},
	};
}

function open(sessionFile: string): Promise<SessionManager> {
	return SessionManager.open(sessionFile, path.dirname(sessionFile), new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
}

const turn = (content: string) => (manager: SessionManager) =>
	manager.appendMessage({ role: "user", content, timestamp: Date.now() });

/** Leave the current millisecond: this process and the holder stamp entries from one clock, and a tie has no newer copy. */
function nextMillisecond(): void {
	const now = Date.now();
	while (Date.now() <= now);
}

let lastWrite = 0;
/** Make `file` the most recently written one; file times can be too coarse to order two real writes. */
async function markWrittenLast(file: string): Promise<void> {
	lastWrite = Math.max(lastWrite, Date.now()) + 1_000;
	await fs.utimes(file, new Date(lastWrite), new Date(lastWrite));
}

/**
 * Open `sessionFile` in this process, make one `write` and close; returns the file it saved to. A write to a file
 * another live process owns moves the session to a sibling and says so.
 */
async function writeOnce(sessionFile: string, write: (manager: SessionManager) => void): Promise<string> {
	nextMillisecond();
	const manager = await open(sessionFile);
	const notices: SessionPersistenceNotice[] = [];
	manager.onPersistenceNotice(notice => notices.push(notice));
	write(manager);
	await manager.close();
	nextMillisecond();
	const savedTo = manager.getSessionFile() ?? "";
	await markWrittenLast(savedTo);
	const moved = savedTo !== sessionFile;
	expect(notices).toEqual(moved ? [{ reason: "open-elsewhere", from: sessionFile, to: savedTo }] : []);
	return savedTo;
}

async function userTurnsIn(sessionFile: string): Promise<unknown[]> {
	return (await open(sessionFile))
		.getEntries()
		.flatMap(entry => (entry.type === "message" && entry.message.role === "user" ? [entry.message.content] : []));
}

async function createSession(dir = tempDir): Promise<string> {
	const creator = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
	await creator.ensureOnDisk();
	turn("before")(creator);
	const sessionFile = creator.getSessionFile();
	if (!sessionFile) throw new Error("Expected session file");
	await creator.close();
	return sessionFile;
}

interface Files {
	original: string;
	continuation: string;
}

/**
 * The scenario resume must recover from: a holder owns `original` (created unless given), this process resumes it
 * and continues in a sibling with one `write`, `afterMove` runs, then the holder exits last (so the old file's last
 * write is its exit marker).
 */
async function moveOff({
	original,
	write = turn("continued turn"),
	afterMove,
}: {
	original?: string;
	write?: (manager: SessionManager) => void;
	afterMove?: (holder: Holder, files: Files) => Promise<unknown>;
} = {}): Promise<Files> {
	const file = original ?? (await createSession());
	const holder = await holdElsewhere(file);
	let files: Files;
	try {
		await holder.send("append holder turn");
		files = { original: file, continuation: await writeOnce(file, write) };
		expect(files.continuation).not.toBe(file);
		await afterMove?.(holder, files);
	} finally {
		await holder.exit();
	}
	await markWrittenLast(file);
	return files;
}

const holderKeptGoing = (holder: Holder) => holder.send("append holder kept going");

/**
 * Both copies went on after the move: the holder kept writing `original`, so it has the newest turn; then a process
 * on the continuation wrote its exit record, so the continuation is the most recently written file.
 */
async function divergedWithContinuationWrittenLast(original?: string): Promise<Files> {
	const files = await moveOff({ original, afterMove: holderKeptGoing });
	const exitRecord = { reason: "dispose", kind: "normal", recordedAt: new Date().toISOString() };
	expect(await writeOnce(files.continuation, m => m.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, exitRecord))).toBe(
		files.continuation,
	);
	return files;
}

/** A terminal with no record of its last session: `--continue` picks the most recently written file. */
const forgetLastSessions = () => fs.rm(getTerminalSessionsDir(), { recursive: true, force: true });

type By = "path" | "id" | "session-id" | "continue";

async function argsFor(by: By, original: string): Promise<Partial<Args>> {
	if (by === "continue") return { continue: true, sessionDir: tempDir.path() };
	if (by === "path") return { resume: original };
	const sessionId = await readSessionHeaderId(original);
	if (!sessionId) throw new Error("Expected a session id");
	return by === "session-id"
		? { sessionId, sessionDir: tempDir.path() }
		: { resume: sessionId, sessionDir: tempDir.path() };
}

/** Start up as the CLI would with `args`; `inspect` sees the live session before it closes. */
async function startup(args: Partial<Args>, inspect?: (manager: SessionManager) => Promise<void>) {
	const parsed: Args = {
		messages: [],
		fileArgs: [],
		unknownFlags: new Map(),
		unrecognizedFlags: [],
		invalidFlagValues: [],
		...args,
	};
	const followed: SessionContinuation[] = [];
	const manager = await createSessionManager(parsed, tempDir.path(), stubSettings, async () => "unavailable", {
		onSessionContinuation: c => followed.push(c),
	});
	if (!manager) throw new Error("Expected a session");
	try {
		await inspect?.(manager);
		const opened = { file: manager.getSessionFile(), id: manager.getSessionId(), entries: manager.getEntries() };
		return { ...opened, followed, continued: parsed.continue };
	} finally {
		await manager.close();
	}
}

/** The files `open_session` switches an RPC process, still on its startup session, to for the session directory. */
async function rpcOpens(): Promise<string[]> {
	const switchedTo: string[] = [];
	const host = {
		sessionFile: agentDir.join("startup.jsonl"),
		sessionManager: { getSessionId: () => "startup" },
		messages: [],
		model: undefined,
		setModel: async () => ({ switched: true }),
		newSession: async () => true,
		switchSession: async (sessionPath: string) => switchedTo.push(sessionPath) > 0,
	} as unknown as RpcOpenSessionSession;
	const target = await findRpcOpenSessionTarget(host, { sessionDir: tempDir.path() });
	expect((await openRpcSession(host, target)).resumed).toBe(true);
	return switchedTo;
}

describe("--resume of a session that continued in a sibling file", () => {
	// `continue`: the old file holds the holder's exit record, so it is the most recently written file.
	it.each([
		["path", undefined, false],
		["id", undefined, false],
		["session-id", undefined, false],
		["continue", undefined, false],
		["path", "warm", false],
		["path", "compact", false],
		// Conflict recovery leaves a file that no longer reads as its session as it found it.
		["path", undefined, true],
		["id", undefined, true],
		["session-id", undefined, true],
	] as const)(
		"resumes the continuation, not the superseded file, by %s (idle write: %p, unreadable original: %p)",
		async (by, idle, unreadable) => {
			const { original, continuation } = await moveOff({
				afterMove: async (holder, files) => idle && expect(await holder.send(idle)).toBe(files.original),
			});
			const args = await argsFor(by, original);
			if (unreadable) await Bun.write(original, "not a session journal\n");

			const { file, followed } = await startup(args);
			expect(file).toBe(continuation);
			expect(followed.map(c => ({ from: c.from, to: c.session.path, copies: c.copies }))).toEqual([
				{ from: original, to: continuation, copies: 2 },
			]);
			expect(await userTurnsIn(continuation)).toEqual(["before", "holder turn", "continued turn"]);
			// An RPC host opening the session directory lands where `--continue` does.
			if (by === "continue") expect(await rpcOpens()).toEqual([continuation]);
		},
		30_000,
	);

	it.each([
		["", undefined],
		[", with a name of its own,", "current.jsonl"],
	])(
		"continues the original%s when it has the newest turn and the continuation was written last",
		async (_name, rename) => {
			let created = await createSession();
			// A session resumed by path keeps writing a file of any name.
			if (rename) await fs.rename(created, (created = tempDir.join(rename)));
			const { original } = await divergedWithContinuationWrittenLast(created);
			await forgetLastSessions();

			const { file, followed } = await startup({ continue: true, sessionDir: tempDir.path() });
			expect(file).toBe(original);
			// The notice must not say the picked continuation went on in the older copy it continues.
			expect(followed.map(c => c.relation)).toEqual(["earlier"]);
			expect(await rpcOpens()).toEqual([original]);
		},
		30_000,
	);

	it("keeps the terminal's own last session when both copies went on, even if the other copy has the newest turn", async () => {
		const { continuation } = await divergedWithContinuationWrittenLast();
		// A terminal id is needed to keep a record of its last session, so give this test its own.
		const pane = process.env.TMUX_PANE;
		process.env.TMUX_PANE = "%resume-continuation-test";
		try {
			await forgetLastSessions();
			writeTerminalBreadcrumb(tempDir.path(), continuation);
			expect((await startup({ continue: true, sessionDir: tempDir.path() })).file).toBe(continuation);
		} finally {
			if (pane === undefined) delete process.env.TMUX_PANE;
			else process.env.TMUX_PANE = pane;
		}
	}, 30_000);

	it.each<[string, () => Promise<Files>, By, keyof Files]>([
		[
			"continues the continuation when both went on, it has the newest turn and the original was written last",
			async () => {
				const files = await moveOff({
					afterMove: async (holder, { continuation }) => {
						await holderKeptGoing(holder);
						expect(await writeOnce(continuation, turn("continuation went on later"))).toBe(continuation);
					},
				});
				await forgetLastSessions();
				return files;
			},
			"continue",
			"continuation",
		],
		[
			"keeps the asked-for file when its own conversation moved on after the continuation",
			() => moveOff({ afterMove: holderKeptGoing }),
			"path",
			"original",
		],
		[
			"keeps the asked-for file when both copies went on, even if the continuation wrote a turn last",
			async () => {
				const files = await moveOff({ afterMove: holderKeptGoing });
				expect(await writeOnce(files.continuation, turn("continuation wrote last"))).toBe(files.continuation);
				return files;
			},
			"path",
			"original",
		],
		[
			"resumes the continuation when all it did after the move was a /clear",
			() => moveOff({ write: manager => manager.appendResetBoundary() }),
			"path",
			"continuation",
		],
		[
			"keeps the asked-for file when its own process ran /clear after the continuation",
			() => moveOff({ afterMove: async (holder, files) => expect(await holder.send("clear")).toBe(files.original) }),
			"path",
			"original",
		],
		[
			"follows the continuation of a session whose header outgrew the listing prefix",
			async () => {
				// Many recorded moves (`previousSessionFiles`) grow the header past the 4 KB prefix the listing reads.
				const original = await createSession();
				const lines = (await Bun.file(original).text()).split("\n");
				const index = lines.findIndex(line => line.includes('"type":"session"'));
				const header = JSON.parse(lines[index]);
				header.previousSessionFiles = Array.from({ length: 40 }, (_, i) =>
					path.join(path.dirname(original), `moved-${i}`.padEnd(120, "x"), path.basename(original)),
				);
				lines[index] = JSON.stringify(header);
				await Bun.write(original, lines.join("\n"));
				return moveOff({ original });
			},
			"path",
			"continuation",
		],
		[
			"does not follow a deliberate fork",
			async () => {
				const original = await createSession();
				const forker = await open(original);
				const forked = await forker.fork();
				turn("on the fork")(forker);
				await forker.close();
				if (!forked) throw new Error("Expected a fork");
				expect(forked.newSessionFile).not.toBe(original);
				return { original, continuation: forked.newSessionFile };
			},
			"path",
			"original",
		],
	])(
		"%s",
		async (_name, scenario, by, opens) => {
			const files = await scenario();
			expect((await startup(await argsFor(by, files.original))).file).toBe(files[opens]);
		},
		30_000,
	);

	it("moves off again when the continuation is itself open in another live process", async () => {
		const { original, continuation } = await moveOff();
		const continuationId = await readSessionHeaderId(continuation);
		const holder = await holdElsewhere(continuation);
		try {
			await holder.send("append holder on the continuation");
			let savedTo = "";
			await startup({ resume: original }, async manager => {
				const notices: SessionPersistenceNotice[] = [];
				manager.onPersistenceNotice(notice => notices.push(notice));
				turn("after resume")(manager);
				await manager.flush();
				savedTo = manager.getSessionFile() ?? "";
				expect(notices).toEqual([{ reason: "open-elsewhere", from: continuation, to: savedTo }]);
				expect(manager.getHeader()?.continuationOf).toBe(continuationId);
			});
			expect(await userTurnsIn(savedTo)).toEqual([
				"before",
				"holder turn",
				"continued turn",
				"holder on the continuation",
				"after resume",
			]);
		} finally {
			await holder.exit();
		}
		expect(await userTurnsIn(continuation)).not.toContain("after resume");
	}, 30_000);

	it("opens the continuation from SessionManager.continueRecent itself, for SDK callers", async () => {
		const { original, continuation } = await moveOff();
		const followed: SessionContinuation[] = [];
		const manager = await SessionManager.continueRecent(tempDir.path(), tempDir.path(), undefined, {
			onSessionContinuation: c => followed.push(c),
		});
		await manager.close();
		expect(manager.getSessionFile()).toBe(continuation);
		expect(followed.map(c => ({ from: c.from, to: c.session.path }))).toEqual([{ from: original, to: continuation }]);
	}, 30_000);

	it("stops at a middle copy whose own process went on after the next copy was made", async () => {
		const { original, continuation: middle } = await moveOff({ write: turn("middle turn") });
		const { continuation: last } = await moveOff({
			original: middle,
			write: turn("last turn"),
			afterMove: async holder => expect(await holderKeptGoing(holder)).toBe(middle),
		});
		expect(await writeOnce(last, turn("last copy wrote last"))).toBe(last);

		const { file, followed } = await startup({ resume: original });
		expect(file).toBe(middle);
		expect(followed.map(c => ({ to: c.session.path, copies: c.copies }))).toEqual([{ to: middle, copies: 2 }]);
	}, 30_000);

	it("reads only the header of a later sibling that continues nothing", async () => {
		const original = await createSession();
		const created = new Date(Date.now() + 60_000).toISOString();
		const sibling = tempDir.join(`${created.replace(/[:.]/g, "-")}_unrelated.jsonl`);
		const header = { type: "session", version: 3, id: "unrelated", timestamp: created, cwd: tempDir.path() };
		const filler = { type: "custom", customType: "filler", data: "x".repeat(16_384), id: "f1", parentId: null };
		await Bun.write(sibling, `${JSON.stringify(header)}\n${JSON.stringify({ ...filler, timestamp: created })}\n`);
		const scanned: string[] = [];
		class CountingStorage extends FileSessionStorage {
			override async scanLines(file: string, visit: (line: string) => boolean): Promise<void> {
				scanned.push(file);
				return super.scanLines(file, visit);
			}
		}

		expect(await findSessionContinuation(original, new CountingStorage())).toBeUndefined();
		expect(scanned).not.toContain(sibling);
	});

	it.each(["id", "session-id"] as const)(
		"follows a replaced file by %s, but resumes its new contents by path",
		async by => {
			const { original, continuation } = await moveOff();
			const byId = await argsFor(by, original);
			// Another session's journal now sits at the original's path.
			using otherDir = TempDir.createSync("omp-resume-continuation-other-");
			await Bun.write(original, await Bun.file(await createSession(otherDir)).text());
			const otherId = await readSessionHeaderId(original);
			expect(otherId).not.toBe(byId.resume ?? byId.sessionId);

			expect((await startup(byId)).file).toBe(continuation);
			const byPath = await startup({ resume: original });
			expect(byPath.file).toBe(original);
			expect(otherId).toBe(byPath.id);
		},
		30_000,
	);
});

describe("--continue while the picked session is open in another live process", () => {
	it.each([
		["continues the newest session no other process writes when another writes the newest", true],
		["starts a new session, as a plain launch does, when another writes the only session", false],
	])(
		"%s",
		async (_name, withOlder) => {
			const older = withOlder ? await createSession() : undefined;
			const held = await createSession();
			const holder = await holdElsewhere(held);
			try {
				expect(await holder.send("append holder turn")).toBe(held);
				const opened = await startup({ continue: true, sessionDir: tempDir.path() });
				if (older) {
					expect(opened.file).toBe(older);
					expect(opened.continued).toBe(true);
				} else {
					// Resuming would duplicate the running conversation into a sibling on the first write.
					expect(opened.file).not.toBe(held);
					expect(opened.entries).toEqual([]);
					// Startup then runs as a plain launch, not as a resume.
					expect(opened.continued).toBe(false);
				}
			} finally {
				await holder.exit();
			}
		},
		30_000,
	);
});
