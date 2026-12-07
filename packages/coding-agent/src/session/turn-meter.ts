/**
 * Per-turn resource meter: one compact line (turn count, context fullness,
 * cumulative/cached tokens, cost, elapsed time) appended to the model context
 * after tool turns, so the model can budget its own work.
 *
 * The line is a hidden custom message appended after the latest turn; earlier
 * meters are never rewritten, so the cached prompt prefix stays intact.
 */
import { formatNumber, isRecord } from "@oh-my-pi/pi-utils";
import type { CustomMessage } from "./messages";
import type { SessionEntry } from "./session-entries";
export const TURN_METER_MESSAGE_TYPE = "turn-meter";

export interface TurnMeterSnapshot {
	/** 1-based count of agent turns so far. */
	turn: number;
	/** Tokens the context currently holds. */
	contextTokens: number;
	/** Model context window; the fullness fraction is omitted when unknown. */
	contextWindow?: number;
	/** Cumulative prompt tokens, cache reads included. */
	inputTokens: number;
	/** Cumulative prompt tokens served from the provider cache. */
	cachedTokens: number;
	/** Cumulative output tokens. */
	outputTokens: number;
	/** Cumulative spend in USD; omitted when unknown or unpriced. */
	costUsd?: number;
	/** Wall-clock time since the session's work started. */
	elapsedMs: number;
}

const SECOND_MS = 1_000;
// Tenths of a minute / hour, so rounding never yields "60.0m".
const TENTH_MINUTE_MS = 6_000;
const TENTH_HOUR_MS = 360_000;

function formatTokens(value: number): string {
	return formatNumber(Math.max(0, Math.round(value)));
}

function formatPercent(part: number, whole: number): string {
	return `${Math.min(100, Math.max(0, Math.round((part / whole) * 100)))}%`;
}

/** `45s` under a minute, `3.4m` under an hour, `1.2h` beyond. */
function formatElapsed(ms: number): string {
	const seconds = Math.round(Math.max(0, ms) / SECOND_MS);
	if (seconds < 60) return `${seconds}s`;
	const tenthMinutes = Math.round(ms / TENTH_MINUTE_MS);
	if (tenthMinutes < 600) return `${(tenthMinutes / 10).toFixed(1)}m`;
	return `${(Math.round(ms / TENTH_HOUR_MS) / 10).toFixed(1)}h`;
}

/**
 * One meter line, e.g.
 * `[meter] turn 12 | context 48K/200K (24%) | in 210K (cached 185K, 88%) out 9.1K | $0.42 | 3.4m`.
 */
export function formatTurnMeter(snapshot: TurnMeterSnapshot): string {
	const window = snapshot.contextWindow;
	const context =
		window !== undefined && window > 0
			? `context ${formatTokens(snapshot.contextTokens)}/${formatTokens(window)} (${formatPercent(snapshot.contextTokens, window)})`
			: `context ${formatTokens(snapshot.contextTokens)}`;
	const cached =
		snapshot.inputTokens > 0
			? `cached ${formatTokens(snapshot.cachedTokens)}, ${formatPercent(snapshot.cachedTokens, snapshot.inputTokens)}`
			: `cached ${formatTokens(snapshot.cachedTokens)}`;
	const usage = `in ${formatTokens(snapshot.inputTokens)} (${cached}) out ${formatTokens(snapshot.outputTokens)}`;
	const cost = snapshot.costUsd;
	const parts = [`[meter] turn ${snapshot.turn}`, context, usage];
	if (cost !== undefined && Number.isFinite(cost) && cost > 0) parts.push(`$${cost.toFixed(cost < 0.01 ? 4 : 2)}`);
	parts.push(formatElapsed(snapshot.elapsedMs));
	return parts.join(" | ");
}

/** Hidden custom message carrying the meter line into the model context. */
export function buildTurnMeterMessage(
	snapshot: TurnMeterSnapshot,
	timestamp?: number,
): CustomMessage<TurnMeterSnapshot> {
	return {
		role: "custom",
		customType: TURN_METER_MESSAGE_TYPE,
		content: formatTurnMeter(snapshot),
		display: false,
		details: snapshot,
		timestamp: timestamp ?? Date.now(),
	};
}

/** Restored turn-meter counter and elapsed-clock anchor for an active branch. */
export interface RestoredTurnMeterState {
	/** Latest completed tool-turn count on the active branch (0 when empty or freshly cleared). */
	turn: number;
	/** Epoch ms when active work on this branch started, or `undefined` when no active activity exists. */
	startedAtMs: number | undefined;
}

