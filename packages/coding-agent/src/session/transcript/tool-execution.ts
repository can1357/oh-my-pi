import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { isRecord } from "@oh-my-pi/pi-utils";
import { isColdStowed, readColdTransiently } from "../cold-store";

/** Resolves the canonical renderer key while retaining the provider's wire name in message history. */
export function toolRenderName(wireName: string, tool: AgentTool | undefined): string {
	return tool?.name ?? wireName;
}

/** The background job a tool card's result started, if any (`details.async.jobId`). */
export function asyncJobId(details: unknown): string | undefined {
	if (!isRecord(details) || !isRecord(details.async)) return undefined;
	return typeof details.async.jobId === "string" ? details.async.jobId : undefined;
}

/** The background job state a tool result reports (`details.async.state`: running, completed, failed, cancelled). */
export function asyncJobState(details: unknown): string | undefined {
	if (!isRecord(details) || !isRecord(details.async)) return undefined;
	return typeof details.async.state === "string" ? details.async.state : undefined;
}

/** Whether a frame is a background job's last one: it completed, failed or was cancelled. */
export function isSettledJobFrame(details: unknown): boolean {
	const state = asyncJobState(details);
	return state === "completed" || state === "failed" || state === "cancelled";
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

type JobResultEntryLike = { readonly type: string; readonly customType?: string; readonly data?: unknown };

const stowedJobResultCallIds = new WeakMap<object, string | undefined>();

/** Cache a stowed {@link JOB_RESULT_CUSTOM_TYPE} entry's call id so replay skips unneeded bodies without disk reads. */
export function rememberStowedJobResultCallId(entry: object, data: unknown): void {
	const callId = isRecord(data) && typeof data.toolCallId === "string" ? data.toolCallId : undefined;
	stowedJobResultCallIds.set(entry, callId);
}

/** Drop the cached call id when a {@link JOB_RESULT_CUSTOM_TYPE} entry is hydrated back into memory. */
export function forgetStowedJobResultCallId(entry: object): void {
	stowedJobResultCallIds.delete(entry);
}

function jobResultCallId(entry: JobResultEntryLike): string | undefined {
	if (entry.type !== "custom" || entry.customType !== JOB_RESULT_CUSTOM_TYPE) return undefined;
	if (isColdStowed(entry, "data") && stowedJobResultCallIds.has(entry)) {
		return stowedJobResultCallIds.get(entry);
	}
	const data = entry.data;
	return isRecord(data) && typeof data.toolCallId === "string" ? data.toolCallId : undefined;
}

/** Read-only call-id lookup for settled background job frames (satisfied by `Map` and {@link lazyJobResults}). */
export interface JobResultLookup {
	get(toolCallId: string): JobResultData | undefined;
}

/** `entry`'s data when it holds a job's last frame ({@link JOB_RESULT_CUSTOM_TYPE}). */
export function jobResultOf(entry: JobResultEntryLike): JobResultData | undefined {
	if (entry.type !== "custom" || entry.customType !== JOB_RESULT_CUSTOM_TYPE) return undefined;
	const data = entry.data;
	if (!isRecord(data)) return undefined;
	const { toolCallId, toolName, result } = data;
	if (typeof toolCallId !== "string" || typeof toolName !== "string") return undefined;
	if (!isRecord(result) || !Array.isArray(result.content)) return undefined;
	return {
		toolCallId,
		toolName,
		result: { content: result.content, details: result.details, isError: result.isError === true },
	};
}

/** The last frames of jobs that settled after their calls returned, by call id, as `entries` recorded them. */
export function jobResults(
	entries: readonly JobResultEntryLike[],
	allowedCallIds?: ReadonlySet<string>,
): Map<string, JobResultData> {
	if (allowedCallIds && allowedCallIds.size === 0) return new Map();
	return readColdTransiently(() => {
		const recorded = new Map<string, JobResultData>();
		for (const entry of entries) {
			if (entry.type !== "custom" || entry.customType !== JOB_RESULT_CUSTOM_TYPE) continue;
			if (allowedCallIds && isColdStowed(entry, "data") && stowedJobResultCallIds.has(entry)) {
				const callId = stowedJobResultCallIds.get(entry);
				if (!callId || !allowedCallIds.has(callId)) continue;
			}
			const data = jobResultOf(entry);
			if (data && (!allowedCallIds || allowedCallIds.has(data.toolCallId))) {
				recorded.set(data.toolCallId, data);
			}
		}
		return recorded;
	});
}

/**
 * Lazy call-id lookup for {@link JOB_RESULT_CUSTOM_TYPE} frames. Indexes call ids on first access using stowed
 * call-id metadata when available, and transiently loads only the frame for a requested call id.
 */
export function lazyJobResults(entries: readonly JobResultEntryLike[]): JobResultLookup {
	let byCallId: Map<string, JobResultEntryLike | JobResultEntryLike[]> | undefined;
	const resolved = new Map<string, JobResultData | undefined>();
	const ensureIndex = (): Map<string, JobResultEntryLike | JobResultEntryLike[]> => {
		if (byCallId) return byCallId;
		byCallId = new Map();
		readColdTransiently(() => {
			for (const entry of entries) {
				const callId = jobResultCallId(entry);
				if (!callId) continue;
				const existing = byCallId!.get(callId);
				if (!existing) byCallId!.set(callId, entry);
				else if (Array.isArray(existing)) existing.push(entry);
				else byCallId!.set(callId, [existing, entry]);
			}
		});
		return byCallId;
	};
	return {
		get(toolCallId: string): JobResultData | undefined {
			if (resolved.has(toolCallId)) return resolved.get(toolCallId);
			const candidate = ensureIndex().get(toolCallId);
			if (!candidate) {
				resolved.set(toolCallId, undefined);
				return undefined;
			}
			const frame = readColdTransiently(() => {
				if (!Array.isArray(candidate)) return jobResultOf(candidate);
				for (let index = candidate.length - 1; index >= 0; index--) {
					const parsed = jobResultOf(candidate[index]!);
					if (parsed) return parsed;
				}
				return undefined;
			});
			resolved.set(toolCallId, frame);
			return frame;
		},
	};
}

/** The disk file a tool result's image was read from (`read` details `mediaPath`), when it has one. */
export function readMediaPath(details: unknown): string | undefined {
	if (!isRecord(details)) return undefined;
	const mediaPath = details.mediaPath;
	return typeof mediaPath === "string" && mediaPath.length > 0 ? mediaPath : undefined;
}
