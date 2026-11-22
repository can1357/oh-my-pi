/**
 * Host-side handler for the eval `write()` helper's text writes.
 *
 * The JS worker and the Python kernel resolve the helper path themselves and hand the absolute path
 * here, so the write lands through the host session and is journaled as an `eval` write
 * ({@link ToolSession.recordFileChange}), like what `sh()` writes: `commit.draft()` then attributes
 * it to the agent instead of listing it as Unrecorded. A contained cell's write runs in the
 * session's contained files host, which also snapshots it: this process never touches the path.
 */
import * as path from "node:path";
import { type ShellFileChange, TouchSession } from "@oh-my-pi/pi-natives";
import { isRecord } from "@oh-my-pi/pi-utils";
import { getFileChangePrivacy } from "../exec/file-change-privacy";
import { ContainedFileAccess, containedFilesScope } from "../sandbox/file-access";
import { SandboxRuntime } from "../sandbox/runtime";
import type { ToolSession } from "../tools";
import { ToolError } from "../tools/tool-errors";
import type { FileChange } from "../tools/file-changes";
import { type CellTouchLog, recordEvalChange } from "./touch-log";

/** Synthetic bridge name reserved for the `write` helper across both runtimes. */
export const EVAL_WRITE_BRIDGE_NAME = "__write__";

/**
 * Write `args.content` to the absolute `args.path` (creating parents) and journal the change.
 *
 * Throws on malformed arguments (non-string content, relative path) and on filesystem errors.
 */
export async function runEvalWrite(
	args: unknown,
	options: {
		session: ToolSession;
		touchLog?: CellTouchLog;
		/** The change, for the eval card; the session's journal records it either way. */
		onFileChange?: (change: FileChange) => void;
	},
): Promise<string> {
	if (!isRecord(args) || typeof args.path !== "string" || typeof args.content !== "string") {
		throw new ToolError("write() expects a path and string content");
	}
	const { path: file, content } = args;
	if (!path.isAbsolute(file)) throw new ToolError(`write() bridge expects an absolute path: ${file}`);
	const { session, onFileChange, touchLog } = options;
	const privacy = session.recordFileChange || onFileChange ? getFileChangePrivacy({ session }) : undefined;
	const sandbox = await SandboxRuntime.forScope(session.cwd, "eval");
	let changes: ShellFileChange[] | null | undefined;
	if (sandbox) {
		const access = new ContainedFileAccess(sandbox, containedFilesScope(session));
		try {
			changes = await access.mutate({ kind: "write", path: file, data: content }, privacy);
		} finally {
			access.release();
		}
	} else {
		const snapshot = touchLog?.beforeWrite
			? await touchLog.beforeWrite(file)
			: privacy
				? await TouchSession.snapshot(file, privacy)
				: undefined;
		await Bun.write(file, content);
		changes = await snapshot?.close();
	}
	for (const change of changes ?? []) recordEvalChange(change, session, onFileChange);
	return file;
}
