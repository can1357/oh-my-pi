/**
 * The files a bash run or eval cell changed outside the edit tools (`sed -i`, a redirection, the Python
 * it ran), as transcripts draw them after the call: individual edit or write cards for ordinary changes;
 * one expandable `changes` card for large batches
 * (`ui/tools/changes.tsx`). The call's result lists them in `details.changes`
 * (`tools/file-changes.ts`); a call that returned while its background job ran has them in the job's
 * last frame instead, which the session records (`JOB_RESULT_CUSTOM_TYPE`). Nothing reaches the model.
 */
import * as path from "node:path";
import { isRecord } from "@oh-my-pi/pi-utils";
import { boundLoadedFileChanges, reportsFileChanges } from "../../tools/file-change-limits";

/** Keep individual diffs visible until one call has this many file previews. */
const BATCH_MIN_FILES = 10;

/** One changed file as `details.changes` lists it: the edit or write call that would have made the change. */
export interface FileChangeDispatch {
	readonly tool: "edit" | "write";
	readonly args: Record<string, unknown>;
	/** The details that call would have returned. */
	readonly inner?: unknown;
}

/** The args of a `changes` card. */
export interface FileChangesArgs {
	/** The deepest directory holding every changed file, when it is below the working directory or outside it. */
	readonly path?: string;
	/** The changed files, in the order the call first changed them. */
	readonly changes: readonly FileChangeDispatch[];
}

/** One card the transcript draws for a call's changed files: its id, the tool, its args and its settled result. */
export interface FileChangeCall {
	/** `<call id>:change:<n>` for one file, `<call id>:changes` for several: unique per transcript, stable across rebuilds. */
	readonly id: string;
	readonly name: "edit" | "write" | "changes";
	readonly args: Record<string, unknown>;
	readonly result: { readonly content: readonly never[]; readonly details: unknown; readonly isError: false };
}

/**
 * The cards for the files the settled `toolName` call `toolCallId` changed, from its result's `details`:
 * edits and writes in order, or one `changes` card for a batch; none for other tools.
 */
export function fileChangeCalls(toolCallId: string, toolName: string, details: unknown): FileChangeCall[] {
	if (!reportsFileChanges(toolName) || !isRecord(details) || !Array.isArray(details.changes)) return [];
	boundLoadedFileChanges(toolName, details);
	const changes: { index: number; dispatch: FileChangeDispatch }[] = [];
	details.changes.forEach((change: unknown, index: number) => {
		if (!isRecord(change) || (change.tool !== "edit" && change.tool !== "write") || !isRecord(change.args)) return;
		changes.push({ index, dispatch: { tool: change.tool, args: change.args, inner: change.inner } });
	});
	if (changes.length < BATCH_MIN_FILES) {
		return changes.map(({ index, dispatch }) => ({
			id: `${toolCallId}:change:${index}`,
			name: dispatch.tool,
			args: dispatch.args,
			result: { content: [], details: dispatch.inner, isError: false },
		}));
	}
	const dispatches = changes.map(change => change.dispatch);
	const dir = commonDirectory(dispatches.flatMap(changedPaths));
	const args = { ...(dir ? { path: dir } : {}), changes: dispatches } satisfies FileChangesArgs;
	return [
		{
			id: `${toolCallId}:changes`,
			name: "changes",
			args,
			result: { content: [], details: undefined, isError: false },
		},
	];
}

/** The absolute paths a change touches: its file, and a moved file's new path. */
export function changedPaths(dispatch: FileChangeDispatch): string[] {
	const paths: string[] = [];
	if (typeof dispatch.args.path === "string") paths.push(path.resolve(dispatch.args.path));
	const move = isRecord(dispatch.inner) ? dispatch.inner.move : undefined;
	if (typeof move === "string") paths.push(path.resolve(move));
	return paths;
}

/**
 * The deepest directory holding every one of `files`; none for the filesystem root, the working
 * directory or one of its parents (the paths already read relative to it).
 */
function commonDirectory(files: readonly string[]): string | undefined {
	if (files.length === 0) return undefined;
	let dir = path.dirname(files[0]!);
	while (!files.every(file => file.startsWith(dir.endsWith(path.sep) ? dir : `${dir}${path.sep}`))) {
		const parent = path.dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
	const cwd = process.cwd();
	if (dir === path.parse(dir).root || cwd === dir || cwd.startsWith(`${dir}${path.sep}`)) return undefined;
	return dir;
}
