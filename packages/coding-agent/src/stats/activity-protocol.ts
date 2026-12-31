/**
 * Wire types between the `/usage` dashboard and the one-shot stats activity
 * worker thread. `bun:sqlite` is synchronous, so the daily-activity aggregate
 * (a scan over every `messages` row in the heatmap window) and the session
 * sync that precedes its refresh run on a Bun `Worker` — on a multi-GB stats
 * database each query stalls the event loop for seconds, which froze the TUI
 * for the whole load when it ran inline. See `activity-client.ts` for the
 * spawn/terminate glue. The refreshed activity message also carries local
 * trailing-30-day request/token totals by model for Details.
 */
import type { DailyActivityPoint } from "@oh-my-pi/omp-stats";

export { STATS_ACTIVITY_WORKER_ARG } from "../cli/worker-selectors";

/** Locally recorded consumption of one provider/model over a trailing window. */
export interface ObservedModelUsageRow {
	readonly provider: string;
	readonly model: string;
	readonly requests: number;
	readonly inputTokens: number;
	readonly outputTokens: number;
	readonly cacheReadTokens: number;
	readonly cacheWriteTokens: number;
}

/** Machine-local model consumption over the trailing 30 days; not provider quota shares or prices. */
export type ObservedModelUsage = readonly ObservedModelUsageRow[];

/** Push cached activity, run an incremental session sync, push again, then `done`. */
export type StatsActivityWorkerInbound = { type: "load"; id: string };

export type StatsActivityWorkerLog = {
	type: "log";
	level: "debug" | "warn" | "error";
	msg: string;
	meta?: Record<string, unknown>;
};

export type StatsActivityWorkerOutbound =
	| { type: "activity"; id: string; points: DailyActivityPoint[]; models?: ObservedModelUsage }
	| { type: "done"; id: string }
	| { type: "error"; id: string; error: string }
	| StatsActivityWorkerLog;
