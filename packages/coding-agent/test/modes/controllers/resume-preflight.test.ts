import { afterEach, beforeAll, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { SessionInfo } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { readSessionInfo } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createRoot } from "@oh-my-pi/pi-tui";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import * as utilsModule from "@oh-my-pi/pi-utils";
import * as SessionSelectorScreen from "../../../src/ui/overlays/pickers/session-selector";
import { initTheme } from "../../../src/ui/theme/service";

beforeAll(() => initTheme());
afterEach(async () => {
	vi.restoreAllMocks();
	for (const file of createdSessionFiles.splice(0)) await fs.rm(file, { force: true });
});

const createdSessionFiles: string[] = [];

/** Calls to `mock` from now on, as a promise of the next one (the picker's resume runs detached from its pick). */
function nextCall(mock: { mockImplementationOnce(fn: () => void): unknown }): Promise<void> {
	const called = Promise.withResolvers<void>();
	mock.mockImplementationOnce(() => called.resolve());
	return called.promise;
}

type ResumeSwitchOptions = { onCwdChange?: (newCwd: string, previousCwd: string) => Promise<boolean> };

function createResumeContext(
	opts: {
		flushFails?: boolean;
		sourceCwd?: string;
		previousSessionFile?: string;
		sessionDir?: string;
		sessionDirOverride?: string;
	} = {},
) {
	const sourceCwd = opts.sourceCwd ?? "/tmp/source-project";
	const state = {
		cwd: sourceCwd,
		file: opts.previousSessionFile,
		/** The session file each observer-registry reset saw. */
		resets: [] as (string | undefined)[],
	};
	const switchSession = vi.fn(async (_sessionPath: string, _options?: ResumeSwitchOptions) => true);
	const applyCwdChange = vi.fn(async () => true);
	const moveTo = vi.fn(async (cwd: string) => {
		state.cwd = cwd;
	});
	let picker: SessionSelectorScreen.SessionSelectorProps | undefined;
	const close = vi.fn();
	vi.spyOn(SessionSelectorScreen, "SessionSelector").mockImplementation(props => {
		picker = props;
		return [];
	});
	// Real settings: the picker reads its worktree scope before resuming.
	const settings = Settings.isolated();
	const flush = vi.spyOn(settings, "flush").mockImplementation(async () => {
		if (opts.flushFails) throw new Error("disk full");
	});
	const ctx = {
		session: { switchSession },
		sessionManager: {
			getCwd: () => state.cwd,
			getRecordedCwd: () => state.cwd,
			getSessionDir: () => opts.sessionDir ?? "/tmp",
			getSessionFile: () => state.file,
			moveTo,
		},
		sessionDirOverride: opts.sessionDirOverride ?? opts.sessionDir,
		settings,
		prepareSessionSwitch: vi.fn(async () => {}),
		resetObserverRegistry: vi.fn(() => {
			state.resets.push(state.file);
		}),
		clearTransientSessionUi: vi.fn(),
		applyCwdChange,
		updateEditorBorderColor: vi.fn(),
		renderInitialMessages: vi.fn(),
		reloadTodos: vi.fn(async () => {}),
		showStatus: vi.fn(),
		showError: vi.fn(),
		showHookCustom: vi.fn(async () => undefined),
		statusLine: { refresh: vi.fn(), resetActiveTime: vi.fn() },
		shell: {
			size: () => ({ columns: 80, rows: 24 }),
			overlays: {
				show: vi.fn((factory: () => unknown) => {
					createRoot(factory);
					return { node: {}, closed: false, close };
				}),
			},
		},
	} as unknown as InteractiveModeContext;
	/** Has `switchSession` move to `targetCwd` and apply it, rolling back to the source when that fails. */
	const switchesTo = (targetCwd: string) =>
		switchSession.mockImplementation(async (_sessionPath, options) => {
			state.cwd = targetCwd;
			const applied = options?.onCwdChange ? await options.onCwdChange(targetCwd, sourceCwd) : true;
			if (!applied) state.cwd = sourceCwd;
			return applied;
		});
	/** Opens the session picker listing `session` and returns its props. */
	const openPicker = async (session: SessionInfo) => {
		await ensureSessionWithUsableRecordedCwd(session.path);
		vi.spyOn(SessionManager, "listForPicker").mockResolvedValue({
			sessions: [session],
			complete: Promise.resolve([session]),
		});
		await new SelectorController(ctx).showSessionSelector();
		return picker!;
	};
	return {
		ctx,
		switchSession,
		applyCwdChange,
		moveTo,
		state,
		close,
		flush,
		switchesTo,
		openPicker,
		resume: async (sessionPath: string, options?: { settingsFlushed?: boolean }) => {
			await ensureSessionWithUsableRecordedCwd(sessionPath);
			return new SelectorController(ctx).handleResumeSession(sessionPath, options);
		},
		resumeExisting: (sessionPath: string, options?: { settingsFlushed?: boolean }) =>
			new SelectorController(ctx).handleResumeSession(sessionPath, options),
	};
}

