/**
 * Extension work as agent-visible background jobs: `ctx.startAsyncJob` registers a
 * job body in the session's {@link AsyncJobManagerApi}, so `wait`, `cancel`,
 * `proc://`, the job list and result delivery treat it like a native job.
 */
import { logger } from "@oh-my-pi/pi-utils";
import {
	ASYNC_JOB_MANAGER_SHUTDOWN_REASON,
	type AsyncJobManagerApi,
	type AsyncJobRun,
	formatAsyncJobLabel,
} from "../../async/job-manager";
import type { Settings } from "../../config/settings";
import type { SessionManager } from "../../session/session-manager";
import { resolveArtifactSpillThreshold } from "../../tools/output-meta";
import { enforceInlineByteCap, type InlineByteCapOptions, truncateTail } from "../../tools/streaming-output";
import { sanitizeDisplayLine } from "../inventory/display-text";
import type { ExtensionAsyncJobRunContext } from "./types";

/** Where an extension job registers and whom it delivers to. */
export interface ExtensionJobHost {
	manager: Pick<AsyncJobManagerApi, "register">;
	/** Agent that owns the job: waits on it, receives its result, may cancel it. */
	ownerId: string;
	settings: Settings | undefined;
	sessionManager: Pick<SessionManager, "saveArtifact">;
}

/** An extension-supplied label or intent as one bounded, escape-free display line. */
export function extensionJobText(text: string): string {
	return formatAsyncJobLabel(sanitizeDisplayLine(text));
}

/**
 * The cap on an extension job's result or failure text: the session's spill threshold, with the full text saved as
 * an artifact the `[raw output: …]` footer links. `wait` and `proc://` print a job's result verbatim, so it is bounded
 * at the source.
 */
export function extensionJobResultCap(
	host: Pick<ExtensionJobHost, "settings" | "sessionManager">,
): InlineByteCapOptions {
	return {
		maxBytes: resolveArtifactSpillThreshold(host.settings),
		saveArtifact: async full => {
			try {
				return await host.sessionManager.saveArtifact(full);
			} catch (error) {
				logger.warn("Failed to persist extension job output artifact", {
					error: error instanceof Error ? error.message : String(error),
				});
				return undefined;
			}
		},
	};
}

/**
 * Run `body` and cap its result, or its failure's message, under `cap`. A failure whose message fits is rethrown
 * as is; a capped one becomes a new error carrying the original as `cause`.
 */
export async function capExtensionJobOutcome(body: () => Promise<string>, cap: InlineByteCapOptions): Promise<string> {
	let text: string;
	try {
		text = await body();
	} catch (error) {
		throw await capExtensionJobError(error, cap);
	}
	return await enforceInlineByteCap(text, cap);
}

/** `error` itself when its message fits `cap`; else a new error with the capped message and `error` as `cause`. */
export async function capExtensionJobError(error: unknown, cap: InlineByteCapOptions): Promise<unknown> {
	const message = error instanceof Error ? error.message : String(error);
	const capped = await enforceInlineByteCap(message, cap);
	return capped === message ? error : new Error(capped, { cause: error });
}

/** Whether an abort `signal` came from session teardown rather than a cancel. */
export function isShutdownAbort(signal: AbortSignal): boolean {
	return signal.aborted && signal.reason === ASYNC_JOB_MANAGER_SHUTDOWN_REASON;
}

/** The run context an extension job body receives, built from the manager's. */
export function extensionJobRunContext(
	jobId: string,
	signal: AbortSignal,
	reportProgress: (text: string) => Promise<void>,
): ExtensionAsyncJobRunContext {
	return {
		jobId,
		signal,
		isShutdown: () => isShutdownAbort(signal),
		// Bounded like a background `bash` job's live output: job views paint all of it.
		reportProgress: text => reportProgress(truncateTail(text).content),
	};
}

/**
 * The job manager's delivery group for an extension's `deliveryGroup`: prefixed, so an extension's group never
 * joins a `task` wave of the same owner.
 */
export function extensionDeliveryGroup(group: string | undefined): string | undefined {
	return group ? `extension:${group}` : undefined;
}

/**
 * Register `run` as a job of `type` owned by `host.ownerId`; returns its id at once. Throws at the running-job cap
 * or once the manager is disposed.
 */
export function startExtensionJob(
	host: ExtensionJobHost,
	label: string,
	run: (job: ExtensionAsyncJobRunContext) => Promise<string>,
	options?: { intent?: string; deliveryGroup?: string },
): string {
	const cap = extensionJobResultCap(host);
	const body: AsyncJobRun = ({ jobId, signal, reportProgress }) =>
		capExtensionJobOutcome(() => run(extensionJobRunContext(jobId, signal, reportProgress)), cap);
	return host.manager.register("extension", extensionJobText(label), body, {
		ownerId: host.ownerId,
		intent: options?.intent ? extensionJobText(options.intent) : undefined,
		deliveryGroup: extensionDeliveryGroup(options?.deliveryGroup),
	});
}
