import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import type { InteractiveModeContext, WorkingKind } from "@oh-my-pi/pi-coding-agent/modes/types";
import * as sessionWorktree from "@oh-my-pi/pi-coding-agent/session/session-worktree";

type MoveCtx = InteractiveModeContext & { working: WorkingKind | undefined };

function createMoveContext(sourceDir: string, settingsFlush?: () => Promise<void>) {
	const state = { cwd: sourceDir, movedTo: undefined as string | undefined, completedBtwVisible: true };
	const captureState = vi.fn(() => ({ cwd: state.cwd, sessionDir: `${sourceDir}/.sessions`, movedTo: state.movedTo }));
	const restoreState = vi.fn((snapshot: { cwd: string }) => {
		state.cwd = snapshot.cwd;
	});
	const rollbackMove = vi.fn(async (snapshot: { cwd: string }) => {
		state.cwd = snapshot.cwd;
		state.movedTo = snapshot.cwd;
		restoreState(snapshot);
	});
	const withBtwSessionMove = vi.fn(async (operation: () => Promise<boolean>) => {
		const moved = await operation();
		if (moved) state.completedBtwVisible = false;
		return moved;
	});
	const sendCustomMessage = vi.fn(
		async (_message: { customType?: string; content?: string; display?: boolean; details?: unknown }) => false,
	);
	const ctx = {
		session: {
			isStreaming: false,
			// A session with history: its moves are announced.
			messages: [{ role: "user", content: "Fix the build", timestamp: 0 }],
			moveSession: vi.fn(async (cwd: string) => {
				state.cwd = cwd;
				state.movedTo = cwd;
			}),
			abort: vi.fn(async () => {}),
			withQueueDrainPaused: vi.fn(async (teardown: () => Promise<void>) => {
				await teardown();
			}),
			sendCustomMessage,
		},
		sessionManager: {
			getCwd: () => state.cwd,
			getSessionId: () => "session-1",
			captureState,
			restoreState,
			rollbackMove,
			dropSession: vi.fn(async () => {}),
		},
		settings: { flush: vi.fn(settingsFlush ?? (async () => {})) },
		showHookCustom: vi.fn(),
		showHookConfirm: vi.fn(),
		showError: vi.fn(),
		showWarning: vi.fn(),
		applyCwdChange: vi.fn(async (cwd: string) => {
			expect(state.cwd).toBe(cwd);
			return true;
		}),
		withBtwSessionMove,
		updateEditorBorderColor: vi.fn(),
		reloadTodos: vi.fn(async () => {}),
		/** The working row's holder (`/wt` shows one while it creates the worktree). */
		working: undefined as WorkingKind | undefined,
		showWorking: vi.fn((kind: WorkingKind) => {
			ctx.working = kind;
		}),
		clearWorking: vi.fn((kind?: WorkingKind) => {
			if (ctx.working === undefined || (kind !== undefined && ctx.working !== kind)) return false;
			ctx.working = undefined;
			return true;
		}),
		present: vi.fn(),
		shutdown: vi.fn(async () => {}),
	} as unknown as MoveCtx;
	/** Nothing moved: cwd, session file and completed BTW answers untouched. */
	const expectUnmoved = () => {
		expect(state.cwd).toBe(sourceDir);
		expect(state.movedTo).toBeUndefined();
		expect(state.completedBtwVisible).toBe(true);
		expect(ctx.session.moveSession).not.toHaveBeenCalled();
		expect(ctx.applyCwdChange).not.toHaveBeenCalled();
		expect(ctx.present).not.toHaveBeenCalled();
	};
	/** Replaces the BTW gate with one that refuses nesting and counts committed moves. */
	const trackGate = () => {
		const gate = { held: false, commits: 0 };
		ctx.withBtwSessionMove = vi.fn(async (operation: () => Promise<boolean>) => {
			if (gate.held) throw new Error("Nested migration gate");
			gate.held = true;
			try {
				const moved = await operation();
				if (moved) {
					gate.commits++;
					state.completedBtwVisible = false;
				}
				return moved;
			} finally {
				gate.held = false;
			}
		});
		return gate;
	};
	return {
		ctx,
		state,
		captureState,
		restoreState,
		rollbackMove,
		withBtwSessionMove,
		sendCustomMessage,
		expectUnmoved,
		trackGate,
	};
}

