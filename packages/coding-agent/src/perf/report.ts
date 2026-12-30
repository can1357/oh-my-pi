/**
 * `/perf`: reads `perf.db` (`./aggregate`) into a {@link PerfReport} of the last days of
 * background CPU sampling: CPU time attributed to own-code callsites (folding runtime/builtin/dep
 * leaves back to their caller), per-file rollups, compressed hot call paths, and the worst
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
const TOP_FILES = 8;
const TOP_PATHS = 5;
/** Functions the inclusive-vs-attributed scatter keeps. */
const TOP_INCLUSIVE = 40;
const WORST_STALLS = 12;
/** Lower bounds of the stall-duration histogram's buckets, ms. */
const STALL_BUCKETS_MS = [50, 100, 250, 500, 1_000, 2_500] as const;
/** Minimum share of a frame's attributed time a leaf must account for to be surfaced as `via`. */
const MIN_VIA_SHARE = 0.25;
/** Max own-code frames kept in a compressed hot path (outermost + `…` + innermost 3). */
const MAX_PATH_FRAMES = 4;

const LINE_SUFFIX = /:\d+$/;
const RUNTIME_PREFIXES = ["node:", "internal:", "bun:", "native:"] as const;
const SOURCE_EXT_RE = /\.[cm]?[jt]sx?$/;

/** Sampled time of one thread. */
export interface PerfThreadStats {
	thread: string;
	windows: number;
	sampledMs: number;
	busyMs: number;
}

/** On-CPU time of one function on one thread, attributed to own-code callsites. */
export interface PerfEater {
	frame: string;
	thread: string;
	/** Time attributed to this callsite (self + non-own callees beneath it). */
	ownMs: number;
	/** Inclusive time this frame appeared anywhere on the stack. */
	totalMs: number;
	/** Dominant non-own leaf (e.g. `(regexp)`, `write`, `.wasm-function[0]`) when ≥25% of `ownMs`. */
	via?: string;
}

/** Attributed CPU time rolled up by source file or package on one thread. */
export interface PerfFileStats {
	file: string;
	thread: string;
	ownMs: number;
	/** Heaviest attributed function inside `file`. */
	topFrame: string;
}

/** One compressed call chain (`outer → … → blamed → leaf`) summed over matching stacks. */
export interface PerfHotPath {
	path: string;
	thread: string;
	ms: number;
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
	/** Heaviest callsites by attributed own-code time. */
	eaters: PerfEater[];
	/** Heaviest source files/packages by attributed time (non-overlapping). */
	files: PerfFileStats[];
	/** Top compressed call chains (`caller → … → blamed → leaf`). */
	hotPaths: PerfHotPath[];
	/** Heaviest functions by inclusive time (for the attributed-vs-inclusive scatter). */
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
		const summary = new StackSummarizer();
		const rows = db
			.query<StackTime, [string, string]>(
				`SELECT thread, stack, sum(self_us) AS us
				 FROM stacks WHERE day >= ? AND stack != ?
				 GROUP BY thread, stack`,
			)
			.iterate(new Date(reportSince(days, now)).toISOString().slice(0, 10), OTHER_STACK);
		for (const row of rows) summary.add(row);
		return queryReport(db, days, now, summary);
	} finally {
		db.close();
	}
}

/**
 * Epoch ms a report over the `days` before `now` begins at. Stacks are stored by UTC date, so window
 * denominators and stalls start on those same dates.
 */
export function reportSince(days: number, now: number): number {
	return (Math.floor(now / DAY_MS) - days + 1) * DAY_MS;
}

