/**
 * An eval cell's touch log: what the cell's own file I/O changed, recorded as the agent's edits
 * ({@link ToolSession.recordFileChange}) and listed on the eval card (`details.changes`).
 *
 * The host opens a {@link TouchSession}: a Unix-domain socket on POSIX, a named pipe on Windows,
 * named to the cell by `PI_TOUCH_SOCK`. Before the cell's runtime first changes a path it sends the
 * path over that channel and waits for the host to snapshot it: a Python kernel through its hook
 * (`touch-hook/_omp_pyhook.py`), the JS worker through its wrapped `node:fs` and `Bun` writes
 * (`js/shared/file-tracking.ts`), and the Python, Node and Bun programs either starts through the same
 * hook (`touch-hook/env.ts`). The ovnfs CLI forwards the channel to its daemon for the writes it requests.
 * The host compares each snapshot with what the path holds once the cell
 * ends ({@link CellTouchLog.record}), or midway when a call reads the change journal
 * ({@link CellTouchLog.sync}).
 */
import { resolveTouchScope, type ShellFileChange, TouchSession, type TouchScope } from "@oh-my-pi/pi-natives";
import { logger } from "@oh-my-pi/pi-utils";
import { shellChangeSnapshots } from "../commit/selective/journal";
import type { ToolSession } from "../tools";
import type { FileChange } from "../tools/file-changes";

/** One eval cell's touch log. */
export interface CellTouchLog {
	/** Touch channel path (`PI_TOUCH_SOCK`): a Unix-domain socket, or a named pipe on Windows. */
	sock: string;
	/** Resolved git worktree scope for fast-path filtering (`PI_TOUCH_ROOTS` / `PI_TOUCH_SKIP`). */
	scope: TouchScope | null;
	/**
	 * Record what the cell changed so far, as {@link record} does, and keep logging from a fresh
	 * baseline. For a call that reads the change journal while the cell runs (`commit.draft()`). Never throws.
	 */
	sync(): Promise<void>;
	/** Record what the cell changed as `eval` writes and hand each to `onFileChange`, then close the channel. Never throws. */
	record(): Promise<void>;
}

/**
 * A touch log for one cell run for `session`, whose changes also go to `onFileChange` (the eval card);
 * `undefined` when neither the session records file changes nor anything listens, or the channel
 * cannot be opened (the cell then runs untracked).
 */
export async function openCellTouchLog(
	session: ToolSession | undefined,
	onFileChange?: (change: FileChange) => void,
	cwd?: string,
): Promise<CellTouchLog | undefined> {
	if (!session?.recordFileChange && !onFileChange) return undefined;
	let live: TouchSession;
	try {
		live = TouchSession.open();
	} catch (error) {
		logger.warn("Eval touch channel unavailable", { error: String(error) });
		return undefined;
	}
	const scope = resolveTouchScope(cwd ?? session?.cwd ?? process.cwd());
	const emit = (changes: ShellFileChange[]): void => {
		for (const change of changes) {
			const snapshots = shellChangeSnapshots(change);
			onFileChange?.(snapshots);
			session?.recordFileChange?.({ tool: "eval", ...snapshots });
		}
	};
	// Syncs and the final record run one at a time, in call order.
	let queue = Promise.resolve();
	const drain = (what: string, run: () => Promise<ShellFileChange[]>) =>
		(queue = queue.then(async () => {
			try {
				emit(await run());
			} catch (error) {
				logger.warn(what, { sock: live.socketPath, error: String(error) });
			}
		}));
	return {
		sock: live.socketPath,
		scope,
		sync: () => drain("Eval touch channel not synced", () => live.flush()),
		record: () => drain("Eval touch channel not recorded", () => live.close()),
	};
}