/** Runs `body` with fresh source and existing target directories, cleaned up afterwards. */
async function withDirs(body: (sourceDir: string, targetDir: string) => Promise<void>): Promise<void> {
	const sourceDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-move-source-"));
	const targetDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-move-target-"));
	try {
		await body(sourceDir, targetDir);
	} finally {
		await fs.rm(sourceDir, { recursive: true, force: true });
		await fs.rm(targetDir, { recursive: true, force: true });
	}
}

const worktree = (target: string, sourceCwd: string) => ({
	path: target,
	branch: "feature",
	sourceCwd,
	baseCommit: "0",
	keptChanges: true,
});

describe("CommandController /wt", () => {
	afterEach(() => vi.restoreAllMocks());

	it("does not create a checkout when the BTW gate rejects a worktree command", async () => {
		await withDirs(async sourceDir => {
			const { ctx, expectUnmoved } = createMoveContext(sourceDir);
			const target = path.join(sourceDir, "checkout");
			vi.spyOn(sessionWorktree, "createSessionWorktree").mockImplementation(async () => {
				await fs.mkdir(target);
				return worktree(target, sourceDir);
			});
			ctx.withBtwSessionMove = vi.fn(async () => false);
			await new CommandController(ctx).handleWorktreeCommand("feature");
			expect(await fs.readdir(sourceDir)).toEqual([]);
			expectUnmoved();
			expect(ctx.working).toBeUndefined();
		});
	});

	it("holds one migration gate through worktree creation, relocation and source cleanup", async () => {
		await withDirs(async sourceDir => {
			const creating = Promise.withResolvers<void>();
			const created = Promise.withResolvers<void>();
			const relocating = Promise.withResolvers<void>();
			const relocated = Promise.withResolvers<void>();
			const { ctx, state, trackGate } = createMoveContext(sourceDir);
			const gate = trackGate();
			const target = path.join(sourceDir, "checkout");
			vi.spyOn(sessionWorktree, "createSessionWorktree").mockImplementation(async () => {
				expect(gate.held).toBe(true);
				creating.resolve();
				await created.promise;
				await fs.mkdir(target);
				return worktree(target, sourceDir);
			});
			ctx.session.moveSession = async cwd => {
				expect(gate.held).toBe(true);
				relocating.resolve();
				await relocated.promise;
				state.cwd = cwd;
			};
			const cleanup = vi.spyOn(sessionWorktree, "cleanSourceCheckoutIfConfigured").mockImplementation(async () => {
				expect(gate).toMatchObject({ held: true });
				expect(state.cwd).toBe(target);
				return { cleaned: false };
			});
			const command = new CommandController(ctx).handleWorktreeCommand("feature");
			await creating.promise;
			expect(gate).toEqual({ held: true, commits: 0 });
			created.resolve();
			await relocating.promise;
			expect(gate).toEqual({ held: true, commits: 0 });
			expect(state.cwd).toBe(sourceDir);
			expect(cleanup).not.toHaveBeenCalled();
			relocated.resolve();
			await command;
			expect(gate).toEqual({ held: false, commits: 1 });
			expect(state.cwd).toBe(target);
			expect(ctx.present).toHaveBeenCalled();
			expect(ctx.working).toBeUndefined();
		});
	});

	it("releases the gate without relocating when worktree creation fails", async () => {
		await withDirs(async sourceDir => {
			const { ctx, withBtwSessionMove, expectUnmoved } = createMoveContext(sourceDir);
			vi.spyOn(sessionWorktree, "createSessionWorktree").mockRejectedValue(new Error("Branch already exists"));
			await new CommandController(ctx).handleWorktreeCommand("feature");
			expect(await withBtwSessionMove.mock.results[0]?.value).toBe(false);
			expectUnmoved();
			expect(ctx.working).toBeUndefined();
			expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("Branch already exists"));
		});
	});

	it("interrupts a running turn before creating the worktree", async () => {
		await withDirs(async (sourceDir, targetDir) => {
			const { ctx, state, sendCustomMessage } = createMoveContext(sourceDir);
			const order: string[] = [];
			Object.defineProperty(ctx.session, "isStreaming", { value: true });
			ctx.session.withQueueDrainPaused = vi.fn(async (teardown: () => Promise<void>) => {
				order.push("pause");
				await teardown();
				order.push("resume");
			});
			ctx.session.abort = vi.fn(async () => {
				order.push("abort");
			});
			vi.spyOn(sessionWorktree, "createSessionWorktree").mockImplementation(async () => {
				order.push("create");
				return worktree(targetDir, sourceDir);
			});
			ctx.session.moveSession = vi.fn(async (cwd: string) => {
				order.push("move");
				state.cwd = cwd;
				state.movedTo = cwd;
			});
			vi.spyOn(sessionWorktree, "cleanSourceCheckoutIfConfigured").mockResolvedValue({ cleaned: false });

			expect(await new CommandController(ctx).handleWorktreeCommand("feature")).toMatchObject({
				path: targetDir,
			});

			// The turn stops before the checkout is rewritten, so no tool call lands in the
			// source directory while it is being carried over and cleaned.
			expect(order).toEqual(["pause", "abort", "resume", "create", "move"]);
			expect(ctx.showWarning).not.toHaveBeenCalled();
			expect(sendCustomMessage).toHaveBeenCalledWith(
				expect.objectContaining({
					customType: "session-move",
					display: true,
					details: { fromCwd: sourceDir, cwd: targetDir },
				}),
			);
		});
	});
});

