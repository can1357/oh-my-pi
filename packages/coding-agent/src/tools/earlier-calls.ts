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
import type { EditTarget } from "@oh-my-pi/pi-natives";
import { untilAborted } from "@oh-my-pi/pi-utils";
import { getLspBatchRequest, LSP_BATCH_TOOLS } from "../lsp/batch";
import { type MessagePlace, messageEarlierSettled } from "./context";
import { writeDestination } from "./path-utils";
import { ToolError } from "./tool-errors";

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

/** A file a call would write now. */
export interface FoundTarget extends EditTarget {
	/** The member or row the call writes, when the file is the archive or database holding it. */
	member?: string;
}

/** A {@link FileTouchingTool} whose calls can write another file than the one they name, found by looking at the disk. */
export interface TargetFindingTool extends FileTouchingTool {
	/**
	 * The file the call would write now for each path it names. A guard that judged these files hands them back as the
	 * call's `judgedTargets`, and the call then writes no other file.
	 */
	findTargets(args: unknown): Promise<FoundTarget[]>;
}

export function findsTargets(tool: unknown): tool is TargetFindingTool {
	return typeof (tool as Partial<TargetFindingTool> | undefined)?.findTargets === "function";
}

/** A file a running call is about to change, and the text it writes there. */
export interface ChangedFile {
	path: string;
	text?: readonly string[];
	/** The text the call takes out; unset when it cannot tell, and then no rule's `condition` rules the file out. */
	removed?: readonly string[];
	/** The entry itself is moved, replaced or deleted: a link then stands for itself, not for the file it leads to. */
	moved?: boolean;
	/** The file or entry that changes, links followed as they lead when it does; unset when that cannot be told. */
	destination?: string;
}

/** Which files a call changes cannot be told before it runs: a gate that covers the call refuses it with this message. */
export class UnknownFilesError extends ToolError {}

/**
 * Has the rule gates judge the running call on the files `find` returns; rejects with the refusal when one refuses, or
 * when `find` rejects with an {@link UnknownFilesError}. Without a gate rule that can cover the tool, `find` is not
 * called.
 */
export type JudgeFiles = (find: () => Promise<readonly ChangedFile[]>) => Promise<void>;

/** A tool that says which earlier calls it waits for, so that a guard judging its call waits for the same ones. */
export interface WaitingTool {
	/** The earlier calls a call with `args` waits for; undefined when it waits for none. */
	waitsFor(args: unknown): ((call: EarlierToolCall) => boolean) | undefined;
}

export function waitsForCalls(tool: unknown): tool is WaitingTool {
	return typeof (tool as Partial<WaitingTool> | undefined)?.waitsFor === "function";
}

/**
 * Refuses a write of `absolutePath` unless a guard judged the call on the file that path leads to now, as
 * `destination` finds it. Without `judged` no guard did, and the call may write any file.
 */
export async function assertJudgedTarget(
	judged: readonly EditTarget[] | undefined,
	absolutePath: string,
	displayPath: string,
	destination: (filePath: string) => Promise<string | undefined> = writeDestination,
): Promise<void> {
	if (!judged) return;
	const canonical = await destination(absolutePath);
	if (
		canonical !== undefined &&
		judged.some(target => target.location === absolutePath && target.canonical === canonical)
	) {
		return;
	}
	throw new ToolError(
		`This write would change ${displayPath}, which was not checked: ${canonical === undefined ? "where its path leads cannot be told" : "the files on disk changed after the check"}. Nothing was written.`,
	);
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
	return abortable(context?.toolCall?.earlierSettled?.(matches), signal);
}

/**
 * {@link earlierCalls} for a guard that judges the call: a call bridged from an eval cell or a Cursor run also waits,
 * for the calls before the model's own call. The tools themselves do not, as the cell or run ordered that call already,
 * except one that runs kernel code: a guard may hold the calls that code makes, so it waits before it takes the kernel.
 */
export function earlierCallsOfMessage(
	context: MessagePlace | undefined,
	signal: AbortSignal | undefined,
	matches: (call: EarlierToolCall) => boolean,
): Promise<void> | undefined {
	return abortable(messageEarlierSettled(context)?.(matches), signal);
}

function abortable(settled: Promise<void> | undefined, signal: AbortSignal | undefined): Promise<void> | undefined {
	return settled && signal ? untilAborted(signal, settled) : settled;
}
