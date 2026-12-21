import { Database } from "bun:sqlite";
import { initializeSqliteSchema } from "@oh-my-pi/pi-utils";

export interface MemoryThread {
	id: string;
	updatedAt: number;
	rolloutPath: string;
	cwd: string;
	sourceKind: string;
	/**
	 * The rollout file's device, inode, change time in nanoseconds and size when its header was read; unset when the
	 * change was too close to that read to trust the change time.
	 */
	rolloutStamp?: string;
}

export interface Stage1OutputRow {
	threadId: string;
	sourceUpdatedAt: number;
	rawMemory: string;
	rolloutSummary: string;
	rolloutSlug: string | null;
	generatedAt: number;
	cwd: string;
}

export interface Stage1Claim {
	threadId: string;
	ownershipToken: string;
	inputWatermark: number;
	sourceUpdatedAt: number;
	rolloutPath: string;
	cwd: string;
}

export interface GlobalClaim {
	ownershipToken: string;
	inputWatermark: number;
}

const STAGE1_KIND = "memory_stage1";
const GLOBAL_KIND = "memory_consolidate_global";
const DEFAULT_RETRY_REMAINING = 3;

/**
 * Case-fold a project cwd into a stable memory scope key on case-insensitive
 * filesystems.
 *
 * Windows reports the same directory with drifting casing across launches
 * (`C:\Users\me\Documents\proj` vs `...\documents\proj`). The on-disk memory
 * root (`getMemoryRoot`) collapses both into one directory because NTFS is
 * case-insensitive, but the scope keys derived from cwd — `global:${cwd}` job
 * keys, `threads.cwd`, and the `t.cwd = ?` output filter — compare with
 * SQLite's default BINARY collation. Without folding, one project's memories
 * split across two scopes that share a single directory: Phase 2 for one casing
 * sees zero outputs, wipes the shared `MEMORY.md`/`memory_summary.md`/`skills/`,
 * and advances its watermark, permanently stranding the other casing's outputs
 * (#12596). Fold to lower case on win32 so one physical directory maps to one
 * scope key, matching the filesystem's own case-insensitivity.
 */
export function normalizeScopeCwd(cwd: string, platform: NodeJS.Platform = process.platform): string {
	return platform === "win32" ? cwd.toLowerCase() : cwd;
}

/**
 * Per-project job key so Phase 2 consolidation is isolated to a single cwd.
 * Previously a single "global" key caused cross-project memory contamination.
 */
function globalJobKey(cwd: string): string {
	return `global:${normalizeScopeCwd(cwd)}`;
}

const MEMORY_SCHEMA = `
CREATE TABLE IF NOT EXISTS threads (
	id TEXT PRIMARY KEY,
	updated_at INTEGER NOT NULL,
	rollout_path TEXT NOT NULL,
	cwd TEXT NOT NULL,
	source_kind TEXT NOT NULL,
	rollout_stamp TEXT
);

CREATE TABLE IF NOT EXISTS stage1_outputs (
	thread_id TEXT PRIMARY KEY,
	source_updated_at INTEGER NOT NULL,
	raw_memory TEXT NOT NULL,
	rollout_summary TEXT NOT NULL,
	rollout_slug TEXT,
	generated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS jobs (
	kind TEXT NOT NULL,
	job_key TEXT NOT NULL,
	status TEXT NOT NULL,
	worker_id TEXT,
	ownership_token TEXT,
	started_at INTEGER,
	finished_at INTEGER,
	lease_until INTEGER,
	retry_at INTEGER,
	retry_remaining INTEGER NOT NULL,
	last_error TEXT,
	input_watermark INTEGER,
	last_success_watermark INTEGER,
	PRIMARY KEY (kind, job_key)
);
`;

/**
 * Claims walk threads newest first (rowid breaks ties, in insertion order), clears and Phase 2 filter by project,
 * and the startup scan finds a known session by its rollout path.
 */