async function ensureSessionWithUsableRecordedCwd(sessionPath: string): Promise<void> {
	try {
		await fs.access(sessionPath);
		return;
	} catch {}
	await fs.mkdir(path.dirname(sessionPath), { recursive: true });
	await fs.writeFile(
		sessionPath,
		`${JSON.stringify({
			type: "session",
			id: "resume-preflight",
			timestamp: "2026-01-01T00:00:00.000Z",
			cwd: os.tmpdir(),
		})}\n`,
	);
	createdSessionFiles.push(sessionPath);
}

/** Runs `body` with real source and target directories, cleaned up afterwards. */
async function withDirs(body: (sourceCwd: string, targetCwd: string) => Promise<void>): Promise<void> {
	const sourceCwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-resume-source-"));
	const targetCwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-resume-target-"));
	try {
		await body(sourceCwd, targetCwd);
	} finally {
		await fs.rm(sourceCwd, { recursive: true, force: true });
		await fs.rm(targetCwd, { recursive: true, force: true });
	}
}

const pickerSession = (id: string): SessionInfo => ({
	path: `/tmp/${id}.jsonl`,
	id,
	cwd: "/tmp",
	title: id,
	created: new Date("2026-01-01T00:00:00Z"),
	modified: new Date("2026-01-02T00:00:00Z"),
	messageCount: 1,
	size: 1,
	firstMessage: "first",
	allMessagesText: "first",
});

