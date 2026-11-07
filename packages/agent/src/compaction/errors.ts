/**
 * Compaction error types.
 *
 * `CompactionCancelledError` is the canonical signal raised when a compaction
 * is explicitly aborted — operator Esc, extension hook returning `cancel`,
 * programmatic `session.abortCompaction()` call, or any other deliberate
 * abort source. Downstream callers (e.g. `executeCompaction`) discriminate
 * cancellation from other failures via `instanceof CompactionCancelledError`
 * rather than introspecting error messages or `name` fields — the typed
 * sentinel makes classification source-agnostic and refactor-stable.
 */

import type { RemoteCompactionUsage } from "./remote-usage";

export class CompactionCancelledError extends Error {
	override readonly name = "CompactionCancelledError" as const;

	constructor(message = "Compaction cancelled", options?: ErrorOptions) {
		super(message, options);
	}
}

/**
 * A provider-native compaction request failed after every native protocol
 * available for the selected model was exhausted.
 *
 * The cause stays attached so AI error classification can still recognize
 * authentication failures. Non-auth failures remain distinguishable from
 * ordinary summarization errors and must not fall through to another provider.
 */
export class NativeCompactionError extends Error {
	override readonly name = "NativeCompactionError" as const;
	/**
	 * @param transportRetried The failing protocol's transport already retried
	 * transient failures (Anthropic Messages provider loop, V2 stream), so
	 * replaying the request multiplies that budget; a single-shot transport (V1
	 * `/responses/compact`) leaves retrying to the caller.
	 */
	constructor(
		cause: unknown,
		readonly transportRetried = false,
	) {
		super(cause instanceof Error ? cause.message : String(cause), { cause });
	}
}

/**
 * Manual compaction rejected as a no-op: the session is too small, or its
 * branch already ends in a compaction entry. Thrown before the pass runs a
 * method or appends anything, so the transcript is unchanged and already
 * compact — unlike a hook cancel or a summarizer failure. Callers resume an
 * interrupted turn and map it to the `"ok"` {@link CompactionOutcome}.
 */
export class ManualCompactionNoOpError extends Error {
	override readonly name = "ManualCompactionNoOpError" as const;
}

/**
 * A compaction response the provider billed but whose payload is unusable.
 *
 * The attempt is abandoned, yet the provider charged for it. The usage rides
 * along so the caller can bill it before the fallback runs.
 */
export class RemoteCompactionPayloadError extends Error {
	override readonly name = "RemoteCompactionPayloadError" as const;

	readonly usage: RemoteCompactionUsage | undefined;

	constructor(message: string, usage?: RemoteCompactionUsage) {
		super(message);
		this.usage = usage;
	}
}

/**
 * Outcome of a compaction attempt, surfaced by `CommandController.executeCompaction`
 * so callers (e.g. the plan-mode approval flow) can distinguish a deliberate abort
 * from an unrelated failure.
 *
 *   "ok"        — compaction completed, or had nothing to compact
 *                 (`ManualCompactionNoOpError`): the transcript is compact either way.
 *   "cancelled" — `CompactionCancelledError` was raised. Operator Esc, extension
 *                 hook, programmatic abort — all source-agnostic.
 *   "failed"    — any other rejection from `session.compact()`.
 */
export type CompactionOutcome = "ok" | "cancelled" | "failed";