const MEMORY_INDEXES = `
CREATE INDEX IF NOT EXISTS idx_threads_updated_at ON threads(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_threads_cwd ON threads(cwd);
CREATE INDEX IF NOT EXISTS idx_threads_rollout_path ON threads(rollout_path);
`;

export function openMemoryDb(dbPath: string): Database {
	const db = new Database(dbPath);
	try {
		// Install the busy handler BEFORE any lock-taking statement. See #2421.
		db.exec("PRAGMA busy_timeout = 5000");
		db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;");
		initializeSqliteSchema(db, () => {
			db.exec(MEMORY_SCHEMA);
			// A store made before the startup scan reused thread rows gains their file stamps; its rows hold none, so
			// each session's header is read once more and its row then records one.
			const threadColumns = db.query<{ name: string }, []>("PRAGMA table_info(threads)").all();
			if (!threadColumns.some(column => column.name === "rollout_stamp")) {
				db.exec("ALTER TABLE threads ADD COLUMN rollout_stamp TEXT");
			}
			db.exec(MEMORY_INDEXES);
		});
	} catch (error) {
		db.close();
		throw error;
	}
	return db;
}

export function closeMemoryDb(db: Database): void {
	db.close();
}

/**
 * Clear the persisted memory state of a single project.
 *
 * The agent database is shared by every project that uses the same agent
 * directory, so the deletes are scoped to `cwd`: other projects keep their
 * thread rows, stage 1 outputs and jobs. `threads.cwd` holds the normalized
 * project scope, stage 1 outputs and stage 1 jobs are keyed by thread id, and
 * the consolidation job is keyed by `global:<cwd>`.
 */
export function clearMemoryData(db: Database, cwd: string): void {
	const scope = normalizeScopeCwd(cwd);
	const clear = db.transaction(() => {
		db.prepare("DELETE FROM stage1_outputs WHERE thread_id IN (SELECT id FROM threads WHERE cwd = ?)").run(scope);
		db.prepare("DELETE FROM jobs WHERE kind = ? AND job_key IN (SELECT id FROM threads WHERE cwd = ?)").run(
			STAGE1_KIND,
			scope,
		);
		db.prepare("DELETE FROM jobs WHERE kind = ? AND job_key = ?").run(GLOBAL_KIND, globalJobKey(cwd));
		db.prepare("DELETE FROM threads WHERE cwd = ?").run(scope);
	});
	clear();
}

export function upsertThreads(db: Database, threads: MemoryThread[]): void {
	if (threads.length === 0) return;
	const stmt = db.prepare(`
INSERT INTO threads (id, updated_at, rollout_path, cwd, source_kind, rollout_stamp)
VALUES (?, ?, ?, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET
	updated_at = excluded.updated_at,
	rollout_path = excluded.rollout_path,
	cwd = excluded.cwd,
	source_kind = excluded.source_kind,
	rollout_stamp = excluded.rollout_stamp
-- Startup upserts every past session; an unchanged row is left alone, so its index entries are not rewritten.
WHERE updated_at IS NOT excluded.updated_at
	OR rollout_path IS NOT excluded.rollout_path
	OR cwd IS NOT excluded.cwd
	OR source_kind IS NOT excluded.source_kind
	OR rollout_stamp IS NOT excluded.rollout_stamp
`);
	const tx = db.transaction((rows: MemoryThread[]) => {
		for (const row of rows) {
			stmt.run(
				row.id,
				row.updatedAt,
				row.rolloutPath,
				normalizeScopeCwd(row.cwd),
				row.sourceKind,
				row.rolloutStamp ?? null,
			);
		}
	});
	tx(threads);
}

/**
 * A rollout's thread id and cwd, as its session header holds them or as a thread row stores them (cwd in normalized
 * scope form).
 */
export interface ThreadIdentity {
	id: string;
	cwd: string;
}

/** A thread row's identity of a rollout, with the stamp of the rollout file its row recorded. */
export interface StoredThreadIdentity extends ThreadIdentity {
	rolloutStamp: string | null;
}