describe("CommandController /move", () => {
	afterEach(() => vi.restoreAllMocks());

	it("relocates the active session before re-scoping cwd-derived state", async () => {
		await withDirs(async (sourceDir, targetDir) => {
			const { ctx, state, sendCustomMessage } = createMoveContext(sourceDir);
			await new CommandController(ctx).handleMoveCommand(targetDir);
			expect(state.movedTo).toBe(targetDir);
			expect(state.completedBtwVisible).toBe(false);
			expect(ctx.sessionManager.dropSession).not.toHaveBeenCalled();
			expect(ctx.applyCwdChange).toHaveBeenCalledWith(targetDir, expect.objectContaining({ restore: false }));
			expect(ctx.updateEditorBorderColor).toHaveBeenCalled();
			expect(ctx.reloadTodos).toHaveBeenCalled();
			expect(ctx.present).toHaveBeenCalled();
			expect(ctx.showError).not.toHaveBeenCalled();
			// The move is recorded for the model: the entry type persists, the text names both directories.
			expect(sendCustomMessage).toHaveBeenCalledWith({
				customType: "session-move",
				content: expect.any(String),
				display: true,
				details: { fromCwd: sourceDir, cwd: targetDir },
			});
			const notice = sendCustomMessage.mock.calls[0]?.[0];
			expect(notice?.content).toContain(sourceDir);
			expect(notice?.content).toContain(targetDir);
		});
	});

	it("moves an empty session without a word, as if it had started there", async () => {
		await withDirs(async (sourceDir, targetDir) => {
			const { ctx, state, sendCustomMessage } = createMoveContext(sourceDir);
			Object.assign(ctx.session, { messages: [] });
			await new CommandController(ctx).handleMoveCommand(targetDir);
			expect(state.movedTo).toBe(targetDir);
			expect(ctx.applyCwdChange).toHaveBeenCalledWith(targetDir, expect.objectContaining({ restore: false }));
			expect(ctx.present).not.toHaveBeenCalled();
			expect(sendCustomMessage).not.toHaveBeenCalled();
		});
	});

	it("interrupts a running turn before moving", async () => {
		await withDirs(async (sourceDir, targetDir) => {
			const { ctx, state, sendCustomMessage } = createMoveContext(sourceDir);
			const order: string[] = [];
			Object.defineProperty(ctx.session, "isStreaming", { value: true });
			ctx.session.withQueueDrainPaused = vi.fn(async (teardown: () => Promise<void>) => {
				order.push("pause");
				await teardown();
				order.push("resume");
			});
			ctx.session.abort = vi.fn(async () => {
				order.push("abort");
			});
			ctx.session.moveSession = vi.fn(async (cwd: string) => {
				order.push("move");
				state.cwd = cwd;
				state.movedTo = cwd;
			});

			await new CommandController(ctx).handleMoveCommand(targetDir);

			// The turn stops inside the paused drain, before the relocation, so nothing
			// restarts in the directory being left.
			expect(order).toEqual(["pause", "abort", "resume", "move"]);
			expect(ctx.showWarning).not.toHaveBeenCalled();
			expect(state.movedTo).toBe(targetDir);
			expect(sendCustomMessage).toHaveBeenCalledTimes(1);
		});
	});

	it("restores captured manager state when cwd application fails", async () => {
		await withDirs(async (sourceDir, targetDir) => {
			const { ctx, state, captureState, restoreState, rollbackMove, withBtwSessionMove } =
				createMoveContext(sourceDir);
			ctx.applyCwdChange = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
			await new CommandController(ctx).handleMoveCommand(targetDir);
			const snapshot = captureState.mock.results[0]?.value;
			expect(ctx.session.moveSession).toHaveBeenCalledTimes(1);
			expect(rollbackMove).toHaveBeenCalledWith(snapshot);
			expect(restoreState).toHaveBeenCalledWith(snapshot);
			expect(state.cwd).toBe(sourceDir);
			expect(state.completedBtwVisible).toBe(true);
			expect(await withBtwSessionMove.mock.results[0]?.value).toBe(false);
			expect(ctx.shutdown).not.toHaveBeenCalled();
			expect(ctx.updateEditorBorderColor).not.toHaveBeenCalled();
			expect(ctx.reloadTodos).not.toHaveBeenCalled();
		});
	});

	it("after a failed rollback, shuts down unless realignment with the moved session succeeds", async () => {
		for (const realigned of [false, true]) {
			await withDirs(async (sourceDir, targetDir) => {
				const { ctx, rollbackMove } = createMoveContext(sourceDir);
				ctx.applyCwdChange = vi
					.fn()
					.mockRejectedValueOnce(new Error("target setup failed"))
					.mockResolvedValue(realigned);
				rollbackMove.mockRejectedValueOnce(new Error("rollback denied"));
				await new CommandController(ctx).handleMoveCommand(targetDir);
				expect(ctx.shutdown).toHaveBeenCalledTimes(realigned ? 0 : 1);
				expect(ctx.present).not.toHaveBeenCalled();
				if (realigned) {
					expect(ctx.applyCwdChange).toHaveBeenCalledTimes(2);
					expect(ctx.applyCwdChange).toHaveBeenNthCalledWith(
						1,
						targetDir,
						expect.objectContaining({ restore: false }),
					);
					expect(ctx.applyCwdChange).toHaveBeenNthCalledWith(
						2,
						targetDir,
						expect.objectContaining({ restore: true }),
					);
				}
			});
		}
	});

	it.each(["pending settings flush fails", "the BTW migration gate refuses"] as const)(
		"does not prompt or create a move target when %s",
		async reason => {
			await withDirs(async sourceDir => {
				const flushFails = reason === "pending settings flush fails";
				const { ctx, withBtwSessionMove, expectUnmoved } = createMoveContext(
					sourceDir,
					flushFails
						? async () => {
								throw new Error("disk full");
							}
						: undefined,
				);
				ctx.showHookConfirm = vi.fn(async () => true);
				if (!flushFails) ctx.withBtwSessionMove = vi.fn(async () => false);
				const mkdir = vi.spyOn(fs, "mkdir");
				await new CommandController(ctx).handleMoveCommand(path.join(sourceDir, "destination"));
				expect(ctx.showHookConfirm).not.toHaveBeenCalled();
				expect(mkdir).not.toHaveBeenCalled();
				expect(await fs.readdir(sourceDir)).toEqual([]);
				expectUnmoved();
				if (flushFails) {
					expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("disk full"));
					expect(withBtwSessionMove).not.toHaveBeenCalled();
				} else expect(ctx.withBtwSessionMove).toHaveBeenCalledTimes(1);
			});
		},
	);

	it.each(["cancelled picker", "empty path", "missing parent", "declined creation"] as const)(
		"preserves the session and BTW state when /move is cancelled or rejected on %s",
		async rejection => {
			await withDirs(async sourceDir => {
				const { ctx, withBtwSessionMove, expectUnmoved } = createMoveContext(sourceDir);
				const targetDir = path.join(sourceDir, "destination");
				const targetPath = {
					"cancelled picker": undefined,
					"empty path": '""',
					"missing parent": path.join(targetDir, "nested"),
					"declined creation": targetDir,
				}[rejection];
				if (rejection === "declined creation") ctx.showHookConfirm = vi.fn(async () => false);
				await new CommandController(ctx).handleMoveCommand(targetPath);

				if (rejection === "declined creation") expect(await withBtwSessionMove.mock.results[0]?.value).toBe(false);
				else expect(withBtwSessionMove).not.toHaveBeenCalled();
				expectUnmoved();
				await expect(fs.stat(targetDir)).rejects.toMatchObject({ code: "ENOENT" });
			});
		},
	);

	it.each([true, false])(
		"holds the move gate across creation confirmation and only commits an accepted move (confirmed=%s)",
		async confirmed => {
			await withDirs(async sourceDir => {
				const confirming = Promise.withResolvers<void>();
				const confirmation = Promise.withResolvers<boolean>();
				const creating = Promise.withResolvers<void>();
				const created = Promise.withResolvers<void>();
				const relocating = Promise.withResolvers<void>();
				const relocated = Promise.withResolvers<void>();
				const { ctx, state, trackGate } = createMoveContext(sourceDir);
				const gate = trackGate();
				const targetDir = path.join(sourceDir, "destination");
				const sourceFile = path.join(sourceDir, "session.jsonl");
				const targetFile = path.join(targetDir, "session.jsonl");
				await Bun.write(sourceFile, "session data\n");
				ctx.showHookConfirm = vi.fn(async () => {
					confirming.resolve();
					return confirmation.promise;
				});
				const originalMkdir = fs.mkdir;
				const mkdir = vi.spyOn(fs, "mkdir").mockImplementation(async (directory, options): Promise<undefined> => {
					creating.resolve();
					await created.promise;
					await originalMkdir(directory, options);
					return undefined;
				});
				ctx.session.moveSession = vi.fn(async cwd => {
					relocating.resolve();
					await relocated.promise;
					await fs.rename(sourceFile, targetFile);
					state.cwd = cwd;
					state.movedTo = cwd;
				});
				const command = new CommandController(ctx).handleMoveCommand(targetDir);
				await confirming.promise;
				expect(gate).toEqual({ held: true, commits: 0 });
				expect(state.completedBtwVisible).toBe(true);
				expect(mkdir).not.toHaveBeenCalled();
				expect(await fs.readdir(sourceDir)).toEqual(["session.jsonl"]);
				confirmation.resolve(confirmed);
				if (confirmed) {
					await creating.promise;
					expect(gate).toEqual({ held: true, commits: 0 });
					expect(ctx.session.moveSession).not.toHaveBeenCalled();
					created.resolve();
					await relocating.promise;
					expect((await fs.stat(targetDir)).isDirectory()).toBe(true);
					expect(gate).toEqual({ held: true, commits: 0 });
					expect(state.cwd).toBe(sourceDir);
					relocated.resolve();
				}
				await command;

				expect(gate).toEqual({ held: false, commits: confirmed ? 1 : 0 });
				expect(ctx.withBtwSessionMove).toHaveBeenCalledTimes(1);
				expect(ctx.showHookConfirm).toHaveBeenCalledTimes(1);
				expect(mkdir).toHaveBeenCalledTimes(confirmed ? 1 : 0);
				expect(ctx.session.moveSession).toHaveBeenCalledTimes(confirmed ? 1 : 0);
				expect(state.completedBtwVisible).toBe(!confirmed);
				expect(state.cwd).toBe(confirmed ? targetDir : sourceDir);
				expect(await Bun.file(confirmed ? targetFile : sourceFile).text()).toBe("session data\n");
				if (confirmed) {
					expect(await Bun.file(sourceFile).exists()).toBe(false);
					expect(ctx.present).toHaveBeenCalledTimes(1);
				} else {
					expect(await fs.readdir(sourceDir)).toEqual(["session.jsonl"]);
					expect(ctx.applyCwdChange).not.toHaveBeenCalled();
					expect(ctx.present).not.toHaveBeenCalled();
				}
			});
		},
	);

	it("preserves completed BTW state when moving the session fails", async () => {
		await withDirs(async (sourceDir, targetDir) => {
			const { ctx, withBtwSessionMove, expectUnmoved } = createMoveContext(sourceDir);
			const moveSession = vi.fn(async () => {
				throw new Error("session move denied");
			});
			ctx.session.moveSession = moveSession;
			await new CommandController(ctx).handleMoveCommand(targetDir);
			expect(await withBtwSessionMove.mock.results[0]?.value).toBe(false);
			moveSession.mockClear();
			expectUnmoved();
			expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("session move denied"));
		});
	});
});
