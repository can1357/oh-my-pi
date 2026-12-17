import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { ToolExecutionUpdateEvent } from "../agent-session-handle";

/** Resolves the canonical renderer key while retaining the provider's wire name in message history. */
export function toolRenderName(wireName: string, tool: AgentTool | undefined): string {
	return tool?.name ?? wireName;
}

/** The background job state a tool result reports (`details.async.state`: running, completed, failed, cancelled). */
export function asyncJobState(details: unknown): string | undefined {
	if (!isRecord(details) || !isRecord(details.async)) return undefined;
	return typeof details.async.state === "string" ? details.async.state : undefined;
}

/** Detached tools report a single job, a batch or IDs on individual progress rows. */
export function backgroundJobIds(details: unknown): string[] {
	if (!isRecord(details)) return [];
	const ids: string[] = [];
	if (isRecord(details.async)) {
		const { jobId, jobIds } = details.async;
		if (typeof jobId === "string") ids.push(jobId);
		if (Array.isArray(jobIds)) for (const id of jobIds) if (typeof id === "string") ids.push(id);
	}
	if (!ids.length && Array.isArray(details.progress)) {
		for (const row of details.progress) if (isRecord(row) && typeof row.jobId === "string") ids.push(row.jobId);
	}
	return ids;
}

/** A single revived child reports its new jobId with the original ID in
 * jobIds. Multiple siblings can report an aggregate through any sibling. */
export function runningTaskWakeId(frame: ToolExecutionUpdateEvent | undefined): string | undefined {
	if (frame?.toolName !== "task" || asyncJobState(frame.partialResult.details) !== "running") return;
	const ids = backgroundJobIds(frame.partialResult.details);
	if (ids.length === 2 && ids[0] !== ids[1]) return ids[0];
}

function wakeRevision(details: unknown): number {
	if (!isRecord(details) || !isRecord(details.async)) return 0;
	const revision = details.async.wakeRevision;
	return typeof revision === "number" ? revision : 0;
}

/** A tool_result hook can delay delivery of the return snapshot past a
 * later wake. Ordinary progress predating the return lacks its inline results. */
export function newerTaskFrame(
	toolName: string,
	details: unknown,
	frame: ToolExecutionUpdateEvent | undefined,
): ToolExecutionUpdateEvent | undefined {
	if (toolName !== "task" || frame?.toolName !== toolName) return;
	if (asyncJobState(details) !== "running" && !isSettledJobFrame(details)) return;
	const next = frame.partialResult.details;
	const ids = backgroundJobIds(details);
	const actual = backgroundJobIds(next);
	if (!ids.length || !actual.some(id => ids.includes(id))) return;
	if (asyncJobState(next) !== "running" && !isSettledJobFrame(next)) return;
	const revision = wakeRevision(next);
	const returned = wakeRevision(details);
	if (revision || returned) return revision > returned ? frame : undefined;
	// Older single-child wakes carry the original ID alongside the wake ID.
	if (isSettledJobFrame(details) && runningTaskWakeId(frame) && ids.includes(actual[1])) return frame;
}

/** Older frames may have only a call ID. When both sides identify jobs, reject
 * frames belonging to a previous use of the same call ID. */
export function matchesJobFrame(expected: readonly string[] | undefined, frame: unknown): boolean {
	if (!expected?.length) return true;
	const actual = backgroundJobIds(frame);
	return !actual.length || actual.some(id => expected.includes(id));
}

/** A late terminal update must not replace the progress of a different job.
 * A fresh running update can also be the next wake of a returned task. */
export function acceptsJobUpdate(previous: unknown, next: unknown): boolean {
	return !isSettledJobFrame(next) || matchesJobFrame(backgroundJobIds(previous), next);
}

/** Whether a frame is a background job's last one: it completed, failed or was cancelled. */
export function isSettledJobFrame(details: unknown): boolean {
	const state = asyncJobState(details);
	return state === "completed" || state === "failed" || state === "cancelled";
}

/** A detached child can finish and wake again before its blocking siblings return.
 * Keep unrelated completions on a reused call ID, but never settle a live wake. */
export function trackEarlyJobFrame(frames: ToolExecutionUpdateEvent[], event: ToolExecutionUpdateEvent): void {
	const details = event.partialResult.details;
	const settled = isSettledJobFrame(details);
	if (!settled && asyncJobState(details) !== "running") return;
	if (frames.length) {
		const ids = backgroundJobIds(details);
		for (let i = frames.length - 1; i >= 0; i--) {
			const frame = frames[i];
			if (
				frame.toolName === event.toolName &&
				backgroundJobIds(frame.partialResult.details).some(id => ids.includes(id))
			)
				frames.splice(i, 1);
		}
	}
	if (settled || (event.toolName === "task" && backgroundJobIds(details).length)) frames.push(event);
}

/**
 * How a returned call's card follows the background job it started: `always` on every surface,
 * `native` only on Tern, `viewport` on Tern and, on a plain terminal, until the card's first content
 * row enters scrollback (see {@link followsViewportOnly}).
 */
const JOB_CARD_TOOLS: Record<string, "always" | "native" | "viewport"> = {
	task: "always",
	bash: "viewport",
	eval: "native",
};