/**
 * The stored identity of each rollout in `rolloutPaths` that exactly one `threads` row names, keyed by rollout
 * path, read in one statement. A path two rows name is left out, as is a row whose cwd is empty (its session header
 * could not be read when the row was written): the caller reads those rollouts' headers again.
 */
export function findThreadIdentitiesByRolloutPath(
	db: Database,
	rolloutPaths: readonly string[],
): Map<string, StoredThreadIdentity> {
	if (rolloutPaths.length === 0) return new Map();
	const rows = db
		.prepare<{ rollout_path: string; id: string; cwd: string; rollout_stamp: string | null }, [string]>(
			"SELECT rollout_path, id, cwd, rollout_stamp FROM threads WHERE rollout_path IN (SELECT value FROM json_each(?)) GROUP BY rollout_path HAVING COUNT(*) = 1 AND MAX(cwd) <> ''",
		)
		.all(JSON.stringify(rolloutPaths));
	return new Map(rows.map(row => [row.rollout_path, { id: row.id, cwd: row.cwd, rolloutStamp: row.rollout_stamp }]));
}

/**
 * SQL predicate: stage-1 job row `job` (a qualifier such as `"j."`) may be claimed for a rollout last changed at
 * `updatedAt`, at time `now`. Its last success is older than the rollout, no live lease holds it, and either the
 * rollout moved past its last input or a retry is left and due.
 */
function stage1ClaimableClause(job: string, updatedAt: string, now: string): string {
	return `(${job}last_success_watermark IS NULL OR ${job}last_success_watermark < ${updatedAt})
	AND NOT (${job}status = 'running' AND ${job}lease_until IS NOT NULL AND ${job}lease_until > ${now})
	AND (
		${job}input_watermark IS NULL
		OR ${job}input_watermark < ${updatedAt}
		OR (${job}retry_remaining > 0 AND (${job}retry_at IS NULL OR ${job}retry_at <= ${now}))
	)`;
}

/**
 * The threads one stage-1 claim takes, in claim order. Candidates are the `?2` newest threads (rowid breaks ties);
 * of those, a thread is taken when `?4` (a JSON array of ids) does not exclude it, it comes from a CLI or app
 * session, at `?5` it is at most `?6` seconds old and at least `?7` idle, its stage-1 output is older than its
 * rollout, and its job is claimable. A thread with no job yet gets a pending one with zero watermarks, which is
 * claimable when the rollout's time is positive. At most `?8` are taken.
 *
 * `?1` is `?5 - ?6`: the threads it drops are all older than every thread it keeps and too old to claim, so
 * dropping them before the scan limit leaves the same candidates and lets the `updated_at` index serve the scan.
 */
const STAGE1_CANDIDATES_SQL = `
WITH candidates AS (
	SELECT rowid AS seq, id, updated_at, rollout_path, cwd, source_kind
	FROM threads
	WHERE updated_at >= ?1
	ORDER BY updated_at DESC, rowid
	LIMIT ?2
)
SELECT c.id, c.updated_at, c.rollout_path, c.cwd
FROM candidates c
LEFT JOIN stage1_outputs o ON o.thread_id = c.id
LEFT JOIN jobs j ON j.kind = ?3 AND j.job_key = c.id
WHERE c.id NOT IN (SELECT value FROM json_each(?4))
	AND c.source_kind IN ('cli', 'app')
	AND ?5 - c.updated_at <= ?6
	AND ?5 - c.updated_at >= ?7
	AND COALESCE(o.source_updated_at, 0) < c.updated_at
	AND CASE WHEN j.job_key IS NULL THEN c.updated_at > 0 ELSE ${stage1ClaimableClause("j.", "c.updated_at", "?5")} END
ORDER BY c.updated_at DESC, c.seq
LIMIT ?8
`;

/** Pending stage-1 jobs (kind `?1`, `?2` retries) for the thread ids of the JSON array `?3`. */
const ENSURE_STAGE1_JOBS_SQL = `
INSERT OR IGNORE INTO jobs (kind, job_key, status, retry_remaining, input_watermark, last_success_watermark)
SELECT ?1, value, 'pending', ?2, 0, 0 FROM json_each(?3)
`;

