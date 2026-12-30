import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";

/**
 * Pins the environment the PTY decision reads for one test body: `PI_NO_PTY`
 * is cleared (and restored after), so a stray export cannot flip PTY runs
 * non-PTY. The shell itself is pinned through the isolated settings'
 * `shellPath` by the caller, never through a mocked `getShellConfig`, which
 * `resolveUserShellConfig` can replace with `$SHELL` when `shellPath` is unset.
 */
async function withPtyEnv(body: () => Promise<void>): Promise<void> {
	const noPty = Bun.env.PI_NO_PTY;
	delete Bun.env.PI_NO_PTY;
	try {
		await body();
	} finally {
		if (noPty === undefined) delete Bun.env.PI_NO_PTY;
		else Bun.env.PI_NO_PTY = noPty;
	}
}
import { type PtyRunResult, PtySession } from "@oh-my-pi/pi-natives";
import {
	type BashPtyOptions,
	type BashResult,
	executeBash as executeBashInExecutor,
} from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { KeyEvent } from "@oh-my-pi/pi-tui";
import type { InputEvent } from "@oh-my-pi/pi-tui/driver/contract";
import { printRows } from "../../../src/ui/print-rows";
import "../../../src/ui/styles/transcript/exec-run";
import { type ExecRun, ExecRunBlock } from "../../../src/ui/transcript/exec-run";

/** A key as the driver reports it. */
function key(id: string, raw: string, text?: string): KeyEvent {
	return { id, kind: "press", raw, ...(text ? { text } : {}) } as KeyEvent;
}

/** A successful run ending in `workingDir`, with `fields` overriding the defaults. */
function bashResult(workingDir: string | undefined, fields: Partial<BashResult> = {}): BashResult {
	const output = fields.output ?? "";
	return {
		output,
		exitCode: 0,
		cancelled: false,
		truncated: false,
		totalLines: 1,
		totalBytes: output.length,
		outputLines: 1,
		outputBytes: output.length,
		workingDir,
		...fields,
	};
}

function createCwdContext(
	sourceDir: string,
	options: {
		streaming?: boolean;
		showImages?: boolean;
		shellPath?: string;
		settings?: Record<string, unknown>;
	} = {},
) {
	const state = {
		cwd: sourceDir,
		workspaceCwd: sourceDir,
		artifactCwd: sourceDir,
		executedCwds: [] as string[],
		completedBtwVisible: true,
		gateHeld: false,
	};
	const executeBash = vi.fn(
		async (command: string, _onChunk?: (chunk: string) => void, _options?: { pty?: BashPtyOptions }) => {
			state.executedCwds.push(state.cwd);
			return bashResult(state.cwd, { output: command === "pwd" ? `${state.cwd}\n` : "ok" });
		},
	);
	/** Status line refreshes (the context meter reads the session again). */
	const statusRefresh = vi.fn();
	/** Every `!` run shown, and whether it waited for the turn to end. */
	const runs: { run: ExecRun; deferred: boolean }[] = [];
	const presentExecRun = vi.fn((run: ExecRun, options?: { deferred?: boolean }) => {
		runs.push({ run, deferred: options?.deferred === true });
		return { record: vi.fn() };
	});
	const composerField = {};
	const ctx = {
		session: {
			isStreaming: options.streaming ?? false,
			executeBash,
			moveSession: vi.fn(async (cwd: string) => {
				state.cwd = cwd;
				state.artifactCwd = cwd;
			}),
		},
		sessionManager: {
			getCwd: () => state.cwd,
			captureState: vi.fn(() => ({ cwd: state.cwd, sessionDir: "/tmp/bash-sessions" })),
			restoreState: vi.fn((snapshot: { cwd: string }) => {
				state.cwd = snapshot.cwd;
			}),
			rollbackMove: vi.fn(async (snapshot: { cwd: string }) => {
				state.cwd = snapshot.cwd;
				state.artifactCwd = snapshot.cwd;
			}),
		},
		settings: Settings.isolated({
			"terminal.showImages": options.showImages ?? true,
			...(options.shellPath ? { shellPath: options.shellPath } : {}),
			...options.settings,
		}),
		// Defaults for the PTY interceptor registered before executeBash runs (#21727);
		// individual tests may override these via Object.assign.
		composer: { field: composerField, setKeyPassthrough: vi.fn() },
		keybindings: { matches: () => false },
		interceptInput: vi.fn(() => () => {}),
		shell: { size: () => ({ columns: 80, rows: 24 }), focused: () => composerField },
		toolOutputExpanded: false,
		presentExecRun,
		showError: vi.fn(),
		showWarning: vi.fn(),
		applyCwdChange: vi.fn(async (cwd: string) => {
			expect(state.cwd).toBe(cwd);
			state.workspaceCwd = cwd;
			return true;
		}),
		withBtwSessionMove: vi.fn(async (operation: () => Promise<boolean>) => {
			if (state.gateHeld) throw new Error("Nested session move gate");
			state.gateHeld = true;
			try {
				const moved = await operation();
				if (moved) state.completedBtwVisible = false;
				return moved;
			} finally {
				state.gateHeld = false;
			}
		}),
		shutdown: vi.fn(async () => {}),
		updateEditorBorderColor: vi.fn(),
		reloadTodos: vi.fn(async () => {}),
		statusLine: { refreshVcs: statusRefresh },
	} as unknown as InteractiveModeContext;
	/** Every cwd still at `sourceDir`, completed BTW answers kept. */
	const expectUnmoved = () => {
		expect(state.cwd).toBe(sourceDir);
		expect(state.workspaceCwd).toBe(sourceDir);
		expect(state.artifactCwd).toBe(sourceDir);
		expect(state.completedBtwVisible).toBe(true);
	};
	const run = (...commands: string[]) =>
		commands.reduce(
			(previous, command) => previous.then(() => controller.handleBashCommand(command)),
			Promise.resolve(),
		);
	const controller = new CommandController(ctx);
	return { ctx, executeBash, presentExecRun, runs, state, statusRefresh, expectUnmoved, run };
}

