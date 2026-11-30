import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { SessionInfo } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createRoot } from "@oh-my-pi/pi-tui";
import * as SessionSelectorScreen from "../../../src/ui/overlays/pickers/session-selector";
import { initTheme } from "../../../src/ui/theme/service";

beforeAll(() => initTheme());
afterEach(() => vi.restoreAllMocks());

/** Calls to `mock` from now on, as a promise of the next one (the picker's resume runs detached from its pick). */
function nextCall(mock: { mockImplementationOnce(fn: () => void): unknown }): Promise<void> {
	const called = Promise.withResolvers<void>();
	mock.mockImplementationOnce(() => called.resolve());
	return called.promise;
}

type ResumeSwitchOptions = { onCwdChange?: (newCwd: string, previousCwd: string) => Promise<boolean> };

function createResumeContext(opts: { flushFails?: boolean; sourceCwd?: string; previousSessionFile?: string } = {}) {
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
	const focus = vi.fn();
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
			getSessionDir: () => "/tmp",
			getSessionFile: () => state.file,
			moveTo,
		},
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
		statusLine: { refresh: vi.fn(), resetActiveTime: vi.fn() },
		shell: {
			focus,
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
		focus,
		flush,
		switchesTo,
		openPicker,
		resume: (sessionPath: string, options?: { settingsFlushed?: boolean }) =>
			new SelectorController(ctx).handleResumeSession(sessionPath, options),
	};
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
		const { ctx, switchSession, close, focus, flush, openPicker } = createResumeContext();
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
		expect(focus).not.toHaveBeenCalled();
		expect(switchSession).not.toHaveBeenCalled();

		const closed = nextCall(close);
		picker.onSelect(session);
		await closed;
		expect(switchSession).toHaveBeenCalledTimes(1);
		expect(close).toHaveBeenCalledTimes(1);
	});

	it("closes the selector and restores editor focus when switching rejects after preflight", async () => {
		const session = pickerSession("rejected-resume");
		const { ctx, switchSession, close, focus, openPicker } = createResumeContext();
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
		// The keys go back to the editor area (the composer, or a prompt shown in its place).
		expect(focus).toHaveBeenLastCalledWith(null);
	});
});