/**
 * Claims the stage-1 jobs (kind `?5`) of the JSON array `?6` of `[threadId, updatedAt, ownershipToken]` for worker
 * `?1` at `?2`, leased until `?3`; a fresh input resets the retries to `?4`. Each job is re-checked with
 * {@link stage1ClaimableClause}; returns the claimed thread ids. The batch is materialized so each job is found by
 * its key, not by a walk of every stage-1 job.
 */
const CLAIM_STAGE1_JOBS_SQL = `
WITH c AS MATERIALIZED (
	SELECT
		json_extract(value, '$[0]') AS thread_id,
		json_extract(value, '$[1]') AS updated_at,
		json_extract(value, '$[2]') AS token
	FROM json_each(?6)
)
UPDATE jobs
SET status = 'running', worker_id = ?1, ownership_token = c.token, started_at = ?2, finished_at = NULL,
	lease_until = ?3, retry_at = NULL, last_error = NULL, input_watermark = c.updated_at,
	retry_remaining = CASE
		WHEN input_watermark IS NULL THEN ?4
		WHEN input_watermark < c.updated_at THEN ?4
		ELSE retry_remaining
	END
FROM c
WHERE jobs.kind = ?5 AND jobs.job_key = c.thread_id
	AND ${stage1ClaimableClause("jobs.", "c.updated_at", "?2")}
RETURNING job_key
`;

function ensureGlobalJob(db: Database, cwd: string): void {
	db.prepare(`
INSERT OR IGNORE INTO jobs (kind, job_key, status, retry_remaining, input_watermark, last_success_watermark)
VALUES (?, ?, 'pending', ?, 0, 0)
`).run(GLOBAL_KIND, globalJobKey(cwd), DEFAULT_RETRY_REMAINING);
}

/**
 * Most recently updated thread rows, newest first: the candidates
 * {@link claimStage1Jobs} considers, which `runPhase1` re-stats first.
 */
export function listRecentThreads(db: Database, limit: number): MemoryThread[] {
	const rows = db
		.prepare("SELECT id, updated_at, rollout_path, cwd, source_kind FROM threads ORDER BY updated_at DESC LIMIT ?")
		.all(limit) as Array<{
		id: string;
		updated_at: number;
		rollout_path: string;
		cwd: string;
		source_kind: string;
	}>;
	return rows.map(row => ({
		id: row.id,
		updatedAt: row.updated_at,
		rolloutPath: row.rollout_path,
		cwd: row.cwd,
		sourceKind: row.source_kind,
	}));
}