/** The report of `db` over the `days` before `now`, whose stacks were added to `summary`; undefined without windows. */
export function queryReport(db: Database, days: number, now: number, summary: StackSummarizer): PerfReport | undefined {
	const since = reportSince(days, now);
	const threads = db
		.query<PerfThreadStats, [number]>(
			`SELECT thread, count(*) AS windows, sum(wall_ms) AS sampledMs, sum(busy_ms) AS busyMs
			 FROM windows WHERE at >= ? GROUP BY thread ORDER BY busyMs DESC`,
		)
		.all(since);
	if (threads.length === 0) return undefined;
	const { eaters, files, hotPaths, byTotal } = summary.finish();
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
		eaters,
		files,
		hotPaths,
		byTotal,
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

interface FrameInfo {
	tier: "own" | "dep" | "runtime";
	file: string;
	token: string;
}

/** Recover source ownership from frameLabel's `name (shortUrl[:line])`; bare names are native. */
function frameInfo(frame: string): FrameInfo {
	const open = frame.lastIndexOf(" (");
	if (open < 0 || !frame.endsWith(")")) return { tier: "runtime", file: "(runtime)", token: frame };
	const location = frame.slice(open + 2, -1);
	const file = location.replace(LINE_SUFFIX, "");
	const name = frame.slice(0, open);
	const token = name === "(anonymous)" ? location.slice(location.lastIndexOf("/") + 1) : name;
	if (file.startsWith("node_modules/")) {
		const [, first, second] = file.split("/", 3);
		const pkg = first?.startsWith("@") ? `${first}/${second}` : first;
		return { tier: "dep", file: `node_modules/${pkg}`, token };
	}
	if (RUNTIME_PREFIXES.some(prefix => file.startsWith(prefix)) || (!file.includes("/") && !SOURCE_EXT_RE.test(file))) {
		return { tier: "runtime", file: "(runtime)", token };
	}
	return { tier: "own", file, token };
}

/** On-CPU time of one folded stack on one thread. */
export interface StackTime {
	thread: string;
	stack: string;
	us: number;
}

interface FrameTime extends PerfEater {
	info: FrameInfo;
	leaves?: Map<string, number>;
}

interface StackSummary {
	eaters: PerfEater[];
	byTotal: PerfEater[];
	files: PerfFileStats[];
	hotPaths: PerfHotPath[];
}

/** Keep both ends of a long path; combine samples with the same displayed call chain. */
function compressedPath(tokens: string[]): string {
	if (tokens.length > MAX_PATH_FRAMES) tokens.splice(1, tokens.length - MAX_PATH_FRAMES, "…");
	return tokens.join(" → ");
}

/** Attributes the time of the stacks it is given to own-code callsites, files and call paths. */
export class StackSummarizer {
	readonly #functions = new Map<string, FrameTime>();
	readonly #paths = new Map<string, PerfHotPath>();
	readonly #seen = new Set<FrameTime>();
	readonly #chain: FrameTime[] = [];
	readonly #tokens: string[] = [];

	/** Count one stack; the same stack may come in several rows. */
	add({ thread, stack, us }: StackTime): void {
		const functions = this.#functions;
		const paths = this.#paths;
		const seen = this.#seen;
		const chain = this.#chain;
		const tokens = this.#tokens;
		const ms = us / 1e3;
		if (ms <= 0) return;
		chain.length = 0;
		let own: FrameTime | undefined;
		let dep: FrameTime | undefined;
		for (const frame of stack.split(";")) {
			if (!frame || frame === "…") continue;
			const key = `${thread}\0${frame}`;
			let stat = functions.get(key);
			if (!stat) {
				stat = { thread, frame, info: frameInfo(frame), ownMs: 0, totalMs: 0 };
				functions.set(key, stat);
			}
			chain.push(stat);
			if (stat.info.tier === "own") own = stat;
			else if (stat.info.tier === "dep") dep = stat;
		}
		const leaf = chain.at(-1);
		if (!leaf) return;
		const owner = own ?? dep ?? leaf;
		owner.ownMs += ms;
		const via = leaf.info.tier === "dep" ? leaf.info.file.slice("node_modules/".length) : leaf.info.token;
		if (owner !== leaf) {
			const leaves = (owner.leaves ??= new Map());
			leaves.set(via, (leaves.get(via) ?? 0) + ms);
		}

		seen.clear();
		tokens.length = 0;
		let previous: FrameTime | undefined;
		for (const stat of chain) {
			// A recursive call still accounts for just one sample of inclusive time.
			if (!seen.has(stat)) {
				seen.add(stat);
				stat.totalMs += ms;
			}
			if (own && stat.info.tier !== "own") continue;
			if (stat !== previous) tokens.push(stat.info.token);
			previous = stat;
		}
		let path = compressedPath(tokens);
		if (own && own !== leaf) path += ` → ${via}`;
		const key = `${thread}\0${path}`;
		const pathRow = paths.get(key);
		if (pathRow) pathRow.ms += ms;
		else paths.set(key, { thread, path, ms });
	}

	/** The heaviest of everything added. */
	finish(): StackSummary {
		const ranked = Array.from(this.#functions.values()).sort((a, b) => b.ownMs - a.ownMs);
		const files = new Map<string, PerfFileStats>();
		for (const stat of ranked) {
			if (!stat.ownMs) break;
			const file = stat.info.file;
			const key = `${stat.thread}\0${file}`;
			const entry = files.get(key);
			if (entry) entry.ownMs += stat.ownMs;
			else files.set(key, { file, thread: stat.thread, ownMs: stat.ownMs, topFrame: stat.frame });
		}
		const eaters = ranked.slice(0, TOP_EATERS).filter(row => row.ownMs >= 1);
		for (const eater of eaters) {
			if (!eater.leaves) continue;
			let max = 0;
			for (const [label, ms] of eater.leaves) {
				if (ms > max && ms >= eater.ownMs * MIN_VIA_SHARE) {
					eater.via = label;
					max = ms;
				}
			}
		}
		return {
			eaters,
			byTotal: ranked
				.filter(row => row.info.tier === "own" && row.totalMs >= 1)
				.sort((a, b) => b.totalMs - a.totalMs)
				.slice(0, TOP_INCLUSIVE),
			files: Array.from(files.values())
				.sort((a, b) => b.ownMs - a.ownMs)
				.slice(0, TOP_FILES),
			hotPaths: Array.from(this.#paths.values())
				.sort((a, b) => b.ms - a.ms)
				.slice(0, TOP_PATHS),
		};
	}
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

/** Share of `thread`'s busy time that `ms` accounts for. */
export function threadBusyShare(report: PerfReport, thread: string, ms: number): number {
	const busyMs = report.threads.find(row => row.thread === thread)?.busyMs ?? 0;
	return busyMs > 0 ? ms / busyMs : 0;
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
	const parts = [
		`${formatDuration(report.sampledMs)} sampled over ${report.days} UTC day${report.days === 1 ? "" : "s"}`,
	];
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
	lines.push("", "### Top CPU eaters (attributed)", "");
	if (report.eaters.length === 0) lines.push("_No CPU time recorded._");
	else {
		lines.push("| Callsite | Via | Thread | Own | Total | Share |", "|---|---|---|---:|---:|---:|");
		for (const eater of report.eaters) {
			lines.push(
				`| ${eater.frame.replaceAll("|", "\\|")} | ${(eater.via ?? "—").replaceAll("|", "\\|")} | ${eater.thread} | ${formatDuration(eater.ownMs)} | ${formatDuration(eater.totalMs)} | ${formatPercent(threadBusyShare(report, eater.thread, eater.ownMs))} |`,
			);
		}
	}
	if (report.files.length > 0) {
		lines.push("", "### By file", "", "| File | Thread | Own | Share |", "|---|---|---:|---:|");
		for (const file of report.files) {
			lines.push(
				`| ${file.file.replaceAll("|", "\\|")} | ${file.thread} | ${formatDuration(file.ownMs)} | ${formatPercent(threadBusyShare(report, file.thread, file.ownMs))} |`,
			);
		}
	}
	if (report.hotPaths.length > 0) {
		lines.push("", "### Hot paths", "", "| Path | Thread | Time | Share |", "|---|---|---:|---:|");
		for (const hotPath of report.hotPaths) {
			lines.push(
				`| ${hotPath.path.replaceAll("|", "\\|")} | ${hotPath.thread} | ${formatDuration(hotPath.ms)} | ${formatPercent(threadBusyShare(report, hotPath.thread, hotPath.ms))} |`,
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