/**
 * Whether a call that returned with `details.async.state === "running"` keeps its card subscribed
 * to job frames. Shared by the live event path and the rebuild.
 */
export function parksAsBackground(toolName: string, details: unknown, native: boolean): boolean {
	const mode = JOB_CARD_TOOLS[toolName];
	if (mode === undefined || (mode === "native" && !native)) return false;
	return asyncJobState(details) === "running";
}

/**
 * Whether a parked card of `toolName` takes job frames only while none of its content is in plain
 * terminal scrollback. Such a card stays settled (its rows may retire) and draws each frame as a
 * static result, so the rows it leaves in history match what it showed. A rebuild replays history
 * and draws the card from the job's latest frame, following it again while it is in view.
 */
export function followsViewportOnly(toolName: string, native: boolean): boolean {
	return !native && JOB_CARD_TOOLS[toolName] === "viewport";
}

/** A tool result frame as the session reports it. */
export interface ToolResultFrame {
	readonly content: readonly {
		readonly type: string;
		readonly text?: string;
		readonly data?: string;
		readonly mimeType?: string;
	}[];
	readonly details?: unknown;
	readonly isError?: boolean;
}

/**
 * A job's last frame ({@link isSettledJobFrame}) as its call's result: a completed or failed job is
 * final; a cancelled one keeps the output it got to, unfinished (`partial`).
 */
export function jobFrameResult(frame: ToolResultFrame): {
	result: ToolResultFrame & { isError: boolean };
	partial: boolean;
} {
	const state = asyncJobState(frame.details);
	return state === "cancelled"
		? { result: { ...frame, isError: frame.isError ?? false }, partial: true }
		: { result: { ...frame, isError: state === "failed" }, partial: false };
}

/**
 * Settle a parked card ({@link parksAsBackground}) with its job's last frame ({@link jobFrameResult}),
 * sealing a cancelled job's card.
 */
export function settleWithJobFrame(
	tool: {
		updateResult(result: ToolResultFrame & { isError: boolean }, partial: boolean, toolCallId: string): void;
		seal(): void;
	},
	frame: ToolResultFrame,
	toolCallId: string,
): void {
	const { result, partial } = jobFrameResult(frame);
	tool.updateResult(result, partial, toolCallId);
	if (partial) tool.seal();
}

/**
 * `customType` of the session entry holding the last frame of a job that settled after its call
 * returned. The call's persisted result is the job's "running" start, so this frame is the call's final
 * state: transcripts rebuilt from the session settle its card with it and draw the files it changed.
 * `AgentSession` writes it.
 */
export const JOB_RESULT_CUSTOM_TYPE = "job_result";

/** A {@link JOB_RESULT_CUSTOM_TYPE} entry's data. */
export interface JobResultData {
	toolCallId: string;
	toolName: string;
	/** The job's last frame ({@link isSettledJobFrame}). */
	result: ToolResultFrame;
}

/** `entry`'s data when it holds a job's last frame ({@link JOB_RESULT_CUSTOM_TYPE}). */
export function jobResultOf(entry: {
	readonly type: string;
	readonly customType?: string;
	readonly data?: unknown;
}): JobResultData | undefined {
	if (entry.type !== "custom" || entry.customType !== JOB_RESULT_CUSTOM_TYPE || !isRecord(entry.data)) {
		return undefined;
	}
	const { toolCallId, toolName, result } = entry.data;
	if (typeof toolCallId !== "string" || typeof toolName !== "string") return undefined;
	if (!isRecord(result) || !Array.isArray(result.content)) return undefined;
	return {
		toolCallId,
		toolName,
		result: { content: result.content, details: result.details, isError: result.isError === true },
	};
}

/** A reused call ID can have several final frames in the journal. Keep the
 * collision chain in the replay index only, never on a persisted entry. */
interface IndexedJobResult extends JobResultData {
	readonly earlier?: IndexedJobResult;
}

export function matchingJobResult(
	latest: IndexedJobResult | undefined,
	ids: readonly string[] | undefined,
	toolName?: string,
): JobResultData | undefined {
	for (let job = latest; job; job = job.earlier) {
		if ((!toolName || job.toolName === toolName) && matchesJobFrame(ids, job.result.details)) return job;
	}
	return undefined;
}

/** The last frames of jobs that settled after their calls returned, by call id, as `entries` recorded them. */
export function jobResults(
	entries: readonly { readonly type: string; readonly customType?: string; readonly data?: unknown }[],
): Map<string, IndexedJobResult> {
	const recorded = new Map<string, IndexedJobResult>();
	for (const entry of entries) {
		const data = jobResultOf(entry);
		if (!data) continue;
		const earlier = recorded.get(data.toolCallId);
		recorded.set(data.toolCallId, earlier ? { ...data, earlier } : data);
	}
	return recorded;
}

/** The disk file a tool result's image was read from (`read` details `mediaPath`), when it has one. */
export function readMediaPath(details: unknown): string | undefined {
	if (!isRecord(details)) return undefined;
	const mediaPath = details.mediaPath;
	return typeof mediaPath === "string" && mediaPath.length > 0 ? mediaPath : undefined;
}