export function claimStage1Jobs(
	db: Database,
	params: {
		nowSec: number;
		threadScanLimit: number;
		maxRolloutsPerStartup: number;
		maxRolloutAgeDays: number;
		minRolloutIdleHours: number;
		leaseSeconds: number;
		runningConcurrencyCap: number;
		workerId: string;
		excludeThreadIds?: string[];
	},
): Stage1Claim[] {
	const {
		nowSec,
		threadScanLimit,
		maxRolloutsPerStartup,
		maxRolloutAgeDays,
		minRolloutIdleHours,
		leaseSeconds,
		runningConcurrencyCap,
		workerId,
		excludeThreadIds = [],
	} = params;
	const maxAgeSec = maxRolloutAgeDays * 24 * 60 * 60;
	const minIdleSec = minRolloutIdleHours * 60 * 60;
	const claimable = (): Array<{ id: string; updated_at: number; rollout_path: string; cwd: string }> => {
		const runningCount =
			db
				.prepare<{ count: number }, [string, number]>(
					"SELECT COUNT(*) AS count FROM jobs WHERE kind = ? AND status = 'running' AND lease_until IS NOT NULL AND lease_until > ?",
				)
				.get(STAGE1_KIND, nowSec)?.count ?? 0;
		// Claiming stops once the claims reach the startup bound or fill the concurrency cap; a fractional bound
		// still admits the claim that crosses it.
		const budget = Math.ceil(Math.min(maxRolloutsPerStartup, runningConcurrencyCap - runningCount));
		if (budget <= 0) return [];
		return db
			.prepare<
				{ id: string; updated_at: number; rollout_path: string; cwd: string },
				[number, number, string, string, number, number, number, number]
			>(STAGE1_CANDIDATES_SQL)
			.all(
				nowSec - maxAgeSec,
				threadScanLimit,
				STAGE1_KIND,
				JSON.stringify(excludeThreadIds),
				nowSec,
				maxAgeSec,
				minIdleSec,
				budget,
			);
	};
	// With nothing to claim, the claim stays a read and never waits for a peer's write lock. Otherwise the count and
	// the candidates are read again under the lock: a peer may have claimed in between.
	if (claimable().length === 0) return [];
	const claim = db.transaction((): Stage1Claim[] => {
		const candidates = claimable();
		if (candidates.length === 0) return [];
		const tokens = candidates.map(() => crypto.randomUUID());
		db.prepare(ENSURE_STAGE1_JOBS_SQL).run(
			STAGE1_KIND,
			DEFAULT_RETRY_REMAINING,
			JSON.stringify(candidates.map(row => row.id)),
		);
		const claimedRows = db
			.prepare(CLAIM_STAGE1_JOBS_SQL)
			.all(
				workerId,
				nowSec,
				nowSec + leaseSeconds,
				DEFAULT_RETRY_REMAINING,
				STAGE1_KIND,
				JSON.stringify(candidates.map((row, index) => [row.id, row.updated_at, tokens[index]])),
			) as Array<{ job_key: string }>;
		const claimed = new Set(claimedRows.map(row => row.job_key));
		const claims: Stage1Claim[] = [];
		for (const [index, row] of candidates.entries()) {
			if (!claimed.has(row.id)) continue;
			claims.push({
				threadId: row.id,
				ownershipToken: tokens[index],
				inputWatermark: row.updated_at,
				sourceUpdatedAt: row.updated_at,
				rolloutPath: row.rollout_path,
				cwd: row.cwd,
			});
		}
		return claims;
	});
	return claim.immediate();
}

export function enqueueGlobalWatermark(
	db: Database,
	sourceUpdatedAt: number,
	cwd: string,
	params?: { forceDirtyWhenNotAdvanced?: boolean },
): void {
	const forceDirtyWhenNotAdvanced = params?.forceDirtyWhenNotAdvanced ?? false;
	ensureGlobalJob(db, cwd);
	db.prepare(`
UPDATE jobs
SET
	input_watermark = CASE
		WHEN input_watermark IS NULL THEN ?
		WHEN input_watermark < ? THEN ?
		WHEN ? = 1 AND (last_success_watermark IS NULL OR input_watermark <= last_success_watermark) THEN
			CASE
				WHEN last_success_watermark IS NULL THEN input_watermark + 1
				ELSE last_success_watermark + 1
			END
		ELSE input_watermark
	END,
	retry_remaining = CASE
		WHEN input_watermark IS NULL THEN ?
		WHEN input_watermark < ? THEN ?
		WHEN ? = 1 AND (last_success_watermark IS NULL OR input_watermark <= last_success_watermark) THEN ?
		ELSE retry_remaining
	END,
	retry_at = CASE
		WHEN input_watermark IS NULL THEN NULL
		WHEN input_watermark < ? THEN NULL
		WHEN ? = 1 AND (last_success_watermark IS NULL OR input_watermark <= last_success_watermark) THEN NULL
		ELSE retry_at
	END
WHERE kind = ? AND job_key = ?
`).run(
		sourceUpdatedAt,
		sourceUpdatedAt,
		sourceUpdatedAt,
		forceDirtyWhenNotAdvanced ? 1 : 0,
		DEFAULT_RETRY_REMAINING,
		sourceUpdatedAt,
		DEFAULT_RETRY_REMAINING,
		forceDirtyWhenNotAdvanced ? 1 : 0,
		DEFAULT_RETRY_REMAINING,
		sourceUpdatedAt,
		forceDirtyWhenNotAdvanced ? 1 : 0,
		GLOBAL_KIND,
		globalJobKey(cwd),
	);
}

