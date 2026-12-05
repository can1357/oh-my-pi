/**
 * The files a bash run or eval cell changed outside the edit tools (`sed -i`, a redirection, the Python
 * it ran), as transcripts draw them: after the call, each as the settled card of the edit or write call
 * that would have made the change. The call's result lists them in `details.changes`
 * (`tools/file-changes.ts`); nothing reaches the model.
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import { MAX_CHANGE_CARDS } from "../../tools/file-changes";
/** Tools whose results list the files they changed. */
const REPORTERS: Readonly<Record<string, true>> = { bash: true, eval: true };

/** One changed file drawn as a call: the card's id, the tool, its args and its settled result. */
export interface FileChangeCall {
	/** `<call id>:change:<n>`: unique per transcript, stable across rebuilds. */
	readonly id: string;
	readonly name: "edit" | "write";
	readonly args: Record<string, unknown>;
	readonly result: { readonly content: readonly never[]; readonly details: unknown; readonly isError: false };
}

/** The files the settled `toolName` call `toolCallId` changed, from its result's `details`, in order; none for other tools. */
export function fileChangeCalls(toolCallId: string, toolName: string, details: unknown): FileChangeCall[] {
	if (REPORTERS[toolName] !== true || !isRecord(details) || !Array.isArray(details.changes)) return [];
	const calls: FileChangeCall[] = [];
	for (let index = 0; index < details.changes.length && calls.length < MAX_CHANGE_CARDS; index++) {
		const change: unknown = details.changes[index];
		if (!isRecord(change) || (change.tool !== "edit" && change.tool !== "write") || !isRecord(change.args)) continue;
		calls.push({
			id: `${toolCallId}:change:${index}`,
			name: change.tool,
			args: change.args,
			result: { content: [], details: change.inner, isError: false },
		});
	}
	return calls;
}

/** Count of changed files omitted from the mounted cards (recorded overflow plus legacy oversized arrays). */
export function omittedFileChangeCount(
	details:
		| {
				readonly changes?: readonly unknown[];
				readonly changesOmitted?: number;
		  }
		| undefined,
): number {
	if (!details) return 0;
	const recorded =
		typeof details.changesOmitted === "number" && details.changesOmitted > 0 ? details.changesOmitted : 0;
	const excess = Array.isArray(details.changes) ? Math.max(0, details.changes.length - MAX_CHANGE_CARDS) : 0;
	return recorded + excess;
}

/** Human-readable footer label for omitted file changes, or `undefined` when none were omitted. */
export function formatOmittedFileChanges(
	details:
		| {
				readonly changes?: readonly unknown[];
				readonly changesOmitted?: number;
		  }
		| undefined,
	suffix = "",
): string | undefined {
	const omitted = omittedFileChangeCount(details);
	if (omitted <= 0) return undefined;
	const noun = omitted === 1 ? "file" : "files";
	const shown = Array.isArray(details?.changes) && details.changes.length > 0;
	return shown ? `+${omitted} more ${noun}${suffix}` : `${omitted} ${noun} changed`;
}