function entryTimestampMs(entry: SessionEntry): number | undefined {
	if (entry.type === "message") {
		const ts = entry.message.timestamp;
		if (typeof ts === "number" && Number.isFinite(ts) && ts > 0) return ts;
	}
	const parsed = Date.parse(entry.timestamp);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function isActivityEntry(entry: SessionEntry): boolean {
	return (
		entry.type === "message" ||
		entry.type === "custom_message" ||
		entry.type === "compaction" ||
		entry.type === "branch_summary"
	);
}

function extractTurnMeterDetails(entry: SessionEntry): { turn?: number; elapsedMs?: number } | undefined {
	let details: unknown;
	if (entry.type === "custom_message" && entry.customType === TURN_METER_MESSAGE_TYPE) {
		details = entry.details;
	} else if (
		entry.type === "message" &&
		entry.message.role === "custom" &&
		entry.message.customType === TURN_METER_MESSAGE_TYPE
	) {
		details = entry.message.details;
	} else {
		return undefined;
	}
	if (!isRecord(details)) return {};
	const turn =
		typeof details.turn === "number" && Number.isInteger(details.turn) && details.turn >= 0
			? details.turn
			: undefined;
	const elapsedMs =
		typeof details.elapsedMs === "number" && Number.isFinite(details.elapsedMs) && details.elapsedMs >= 0
			? details.elapsedMs
			: undefined;
	return { turn, elapsedMs };
}

/**
 * Recover the turn-meter counter and branch work-start timestamp by scanning
 * the active branch after the latest `/clear` reset boundary.
 *
 * Persisted {@link TURN_METER_MESSAGE_TYPE} entries carry the authoritative
 * turn count and elapsed clock (surviving compaction and rewinding cleanly);
 * any subsequent un-metered tool-use assistant turns advance the count, and
 * branches without meter entries fall back to counting completed tool-use
 * turns and using the earliest active entry timestamp.
 */
export function restoreTurnMeterState(entries: readonly SessionEntry[]): RestoredTurnMeterState {
	const resetBoundaryIndex = entries.reduce((latest, entry, i) => (entry.type === "reset_boundary" ? i : latest), -1);
	const startIndex = resetBoundaryIndex + 1;
	if (startIndex >= entries.length) return { turn: 0, startedAtMs: undefined };

	let earliestActivityMs: number | undefined;
	let lastMeterTurn: number | undefined;
	let lastMeterIndex = -1;
	let derivedStartMs: number | undefined;

	for (let i = startIndex; i < entries.length; i++) {
		const entry = entries[i]!;
		const ts = entryTimestampMs(entry);
		if (isActivityEntry(entry) && ts !== undefined) {
			earliestActivityMs = earliestActivityMs === undefined ? ts : Math.min(earliestActivityMs, ts);
		}
		const meter = extractTurnMeterDetails(entry);
		if (!meter) continue;
		if (meter.turn !== undefined) {
			lastMeterTurn = meter.turn;
			lastMeterIndex = i;
		}
		if (ts !== undefined && meter.elapsedMs !== undefined) {
			derivedStartMs = Math.max(0, ts - meter.elapsedMs);
		}
	}

	let trailingToolTurns = 0;
	const countFrom = lastMeterIndex >= 0 ? lastMeterIndex + 1 : startIndex;
	const pairedToolResultIds = new Set<string>();
	for (let i = countFrom; i < entries.length; i++) {
		const entry = entries[i]!;
		if (entry.type === "message" && entry.message.role === "toolResult") {
			pairedToolResultIds.add(entry.message.toolCallId);
		}
	}
	for (let i = countFrom; i < entries.length; i++) {
		const entry = entries[i]!;
		if (
			entry.type !== "message" ||
			entry.message.role !== "assistant" ||
			entry.message.retryRecovery ||
			entry.message.stopReason === "error" ||
			entry.message.stopReason === "aborted"
		) {
			continue;
		}
		const hasPairedToolCall = entry.message.content.some(
			block => block.type === "toolCall" && pairedToolResultIds.has(block.id),
		);
		if (hasPairedToolCall) trailingToolTurns++;
	}

	return {
		turn: (lastMeterTurn ?? 0) + trailingToolTurns,
		startedAtMs: derivedStartMs ?? earliestActivityMs,
	};
}
