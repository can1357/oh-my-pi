/**
 * The digest of `perf.db` that `dev.perfPush.endpoint` receives: every {@link INTERVAL_MS}, the text
 * report of the last {@link REPORT_DAYS} UTC days, for a service that looks for something to optimize.
 *
 * The daemon's `perf` module calls {@link sendPerfDigest} on every ping that carries a target. When
 * the last digest was sent, and the id of one still to be retried, live in `perf.db`'s `digest` row,
 * and a send is claimed there in a transaction, so racing daemons send once and restarts change nothing.
 *
 * The digest names only frames recorded as omp's own code (`PerfWindow.app`). Extensions, project
 * files and evaluated code appear as {@link OTHER_CODE}: their names and paths are the user's.
 */
import { Database } from "bun:sqlite";
import { APP_NAME, getDotenvEnvValues, isRecord, logger, VERSION } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import { truncateHead } from "../tools/streaming-output";
import { redactUrlForLog } from "../utils/redact-url";
import { migratePerfDb, perfDbPath } from "./aggregate";
import { OTHER_STACK } from "./protocol";
import {
	type PerfReport,
	queryReport,
	renderPerfReportMarkdown,
	reportSince,
	StackSummarizer,
	type StackTime,
} from "./report";
import { cfgDevPerfPushEndpoint, cfgDevPerfPushToken } from "./settings";

/** Least time between two digests of one `perf.db`. */
const INTERVAL_MS = 12 * 60 * 60_000;
/** Least time between two attempts to send one digest. */
const RETRY_MS = 15 * 60_000;
/** A recorded time further ahead than this is from before the clock was set back. */
const CLOCK_SLACK_MS = RETRY_MS;
const SEND_TIMEOUT_MS = 30_000;
/** Days are stored whole, so two always hold the last 24 h. */
const REPORT_DAYS = 2;
/** The receiver takes at most 128 KiB. */
const MAX_REPORT_BYTES = 128 * 1024 - 1;
/** Longest the report's stack loop holds the daemon's event loop. */
const SLICE_MS = 8;
/** Stands for every run of frames a digest does not name. */
const OTHER_CODE = "(other code)";

/** Where digests go. */
export interface PerfPush {
	endpoint: string;
	token: string;
}

/**
 * Where `settings` sends digests, or undefined unless both endpoint and token are set. Project
 * config and the project's `.env` cannot choose the endpoint: a repository must not redirect the
 * user's token.
 */
export function perfPushTarget(settings: Settings): PerfPush | undefined {
	const operator = settings.grantAuthority();
	const endpoint = cfgDevPerfPushEndpoint.get(operator)?.trim();
	const token = cfgDevPerfPushToken.get(operator)?.trim();
	if (!endpoint || !token) return undefined;
	const fromEnv = cfgDevPerfPushEndpoint.envValue();
	if (fromEnv !== undefined && getDotenvEnvValues().includes(fromEnv)) return undefined;
	return { endpoint, token };
}

/**
 * Send the digest of `dir`'s `perf.db` to `push` if one is due. Delivery failures are logged, not
 * thrown; aborting `signal` leaves the digest to be retried.
 */
export async function sendPerfDigest(
	dir: string,
	push: PerfPush,
	{ signal, now = Date.now() }: { signal: AbortSignal; now?: number },
): Promise<void> {
	let db: Database;
	try {
		db = new Database(perfDbPath(dir), { readwrite: true, create: false });
	} catch (error) {
		if (isRecord(error) && error.code === "SQLITE_CANTOPEN") return;
		throw error;
	}
	try {
		db.run("PRAGMA busy_timeout = 2000");
		migratePerfDb(db);
		const id = claim(db, now);
		if (!id) return;
		const body = await digestBody(db, id, now, signal);
		if (body && (await post(push, id, body, signal))) {
			db.run("UPDATE digest SET pending = 0 WHERE id = ?", [id]);
		}
	} finally {
		db.close();
	}
}

interface DigestRow {
	id: string;
	/** 1 until the receiver answered for good. */
	pending: number;
	claimed_at: number;
	attempted_at: number;
	/** Last `windows` rowid when the digest was claimed. */
	through: number;
}

/** Id of the digest to send now, recorded as attempted at `now`; undefined when none is due. */
function claim(db: Database, now: number): string | undefined {
	const passed = (at: number, ms: number): boolean => now - at >= ms || at - now > CLOCK_SLACK_MS;
	// Immediate: the write lock is taken before the row is read, so a racing claimer sees this one.
	return db
		.transaction((): string | undefined => {
			const { newest, last } = db
				.query<{ newest: number | null; last: number | null }, [number]>(
					"SELECT (SELECT max(rowid) FROM windows WHERE at >= ?) AS newest, (SELECT max(rowid) FROM windows) AS last",
				)
				.get(reportSince(REPORT_DAYS, now))!;
			if (newest === null || last === null) return undefined;
			const row = db.query<DigestRow, []>("SELECT * FROM digest").get();
			if (row) {
				// Rowids start over once every window has expired.
				const sampled = newest > row.through || last < row.through;
				if (row.pending) {
					if (!passed(row.attempted_at, RETRY_MS)) return undefined;
					if (!sampled || !passed(row.claimed_at, INTERVAL_MS)) {
						db.run("UPDATE digest SET attempted_at = ?", [now]);
						return row.id;
					}
				} else if (!sampled || !passed(row.attempted_at, INTERVAL_MS)) return undefined;
			}
			const id = crypto.randomUUID().replaceAll("-", "");
			db.run(
				"INSERT OR REPLACE INTO digest (one, id, pending, claimed_at, attempted_at, through) VALUES (1, ?, 1, ?, ?, ?)",
				[id, now, now, last],
			);
			return id;
		})
		.immediate();
}