/** Runs `body` with a temp source directory holding a `child` directory. */
async function withDirs(body: (sourceDir: string, childDir: string) => Promise<void>): Promise<void> {
	const sourceDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-bash-cd-"));
	const childDir = path.join(sourceDir, "child");
	await fs.mkdir(childDir);
	try {
		await body(sourceDir, childDir);
	} finally {
		await fs.rm(sourceDir, { recursive: true, force: true });
	}
}

/** The output a finished run shows. */
const finalOutput = (run: ExecRun | undefined) => run?.completion()?.output ?? "";

describe("bash shortcut command", () => {
	it("has the context meter count the run once it is recorded, not before", async () => {
		const { executeBash, statusRefresh, run } = createCwdContext("/tmp");
		const running = Promise.withResolvers<void>();
		const base = executeBash.getMockImplementation()!;
		executeBash.mockImplementationOnce(async (...args) => {
			await running.promise;
			return base(...args);
		});
		const done = run("echo hi");
		await Promise.resolve();
		expect(statusRefresh).not.toHaveBeenCalled();
		running.resolve();
		await done;
		expect(statusRefresh).toHaveBeenCalledTimes(1);
	});

	it("persists standalone and bare cd before the next user-shell command", async () => {
		await withDirs(async (sourceDir, childDir) => {
			const { ctx, executeBash, state, run } = createCwdContext(sourceDir);
			for (const dir of [childDir, sourceDir]) {
				executeBash.mockImplementationOnce(async () => {
					state.executedCwds.push(state.cwd);
					return bashResult(dir);
				});
			}
			await run("cd child", "cd", "pwd");

			expect([state.cwd, state.workspaceCwd, state.artifactCwd]).toEqual([sourceDir, sourceDir, sourceDir]);
			expect(state.completedBtwVisible).toBe(false);
			expect(ctx.session.moveSession).toHaveBeenNthCalledWith(1, childDir);
			expect(ctx.session.moveSession).toHaveBeenNthCalledWith(2, sourceDir);
			expect(state.executedCwds).toEqual([sourceDir, childDir, sourceDir]);
			expect(ctx.applyCwdChange).toHaveBeenNthCalledWith(1, childDir, expect.objectContaining({ restore: false }));
			expect(ctx.applyCwdChange).toHaveBeenNthCalledWith(2, sourceDir, expect.objectContaining({ restore: false }));
			expect(ctx.updateEditorBorderColor).toHaveBeenCalledTimes(2);
			expect(ctx.reloadTodos).toHaveBeenCalledTimes(2);
			expect(ctx.showError).not.toHaveBeenCalled();
		});
	});

	it.each([false, true])("does not adopt cwd or warn for a non-cd command (streaming: %p)", async streaming => {
		await withDirs(async (sourceDir, childDir) => {
			const { ctx, executeBash, runs, state, run } = createCwdContext(sourceDir, { streaming });
			executeBash.mockResolvedValueOnce(bashResult(childDir));
			await run("pushd child >/dev/null");
			expect(state.cwd).toBe(sourceDir);
			expect(runs.map(entry => entry.deferred)).toEqual([streaming]);
			expect(ctx.withBtwSessionMove).not.toHaveBeenCalled();
			expect(ctx.applyCwdChange).not.toHaveBeenCalled();
			expect(ctx.updateEditorBorderColor).not.toHaveBeenCalled();
			expect(ctx.reloadTodos).not.toHaveBeenCalled();
			expect(ctx.showWarning).not.toHaveBeenCalled();
			expect(ctx.showError).not.toHaveBeenCalled();
		});
	});

	it("rejects simple cd while streaming before queuing a bash block", async () => {
		const { ctx, executeBash, presentExecRun, state, run } = createCwdContext("/tmp", { streaming: true });
		await run("cd child");
		expect(state.cwd).toBe("/tmp");
		expect(executeBash).not.toHaveBeenCalled();
		expect(presentExecRun).not.toHaveBeenCalled();
		expect(ctx.showWarning).toHaveBeenCalledWith(expect.stringContaining("response"));
	});

	it("renders images extracted from a completed manual Bash command", async () => {
		const { executeBash, runs, run } = createCwdContext("/tmp", { showImages: false });
		executeBash.mockResolvedValueOnce(
			bashResult("/tmp", {
				output: "generated",
				images: [
					{
						type: "image",
						data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
						mimeType: "image/png",
					},
				],
			}),
		);
		await run("emit-image");
		const shown = runs[0]!.run;
		const rows = () => Bun.stripANSI(printRows(() => ExecRunBlock({ run: shown }), 80).join("\n"));
		expect(rows()).toContain("[Image: [image/png] 1x1]");
		shown.setExpanded(true);
		expect(rows()).toContain("[Image: [image/png] 1x1]");
	});

	it("forwards composer keystrokes to a running PTY command until it exits (#17210)", async () =>
		withPtyEnv(async () => {
			// The executor only resolves this path and checks it exists; the test
			// never spawns it, so a test-local `zsh` file keeps the test independent
			// of whether the host has a system zsh.
			const shellDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-zsh-"));
			const zshPath = path.join(shellDir, "zsh");
			await Bun.write(zshPath, "");
			const { ctx, executeBash, run } = createCwdContext("/tmp", {
				shellPath: zshPath,
				settings: { "bash.direnv": "off" },
			});
			// This run must take the PTY path, so its resolved shell is supported.
			let interceptors: ((event: InputEvent) => boolean)[] = [];
			let globalExpansions = 0;
			const ctrlO = key("ctrl+o", "\x0f");
			// Keys no interceptor takes reach the app-wide shortcuts (Ctrl+O expands tool output).
			const press = (event: InputEvent): boolean => {
				if (interceptors.some(handler => handler(event))) return true;
				if (event.type === "key" && event.key.id === "ctrl+o") globalExpansions++;
				return false;
			};
			const field = {};
			let passthrough = false;
			let focused: unknown = field;
			Object.assign(ctx, {
				composer: { field, setKeyPassthrough: (on: boolean) => (passthrough = on) },
				keybindings: { matches: (event: KeyEvent, id: string) => id === "app.interrupt" && event.id === "escape" },
				shell: { size: () => ({ columns: 80, rows: 24 }), focused: () => focused },
				interceptInput: (handler: (event: InputEvent) => boolean) => {
					interceptors = [handler, ...interceptors];
					return () => {
						interceptors = interceptors.filter(entry => entry !== handler);
					};
				},
			});
			// Drive the production executor and its queuing writer; only the native
			// PTY session boundary is stubbed so no shell process spawns. The
			// executor's onStart callback is its "PTY is up" notification, which
			// arms the queue built in bash-executor.ts and flushes it in order.
			const written: string[] = [];
			const started = Promise.withResolvers<void>();
			const finished = Promise.withResolvers<PtyRunResult>();
			let onReady: ((error: Error | null, pid: number) => void) | undefined;
			let armPty: BashPtyOptions["onPtyArming"];
			vi.spyOn(PtySession.prototype, "write").mockImplementation(function (this: PtySession, data: string) {
				expect(this).toBeInstanceOf(PtySession);
				written.push(data);
			});
			vi.spyOn(PtySession.prototype, "startArgv").mockImplementation(async function (
				this: PtySession,
				_options,
				_onChunk,
				onStart,
			) {
				onReady = onStart ?? undefined;
				started.resolve();
				return finished.promise;
			});
			executeBash.mockImplementationOnce((command, onChunk, options) => {
				armPty = options?.pty?.onPtyArming;
				return executeBashInExecutor(command, {
					cwd: "/tmp",
					onChunk,
					useUserShell: true,
					settings: ctx.settings,
					pty: options?.pty,
				});
			});
			const pressed: Record<string, boolean> = {};
			let pending: Promise<void> | undefined;
			try {
				pending = run("read -k 1 answer");
				await Promise.resolve();
				// The executor commits to the PTY and arms key forwarding before its
				// async direnv preflight and native start, while nothing is written.
				expect(passthrough).toBe(true);
				expect(interceptors).toHaveLength(1);
				expect(written).toEqual([]);
				pressed.earlyAnswer = press({ type: "key", key: key("a", "a", "a") });
				pressed.earlyPaste = press({ type: "paste", paste: { text: "early" } });
				// Typed before the native session exists: held in the production
				// queue, so nothing has reached the PtySession yet.
				expect(written).toEqual([]);
				await started.promise;
				expect(written).toEqual([]);
				// Native start: the executor's queue flushes in order and the session
				// writer is live from then on.
				onReady?.(null, 0);
				expect(written).toEqual(["a", "\x1b[200~early\x1b[201~"]);
				expect(passthrough).toBe(true);
				// The command is blocked on `read` while the user types in the composer.
				pressed.answer = press({ type: "key", key: key("y", "y", "y") });
				expect(written.at(-1)).toBe("y");
				pressed.nanoWrite = press({ type: "key", key: ctrlO });
				pressed.paste = press({ type: "paste", paste: { text: "a\nβ\tc" } });
				pressed.enter = press({ type: "key", key: key("enter", "\r") });
				pressed.escape = press({ type: "key", key: key("escape", "\x1b") });
				pressed.mouse = press({
					type: "mouse",
					mouse: { kind: "press", button: "left", x: 9, y: 4, mods: [] },
				} as unknown as InputEvent);
				focused = {}; // a dialog took focus
				pressed.dialog = press({ type: "key", key: key("n", "n", "n") });
				pressed.dialogPaste = press({ type: "paste", paste: { text: "dialog only" } });
				focused = field;
				finished.resolve({ exitCode: 0, cancelled: false, timedOut: false });

				await pending;
				expect(passthrough).toBe(false);
				expect(written).toEqual([
					"a",
					"\x1b[200~early\x1b[201~",
					"y",
					"\x0f",
					"\x1b[200~a\nβ\tc\x1b[201~",
					"\r",
				]);
				expect(globalExpansions).toBe(0);
				// Esc stays the cancel key; mouse reports and focused dialogs keep their input.
				expect(pressed).toEqual({
					earlyAnswer: true,
					earlyPaste: true,
					answer: true,
					nanoWrite: true,
					paste: true,
					enter: true,
					escape: false,
					mouse: false,
					dialog: false,
					dialogPaste: false,
				});
				// After exit the global Ctrl+O shortcut works again.
				expect(press({ type: "key", key: ctrlO })).toBe(false);
				expect(globalExpansions).toBe(1);
				expect(interceptors).toHaveLength(0);
				// A native start notification queued behind completion must not reclaim the composer.
				onReady?.(null, 0);
				expect(passthrough).toBe(false);
				expect(interceptors).toHaveLength(0);
				// A late arming notification must not reclaim it either.
				armPty?.(data => written.push(data));
				expect(passthrough).toBe(false);
				expect(interceptors).toHaveLength(0);
			} finally {
				// Cancel a still-pending run and let it settle before restoring the
				// native PTY spies, so the executor cannot fall through to a real shell.
				finished.resolve({ exitCode: undefined, cancelled: true, timedOut: false });
				if (pending) await pending;
				vi.restoreAllMocks();
				await fs.rm(shellDir, { recursive: true, force: true });
			}
		}));

	it("leaves keys to the composer for a non-PTY run", async () =>
		withPtyEnv(async () => {
			const { ctx, executeBash, run } = createCwdContext("/tmp", { shellPath: "/bin/bash" });
			// A bash shell never takes the PTY path, so the executor never arms.
			let interceptors: ((event: InputEvent) => boolean)[] = [];
			const field = {};
			let passthrough = false;
			const passthroughCalls: boolean[] = [];
			const press = (event: InputEvent): boolean => interceptors.some(handler => handler(event));
			Object.assign(ctx, {
				composer: {
					field,
					setKeyPassthrough: (on: boolean) => {
						passthrough = on;
						passthroughCalls.push(on);
					},
				},
				keybindings: { matches: () => false },
				shell: { size: () => ({ columns: 80, rows: 24 }), focused: () => field },
				interceptInput: (handler: (event: InputEvent) => boolean) => {
					interceptors = [handler, ...interceptors];
					return () => {
						interceptors = interceptors.filter(entry => entry !== handler);
					};
				},
			});
			const written: string[] = [];
			const pressed: Record<string, boolean> = {};
			executeBash.mockImplementationOnce(async (_command, _onChunk, options) => {
				// The executor hands PTY options but never arms (bash shell), so no
				// interceptor is registered and passthrough never engages: keys fall
				// through to the draft instead of being buffered for a PTY.
				expect(options?.pty).toBeDefined();
				expect(options?.pty?.onPtyArming).toBeDefined();
				expect(passthrough).toBe(false);
				expect(passthroughCalls).toEqual([]);
				expect(interceptors).toHaveLength(0);
				pressed.answer = press({ type: "key", key: key("a", "a", "a") });
				pressed.paste = press({ type: "paste", paste: { text: "early" } });
				// Even if a writer somehow appeared, nothing was buffered to flush.
				options?.pty?.onStdin?.(data => written.push(data));
				expect(written).toEqual([]);
				return bashResult(undefined, { output: "ok" });
			});

			await run("echo hi");
			expect(passthrough).toBe(false);
			expect(passthroughCalls).toEqual([]);
			expect(pressed).toEqual({ answer: false, paste: false });
			expect(written).toEqual([]);
			expect(interceptors).toHaveLength(0);
		}));

	it("finalizes successful output before reporting a standalone cd refresh failure", async () => {
		await withDirs(async (sourceDir, childDir) => {
			const { ctx, executeBash, runs, state, expectUnmoved, run } = createCwdContext(sourceDir);
			executeBash.mockResolvedValueOnce(bashResult(childDir, { output: "final output" }));
			ctx.applyCwdChange = vi.fn(async (cwd: string) => {
				expect(state.gateHeld).toBe(true);
				if (cwd === childDir) throw new Error("refresh failed");
				state.workspaceCwd = cwd;
				return true;
			});
			await run("cd child");
			expect(finalOutput(runs[0]?.run)).toContain("final output");
			expectUnmoved();
			expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("refresh failed"));
			expect(ctx.shutdown).not.toHaveBeenCalled();
			await run("pwd");
			expect(state.executedCwds).toEqual([sourceDir]);
		});
	});

	it("keeps the source session and shell output when session move invariants reject cd adoption", async () => {
		await withDirs(async (sourceDir, childDir) => {
			const { ctx, executeBash, runs, state, expectUnmoved, run } = createCwdContext(sourceDir);
			executeBash.mockResolvedValueOnce(bashResult(childDir, { output: "cd output" }));
			ctx.session.moveSession = vi.fn(async () => {
				throw new Error("session transition rejected");
			});
			await run("cd child", "pwd");
			expect(state.executedCwds).toEqual([sourceDir]);
			expectUnmoved();
			expect(ctx.applyCwdChange).not.toHaveBeenCalled();
			expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("session transition rejected"));
			expect(finalOutput(runs[0]?.run)).toContain("cd output");
		});
	});

	it.each([
		["the BTW migration gate refuses", undefined],
		["saving source settings fails", "settings write denied"],
	])("does not execute or render a persistent cd when %s", async (_label, settingsError) => {
		const { ctx, executeBash, presentExecRun, expectUnmoved, run } = createCwdContext("/tmp");
		if (settingsError) vi.spyOn(ctx.settings, "flush").mockRejectedValue(new Error(settingsError));
		else ctx.withBtwSessionMove = vi.fn(async () => false);
		await run("cd /");
		expect(executeBash).not.toHaveBeenCalled();
		expect(presentExecRun).not.toHaveBeenCalled();
		expect(ctx.session.moveSession).not.toHaveBeenCalled();
		expect(ctx.applyCwdChange).not.toHaveBeenCalled();
		expectUnmoved();
		if (settingsError) {
			expect(ctx.withBtwSessionMove).not.toHaveBeenCalled();
			expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining(settingsError));
		}
	});

	it("leaves compound cd commands outside persistent cwd migration", async () => {
		const { ctx, executeBash, expectUnmoved, run } = createCwdContext("/tmp");
		executeBash.mockResolvedValueOnce(bashResult("/", { output: "/" }));
		await run("cd / && pwd");
		expect(executeBash).toHaveBeenCalledTimes(1);
		expect(ctx.withBtwSessionMove).not.toHaveBeenCalled();
		expect(ctx.session.moveSession).not.toHaveBeenCalled();
		expectUnmoved();
	});

	it("holds the same migration gate through shell execution and cwd adoption", async () => {
		await withDirs(async (sourceDir, childDir) => {
			const executionStarted = Promise.withResolvers<void>();
			const executionResult = Promise.withResolvers<BashResult>();
			const adoptionStarted = Promise.withResolvers<void>();
			const adoptionResult = Promise.withResolvers<void>();
			const { ctx, executeBash, state, run } = createCwdContext(sourceDir);
			executeBash.mockImplementationOnce(async () => {
				executionStarted.resolve();
				return executionResult.promise;
			});
			ctx.applyCwdChange = vi.fn(async (cwd: string) => {
				adoptionStarted.resolve();
				await adoptionResult.promise;
				state.workspaceCwd = cwd;
				return true;
			});
			const pending = run("cd child");
			await executionStarted.promise;
			expect(state).toMatchObject({ gateHeld: true, cwd: sourceDir, completedBtwVisible: true });
			executionResult.resolve(bashResult(childDir, { output: "changed directory" }));
			await adoptionStarted.promise;
			expect(state).toMatchObject({
				gateHeld: true,
				cwd: childDir,
				artifactCwd: childDir,
				workspaceCwd: sourceDir,
				completedBtwVisible: true,
			});
			adoptionResult.resolve();
			await pending;
			expect(state).toMatchObject({ gateHeld: false, workspaceCwd: childDir, completedBtwVisible: false });
			expect(ctx.withBtwSessionMove).toHaveBeenCalledTimes(1);
		});
	});

	it.each(["failed", "cancelled", "unchanged"] as const)(
		"retains completed BTW and session cwd after a %s standalone cd",
		async outcome => {
			await withDirs(async (sourceDir, childDir) => {
				const { ctx, executeBash, state, expectUnmoved, run } = createCwdContext(sourceDir);
				executeBash.mockResolvedValueOnce(
					bashResult(outcome === "unchanged" ? sourceDir : childDir, {
						output: outcome === "failed" ? "permission denied" : "",
						exitCode: outcome === "failed" ? 1 : 0,
						cancelled: outcome === "cancelled",
					}),
				);
				await run(outcome === "unchanged" ? "cd ." : "cd child");
				expect(executeBash).toHaveBeenCalledTimes(1);
				expectUnmoved();
				expect(state.gateHeld).toBe(false);
				expect(ctx.session.moveSession).not.toHaveBeenCalled();
				expect(ctx.applyCwdChange).not.toHaveBeenCalled();
			});
		},
	);
});
