/**
 * Waits on the earlier calls of a tool call's batch. The calls of one message start together; a built-in tool whose
 * result depends on an earlier call's effect (a read after a shell command, a test run after an edit) waits here
 * first, by its own effect through the shared rule ({@link effectWaitsFor}) or for calls it names. Tools that can name
 * the files a call touches ({@link FileTouchingTool}) wait only for earlier calls on the same files
 * ({@link fileOrder}), so edits to different files run side by side.
 *
 * @example
 * ```ts ignore
 * const earlier = earlierCalls(context, signal, OBSERVED_BY.read);
 * if (earlier) await earlier; // stays synchronous when nothing earlier matches
 * ```
 */
import * as path from "node:path";
import type { AgentToolContext, EarlierToolCall, ToolCallContext } from "@oh-my-pi/pi-agent-core";
import { effectWaitsFor, type ToolEffect } from "@oh-my-pi/pi-ai";
import { untilAborted } from "@oh-my-pi/pi-utils";
import { getLspBatchRequest, LSP_BATCH_TOOLS } from "../lsp/batch";

/** The earlier calls a call doing each effect waits for. */
export const OBSERVED_BY: Record<ToolEffect, (call: EarlierToolCall) => boolean> = {
	read: call => effectWaitsFor("read", call.effect),
	write: call => effectWaitsFor("write", call.effect),
	exec: call => effectWaitsFor("exec", call.effect),
};

/** Every earlier call: for a call that must follow everything the model wrote before it. */
export function everyCall(): boolean {
	return true;
}

/**
 * A tool that names the files a call reads or writes before it runs, so calls on different files of one batch need
 * not wait for each other.
 */
export interface FileTouchingTool {
	/**
	 * The files the call touches, keyed like approval grants (absolute, symlinks resolved; a directory with a trailing
	 * separator; an internal URL normalized); `[]` when it touches none; `undefined` when they are unknown.
	 */
	touchedFiles(args: unknown): readonly string[] | undefined;
}

function isFileTouching(tool: unknown): tool is FileTouchingTool {
	return typeof (tool as Partial<FileTouchingTool> | undefined)?.touchedFiles === "function";
}

/** A missing path a call spells, and the file the call writes instead. */
export interface RecoveredPath {
	path: string;
	/** Undefined when the search for the file ran out of time or failed: the call may still find and write one. */
	file?: string;
}

/**
 * A tool whose calls' files depend on which files exist, so a gate reads its matcher hooks (`matcherEntries`,
 * `matcherSections`) only once the batch's earlier calls that can change the answer have run
 * ({@link settleDiskMatches}).
 */
export interface DiskMatchingTool {
	/** Whether files that `args` does not name decide what the call matches: any earlier write can then change it. */
	matchesByDisk(args: unknown): boolean;
	/**
	 * The files the call writes, or may write, under another path than `args` spells. The matcher hooks report the
	 * spelled path.
	 */
	recoveredPaths(args: unknown): Promise<readonly RecoveredPath[]>;
}

export function isDiskMatching(tool: unknown): tool is DiskMatchingTool {
	return typeof (tool as Partial<DiskMatchingTool> | undefined)?.matchesByDisk === "function";
}

/**
 * The file a key lands in: an archive or database member (`a.zip:dir/f.txt`, `db.sqlite:table`) rewrites its
 * container, so members of one container share its key. URL keys stay whole.
 */
function containerKey(key: string): string {
	if (!path.isAbsolute(key)) return key;
	const colon = key.indexOf(":", path.parse(key).root.length);
	return colon === -1 ? key : key.slice(0, colon);
}

/** Whether `inner` is `outer` or lies under it, `outer` taken as a directory. */
function isWithin(outer: string, inner: string): boolean {
	if (!inner.startsWith(outer)) return false;
	if (inner.length === outer.length || outer.endsWith("/") || outer.endsWith("\\")) return true;
	const next = inner[outer.length];
	return next === "/" || next === "\\";
}

function filesOverlap(ours: readonly string[], theirs: readonly string[]): boolean {
	return ours.some(a => {
		const outer = containerKey(a);
		return theirs.some(b => {
			const inner = containerKey(b);
			return isWithin(outer, inner) || isWithin(inner, outer);
		});
	});
}

/**
 * The earlier calls a call doing `effect` on `files` (its {@link FileTouchingTool.touchedFiles}) waits for: those
 * the effect rule orders it after, except earlier reads and writes that name only other files. Commands (`exec`)
 * may touch any file, so they are always waited for when the rule says so; unknown files on either side count as
 * overlapping.
 */
export function fileOrder(
	effect: "read" | "write",
	files: readonly string[] | undefined,
): (call: EarlierToolCall) => boolean {
	return call => {
		if (!effectWaitsFor(effect, call.effect)) return false;
		if (call.effect === "exec" || files === undefined || !isFileTouching(call.tool)) return true;
		const theirs = call.tool.touchedFiles(call.args);
		return theirs === undefined || filesOverlap(files, theirs);
	};
}

/**
 * Waits for the earlier calls of the batch (offered through `earlier`) that can change which files a call of `tool`
 * with `args` matches. Resolves with whether it waited, after which results computed before are stale.
 */
export async function settleDiskMatches(
	tool: DiskMatchingTool,
	args: unknown,
	earlier: ((matches: (call: EarlierToolCall) => boolean) => Promise<void> | undefined) | undefined,
): Promise<boolean> {
	if (!earlier) return false;
	// The calls the write itself follows can remove a file it names, so look at the disk after them.
	const own = earlier(fileOrder("write", isFileTouching(tool) ? tool.touchedFiles(args) : undefined));
	if (own) await own;
	const others = tool.matchesByDisk(args) ? earlier(({ effect }) => effect !== "read") : undefined;
	if (others) await others;
	return own !== undefined || others !== undefined;
}

/**
 * The earlier calls an `edit`/`write` of `files` waits for: {@link fileOrder}, so writes to other files run alongside;
 * the batch's last edit/write also waits for every other one, since its LSP flush formats and diagnoses their files.
 */
export function fileWriteOrder(
	files: readonly string[] | undefined,
	toolCall: ToolCallContext | undefined,
): (call: EarlierToolCall) => boolean {
	const order = fileOrder("write", files);
	if (!getLspBatchRequest(toolCall)?.flush) return order;
	return call => LSP_BATCH_TOOLS.has(call.name) || order(call);
}

/**
 * Settles once every earlier call of this call's batch that `matches` has finished; `undefined` outside a batch or
 * when none matches, so the caller can stay synchronous.
 *
 * @throws The abort reason, through the returned promise, when `signal` aborts first.
 */
export function earlierCalls(
	context: AgentToolContext | undefined,
	signal: AbortSignal | undefined,
	matches: (call: EarlierToolCall) => boolean,
): Promise<void> | undefined {
	const settled = context?.toolCall?.earlierSettled?.(matches);
	return settled && signal ? untilAborted(signal, settled) : settled;
}
