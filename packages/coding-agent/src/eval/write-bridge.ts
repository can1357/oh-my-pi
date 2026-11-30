/**
 * Host-side handler for the eval `write()` helper's text writes.
 *
 * The JS worker and the Python kernel resolve the helper path themselves and hand the absolute
 * path here, so the write lands through the host session and is journaled as an `eval` write
 * ({@link ToolSession.recordFileChange}), the same as what `sh()` writes itself: `commit.draft()`
 * then attributes it to the agent instead of listing it as Unrecorded.
 */
import * as path from "node:path";
import { isRecord } from "@oh-my-pi/pi-utils";
import { readSnapshot } from "../commit/selective/journal";
import type { ToolSession } from "../tools";
import { ToolError } from "../tools/tool-errors";

/** Synthetic bridge name reserved for the `write` helper across both runtimes. */
export const EVAL_WRITE_BRIDGE_NAME = "__write__";

/**
 * Write `args.content` to the absolute `args.path` (creating parents) and journal the change.
 *
 * Throws on malformed arguments (non-string content, relative path) and on filesystem errors.
 */
export async function runEvalWrite(args: unknown, options: { session: ToolSession }): Promise<string> {
	if (!isRecord(args) || typeof args.path !== "string" || typeof args.content !== "string") {
		throw new ToolError("write() expects a path and string content");
	}
	const { path: file, content } = args;
	if (!path.isAbsolute(file)) throw new ToolError(`write() bridge expects an absolute path: ${file}`);
	const { session } = options;
	const before = session.recordFileChange ? await readSnapshot(file) : undefined;
	await Bun.write(file, content);
	if (before) {
		session.recordFileChange?.({ path: path.normalize(file), tool: "eval", before: before.text, after: content });
	}
	return file;
}