describe("SelectorController.handleResumeSession preflight flush", () => {
	it("aborts resume and returns false when flush fails, leaving session untouched", async () => {
		const { ctx, switchSession, applyCwdChange, resume } = createResumeContext({ flushFails: true });
		expect(await resume("/tmp/some-session.jsonl")).toBe(false);
		expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("disk full"));
		for (const untouched of [
			ctx.prepareSessionSwitch,
			ctx.resetObserverRegistry,
			ctx.clearTransientSessionUi,
			switchSession,
			applyCwdChange,
			ctx.showStatus,
		]) {
			expect(untouched).not.toHaveBeenCalled();
		}
	});

	it.each([false, true])(
		"flushes unless already flushed (settingsFlushed=%p), then switches and applies the cwd",
		async settingsFlushed => {
			await withDirs(async (sourceCwd, targetCwd) => {
				const { ctx, switchSession, applyCwdChange, switchesTo, resume } = createResumeContext({ sourceCwd });
				switchesTo(targetCwd);
				expect(await resume("/tmp/some-session.jsonl", { settingsFlushed })).toBe(true);
				expect(ctx.settings.flush).toHaveBeenCalledTimes(settingsFlushed ? 0 : 1);
				expect(ctx.clearTransientSessionUi).toHaveBeenCalled();
				expect(switchSession).toHaveBeenCalledWith(
					"/tmp/some-session.jsonl",
					expect.objectContaining({ onCwdChange: expect.any(Function) }),
				);
				expect(applyCwdChange).toHaveBeenCalledWith(targetCwd, expect.objectContaining({ restore: false }));
				expect(ctx.showError).not.toHaveBeenCalled();
				expect(ctx.showStatus).toHaveBeenCalled();
			});
		},
	);

	it("restores an in-memory source when cwd application fails", async () => {
		await withDirs(async (sourceCwd, targetCwd) => {
			const { ctx, applyCwdChange, moveTo, state, switchesTo, resume } = createResumeContext({ sourceCwd });
			applyCwdChange.mockResolvedValue(false);
			switchesTo(targetCwd);
			expect(await resume("/tmp/memory-session.jsonl")).toBe(false);
			expect(state.cwd).toBe(sourceCwd);
			expect(moveTo).not.toHaveBeenCalled();
			expect(ctx.clearTransientSessionUi).not.toHaveBeenCalled();
			// The source session stays active, and so do its subagents in the tray.
			expect(state.resets).toEqual([]);
			expect(ctx.showStatus).not.toHaveBeenCalled();
		});
	});

	it("points the subagent registry at the resumed session, not the one it left", async () => {
		const { switchSession, state, resume } = createResumeContext({
			previousSessionFile: "/tmp/with-subagents.jsonl",
		});
		switchSession.mockImplementation(async sessionPath => {
			state.file = sessionPath;
			return true;
		});
		expect(await resume("/tmp/without-subagents.jsonl")).toBe(true);
		expect(state.resets).toEqual(["/tmp/without-subagents.jsonl"]);
	});

	it("does not retry a cancelled rollback switch", async () => {
		await withDirs(async (sourceCwd, targetCwd) => {
			const { switchSession, applyCwdChange, moveTo, state, switchesTo, resume } = createResumeContext({
				sourceCwd,
				previousSessionFile: "/tmp/source-session.jsonl",
			});
			applyCwdChange.mockResolvedValue(false);
			const toTarget = switchesTo(targetCwd).getMockImplementation()!;
			switchSession.mockImplementation(async (sessionPath, options) =>
				sessionPath === "/tmp/source-session.jsonl" ? false : toTarget(sessionPath, options),
			);
			expect(await resume("/tmp/target-session.jsonl")).toBe(false);
			expect(switchSession).toHaveBeenCalledTimes(1);
			expect(moveTo).not.toHaveBeenCalled();
			expect(state.cwd).toBe(sourceCwd);
		});
	});

	it("keeps the selector open and unlocked for retry when the settings flush fails", async () => {
		const session = pickerSession("canceled-picker-resume");
		const { ctx, switchSession, close, flush, openPicker } = createResumeContext();
		flush.mockRejectedValueOnce(new Error("disk full"));
		const picker = await openPicker(session);

		const failed = nextCall(ctx.showError as never);
		picker.onSelect(session);
		expect(picker.locked?.()).toBe(true);
		await failed;
		// The failed resume settles before the picker unlocks.
		await Promise.resolve();
		expect(picker.locked?.()).toBe(false);
		expect(close).not.toHaveBeenCalled();
		expect(switchSession).not.toHaveBeenCalled();

		const closed = nextCall(close);
		picker.onSelect(session);
		await closed;
		expect(switchSession).toHaveBeenCalledTimes(1);
		expect(close).toHaveBeenCalledTimes(1);
	});

	it("closes the selector and reports the error when switching rejects after preflight", async () => {
		const session = pickerSession("rejected-resume");
		const { ctx, switchSession, close, openPicker } = createResumeContext();
		switchSession.mockRejectedValue(new Error("switch failed"));
		const picker = await openPicker(session);

		const closed = nextCall(close);
		picker.onSelect(session);
		await closed;
		expect(ctx.showError).toHaveBeenCalledWith("switch failed");
		expect(ctx.settings.flush).toHaveBeenCalledTimes(1);
		expect(switchSession).toHaveBeenCalledWith(
			session.path,
			expect.objectContaining({ onCwdChange: expect.any(Function) }),
		);
		expect(close).toHaveBeenCalledTimes(1);
	});
});

