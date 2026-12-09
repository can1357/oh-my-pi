/**
 * `/perf`: reads `perf.db` (`./aggregate`) into a {@link PerfReport} of the last days of
 * background CPU sampling: where CPU time went (per function, self and inclusive) and the worst
 * event-loop stalls. {@link renderPerfReportMarkdown} is the text form (print, ACP, a plain
 * terminal); `ui/overlays/panels/perf-report.tsx` draws it natively.
 */
import { Database } from "bun:sqlite";
import { formatDuration, formatPercent, getPerfDir, isRecord } from "@oh-my-pi/pi-utils";
import { aggregatePerfDir, perfDbPath } from "./aggregate";
import { OTHER_STACK } from "./protocol";

/** Default and largest report span, in days (the store keeps 30). */
export const PERF_REPORT_DAYS = 7;
const MAX_REPORT_DAYS = 30;
export const PERF_REPORT_USAGE = `Usage: /perf [days]  (1-${MAX_REPORT_DAYS}, default ${PERF_REPORT_DAYS})`;
/** A stall at least this long is a freeze. */
export const FREEZE_MS = 1_000;
const DAY_MS = 86_400_000;
const TOP_EATERS = 15;
/** Functions the inclusive-time view (the native scatter) keeps. */
const TOP_INCLUSIVE = 40;
const WORST_STALLS = 12;
/** Lower bounds of the stall-duration histogram's buckets, ms. */
const STALL_BUCKETS_MS = [50, 100, 250, 500, 1_000, 2_500] as const;

/** Sampled time of one thread. */
export interface PerfThreadStats {
	thread: string;
	windows: number;
	sampledMs: number;
	busyMs: number;
}

/** On-CPU time of one function on one thread. */
export interface PerfEater {
	frame: string;
	thread: string;
	selfMs: number;
	totalMs: number;
}

/** One recorded stall. */
export interface PerfStallRow {
	at: number;
	thread: string;
	ms: number;
	cause: string;
	stack: string;
}

/** One bar of the stall-duration histogram: stalls in `[minMs, next bucket's minMs)`. */
export interface PerfStallBucket {
	minMs: number;
	label: string;
	count: number;
}

/** What `/perf` shows. */
export interface PerfReport {
	days: number;
	/** Wall time sampled on the main thread (every window samples it). */
	sampledMs: number;
	/** Per thread, busiest first. */
	threads: PerfThreadStats[];
	/** Heaviest functions by self time. */
	bySelf: PerfEater[];
	/** Heaviest functions by inclusive time. */
	byTotal: PerfEater[];
	stalls: {
		count: number;
		freezes: number;
		p50Ms: number;
		p95Ms: number;
		totalMs: number;
		worst: PerfStallRow[];
		buckets: PerfStallBucket[];
	};
}

/** Days from `/perf`'s argument, or undefined when it is not 1-30. */
export function parsePerfReportDays(args: string): number | undefined {
	const text = args.trim();
	if (!text) return PERF_REPORT_DAYS;
	if (!/^\d+$/.test(text)) return undefined;
	const days = Number(text);
	return days >= 1 && days <= MAX_REPORT_DAYS ? days : undefined;
}

/**
 * The report of this agent dir's samples over the last `days`, after draining the WALs the daemon
 * has not aggregated yet (it drains every 10 min), so windows from the past minutes show too.
 */
export async function readPerfReport(days: number): Promise<PerfReport | undefined> {
	const dir = getPerfDir();
	await aggregatePerfDir(dir);
	return loadPerfReport(dir, days);
}

/** The report of `dir`'s `perf.db` over the `days` before `now`; undefined when nothing was recorded yet. */
export function loadPerfReport(dir: string, days: number, now = Date.now()): PerfReport | undefined {
	let db: Database;
	try {
		db = new Database(perfDbPath(dir), { readonly: true });
	} catch (error) {
		// bun:sqlite reports a missing read-only file as SQLITE_CANTOPEN, not ENOENT.
		if (isRecord(error) && error.code === "SQLITE_CANTOPEN") return undefined;
		throw error;
	}
	try {
		db.run("PRAGMA busy_timeout = 2000");
		return queryReport(db, days, now);
	} finally {
		db.close();
	}
}

