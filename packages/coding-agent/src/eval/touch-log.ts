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
 *
 * A contained cell's route and collector live in the session's contained files host instead, so
 * every snapshot is read under the sandbox policy; this process only receives the bytes.
 */
import { type FileChangePrivacy, type ShellFileChange, TouchSession } from "@oh-my-pi/pi-natives";
import { logger } from "@oh-my-pi/pi-utils";
import { shellChangeSnapshots } from "../commit/selective/journal";
import { openDaemonTouch } from "../daemon/touch-client";
import { getFileChangePrivacy } from "../exec/file-change-privacy";
import { containedFilesScope } from "../sandbox/file-access";
import { SandboxRuntime } from "../sandbox/runtime";
import { acquireSandboxHost, type SandboxHostConnection, startSandboxHost } from "../sandbox/shell-client";
import type { ToolSession } from "../tools";
import type { FileChange } from "../tools/file-changes";

/** Send a filtered native snapshot to the eval card and the same session's change journal. */
export function recordEvalChange(
	change: ShellFileChange,
	session: ToolSession | undefined,
	onFileChange?: (change: FileChange) => void,
): void {
	const snapshots = shellChangeSnapshots(change);
	onFileChange?.(snapshots);
	session?.recordFileChange?.({ tool: "eval", ...snapshots });
}

/** One eval cell's touch log. */
export interface CellTouchLog {
	/** Touch endpoint and capability for this cell. */
	sock: string;
	id: string;
	/**
	 * Snapshot one host-side helper write using this cell's destination-directory cache. Absent for a
	 * contained cell, whose helper writes are snapshotted in its container.
	 */
	beforeWrite?(path: string): Promise<TouchSession>;
	/**
	 * Record what the cell changed so far, as {@link record} does, and keep logging from a fresh
	 * baseline. For a call that reads the change journal while the cell runs (`commit.draft()`). Never throws.
	 */
	sync(): Promise<void>;
	/** Record what the cell changed as `eval` writes and hand each to `onFileChange`, then close the channel. Never throws. */
	record(): Promise<void>;
}

/** Where a cell's route lives: its endpoint, capability and collector. */
interface CellChannel {
	sock: string;
	id: string;
	beforeWrite?(path: string): Promise<TouchSession>;
	flush(): Promise<ShellFileChange[]>;
	close(): Promise<ShellFileChange[]>;
}

/**
 * A touch log for one cell run for `session` in `cwd`, whose changes also go to `onFileChange` (the
 * eval card); `undefined` when neither the session records file changes nor anything listens, or the
 * route cannot be opened (the cell then runs untracked).
 */
export async function openCellTouchLog(
	session: ToolSession | undefined,
	cwd: string,
	onFileChange?: (change: FileChange) => void,
	stepId?: string,
): Promise<CellTouchLog | undefined> {
	if (!session?.recordFileChange && !onFileChange) return undefined;
	const step = stepId ?? crypto.randomUUID();
	const privacy = getFileChangePrivacy({ session });
	const sandbox = await SandboxRuntime.forScope(cwd, "eval");
	const channel = sandbox
		? await openContainedChannel(sandbox, session ?? { cwd }, step, privacy)
		: await openDaemonChannel(step, privacy);
	if (!channel) return undefined;
	// Syncs and the final record run one at a time, in call order.
	let queue = Promise.resolve();
	const drain = (what: string, run: () => Promise<ShellFileChange[]>) =>
		(queue = queue.then(async () => {
			try {
				for (const change of await run()) recordEvalChange(change, session, onFileChange);
			} catch (error) {
				logger.warn(what, { stepId, error: String(error) });
			}
		}));
	return {
		sock: channel.sock,
		id: channel.id,
		beforeWrite: channel.beforeWrite,
		sync: () => drain("Eval touch channel not synced", channel.flush),
		record: () => drain("Eval touch channel not recorded", channel.close),
	};
}

/** A route of the shared daemon, whose collector is this process. */
async function openDaemonChannel(step: string, privacy: FileChangePrivacy): Promise<CellChannel | undefined> {
	const route = await openDaemonTouch(step);
	if (!route) return undefined;
	let live: TouchSession;
	try {
		live = TouchSession.open(route.id, privacy);
	} catch (error) {
		route.close();
		logger.warn("Eval touch channel unavailable", { error: String(error) });
		return undefined;
	}
	return {
		sock: route.sock,
		id: route.id,
		beforeWrite: path => live.beforeWrite(path),
		flush: () => live.flush(),
		close: () => {
			route.close();
			return live.close();
		},
	};
}

/**
 * A route of the session's contained files host (the host {@link containedFilesScope} names), whose
 * collector is that host: the contained runtime reports to the host's broker in the sandbox's private
 * temp dir. A host without a session is the cell's own, retired with the route.
 */
async function openContainedChannel(
	sandbox: SandboxRuntime,
	owner: ToolSession | { cwd: string },
	step: string,
	privacy: FileChangePrivacy,
): Promise<CellChannel | undefined> {
	const scope = containedFilesScope(owner);
	const own = scope.agentSessionKey === undefined;
	let host: SandboxHostConnection | undefined;
	try {
		host = await (own ? startSandboxHost(sandbox, scope) : acquireSandboxHost(sandbox, scope));
		const route = await host.request({ op: "touch.open", step, privacy });
		const connection = host;
		if (route) {
			return {
				...route,
				flush: () => connection.request({ op: "touch.flush", route: route.id }),
				close: async () => {
					try {
						return await connection.request({ op: "touch.close", route: route.id });
					} finally {
						if (own) connection.retire();
					}
				},
			};
		}
	} catch (error) {
		logger.warn("Eval touch channel unavailable", { error: String(error) });
	}
	if (own) host?.retire();
	return undefined;
}
