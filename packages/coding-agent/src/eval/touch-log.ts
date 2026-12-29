/**
 * An eval cell's touch log: what the cell's own file I/O changed, recorded as the agent's edits
 * ({@link ToolSession.recordFileChange}) and listed on the eval card (`details.changes`).
 *
 * The host registers a {@link TouchSession} for the cell's route in the shared daemon. Before the
 * cell's runtime changes a path it sends the route and path, then waits for the host to snapshot it:
 * a Python kernel through its hook
 * (`touch-hook/_omp_pyhook.py`), the JS worker through its wrapped `node:fs` and `Bun` writes
 * (`js/shared/file-tracking.ts`), and the Python, Node and Bun programs either starts through the same
 * hook (`touch-hook/env.ts`). The ovnfs CLI forwards the channel to its daemon for the writes it requests.
 * The host compares each snapshot with what the path holds once the cell
 * ends ({@link CellTouchLog.record}), or midway when a call reads the change journal
 * ({@link CellTouchLog.sync}).
 */
import { type ShellFileChange, TouchSession } from "@oh-my-pi/pi-natives";
import { logger } from "@oh-my-pi/pi-utils";
import { shellChangeSnapshots } from "../commit/selective/journal";
import { openDaemonTouch } from "../daemon/touch-client";
import { getFileChangePrivacy } from "../exec/file-change-privacy";
import type { ToolSession } from "../tools";
import type { FileChange } from "../tools/file-changes";

/**
 * Send a filtered native snapshot to the eval card and the same session's change journal. `started`
 * is when the run that wrote began, for a change reported later than it was made.
 */
export function recordEvalChange(
	change: ShellFileChange,
	session: ToolSession | undefined,
	onFileChange?: (change: FileChange) => void,
	started?: number,
): void {
	const snapshots = shellChangeSnapshots(change);
	onFileChange?.(snapshots);
	session?.recordFileChange?.({ tool: "eval", started, ...snapshots });
}

/** One eval cell's touch log. */
export interface CellTouchLog {
	/** Shared daemon touch endpoint and capability for this cell. */
	sock: string;
	id: string;
	/** Snapshot one host-side helper write using this cell's destination-directory cache. */
	beforeWrite(path: string): Promise<TouchSession>;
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
 * `undefined` when neither the session records file changes nor anything listens, or the route
 * cannot be opened (the cell then runs untracked).
 */
export async function openCellTouchLog(
	session: ToolSession | undefined,
	onFileChange?: (change: FileChange) => void,
	stepId?: string,
): Promise<CellTouchLog | undefined> {
	if (!session?.recordFileChange && !onFileChange) return undefined;
	const route = await openDaemonTouch(stepId ?? crypto.randomUUID());
	if (!route) return undefined;
	let live: TouchSession;
	try {
		live = TouchSession.open(route.id, getFileChangePrivacy({ session }));
	} catch (error) {
		route.close();
		logger.warn("Eval touch channel unavailable", { error: String(error) });
		return undefined;
	}
	const started = Date.now();
	// Syncs and the final record run one at a time, in call order.
	let queue = Promise.resolve();
	const drain = (what: string, run: () => Promise<ShellFileChange[]>) =>
		(queue = queue.then(async () => {
			try {
				for (const change of await run()) recordEvalChange(change, session, onFileChange, started);
			} catch (error) {
				logger.warn(what, { stepId, error: String(error) });
			}
		}));
	return {
		sock: route.sock,
		id: route.id,
		beforeWrite: path => live.beforeWrite(path),
		sync: () => drain("Eval touch channel not synced", () => live.flush()),
		record: () => {
			route.close();
			return drain("Eval touch channel not recorded", () => live.close());
		},
	};
}