async function writeSessionAt(recordedCwd: string, sessionDir: string) {
	const manager = SessionManager.create(recordedCwd, sessionDir);
	manager.appendMessage({ role: "user", content: "saved conversation", timestamp: Date.now() });
	await manager.ensureOnDisk();
	const sessionPath = manager.getSessionFile();
	if (!sessionPath) throw new Error("Expected a persisted session file");
	await manager.close();
	return sessionPath;
}

describe("SelectorController session recovery transaction", () => {
	let agentDir: string;
	let previousAgentDir: string;
	beforeEach(async () => {
		previousAgentDir = getAgentDir();
		agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-resume-agent-"));
		setAgentDir(agentDir);
	});
	afterEach(async () => {
		setAgentDir(previousAgentDir);
		await fs.rm(agentDir, { recursive: true, force: true });
	});

	it("resumes a session whose recorded cwd is usable", async () => {
		using sessions = TempDir.createSync("@omp-resume-recovery-");
		const recordedCwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-resume-live-"));
		try {
			const sessionPath = await writeSessionAt(recordedCwd, sessions.path());
			const { switchSession, resumeExisting } = createResumeContext({
				sourceCwd: recordedCwd,
				sessionDir: sessions.path(),
			});

			expect(await resumeExisting(sessionPath)).toBe(true);
			expect(switchSession).toHaveBeenCalledTimes(1);
			expect((await readSessionInfo(sessionPath))?.cwd).toBe(recordedCwd);
		} finally {
			await fs.rm(recordedCwd, { recursive: true, force: true });
		}
	});

	it("relocates a stranded session and rolls it back when the switch is rejected", async () => {
		using sessions = TempDir.createSync("@omp-resume-recovery-");
		const sourceCwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-resume-gone-"));
		const targetCwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-resume-target-"));
		try {
			const sessionPath = await writeSessionAt(sourceCwd, sessions.path());
			await fs.rm(sourceCwd, { recursive: true, force: true });
			vi.spyOn(SessionManager, "isStrandedIn").mockResolvedValue(true);
			const { switchSession, resumeExisting } = createResumeContext({
				sourceCwd: targetCwd,
			});
			switchSession.mockResolvedValue(false);

			expect(await resumeExisting(sessionPath)).toBe(false);
			expect(switchSession).toHaveBeenCalledTimes(1);
			expect((await readSessionInfo(sessionPath))?.cwd).toBe(sourceCwd);
			expect(await SessionManager.list(targetCwd)).toHaveLength(0);
		} finally {
			await fs.rm(targetCwd, { recursive: true, force: true });
		}
	});

	it("relocates a stranded session into the repository on a committed switch", async () => {
		using sessions = TempDir.createSync("@omp-resume-recovery-");
		const sourceCwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-resume-gone-"));
		const targetCwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-resume-target-"));
		try {
			const sessionPath = await writeSessionAt(sourceCwd, sessions.path());
			await fs.rm(sourceCwd, { recursive: true, force: true });
			vi.spyOn(SessionManager, "isStrandedIn").mockResolvedValue(true);
			const { switchSession, resumeExisting } = createResumeContext({
				sourceCwd: targetCwd,
			});

			expect(await resumeExisting(sessionPath)).toBe(true);
			expect(switchSession).toHaveBeenCalledWith(
				expect.any(String),
				expect.objectContaining({ onCwdChange: expect.any(Function) }),
			);
			const relocated = await SessionManager.list(targetCwd);
			expect(relocated).toHaveLength(1);
			expect(relocated[0]?.cwd).toBe(targetCwd);
			expect(
				await fs.access(sessionPath).then(
					() => true,
					() => false,
				),
			).toBe(false);
		} finally {
			await fs.rm(targetCwd, { recursive: true, force: true });
		}
	});

	it("moves to the directory chosen in the overlay", async () => {
		using sessions = TempDir.createSync("@omp-resume-recovery-");
		const sourceCwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-resume-gone-"));
		const liveCwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-resume-live-"));
		const chosenCwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-resume-chosen-"));
		try {
			const sessionPath = await writeSessionAt(sourceCwd, sessions.path());
			await fs.rm(sourceCwd, { recursive: true, force: true });
			vi.spyOn(SessionManager, "isStrandedIn").mockResolvedValue(false);
			const { ctx, switchSession, resumeExisting } = createResumeContext({
				sourceCwd: liveCwd,
			});
			(ctx.showHookCustom as Mock<InteractiveModeContext["showHookCustom"]>).mockResolvedValue({
				directory: chosenCwd,
			});

			expect(await resumeExisting(sessionPath)).toBe(true);
			expect(switchSession).toHaveBeenCalledTimes(1);
			const relocated = await SessionManager.list(chosenCwd);
			expect(relocated).toHaveLength(1);
			expect(relocated[0]?.cwd).toBe(chosenCwd);
			expect(await SessionManager.list(liveCwd)).toHaveLength(0);
		} finally {
			await fs.rm(liveCwd, { recursive: true, force: true });
			await fs.rm(chosenCwd, { recursive: true, force: true });
		}
	});

	it("refuses a non-enterable chosen directory", async () => {
		using sessions = TempDir.createSync("@omp-resume-recovery-");
		const liveCwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-resume-live-"));
		const chosenCwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-resume-chosen-"));
		const enterable = vi.spyOn(utilsModule, "directoryIsEnterable").mockResolvedValue(false);
		try {
			const sessionPath = await writeSessionAt(path.join(os.tmpdir(), "omp-resume-gone-"), sessions.path());
			vi.spyOn(SessionManager, "isStrandedIn").mockResolvedValue(false);
			const { ctx, switchSession, resumeExisting } = createResumeContext({
				sourceCwd: liveCwd,
			});
			(ctx.showHookCustom as Mock<InteractiveModeContext["showHookCustom"]>).mockResolvedValue({
				directory: chosenCwd,
			});

			await expect(resumeExisting(sessionPath)).rejects.toThrow("choose an enterable directory");
			expect(switchSession).not.toHaveBeenCalled();
		} finally {
			enterable.mockRestore();
			await fs.rm(liveCwd, { recursive: true, force: true });
			await fs.rm(chosenCwd, { recursive: true, force: true });
		}
	});

	it("relocates into the launch --session-dir when one is given", async () => {
		using sessions = TempDir.createSync("@omp-resume-recovery-");
		const sourceCwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-resume-gone-"));
		const liveCwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-resume-live-"));
		const chosenCwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-resume-chosen-"));
		try {
			const sessionPath = await writeSessionAt(sourceCwd, sessions.path());
			await fs.rm(sourceCwd, { recursive: true, force: true });
			vi.spyOn(SessionManager, "isStrandedIn").mockResolvedValue(false);
			const { ctx, resumeExisting } = createResumeContext({
				sourceCwd: liveCwd,
				sessionDirOverride: sessions.path(),
			});
			(ctx.showHookCustom as Mock<InteractiveModeContext["showHookCustom"]>).mockResolvedValue({
				directory: chosenCwd,
			});

			expect(await resumeExisting(sessionPath)).toBe(true);
			const bucket = await fs.readdir(sessions.path());
			expect(bucket.filter(entry => entry.endsWith(".jsonl"))).toHaveLength(1);
			expect(await SessionManager.list(chosenCwd, sessions.path())).toHaveLength(1);
		} finally {
			await fs.rm(liveCwd, { recursive: true, force: true });
			await fs.rm(chosenCwd, { recursive: true, force: true });
		}
	});

	it("refuses a session file that is gone instead of creating a replacement", async () => {
		using sessions = TempDir.createSync("@omp-resume-recovery-");
		const { switchSession, resumeExisting } = createResumeContext({ sessionDir: sessions.path() });

		await expect(resumeExisting(path.join(sessions.path(), "missing.jsonl"))).rejects.toThrow(
			"refusing to create a replacement",
		);
		expect(switchSession).not.toHaveBeenCalled();
		await expect(fs.access(path.join(sessions.path(), "missing.jsonl"))).rejects.toThrow();
	});
});