/**
 * Marks a running stage-1 job done (success watermark advanced) when `ownershipToken` still owns it.
 * Returns false, writing nothing, once another worker has taken the lease.
 */
function completeOwnedStage1Job(db: Database, threadId: string, ownershipToken: string, nowSec: number): boolean {
	const matched = db
		.prepare("SELECT 1 AS ok FROM jobs WHERE kind = ? AND job_key = ? AND status = 'running' AND ownership_token = ?")
		.get(STAGE1_KIND, threadId, ownershipToken) as { ok?: number } | undefined;
	if (!matched?.ok) return false;

	db.prepare(`
UPDATE jobs
SET status = 'done', finished_at = ?, lease_until = NULL, retry_at = NULL,
	last_error = NULL, last_success_watermark = input_watermark
WHERE kind = ? AND job_key = ? AND ownership_token = ?
`).run(nowSec, STAGE1_KIND, threadId, ownershipToken);
	return true;
}

export function markStage1SucceededWithOutput(
	db: Database,
	params: {
		threadId: string;
		ownershipToken: string;
		sourceUpdatedAt: number;
		rawMemory: string;
		rolloutSummary: string;
		rolloutSlug: string | null;
		nowSec: number;
		cwd: string;
	},
): boolean {
	const { threadId, ownershipToken, sourceUpdatedAt, rawMemory, rolloutSummary, rolloutSlug, nowSec, cwd } = params;
	const tx = db.transaction(() => {
		if (!completeOwnedStage1Job(db, threadId, ownershipToken, nowSec)) return false;

		db.prepare(`
INSERT INTO stage1_outputs (thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at)
VALUES (?, ?, ?, ?, ?, ?)
ON CONFLICT(thread_id) DO UPDATE SET
	source_updated_at = excluded.source_updated_at,
	raw_memory = excluded.raw_memory,
	rollout_summary = excluded.rollout_summary,
	rollout_slug = excluded.rollout_slug,
	generated_at = excluded.generated_at
WHERE excluded.source_updated_at >= stage1_outputs.source_updated_at
`).run(threadId, sourceUpdatedAt, rawMemory, rolloutSummary, rolloutSlug, nowSec);

		enqueueGlobalWatermark(db, sourceUpdatedAt, cwd, { forceDirtyWhenNotAdvanced: true });
		return true;
	});
	return tx() as boolean;
}

export function markStage1SucceededNoOutput(
	db: Database,
	params: { threadId: string; ownershipToken: string; sourceUpdatedAt: number; nowSec: number; cwd: string },
): boolean {
	const { threadId, ownershipToken, sourceUpdatedAt, nowSec, cwd } = params;
	const tx = db.transaction(() => {
		if (!completeOwnedStage1Job(db, threadId, ownershipToken, nowSec)) return false;

		db.prepare("DELETE FROM stage1_outputs WHERE thread_id = ?").run(threadId);
		enqueueGlobalWatermark(db, sourceUpdatedAt, cwd, { forceDirtyWhenNotAdvanced: true });
		return true;
	});
	return tx() as boolean;
}

export function markStage1Failed(
	db: Database,
	params: { threadId: string; ownershipToken: string; retryDelaySeconds: number; reason: string; nowSec: number },
): boolean {
	const { threadId, ownershipToken, retryDelaySeconds, reason, nowSec } = params;
	const result = db
		.prepare(`
UPDATE jobs
SET status = 'error', finished_at = ?, lease_until = NULL, retry_at = ?,
	retry_remaining = CASE WHEN retry_remaining > 0 THEN retry_remaining - 1 ELSE 0 END,
	last_error = ?
WHERE kind = ? AND job_key = ? AND status = 'running' AND ownership_token = ?
`)
		.run(nowSec, nowSec + retryDelaySeconds, reason, STAGE1_KIND, threadId, ownershipToken);
	return Number(result.changes ?? 0) > 0;
}

