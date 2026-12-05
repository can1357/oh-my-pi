/**
 * Host-side handler for the eval `write()` helper's text writes.
 *
 * The JS worker and the Python kernel resolve the helper path themselves and hand the absolute path
 * here, so the write lands through the host session and is journaled as an `eval` write
 * ({@link ToolSession.recordFileChange}), like what `sh()` writes: `commit.draft()` then attributes
 * it to the agent instead of listing it as Unrecorded.
 */
import * as path from "node:path";
import { TouchSession } from "@oh-my-pi/pi-natives";
import { isRecord } from "@oh-my-pi/pi-utils";
import { getFileChangePrivacy } from "../exec/file-change-privacy";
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
	const { session, onFileChange, touchLog } = options;
	const secrets = session.getToolContext?.()?.toolSecrets;
	// Route through the same eval-bridge preparer as `tool.write()` so local paths and contents
	// restore placeholders identically across both entry points (falling back to `prepareArguments`
	// when a minimal custom boundary omits `prepareEvalBridgeArguments`).
	const prepared = secrets
		? secrets.prepareEvalBridgeArguments
			? secrets.prepareEvalBridgeArguments({ path: file, content }, "write")
			: secrets.prepareArguments({ path: file, content }, "write")
		: { path: file, content };
	const execPath = String(prepared.path);
	if (!path.isAbsolute(execPath)) {
		throw new ToolError(`write() bridge expects an absolute path: ${secrets?.sanitizeText(execPath) ?? execPath}`);
	}
	const execContent = String(prepared.content);
	const snapshot = touchLog
		? await touchLog.beforeWrite(execPath)
		: session.recordFileChange || onFileChange
			? await TouchSession.snapshot(execPath, getFileChangePrivacy({ session }))
			: undefined;
	await Bun.write(execPath, execContent);
	if (snapshot) {
		for (const change of await snapshot.close()) recordEvalChange(change, session, onFileChange);
	}
	return secrets?.sanitizeText(execPath) ?? file;
}