function queryReport(db: Database, days: number, now: number): PerfReport | undefined {
	const since = now - days * DAY_MS;
	const sinceDay = new Date(since).toISOString().slice(0, 10);
	const threads = db
		.query<PerfThreadStats, [number]>(
			`SELECT thread, count(*) AS windows, sum(wall_ms) AS sampledMs, sum(busy_ms) AS busyMs
			 FROM windows WHERE at >= ? GROUP BY thread ORDER BY busyMs DESC`,
		)
		.all(since);
	if (threads.length === 0) return undefined;
	const eaters = (order: "selfMs" | "totalMs", limit: number) =>
		db
			.query<PerfEater, [string, string, number]>(
				`SELECT frame, thread, sum(self_us) / 1e3 AS selfMs, sum(total_us) / 1e3 AS totalMs
				 FROM frames WHERE day >= ? AND frame NOT IN (?, '…')
				 GROUP BY thread, frame HAVING ${order} >= 1 ORDER BY ${order} DESC LIMIT ?`,
			)
			.all(sinceDay, OTHER_STACK, limit);
	const durations = db
		.query<{ ms: number }, [number]>("SELECT ms FROM stalls WHERE at >= ? ORDER BY ms")
		.all(since)
		.map(row => row.ms);
	const buckets = STALL_BUCKETS_MS.map((minMs, index): PerfStallBucket => ({
		minMs,
		label: `${formatDuration(minMs)}${index === STALL_BUCKETS_MS.length - 1 ? "+" : ""}`,
		count: 0,
	}));
	let totalMs = 0;
	let freezes = 0;
	for (const ms of durations) {
		totalMs += ms;
		if (ms >= FREEZE_MS) freezes++;
		let bucket = 0;
		while (bucket + 1 < buckets.length && ms >= buckets[bucket + 1]!.minMs) bucket++;
		buckets[bucket]!.count++;
	}
	const main = threads.find(row => row.thread === "main");
	return {
		days,
		sampledMs: main?.sampledMs ?? Math.max(...threads.map(row => row.sampledMs)),
		threads,
		bySelf: eaters("selfMs", TOP_EATERS),
		byTotal: eaters("totalMs", TOP_INCLUSIVE),
		stalls: {
			count: durations.length,
			freezes,
			p50Ms: percentile(durations, 0.5),
			p95Ms: percentile(durations, 0.95),
			totalMs,
			worst: db
				.query<PerfStallRow, [number, number]>(
					"SELECT at, thread, ms, cause, stack FROM stalls WHERE at >= ? ORDER BY ms DESC LIMIT ?",
				)
				.all(since, WORST_STALLS),
			buckets,
		},
	};
}

/** Nearest-rank percentile of ascending `sorted`; 0 when empty. */
function percentile(sorted: readonly number[], p: number): number {
	if (sorted.length === 0) return 0;
	return sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)]!;
}

/** `n windows`, singular for one. */
export function windowCount(n: number): string {
	return `${n} window${n === 1 ? "" : "s"}`;
}

/** Busy share of a thread's sampled time. */
export function busyShare(thread: PerfThreadStats): number {
	return thread.sampledMs > 0 ? Math.min(thread.busyMs / thread.sampledMs, 1) : 0;
}

/** Share of its thread's busy time `eater` spent itself. */
export function eaterShare(report: PerfReport, eater: PerfEater): number {
	const busyMs = report.threads.find(row => row.thread === eater.thread)?.busyMs ?? 0;
	return busyMs > 0 ? eater.selfMs / busyMs : 0;
}

/** Local `MM-DD HH:MM` of epoch ms `at`. */
export function stallTime(at: number): string {
	const date = new Date(at);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** One-line summary: sampled time, main-thread load, stall counts. */
export function perfSummaryLine(report: PerfReport): string {
	const main = report.threads.find(row => row.thread === "main");
	const { stalls } = report;
	const parts = [`${formatDuration(report.sampledMs)} sampled over ${report.days}d`];
	if (main) parts.push(`main thread ${formatPercent(busyShare(main))} busy`);
	parts.push(
		`${stalls.count} stalls${stalls.freezes > 0 ? ` (${stalls.freezes} freezes ≥ ${formatDuration(FREEZE_MS)})` : ""}`,
	);
	if (stalls.count > 0) parts.push(`p95 ${formatDuration(stalls.p95Ms)}`);
	return parts.join(" · ");
}

/** Markdown report; `report` undefined renders the empty state, hinting at the setting when it is off. */
export function renderPerfReportMarkdown(report: PerfReport | undefined, enabled: boolean): string {
	if (!report) return emptyPerfReportText(enabled);
	const lines = [`**CPU sampling** · ${perfSummaryLine(report)}`, "", "### Threads", ""];
	lines.push("| Thread | Windows | Sampled | Busy |", "|---|---:|---:|---:|");
	for (const thread of report.threads) {
		lines.push(
			`| ${thread.thread} | ${thread.windows} | ${formatDuration(thread.sampledMs)} | ${formatPercent(busyShare(thread))} |`,
		);
	}
	lines.push("", "### Top CPU eaters (self time)", "");
	if (report.bySelf.length === 0) lines.push("_No CPU time recorded._");
	else {
		lines.push("| Function | Thread | Self | Total | Share |", "|---|---|---:|---:|---:|");
		for (const eater of report.bySelf) {
			lines.push(
				`| ${eater.frame.replaceAll("|", "\\|")} | ${eater.thread} | ${formatDuration(eater.selfMs)} | ${formatDuration(eater.totalMs)} | ${formatPercent(eaterShare(report, eater))} |`,
			);
		}
	}
	lines.push("", "### Worst stalls", "");
	if (report.stalls.worst.length === 0) lines.push("_No stalls recorded._");
	else {
		lines.push("| When | Thread | Duration | Cause |", "|---|---|---:|---|");
		for (const stall of report.stalls.worst) {
			lines.push(
				`| ${stallTime(stall.at)} | ${stall.thread} | ${formatDuration(stall.ms)} | ${stall.cause.replaceAll("|", "\\|")} |`,
			);
		}
		lines.push("", `Stall durations: ${report.stalls.buckets.map(b => `${b.label} ${b.count}`).join(" · ")}`);
	}
	return lines.join("\n");
}

/** What `/perf` says before anything was recorded. */
export function emptyPerfReportText(enabled: boolean): string {
	return enabled
		? "No CPU samples recorded yet: windows are taken while an agent run is active and aggregated by the daemon."
		: "No CPU samples recorded. Enable `dev.perfSampling` to sample CPU while agent runs are active.";
}