interface GlobalJobState {
	status: string;
	lease_until: number | null;
	input_watermark: number | null;
	last_success_watermark: number | null;
	retry_at: number | null;
	retry_remaining: number;
}

/** The lease, watermark and retry columns of the global phase-2 job row, read to explain a failed claim. */
function readGlobalJobState(db: Database, jobKey: string): GlobalJobState | undefined {
	return db
		.prepare(
			"SELECT status, lease_until, input_watermark, last_success_watermark, retry_at, retry_remaining FROM jobs WHERE kind = ? AND job_key = ?",
		)
		.get(GLOBAL_KIND, jobKey) as GlobalJobState | undefined;
}

export function tryClaimGlobalPhase2Job(
	db: Database,
	params: { workerId: string; leaseSeconds: number; nowSec: number; cwd: string },
): { kind: "claimed"; claim: GlobalClaim } | { kind: "skipped_not_dirty" } | { kind: "skipped_running" } {
	const { workerId, leaseSeconds, nowSec, cwd } = params;
	const jobKey = globalJobKey(cwd);
	ensureGlobalJob(db, cwd);
	const pre = readGlobalJobState(db, jobKey);
	if (!pre) return { kind: "skipped_not_dirty" };
	const ownershipToken = crypto.randomUUID();
	const claimed = db
		.prepare(`
UPDATE jobs
SET status = 'running', worker_id = ?, ownership_token = ?, started_at = ?, finished_at = NULL,
	lease_until = ?, retry_at = NULL, last_error = NULL
WHERE kind = ? AND job_key = ?
	AND NOT (status = 'running' AND lease_until IS NOT NULL AND lease_until > ?)
	AND (input_watermark IS NOT NULL AND (last_success_watermark IS NULL OR input_watermark > last_success_watermark))
	AND retry_remaining > 0
	AND (retry_at IS NULL OR retry_at <= ?)
`)
		.run(workerId, ownershipToken, nowSec, nowSec + leaseSeconds, GLOBAL_KIND, jobKey, nowSec, nowSec);
	if (Number(claimed.changes ?? 0) > 0) {
		const row = db
			.prepare("SELECT input_watermark FROM jobs WHERE kind = ? AND job_key = ? AND ownership_token = ?")
			.get(GLOBAL_KIND, jobKey, ownershipToken) as { input_watermark: number | null } | undefined;
		return {
			kind: "claimed",
			claim: {
				ownershipToken,
				inputWatermark: row?.input_watermark ?? 0,
			},
		};
	}

	if (pre.status === "running" && pre.lease_until !== null && pre.lease_until > nowSec) {
		return { kind: "skipped_running" };
	}
	const preInput = pre.input_watermark ?? 0;
	const preSuccess = pre.last_success_watermark ?? 0;
	if (preInput <= preSuccess) {
		return { kind: "skipped_not_dirty" };
	}
	if (pre.retry_remaining <= 0) {
		return { kind: "skipped_not_dirty" };
	}
	if (pre.retry_at !== null && pre.retry_at > nowSec) {
		return { kind: "skipped_not_dirty" };
	}

	const post = readGlobalJobState(db, jobKey);
	if (!post) return { kind: "skipped_not_dirty" };
	if (post.status === "running" && post.lease_until !== null && post.lease_until > nowSec) {
		return { kind: "skipped_running" };
	}

	return { kind: "skipped_not_dirty" };
}

export function heartbeatGlobalJob(
	db: Database,
	params: { ownershipToken: string; leaseSeconds: number; nowSec: number; cwd: string },
): boolean {
	const { ownershipToken, leaseSeconds, nowSec, cwd } = params;
	const result = db
		.prepare(`
UPDATE jobs
SET lease_until = ?
WHERE kind = ? AND job_key = ? AND status = 'running' AND ownership_token = ?
`)
		.run(nowSec + leaseSeconds, GLOBAL_KIND, globalJobKey(cwd), ownershipToken);
	return Number(result.changes ?? 0) > 0;
}