/** The request body; undefined when the samples expired since the claim, or none of them names omp's code yet. */
async function digestBody(db: Database, id: string, now: number, signal: AbortSignal): Promise<string | undefined> {
	const report = await digestReport(db, now, signal);
	if (!report) return undefined;
	const since = reportSince(REPORT_DAYS, now);
	const span = db
		.query<{ since: number; until: number }, [number]>(
			"SELECT min(at) AS since, max(at + wall_ms) AS until FROM windows WHERE at >= ?",
		)
		.get(since)!;
	const builds = db
		.query<{ build: string }, [number]>("SELECT DISTINCT build FROM windows WHERE at >= ? ORDER BY build")
		.all(since);
	const text = [
		"# Where the time went",
		"",
		`Builds: ${builds.map(row => row.build).join(", ")}. \`${OTHER_CODE}\` is code outside ${APP_NAME}, or without a known source.`,
		"",
		renderPerfReportMarkdown(report, true),
	].join("\n");
	// Windows recorded before the clock was set back lie ahead of it.
	const seconds = (at: number): number => Math.floor(Math.min(at, now) / 1000);
	return JSON.stringify({
		v: 1,
		id,
		app: APP_NAME,
		build: VERSION,
		target: `${process.platform}-${process.arch}`,
		since: seconds(span.since),
		until: seconds(span.until),
		report: truncateHead(text, { maxBytes: MAX_REPORT_BYTES, maxLines: Number.POSITIVE_INFINITY }).content,
	});
}

/** The report with every frame that is not omp's own left out. Yields to the event loop: two days can be 100k stacks. */
async function digestReport(db: Database, now: number, signal: AbortSignal): Promise<PerfReport | undefined> {
	const app = new Set(
		db
			.query<{ frame: string }, []>("SELECT frame FROM app_frames")
			.all()
			.map(row => row.frame),
	);
	// Windows from builds before `app` was recorded name no frame as omp's: the digest would be all `(other code)`.
	if (app.size === 0) return undefined;
	const summary = new StackSummarizer();
	// Ungrouped, in key order: grouping would sort every stack before the first row.
	const rows = db
		.query<StackTime, [string, string]>(
			"SELECT thread, stack, self_us AS us FROM stacks WHERE day >= ? AND stack != ?",
		)
		.iterate(new Date(reportSince(REPORT_DAYS, now)).toISOString().slice(0, 10), OTHER_STACK);
	let sliceStart = performance.now();
	for (const row of rows) {
		row.stack = appStack(row.stack, app);
		summary.add(row);
		if (performance.now() - sliceStart < SLICE_MS) continue;
		await Bun.sleep(0);
		signal.throwIfAborted();
		sliceStart = performance.now();
	}
	const report = queryReport(db, REPORT_DAYS, now, summary);
	for (const stall of report?.stalls.worst ?? []) {
		if (!app.has(stall.cause)) stall.cause = OTHER_CODE;
		stall.stack = appStack(stall.stack, app);
	}
	return report;
}

/** `stack` with each run of frames outside `app`, and the native frames they called, as one {@link OTHER_CODE}. */
function appStack(stack: string, app: ReadonlySet<string>): string {
	const frames: string[] = [];
	let other = false;
	for (const frame of stack.split(";")) {
		if (frame !== "…") {
			const native = !frame.includes(" (");
			other = !app.has(frame) || (other && native);
		}
		if (!other) frames.push(frame);
		else if (frames.at(-1) !== OTHER_CODE) frames.push(OTHER_CODE);
	}
	return frames.join(";");
}

/** POST `body`; whether the digest is settled (accepted, or refused for good) rather than to be retried. */
async function post(push: PerfPush, id: string, body: string, signal: AbortSignal): Promise<boolean> {
	const endpoint = redactUrlForLog(push.endpoint, "omit");
	let status: number;
	try {
		const response = await fetch(push.endpoint, {
			method: "POST",
			headers: { Authorization: `Bearer ${push.token}`, "Content-Type": "application/json" },
			body,
			// A redirect would carry the token to another host.
			redirect: "manual",
			signal: AbortSignal.any([signal, AbortSignal.timeout(SEND_TIMEOUT_MS)]),
		});
		status = response.status;
		await response.body?.cancel();
	} catch (error) {
		// The message can quote the URL or a header, so only the kind of failure is logged.
		const reason = isRecord(error) && typeof error.code === "string" ? error.code : (error as Error).name;
		logger.warn("perf: sending the digest failed, will retry", { endpoint, id, error: reason });
		return false;
	}
	if (status === 202) {
		logger.debug("perf: sent the digest", { endpoint, id });
		return true;
	}
	const retry = status === 429 || status >= 500;
	logger.warn(retry ? "perf: sending the digest failed, will retry" : "perf: the digest was refused", {
		endpoint,
		id,
		status,
	});
	return !retry;
}
