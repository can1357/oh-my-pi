/**
 * The files a bash run or eval cell changed outside the edit tools (`sed -i`, a redirection, the Python
 * it ran), as transcripts draw them: after the call, each as the settled card of the edit or write call
 * that would have made the change. The call's result lists them in `details.changes`
 * (`tools/file-changes.ts`); a call that returned while its background job ran has them in the job's
 * settled frame instead, which the session records ({@link JOB_FILE_CHANGES_CUSTOM_TYPE}). Nothing
 * reaches the model.
 */
import { isRecord } from "@oh-my-pi/pi-utils";

/**
 * `customType` of the session entry listing what a returned call's background job changed. The call's
 * persisted result is the job's "running" placeholder, so the job's settled frame, which `AgentSession`
 * copies here, is the only record of the files.
 */
export const JOB_FILE_CHANGES_CUSTOM_TYPE = "job_file_changes";

/**
 * A {@link JOB_FILE_CHANGES_CUSTOM_TYPE} entry's data. It carries the frame's `changes`, so it serves as the
 * call's `details` for {@link fileChangeCalls}.
 */
export interface JobFileChangesData {
	toolCallId: string;
	toolName: string;
	/** The settled job frame's `details.changes`. */
	changes: unknown[];
}

/** `entry`'s data when it lists a background job's file changes ({@link JOB_FILE_CHANGES_CUSTOM_TYPE}). */
export function jobFileChangesOf(entry: {
	readonly type: string;
	readonly customType?: string;
	readonly data?: unknown;
}): JobFileChangesData | undefined {
	if (entry.type !== "custom" || entry.customType !== JOB_FILE_CHANGES_CUSTOM_TYPE || !isRecord(entry.data)) {
		return undefined;
	}
	const { toolCallId, toolName, changes } = entry.data;
	if (typeof toolCallId !== "string" || typeof toolName !== "string" || !Array.isArray(changes)) return undefined;
	return { toolCallId, toolName, changes };
}

/** What the background jobs of returned calls changed, by call id, as `entries` recorded it. */
export function jobFileChanges(
	entries: readonly { readonly type: string; readonly customType?: string; readonly data?: unknown }[],
): Map<string, JobFileChangesData> {
	const recorded = new Map<string, JobFileChangesData>();
	for (const entry of entries) {
		const data = jobFileChangesOf(entry);
		if (data) recorded.set(data.toolCallId, data);
	}
	return recorded;
}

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
	details.changes.forEach((change: unknown, index: number) => {
		if (!isRecord(change) || (change.tool !== "edit" && change.tool !== "write") || !isRecord(change.args)) return;
		calls.push({
			id: `${toolCallId}:change:${index}`,
			name: change.tool,
			args: change.args,
			result: { content: [], details: change.inner, isError: false },
		});
	});
	return calls;
}