// Filter by cwd so each project only consolidates its own thread outputs.
// Before this filter existed, whichever project ran Phase 2 first got every
// project's data written into its memory directory (see #369).
export function listStage1OutputsForGlobal(db: Database, limit: number, cwd: string): Stage1OutputRow[] {
	const rows = db
		.prepare(`
SELECT o.thread_id, o.source_updated_at, o.raw_memory, o.rollout_summary, o.rollout_slug, o.generated_at, t.cwd
FROM stage1_outputs o
LEFT JOIN threads t ON t.id = o.thread_id
WHERE (TRIM(COALESCE(o.raw_memory, '')) != '' OR TRIM(COALESCE(o.rollout_summary, '')) != '')
  AND t.cwd = ?
ORDER BY o.source_updated_at DESC
LIMIT ?
`)
		.all(normalizeScopeCwd(cwd), limit) as Array<{
		thread_id: string;
		source_updated_at: number;
		raw_memory: string;
		rollout_summary: string;
		rollout_slug: string | null;
		generated_at: number;
		cwd: string | null;
	}>;
	return rows.map(row => ({
		threadId: row.thread_id,
		sourceUpdatedAt: row.source_updated_at,
		rawMemory: row.raw_memory,
		rolloutSummary: row.rollout_summary,
		rolloutSlug: row.rollout_slug,
		generatedAt: row.generated_at,
		cwd: row.cwd ?? "",
	}));
}

export function markGlobalPhase2Succeeded(
	db: Database,
	params: { ownershipToken: string; newWatermark: number; nowSec: number; cwd: string },
): boolean {
	const { ownershipToken, newWatermark, nowSec, cwd } = params;
	const result = db
		.prepare(`
UPDATE jobs
SET status = 'done', finished_at = ?, lease_until = NULL, retry_at = NULL,
	last_error = NULL,
	last_success_watermark = CASE
		WHEN last_success_watermark IS NULL THEN ?
		WHEN last_success_watermark < ? THEN ?
		ELSE last_success_watermark
	END
WHERE kind = ? AND job_key = ? AND status = 'running' AND ownership_token = ?
`)
		.run(nowSec, newWatermark, newWatermark, newWatermark, GLOBAL_KIND, globalJobKey(cwd), ownershipToken);
	return Number(result.changes ?? 0) > 0;
}

export function markGlobalPhase2Failed(
	db: Database,
	params: { ownershipToken: string; retryDelaySeconds: number; reason: string; nowSec: number; cwd: string },
): boolean {
	const { ownershipToken, retryDelaySeconds, reason, nowSec, cwd } = params;
	const result = db
		.prepare(`
UPDATE jobs
SET status = 'error', finished_at = ?, lease_until = NULL, retry_at = ?,
	retry_remaining = CASE WHEN retry_remaining > 0 THEN retry_remaining - 1 ELSE 0 END,
	last_error = ?
WHERE kind = ? AND job_key = ? AND status = 'running' AND ownership_token = ?
`)
		.run(nowSec, nowSec + retryDelaySeconds, reason, GLOBAL_KIND, globalJobKey(cwd), ownershipToken);
	return Number(result.changes ?? 0) > 0;
}

export function markGlobalPhase2FailedUnowned(
	db: Database,
	params: { retryDelaySeconds: number; reason: string; nowSec: number; cwd: string },
): boolean {
	const { retryDelaySeconds, reason, nowSec, cwd } = params;
	const result = db
		.prepare(`
UPDATE jobs
SET status = 'error', finished_at = ?, lease_until = NULL, retry_at = ?,
	retry_remaining = CASE WHEN retry_remaining > 0 THEN retry_remaining - 1 ELSE 0 END,
	last_error = ?
WHERE kind = ? AND job_key = ? AND status = 'running'
	AND (ownership_token IS NULL OR lease_until IS NULL OR lease_until <= ?)
`)
		.run(nowSec, nowSec + retryDelaySeconds, reason, GLOBAL_KIND, globalJobKey(cwd), nowSec);
	return Number(result.changes ?? 0) > 0;
}
