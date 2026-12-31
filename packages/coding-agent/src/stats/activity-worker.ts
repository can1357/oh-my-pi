/**
 * Stats activity worker thread. Spawned by `activity-client.ts` as a Bun
 * `Worker` (re-entered through the agent CLI's hidden
 * `__omp_worker_stats_activity` selector, or loaded directly outside a CLI
 * host). Owns the stats DB handle for the `/usage` heatmap load so the
 * synchronous SQLite work never runs on the TUI thread; the parent terminates
 * the worker once `done` arrives. The same store supplies Details' local
 * trailing-30-day model request/token totals.
 */
import { parentPort } from "node:worker_threads";
import {
	getDailyActivity,
	getStatsByModel,
	readDailyActivity,
	syncAllSessions,
	type DailyActivityPoint,
} from "@oh-my-pi/omp-stats";
import { consumeWorkerInbox } from "@oh-my-pi/pi-utils/worker-host";
import type { ObservedModelUsage, StatsActivityWorkerInbound, StatsActivityWorkerOutbound } from "./activity-protocol";

if (!parentPort) throw new Error("stats activity worker: missing parentPort");

const port = parentPort;

function send(message: StatsActivityWorkerOutbound): void {
	port.postMessage(message);
}

/**
 * The stored rows, read through a connection that never writes so another
 * process mid-write cannot hold back or fail the heatmap. Null when nothing is
 * readable yet (no database, or a read that fails on a schema this build does
 * not know); the sync's own open migrates it before the paint that follows.
 */
function readStoredActivity(): DailyActivityPoint[] | null {
	try {
		return readDailyActivity();
	} catch (error) {
		send({
			type: "log",
			level: "debug",
			msg: "stats activity cached paint skipped",
			meta: { error: error instanceof Error ? error.message : String(error) },
		});
		return null;
	}
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Observed request/token totals from the same local stats store as the heatmap. */
function readObservedModelUsage(): ObservedModelUsage {
	return getStatsByModel(Date.now() - 30 * DAY_MS).map(stat => ({
		provider: stat.provider,
		model: stat.model,
		requests: stat.totalRequests,
		inputTokens: stat.totalInputTokens,
		outputTokens: stat.totalOutputTokens,
		cacheReadTokens: stat.totalCacheReadTokens,
		cacheWriteTokens: stat.totalCacheWriteTokens,
	}));
}

async function handleLoad(id: string): Promise<void> {
	try {
		// The stored rows paint first; the incremental sync then converges the
		// heatmap on fresh session data.
		const cached = readStoredActivity();
		if (cached) send({ type: "activity", id, points: cached });
		await syncAllSessions();
		send({
			type: "activity",
			id,
			points: await getDailyActivity(),
			models: readObservedModelUsage(),
		});
		send({ type: "done", id });
	} catch (error) {
		send({ type: "error", id, error: error instanceof Error ? error.message : String(error) });
	}
}

function handle(data: unknown): void {
	const message = data as StatsActivityWorkerInbound;
	switch (message.type) {
		case "load":
			void handleLoad(message.id);
			return;
	}
}

const inbox = consumeWorkerInbox();
if (inbox) inbox.bind(handle);
else port.on("message", handle);
