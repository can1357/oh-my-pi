import { Database, type SQLQueryBindings } from "bun:sqlite";
import * as fs from "node:fs/promises";
import type { ServiceTier, StopReason, Usage } from "@oh-my-pi/pi-ai";
import { pricingPeerFor } from "@oh-my-pi/pi-catalog/compat/behavior";
import {
	calculateUncachedInputCost,
	calculateUsageCost,
	type GeneratedProvider,
	getBundledModel,
	hasRecurringTariff,
} from "@oh-my-pi/pi-catalog/models";
import type { ModelCost } from "@oh-my-pi/pi-catalog/types";
import { $envpos, getConfigRootDir, getStatsDbPath, VERSION } from "@oh-my-pi/pi-utils";
import { ChunkedInsert, rowsPerStatement, updateFromValues, valuesList } from "./chunked-insert";
import { classifyAgentType, type ParseSessionResult, readResetFork, type SessionParserState } from "./parser";
import { ensureRollupSchema, getDailyActivityFromRollup } from "./rollup";
import {
	mergeRanges,
	type SpotlightCallResultLink,
	type SpotlightCallRow,
	type SpotlightNeedRow,
	type SpotlightRequestRow,
	type SpotlightSessionRow,
	type SpotlightShapeRow,
} from "./spotlight-ingest";
import type {
	AgentType,
	DailyActivityPoint,
	FrustrationCounts,
	MessageStats,
	MessageStatsInput,
	SnapcompactCompactionStats,
	ToolApprovalStats,
	ToolCallStats,
	ToolResultLink,
	UserMessageLink,
	UserMessageStats,
} from "./types";

type UsageCost = Usage["cost"];
type CostTokens = Pick<Usage, "input" | "output" | "cacheRead" | "cacheWrite" | "orchestration" | "cttl">;

const ZERO_USAGE_COST: UsageCost = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	total: 0,
};

/**
 * Predicate counting one stored request as "unpriced" — the public rate card
 * has no charge for it, so its zero is unknown spend rather than free usage.
 * Two shapes store that zero:
 *   - `xai-oauth` bills through the SuperGrok subscription, so ingestion
 *     deliberately records no per-request price;
 *   - `cost_unpriced = 1`, set by `insertMessageStats` when `resolveStoredCost`
 *     refuses to price a scheduled (time-based) card whose entry carried no
 *     recoverable request timestamp — the epoch would silently become the
 *     tariff. Such a row keeps its real tokens and its zero until a re-parse
 *     recovers the time.
 *
 * Nothing else sets the marker: an explicit recorded zero, a free flat card,
 * and a model with no catalog card at all keep `cost_unpriced = 0` even at the
 * parser's timestamp sentinel, because their zero is a real price.
 * `prefix` qualifies the columns for queries that alias `messages`.
 */
export function unpricedRequestSql(prefix = ""): string {
	return `CASE WHEN ${prefix}total_tokens > 0 AND ${prefix}cost_total = 0
		AND (${prefix}provider = 'xai-oauth' OR ${prefix}cost_unpriced = 1) THEN 1 ELSE 0 END`;
}

interface CostBackfillRow {
	id: number;
	provider: string;
	model: string;
	timestamp: number;
	input_tokens: number;
	output_tokens: number;
	cache_read_tokens: number;
	cache_write_tokens: number;
}

interface NoCacheInputCostBackfillRow {
	id: number;
	provider: string;
	model: string;
	timestamp: number;
	input_tokens: number;
	cache_read_tokens: number;
	cache_write_tokens: number;
}

let db: Database | null = null;

/** The open stats database, or null before {@link initDb}. Used by the rollup query layer. */
export function currentDb(): Database | null {
	return db;
}

const BACKFILL_COMPLETE = "complete";
const BACKFILL_PENDING = "pending";
const USER_MESSAGES_BACKFILL_KEY = "user_messages_v10";
// v2: replies are linked past the non-message entries (system-prompt digest,
// extension notices, side-model usage) the agent writes before them.
const USER_MESSAGE_LINKS_REPAIR_KEY = "user_message_links_v2";
// v2: the parser also records the served service tier per message, so a full
// re-parse fills `service_tier` and re-derives ultrafast premium counts that the
// v1 pass (priority only) left at zero.
const PRIORITY_PREMIUM_REQUESTS_BACKFILL_KEY = "premium_requests_priority_v2";
const AGENT_TYPE_BACKFILL_KEY = "agent_type_v1";
const FORK_DEDUPE_KEY = "fork_dedupe_v1";
// v2: tool-name sanitization at ingest (see `sanitizeToolName` in parser.ts)
// collapses provider-side garbage names; a full re-parse replaces the polluted
// rows already stored in existing databases.
// v3: reclassify synthetic non-executions so historical tool error rates are corrected.
const TOOL_CALLS_BACKFILL_KEY = "tool_calls_v3";
// Older ingests dropped `Usage.orchestration` (never a stored column) when
// pricing, so subscription models billed on orchestration tokens — multi-agent
// Grok most notably — were priced from conversation buckets alone and could not
// reach the inclusive 200K tier. A one-time full re-parse repairs them through
// the cost-refreshing UPSERT in `insertMessageStats`.
const COST_REINGEST_BACKFILL_KEY = "messages_cost_reingest_v1";
// The absence-aware `resolveStoredCost` and the `cost_unpriced` marker only
// reach already-ingested rows through a re-parse, and the reingest sentinel
// above is already spent for them — without this one, every historical row
// keeps `cost_unpriced = 0` and unknown scheduled spend reports as free.
const COST_UNPRICED_BACKFILL_KEY = "messages_cost_unpriced_v1";
// Rows predating the `cost_no_cache_input` column are NULL; ingest always
// writes a value, so one pass settles the column for good.
const NO_CACHE_INPUT_BACKFILL_KEY = "cost_no_cache_input_v1";
// Zero-cost rows are repriced from the bundled catalog once per release (the
// value stored is the version that ran it), since only a catalog update can
// price a model it could not price before.
const CATALOG_COST_BACKFILL_KEY = "catalog_cost_backfill";
// The Spotlight tables are filled by the parser; transcripts ingested before
// they existed are re-parsed once. Only files modified since the experiment
// shipped can hold its entries, so older cursors stay put.
const SPOTLIGHT_BACKFILL_KEY = "spotlight_v1";
const SPOTLIGHT_SINCE_MS = Date.parse("2026-10-28T00:00:00Z");
// Experiment sessions parsed before `spotlight_calls.edits` existed are
// re-parsed once (only them: they are few) so recovery detection sees edits.
// (`v3`: a build that ran the `v2` pass may have had its sessions re-parsed
// again by an older build, which records no edits.)
const SPOTLIGHT_EDITS_BACKFILL_KEY = "spotlight_v3_edits";
// Experiment sessions parsed before results carried heat, kept runs, plain sizes
// and needed lines are re-parsed once (only them, never the whole history).
const SPOTLIGHT_NEEDS_BACKFILL_KEY = "spotlight_v4_needs";
// Experiment sessions parsed before calls carried argument tokens (the generic
// rerun rule for every tool beyond read and bash) are re-parsed once.
const SPOTLIGHT_ARG_TOKENS_BACKFILL_KEY = "spotlight_v5_arg_tokens";
// The experiment became a toggle: sessions are marked by `spotlight:session`
// (which older builds did not read) and legacy `spotlight:assignment` sessions
// count only with the arm that shipped. Every transcript that can hold
// Spotlight entries is re-parsed once by the new rules.
const SPOTLIGHT_TOGGLE_BACKFILL_KEY = "spotlight_v6_toggle";
// Snapcompact compactions are filled by the parser; transcripts ingested before
// the table existed are re-parsed once. Compaction entries carry `method` and
// `tokensAfter` only since this date, so older cursors stay put.
const SNAPCOMPACT_COMPACTIONS_BACKFILL_KEY = "snapcompact_compactions_v1";
const SNAPCOMPACT_COMPACTIONS_SINCE_MS = Date.parse("2026-08-20T00:00:00Z");
// `messages.purpose` is filled by the parser from `model_usage` entries, which
// rows ingested before the column existed stored as anonymous assistant rows;
// their transcripts are re-parsed once, which also picks up the
// `duration`/`ttft` newer entries carry. Sessions journal `model_usage` only
// since this date, so older cursors stay put.
const MODEL_USAGE_PURPOSE_BACKFILL_KEY = "model_usage_purpose_v1";
const MODEL_USAGE_SINCE_MS = Date.parse("2026-08-31T00:00:00Z");
// Tool approval prompts are filled by the parser from `tool_approval_requested`
// and `tool_approval_resolved` custom entries; transcripts modified since
// approval recording shipped are re-parsed once so older cursors stay put.
const TOOL_APPROVALS_BACKFILL_KEY = "tool_approvals_v1";
const TOOL_APPROVALS_SINCE_MS = Date.parse("2026-11-01T00:00:00Z");
// A reset fork (`/tan`) now leaves the requests, prompts, tool calls, approvals and Spotlight rows of its
// copied prefix to its parent; a clone an older build synced before its parent still owns them. Re-parsing
// the reset forks and their parents from byte zero once hands them back (see `replayInheritedPrefixes`).
const INHERITED_PREFIX_REPLAY_KEY = "inherited_prefix_replay_v1";
/** Header reads {@link replayInheritedPrefixes} keeps in flight. */
const INHERITED_PREFIX_SCAN_FILES = 64;
function shouldResetBackfill(value: string | undefined): boolean {
	return value !== BACKFILL_COMPLETE && value !== BACKFILL_PENDING;
}
/** How long a stats DB statement waits on another connection's lock before failing with "database is locked". */
const BUSY_TIMEOUT_MS = 5000;
/**
 * Env var overriding {@link BUSY_TIMEOUT_MS} (positive milliseconds) for the
 * connections this module opens; for tests that hold the write lock. Read at
 * open time, so worker threads inherit it from the spawning process.
 */
export const STATS_BUSY_TIMEOUT_MS_ENV = "OMP_STATS_BUSY_TIMEOUT_MS";

function busyTimeoutPragma(): string {
	return `PRAGMA busy_timeout = ${$envpos(STATS_BUSY_TIMEOUT_MS_ENV, BUSY_TIMEOUT_MS)}`;
}

/**
 * Initialize the database and create tables.
 */
export async function initDb(): Promise<Database> {
	if (db) return db;

	// Ensure directory exists
	await fs.mkdir(getConfigRootDir(), { recursive: true });
	// Re-check after awaiting mkdir so a concurrent initDb() caller does not open and leak a second handle.
	if (db) return db;

	const database = new Database(getStatsDbPath());
	try {
		initializeStatsDatabase(database);
		db = database;
		return database;
	} catch (error) {
		database.close();
		throw error;
	}
}

function initializeStatsDatabase(database: Database): void {
	// Install the busy handler BEFORE any lock-taking statement. See
	// https://github.com/can1357/oh-my-pi/issues/2421.
	database.run(busyTimeoutPragma());
	database.run("PRAGMA journal_mode = WAL");
	// The database is a derived cache of the transcripts, so WAL's NORMAL sync
	// (fsync only at checkpoints) is safe: a crash can drop the newest batches,
	// which the next sync re-ingests from their unchanged cursors. Rarer, larger
	// checkpoints cut the F_FULLFSYNC stalls macOS pays per checkpoint. The
	// statement journal and temp b-tree every trigger-carrying insert opens stay
	// in memory instead of a temp file, and a 64 MiB page cache (default 8 MiB)
	// keeps more index pages of a multi-GB database resident between batches.
	database.run("PRAGMA synchronous = NORMAL");
	database.run("PRAGMA temp_store = MEMORY");
	database.run("PRAGMA cache_size = -65536");
	database.run("PRAGMA wal_autocheckpoint = 16384");

	// Whether `messages` predates this init — drives the one-time agent_type
	// backfill below, so it must be sampled before CREATE TABLE adds the table.
	const messagesTableExisted =
		database.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages'").get() !== undefined;

	// Create tables
	database.run(`
		CREATE TABLE IF NOT EXISTS messages (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			session_file TEXT NOT NULL,
			entry_id TEXT NOT NULL,
			folder TEXT NOT NULL,
			model TEXT NOT NULL,
			provider TEXT NOT NULL,
			api TEXT NOT NULL,
			timestamp INTEGER NOT NULL,
			duration INTEGER,
			ttft INTEGER,
			stop_reason TEXT NOT NULL,
			error_message TEXT,
			input_tokens INTEGER NOT NULL,
			output_tokens INTEGER NOT NULL,
			cache_read_tokens INTEGER NOT NULL,
			cache_write_tokens INTEGER NOT NULL,
			total_tokens INTEGER NOT NULL,
			premium_requests REAL NOT NULL,
			aiu_nano REAL,
			cost_input REAL NOT NULL,
			cost_output REAL NOT NULL,
			cost_cache_read REAL NOT NULL,
			cost_cache_write REAL NOT NULL,
			cost_total REAL NOT NULL,
			cost_no_cache_input REAL,
			cost_unpriced INTEGER NOT NULL DEFAULT 0,
			agent_type TEXT NOT NULL DEFAULT 'main',
			service_tier TEXT,
			purpose TEXT,
			UNIQUE(session_file, entry_id)
		);

		-- Fork-guard identity lookups key on (entry_id, timestamp). Time-first
		-- keeps one transcript's rows in a few neighbouring leaves; entry-first
		-- scattered every insert, delete and lookup across the whole index. The
		-- composite also serves every timestamp range scan.
		DROP INDEX IF EXISTS idx_messages_timestamp;
		DROP INDEX IF EXISTS idx_messages_entry_timestamp;
		CREATE INDEX IF NOT EXISTS idx_messages_timestamp_entry ON messages(timestamp, entry_id);
		CREATE INDEX IF NOT EXISTS idx_messages_model ON messages(model);
		CREATE INDEX IF NOT EXISTS idx_messages_folder ON messages(folder);
		-- UNIQUE(session_file, entry_id) already indexes session_file lookups.
		DROP INDEX IF EXISTS idx_messages_session;
		CREATE INDEX IF NOT EXISTS idx_messages_timestamp_model_provider ON messages(timestamp, model, provider);
		CREATE INDEX IF NOT EXISTS idx_messages_timestamp_folder ON messages(timestamp, folder);
		CREATE INDEX IF NOT EXISTS idx_messages_stop_reason_timestamp ON messages(stop_reason, timestamp);

		CREATE TABLE IF NOT EXISTS file_offsets (
			session_file TEXT PRIMARY KEY,
			offset INTEGER NOT NULL,
			last_modified INTEGER NOT NULL,
			parser_state TEXT
		);

		CREATE TABLE IF NOT EXISTS user_messages (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			session_file TEXT NOT NULL,
			entry_id TEXT NOT NULL,
			folder TEXT NOT NULL,
			timestamp INTEGER NOT NULL,
			model TEXT,
			provider TEXT,
			chars INTEGER NOT NULL,
			words INTEGER NOT NULL,
			yelling INTEGER NOT NULL,
			profanity INTEGER NOT NULL,
			anguish INTEGER NOT NULL,
			negation INTEGER NOT NULL DEFAULT 0,
			repetition INTEGER NOT NULL DEFAULT 0,
			blame INTEGER NOT NULL DEFAULT 0,
			prose TEXT NOT NULL DEFAULT '',
			prose_hash TEXT NOT NULL DEFAULT '',
			UNIQUE(session_file, entry_id)
		);

		DROP INDEX IF EXISTS idx_user_messages_timestamp;
		DROP INDEX IF EXISTS idx_user_messages_entry_timestamp;
		CREATE INDEX IF NOT EXISTS idx_user_messages_timestamp_entry ON user_messages(timestamp, entry_id);
		CREATE INDEX IF NOT EXISTS idx_user_messages_timestamp_model ON user_messages(timestamp, model, provider);

		-- Judge verdicts keyed by prose hash: identical messages share one verdict,
		-- and verdicts outlive user_messages re-parses. No backfill wipes this table.
		CREATE TABLE IF NOT EXISTS frustration_verdicts (
			prose_hash TEXT PRIMARY KEY,
			p_annoyed REAL NOT NULL,
			p_angry REAL NOT NULL,
			target TEXT NOT NULL,
			judge TEXT NOT NULL,
			judged_at INTEGER NOT NULL
		);

		CREATE TABLE IF NOT EXISTS tool_calls (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			session_file TEXT NOT NULL,
			entry_id TEXT NOT NULL,
			tool_call_id TEXT NOT NULL,
			folder TEXT NOT NULL,
			tool_name TEXT NOT NULL,
			model TEXT NOT NULL,
			provider TEXT NOT NULL,
			timestamp INTEGER NOT NULL,
			agent_type TEXT NOT NULL DEFAULT 'main',
			calls_in_turn INTEGER NOT NULL DEFAULT 1,
			args_chars INTEGER NOT NULL DEFAULT 0,
			result_chars INTEGER,
			is_error INTEGER,
			UNIQUE(session_file, tool_call_id)
		);

		DROP INDEX IF EXISTS idx_tool_calls_timestamp;
		DROP INDEX IF EXISTS idx_tool_calls_entry_timestamp;
		CREATE INDEX IF NOT EXISTS idx_tool_calls_timestamp_entry ON tool_calls(timestamp, entry_id);
		CREATE INDEX IF NOT EXISTS idx_tool_calls_tool_timestamp ON tool_calls(tool_name, timestamp);

		CREATE TABLE IF NOT EXISTS meta (
			key TEXT PRIMARY KEY,
			value TEXT NOT NULL
		);

		-- Spotlight experiment sessions: the first Spotlight marker of each transcript.
		CREATE TABLE IF NOT EXISTS spotlight_sessions (
			session_file TEXT PRIMARY KEY,
			folder TEXT NOT NULL,
			marked_at INTEGER NOT NULL,
			cwd TEXT,
			title TEXT
		) WITHOUT ROWID;

		-- One evaluated tool result: its spotlight:shape entry and its result's details.spotlight, upserted.
		CREATE TABLE IF NOT EXISTS spotlight_results (
			session_file TEXT NOT NULL,
			tool_call_id TEXT NOT NULL,
			timestamp INTEGER NOT NULL,
			tool TEXT NOT NULL,
			in_chars INTEGER NOT NULL,
			out_chars INTEGER NOT NULL,
			in_tokens INTEGER NOT NULL,
			out_tokens INTEGER NOT NULL,
			steps TEXT NOT NULL,
			has_details INTEGER NOT NULL,
			holdout INTEGER NOT NULL DEFAULT 0,
			original_url TEXT,
			path TEXT,
			start_line INTEGER,
			lines INTEGER,
			hidden TEXT,
			hidden_lines INTEGER NOT NULL DEFAULT 0,
			artifacts TEXT,
			sp_calls INTEGER,
			sp_failures INTEGER,
			sp_failure_causes TEXT,
			sp_ms REAL,
			sp_cost REAL,
			shape_ms REAL,
			plain_chars INTEGER,
			plain_tokens INTEGER,
			capped_tokens INTEGER,
			score_free INTEGER NOT NULL DEFAULT 0,
			heat TEXT,
			kept TEXT,
			gated INTEGER NOT NULL DEFAULT 0,
			windows TEXT,
			PRIMARY KEY (session_file, tool_call_id)
		) WITHOUT ROWID;
		CREATE INDEX IF NOT EXISTS idx_spotlight_results_call ON spotlight_results(tool_call_id);

		-- Every tool call of an experiment session from its marker on, in order.
		CREATE TABLE IF NOT EXISTS spotlight_calls (
			session_file TEXT NOT NULL,
			tool_call_id TEXT NOT NULL,
			entry_id TEXT NOT NULL,
			timestamp INTEGER NOT NULL,
			seq INTEGER NOT NULL,
			tool_name TEXT NOT NULL,
			calls_in_turn INTEGER NOT NULL,
			target TEXT NOT NULL,
			result_chars INTEGER,
			artifacts TEXT,
			edits TEXT,
			arg_tokens TEXT,
			PRIMARY KEY (session_file, tool_call_id)
		) WITHOUT ROWID;
		CREATE INDEX IF NOT EXISTS idx_spotlight_calls_entry ON spotlight_calls(entry_id, timestamp);

		-- Main-loop requests of an experiment session (side requests journaled as model_usage excluded).
		CREATE TABLE IF NOT EXISTS spotlight_requests (
			session_file TEXT NOT NULL,
			entry_id TEXT NOT NULL,
			timestamp INTEGER NOT NULL,
			PRIMARY KEY (session_file, entry_id)
		) WITHOUT ROWID;
		CREATE INDEX IF NOT EXISTS idx_spotlight_requests_entry ON spotlight_requests(entry_id, timestamp);

		-- Original lines (1-based positions) a shaped read's later calls needed; open while still collecting.
		CREATE TABLE IF NOT EXISTS spotlight_needs (
			session_file TEXT NOT NULL,
			tool_call_id TEXT NOT NULL,
			file TEXT NOT NULL,
			open INTEGER NOT NULL,
			reread TEXT NOT NULL,
			edit TEXT NOT NULL,
			PRIMARY KEY (session_file, tool_call_id)
		) WITHOUT ROWID;
		CREATE INDEX IF NOT EXISTS idx_spotlight_needs_call ON spotlight_needs(tool_call_id);

		-- Snapcompact compactions: the session's context estimate before and after each one.
		CREATE TABLE IF NOT EXISTS snapcompact_compactions (
			session_file TEXT NOT NULL,
			entry_id TEXT NOT NULL,
			folder TEXT NOT NULL,
			timestamp INTEGER NOT NULL,
			tokens_before INTEGER NOT NULL,
			tokens_after INTEGER NOT NULL,
			PRIMARY KEY (session_file, entry_id)
		) WITHOUT ROWID;
		CREATE INDEX IF NOT EXISTS idx_snapcompact_compactions_entry ON snapcompact_compactions(entry_id, timestamp);

		-- Tool approval prompts and their resolutions, keyed by (session_file, tool_call_id).
		CREATE TABLE IF NOT EXISTS tool_approvals (
			session_file TEXT NOT NULL,
			tool_call_id TEXT NOT NULL,
			parent_tool_call_id TEXT,
			folder TEXT NOT NULL,
			tool_name TEXT NOT NULL,
			approval_mode TEXT,
			requested_at INTEGER,
			request_reason TEXT,
			approved INTEGER,
			resolved_at INTEGER,
			resolve_reason TEXT,
			PRIMARY KEY (session_file, tool_call_id)
		) WITHOUT ROWID;
		CREATE INDEX IF NOT EXISTS idx_tool_approvals_tool_requested ON tool_approvals(tool_name, requested_at);
		CREATE INDEX IF NOT EXISTS idx_tool_approvals_call ON tool_approvals(tool_call_id);
		CREATE INDEX IF NOT EXISTS idx_tool_approvals_requested ON tool_approvals(requested_at);
	`);

	const offsetColumns = database.query("PRAGMA table_info(file_offsets)").all() as { name: string }[];
	if (!offsetColumns.some(column => column.name === "parser_state")) {
		database.run("ALTER TABLE file_offsets ADD COLUMN parser_state TEXT");
	}
	dropSpotlightArms(database);
	// No result was held out before this column existed, so the default is exact for old rows.
	const spotlightResultColumns = database.query<{ name: string }, []>("PRAGMA table_info(spotlight_results)").all();
	if (!spotlightResultColumns.some(column => column.name === "holdout")) {
		database.run("ALTER TABLE spotlight_results ADD COLUMN holdout INTEGER NOT NULL DEFAULT 0");
	}
	// Filled for existing rows by the `spotlight_v4_needs` re-parse; until then plain sizes are estimated.
	for (const [column, type] of [
		["plain_chars", "INTEGER"],
		["plain_tokens", "INTEGER"],
		["capped_tokens", "INTEGER"],
		["score_free", "INTEGER NOT NULL DEFAULT 0"],
		["heat", "TEXT"],
		["kept", "TEXT"],
		// No read was gated before this existed: the default is exact.
		["gated", "INTEGER NOT NULL DEFAULT 0"],
		// Failed calls by cause (JSON); shape entries before pi journaled it leave it NULL.
		["sp_failure_causes", "TEXT"],
		// A `;`/`,` list read's windows (JSON); NULL for a single-window original, which the columns above describe.
		["windows", "TEXT"],
	] as const) {
		if (!spotlightResultColumns.some(existing => existing.name === column)) {
			database.run(`ALTER TABLE spotlight_results ADD COLUMN ${column} ${type}`);
		}
	}
	// pi's read mark went with its former edit gate.
	if (spotlightResultColumns.some(column => column.name === "edit_likely")) {
		database.run("ALTER TABLE spotlight_results DROP COLUMN edit_likely");
	}
	const spotlightCallColumns = database.query<{ name: string }, []>("PRAGMA table_info(spotlight_calls)").all();
	if (!spotlightCallColumns.some(column => column.name === "edits")) {
		database.run("ALTER TABLE spotlight_calls ADD COLUMN edits TEXT");
	}
	// Filled for existing rows by the `spotlight_v5_arg_tokens` re-parse; until then no generic rerun is detected.
	if (!spotlightCallColumns.some(column => column.name === "arg_tokens")) {
		database.run("ALTER TABLE spotlight_calls ADD COLUMN arg_tokens TEXT");
	}
	const messageColumns = database.query("PRAGMA table_info(messages)").all() as { name: string }[];
	if (!messageColumns.some(column => column.name === "premium_requests")) {
		database.run("ALTER TABLE messages ADD COLUMN premium_requests REAL NOT NULL DEFAULT 0");
	}
	// Server-reported Copilot AI credits (nano-AIU). NULL means unknown, never zero.
	if (!messageColumns.some(column => column.name === "aiu_nano")) {
		database.run("ALTER TABLE messages ADD COLUMN aiu_nano REAL");
	}
	if (!messageColumns.some(column => column.name === "cost_no_cache_input")) {
		database.run("ALTER TABLE messages ADD COLUMN cost_no_cache_input REAL");
	}
	// Rows ingested before this column existed carry no served tier; a re-parse
	// fills them from the session's assistant messages.
	if (!messageColumns.some(column => column.name === "service_tier")) {
		database.run("ALTER TABLE messages ADD COLUMN service_tier TEXT");
	}
	// Rows ingested before this column existed default to 0 (not unpriced), so
	// their epoch-sentinel zeros read as free until a re-parse rewrites them.
	if (!messageColumns.some(column => column.name === "cost_unpriced")) {
		database.run("ALTER TABLE messages ADD COLUMN cost_unpriced INTEGER NOT NULL DEFAULT 0");
	}
	// Off-transcript model calls (`model_usage` entries) keep their raw purpose;
	// assistant messages stay NULL. Rows ingested before this column existed are
	// all NULL until the `model_usage_purpose_v1` re-parse below rewrites them.
	if (!messageColumns.some(column => column.name === "purpose")) {
		database.run("ALTER TABLE messages ADD COLUMN purpose TEXT");
	}
	// Token-usage-by-agent: each message is classified main / subagent / advisor
	// from its transcript path. A brand-new table gets the column from CREATE
	// TABLE and the parser labels rows at insert time; a pre-existing table gets
	// the column here (defaulting every prior row to 'main') and enrolls the
	// one-time path-based reclassification, gated by a meta sentinel.
	const hasAgentTypeColumn = messageColumns.some(column => column.name === "agent_type");
	if (!hasAgentTypeColumn) {
		database.run("ALTER TABLE messages ADD COLUMN agent_type TEXT NOT NULL DEFAULT 'main'");
	}
	// For any pre-existing table, enroll the backfill PENDING unless a prior run
	// already settled the sentinel — `OR IGNORE` leaves an existing
	// COMPLETE/PENDING value intact, so an ALTER that committed before its
	// sentinel write (process killed in between) still reclassifies on the next
	// init instead of silently leaving every row as the 'main' default. A
	// brand-new empty table has nothing to reclassify, so it settles COMPLETE.
	// Checked before writing: an open of a settled database takes no write lock.
	if (!database.query("SELECT 1 FROM meta WHERE key = ?").get(AGENT_TYPE_BACKFILL_KEY)) {
		database
			.query("INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)")
			.run(AGENT_TYPE_BACKFILL_KEY, messagesTableExisted ? BACKFILL_PENDING : BACKFILL_COMPLETE);
	}
	database.run("CREATE INDEX IF NOT EXISTS idx_messages_timestamp_agent_type ON messages(timestamp, agent_type)");
	// Each behavior-metric bump invalidates previously-ingested rows. We detect
	// the stale schema by column name and drop the table; `IF NOT EXISTS` above
	// already produced the new schema, but we want a clean wipe + re-ingest.
	// `backfillUserMessages` then clears `file_offsets` so the next sync
	// re-parses every session under the current metric definitions.
	//   v1 -> v2: yelling sentences replace `caps_words`.
	//   v2 -> v3: `drama_runs` folded into a single `anguish` signal that
	//             also captures elongated interjections, `dude`, and dot runs,
	//             gated on a stripped prose-line budget.
	//   v3 -> v4: added `negation`, `repetition`, `blame` frustration signals
	//             plus profanity dictionary expansion + word-boundary fix.
	//   v4 -> v5: column `yelling_sentences` renamed to `yelling` to match
	//             the other single-word signal columns.
	//   v5 -> v6: dropped `git` from the profanity word list.
	//   v6 -> v7: dropped dot runs from `anguish`, technical-collision and
	//             opinion words from the profanity list; gated yelling on
	//             multi-word caps and bare `no` on interjection use.
	//   v7 -> v8: `no-op` compounds no longer count as negation; recovered
	//             measured false negatives: `:(` emoticons -> anguish,
	//             `why (would|did) you` -> blame, `makes no sense` -> negation.
	const userMessageColumns = database.query("PRAGMA table_info(user_messages)").all() as {
		name: string;
	}[];
	const hasStaleColumn =
		userMessageColumns.length > 0 &&
		(userMessageColumns.some(column => column.name === "caps_words") ||
			userMessageColumns.some(column => column.name === "drama_runs") ||
			userMessageColumns.some(column => column.name === "yelling_sentences"));
	const hasV4Columns = userMessageColumns.some(column => column.name === "negation");
	const hasOldUserMessages = userMessageColumns.length > 0;
	if (hasStaleColumn || (hasOldUserMessages && !hasV4Columns)) {
		database.run("DROP TABLE user_messages");
		database.run(`
			CREATE TABLE user_messages (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				session_file TEXT NOT NULL,
				entry_id TEXT NOT NULL,
				folder TEXT NOT NULL,
				timestamp INTEGER NOT NULL,
				model TEXT,
				provider TEXT,
				chars INTEGER NOT NULL,
				words INTEGER NOT NULL,
				yelling INTEGER NOT NULL,
				profanity INTEGER NOT NULL,
				anguish INTEGER NOT NULL,
				negation INTEGER NOT NULL DEFAULT 0,
				repetition INTEGER NOT NULL DEFAULT 0,
				blame INTEGER NOT NULL DEFAULT 0,
				prose TEXT NOT NULL DEFAULT '',
				prose_hash TEXT NOT NULL DEFAULT '',
				UNIQUE(session_file, entry_id)
			);
			CREATE INDEX IF NOT EXISTS idx_user_messages_timestamp_entry ON user_messages(timestamp, entry_id);
			CREATE INDEX IF NOT EXISTS idx_user_messages_timestamp_model ON user_messages(timestamp, model, provider);
		`);
	} else if (!userMessageColumns.some(column => column.name === "prose")) {
		// v9 judge prose: the backfill below clears the rows, so defaults are
		// only placeholders until the re-parse repopulates them.
		database.run("ALTER TABLE user_messages ADD COLUMN prose TEXT NOT NULL DEFAULT ''");
		database.run("ALTER TABLE user_messages ADD COLUMN prose_hash TEXT NOT NULL DEFAULT ''");
	}
	database.run("CREATE INDEX IF NOT EXISTS idx_user_messages_prose_hash ON user_messages(prose_hash)");
	backfillUserMessages(database);
	backfillToolCalls(database);
	backfillReingestCosts(database);
	backfillUnpricedCosts(database);
	repairUserMessageLinks(database);
	backfillPriorityPremiumRequests(database);
	backfillAgentType(database);
	backfillMissingCatalogCosts(database);
	backfillNoCacheInputCosts(database);
	backfillForkDuplicates(database);
	reparseModifiedSince(database, SPOTLIGHT_BACKFILL_KEY, SPOTLIGHT_SINCE_MS);
	reparseSpotlightSessions(database, SPOTLIGHT_EDITS_BACKFILL_KEY);
	reparseSpotlightSessions(database, SPOTLIGHT_NEEDS_BACKFILL_KEY);
	reparseSpotlightSessions(database, SPOTLIGHT_ARG_TOKENS_BACKFILL_KEY);
	reparseModifiedSince(database, SPOTLIGHT_TOGGLE_BACKFILL_KEY, SPOTLIGHT_SINCE_MS);
	reparseModifiedSince(database, SNAPCOMPACT_COMPACTIONS_BACKFILL_KEY, SNAPCOMPACT_COMPACTIONS_SINCE_MS);
	reparseModifiedSince(database, MODEL_USAGE_PURPOSE_BACKFILL_KEY, MODEL_USAGE_SINCE_MS);
	reparseModifiedSince(database, TOOL_APPROVALS_BACKFILL_KEY, TOOL_APPROVALS_SINCE_MS);
	ensureRollupSchema(database);
}

function hasBillableCost(cost: ModelCost): boolean {
	return cost.input !== 0 || cost.output !== 0 || cost.cacheRead !== 0 || cost.cacheWrite !== 0;
}

function getBundledModelCost(provider: string, modelId: string): ModelCost | null {
	const model = getBundledModel(provider as GeneratedProvider, modelId);
	return model?.cost ?? null;
}

function getCatalogCost(provider: string, modelId: string): ModelCost | null {
	const primaryCost = getBundledModelCost(provider, modelId);
	if (primaryCost && hasBillableCost(primaryCost)) {
		return primaryCost;
	}

	// openai-codex has no catalog pricing-peer row (its bundled rows carry
	// their own prices); keep its first-party fallback here.
	const peer = pricingPeerFor(provider, modelId);
	const fallbacks = peer
		? peer.peers.map(peerProvider => [peerProvider, peer.peerId] as const)
		: provider === "openai-codex"
			? [["openai", modelId] as const]
			: [];
	for (const [fallbackProvider, fallbackId] of fallbacks) {
		const fallbackCost = getBundledModelCost(fallbackProvider, fallbackId);
		if (fallbackCost && hasBillableCost(fallbackCost)) {
			return fallbackCost;
		}
	}

	return null;
}

/** Whether the catalog prices this model on a time-based (scheduled) card. */
export function isScheduledCatalogModel(provider: string, modelId: string): boolean {
	return getCatalogCost(provider, modelId)?.timeBased != null;
}

function calculateCatalogCost(
	provider: string,
	modelId: string,
	tokens: CostTokens,
	timestamp: number,
): UsageCost | null {
	const cost = getCatalogCost(provider, modelId);
	if (!cost) return null;

	const orchestration = tokens.orchestration;
	const usage: Usage = {
		...tokens,
		totalTokens:
			tokens.input +
			tokens.output +
			tokens.cacheRead +
			tokens.cacheWrite +
			(orchestration?.input ?? 0) +
			(orchestration?.output ?? 0) +
			(orchestration?.cacheRead ?? 0),
		cost: { ...ZERO_USAGE_COST },
	};
	return calculateUsageCost(cost, usage, timestamp);
}

function normalizeUsageCost(cost: Partial<UsageCost>): UsageCost {
	const input = cost.input ?? 0;
	const output = cost.output ?? 0;
	const cacheRead = cost.cacheRead ?? 0;
	const cacheWrite = cost.cacheWrite ?? 0;
	const total = cost.total ?? input + output + cacheRead + cacheWrite;
	return { input, output, cacheRead, cacheWrite, total };
}

/**
 * The parser records no timestamp for an entry that carries neither a numeric
 * message timestamp nor a parseable entry timestamp, leaving this sentinel.
 * Pricing such a request from the clock would bill it as a 1970 request.
 */
function hasRequestTimestamp(timestamp: number): boolean {
	return Number.isFinite(timestamp) && timestamp > 0;
}

interface ResolvedCost {
	cost: UsageCost;
	/**
	 * The stored zero is unknown spend rather than a price: a scheduled card
	 * with no recoverable request timestamp to select a tariff from. Persisted
	 * as `cost_unpriced` so the aggregates do not have to infer it.
	 */
	unpriced: boolean;
}

function resolveStoredCost(stats: MessageStatsInput): ResolvedCost {
	// `usage.cost` is absent when the session entry recorded no price at all, and
	// legacy payloads can carry a partially-populated cost object (e.g. only
	// `total`). The messages table declares every cost_* column as REAL NOT NULL,
	// so any missing field must be normalised here before binding into SQLite.
	const raw: Partial<UsageCost> | undefined = stats.usage.cost;
	const storedCost = raw ? normalizeUsageCost(raw) : undefined;
	const catalogCost = getCatalogCost(stats.provider, stats.model);

	// Recurring-tariff prices are frozen per request, including explicitly free
	// usage. Preserve legacy zero-cost subscription correction for other models;
	// dated rate cards reprice it at the card for the request's timestamp.
	const recurring = catalogCost?.timeBased !== undefined && hasRecurringTariff(catalogCost.timeBased);
	if (storedCost && Number.isFinite(storedCost.total) && (storedCost.total !== 0 || recurring)) {
		return { cost: storedCost, unpriced: false };
	}

	// Without a request timestamp a scheduled card has no tariff to select, and
	// the epoch would silently become one. Leave the request unpriced; a re-parse
	// of the session file repairs it once the timestamp is recoverable.
	if (!hasRequestTimestamp(stats.timestamp) && catalogCost?.timeBased) {
		return { cost: storedCost ?? ZERO_USAGE_COST, unpriced: true };
	}

	return {
		cost:
			calculateCatalogCost(stats.provider, stats.model, stats.usage, stats.timestamp) ??
			storedCost ??
			ZERO_USAGE_COST,
		unpriced: false,
	};
}

function calculateNoCacheInputCost(
	provider: string,
	modelId: string,
	tokens: CostTokens,
	timestamp: number,
): number | null {
	const cost = getCatalogCost(provider, modelId);
	if (!cost) return null;
	// Mirrors `resolveStoredCost`: an unpriced scheduled request must not report
	// its whole prompt as cache savings just because the clock could be read.
	if (!hasRequestTimestamp(timestamp) && cost.timeBased) return null;
	const promptInputTokens =
		tokens.input +
		tokens.cacheRead +
		tokens.cacheWrite +
		(tokens.orchestration?.input ?? 0) +
		(tokens.orchestration?.cacheRead ?? 0);
	return calculateUncachedInputCost(cost, promptInputTokens, timestamp);
}

// The rows each backfill reads; its partial index holds exactly them, so the read can use the index. A changed WHERE
// needs a new index name: CREATE INDEX IF NOT EXISTS finds the index by name, so under the old name a store keeps the
// old index and the read scans again.
const CATALOG_COST_BACKFILL_ROWS = "cost_total = 0 AND total_tokens > 0";
const NO_CACHE_INPUT_BACKFILL_ROWS = "cost_no_cache_input IS NULL";

function backfillMissingCatalogCosts(database: Database): void {
	const ran = database.query("SELECT value FROM meta WHERE key = ?").get(CATALOG_COST_BACKFILL_KEY) as
		| { value: string }
		| undefined;
	if (ran?.value === VERSION) return;
	database.run(
		`CREATE INDEX IF NOT EXISTS idx_messages_cost_missing ON messages(cost_total) WHERE ${CATALOG_COST_BACKFILL_ROWS}`,
	);
	const markRan = database.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)");
	const rows = database
		.query(`
			SELECT id, provider, model, timestamp, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens
			FROM messages
			WHERE ${CATALOG_COST_BACKFILL_ROWS}
		`)
		.all() as CostBackfillRow[];

	const applyBackfill = database.transaction(() => {
		const updates: [number, number, number, number, number, number][] = [];
		for (const row of rows) {
			// A stored zero cannot distinguish missing historical prices from an
			// explicitly free request. Never reprice recorded recurring-tariff
			// usage: a zero ingested for such a card is permanent, because this
			// backfill skips those rows. Re-parsing the session file is the only
			// repair, and it works only once the entry's absent `cost` reaches
			// `resolveStoredCost` as absence rather than as a synthesized zero.
			// Dated rate cards need the row's timestamp to pick their card.
			const schedule = getCatalogCost(row.provider, row.model)?.timeBased;
			if (schedule && (hasRecurringTariff(schedule) || !hasRequestTimestamp(row.timestamp))) continue;
			const cost = calculateCatalogCost(
				row.provider,
				row.model,
				{
					input: row.input_tokens,
					output: row.output_tokens,
					cacheRead: row.cache_read_tokens,
					cacheWrite: row.cache_write_tokens,
				},
				row.timestamp,
			);

			if (!cost || cost.total === 0) continue;

			updates.push([row.id, cost.input, cost.output, cost.cacheRead, cost.cacheWrite, cost.total]);
		}
		updateFromValues(
			database,
			updates,
			values => `
				UPDATE messages
				SET cost_input = v.column2, cost_output = v.column3, cost_cache_read = v.column4,
					cost_cache_write = v.column5, cost_total = v.column6
				FROM (VALUES ${values}) AS v
				WHERE messages.id = v.column1
			`,
		);
		markRan.run(CATALOG_COST_BACKFILL_KEY, VERSION);
	});

	applyBackfill();
}

function backfillNoCacheInputCosts(database: Database): void {
	const row = database.query("SELECT value FROM meta WHERE key = ?").get(NO_CACHE_INPUT_BACKFILL_KEY) as
		| { value: string }
		| undefined;
	if (row?.value === BACKFILL_COMPLETE) return;
	database.run(
		`CREATE INDEX IF NOT EXISTS idx_messages_no_cache_input_missing ON messages(cost_no_cache_input) WHERE ${NO_CACHE_INPUT_BACKFILL_ROWS}`,
	);
	const markComplete = database.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)");
	const rows = database
		.query(`
			SELECT id, provider, model, timestamp, input_tokens, cache_read_tokens, cache_write_tokens
			FROM messages
			WHERE ${NO_CACHE_INPUT_BACKFILL_ROWS}
		`)
		.all() as NoCacheInputCostBackfillRow[];

	const applyBackfill = database.transaction(() => {
		const updates: [number, number][] = [];
		for (const row of rows) {
			const cost = calculateNoCacheInputCost(
				row.provider,
				row.model,
				{
					input: row.input_tokens,
					output: 0,
					cacheRead: row.cache_read_tokens,
					cacheWrite: row.cache_write_tokens,
				},
				row.timestamp,
			);
			updates.push([row.id, cost ?? 0]);
		}
		updateFromValues(
			database,
			updates,
			values =>
				`UPDATE messages SET cost_no_cache_input = v.column2 FROM (VALUES ${values}) AS v WHERE messages.id = v.column1`,
		);
		markComplete.run(NO_CACHE_INPUT_BACKFILL_KEY, BACKFILL_COMPLETE);
	});
	applyBackfill();
}

/**
 * Re-parse, once per key, the transcripts modified since `sinceMs` (the first
 * day they can hold the entries the key's rows come from) by dropping their
 * cursors; every older cursor stays, so this never triggers a full-history
 * re-parse. The next sync rebuilds those files from byte zero, replacing their
 * parser-filled rows. Keys: {@link SPOTLIGHT_BACKFILL_KEY} (the Spotlight
 * tables are new), {@link SPOTLIGHT_TOGGLE_BACKFILL_KEY} (the experiment became
 * a toggle), {@link SNAPCOMPACT_COMPACTIONS_BACKFILL_KEY} (the table is new),
 * {@link MODEL_USAGE_PURPOSE_BACKFILL_KEY} (`messages.purpose` is new).
 */
function reparseModifiedSince(database: Database, key: string, sinceMs: number): void {
	const row = database.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?").get(key);
	if (row?.value === BACKFILL_COMPLETE) return;
	database.transaction(() => {
		database.query("DELETE FROM file_offsets WHERE last_modified >= ?").run(sinceMs);
		database.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(key, BACKFILL_COMPLETE);
	})();
}

/**
 * Hand each reset fork's copied prefix back to its parent once ({@link INHERITED_PREFIX_REPLAY_KEY}) by
 * dropping the cursors of the reset forks ({@link readResetFork}) and their parents: the sync rebuilds both
 * from byte zero, so a fork gives up every copied row and its parent takes them back when both land in
 * one batch. A parent ingested in an earlier batch is blocked by the fork's old rows, whose removal marks
 * a reconciliation replay; a full sync runs it before returning. Only the header line of any other
 * transcript is read, and nothing of it is re-parsed. Runs under the sync lock, before the sync reads cursors.
 */
export async function replayInheritedPrefixes(): Promise<void> {
	const database = db;
	if (!database) return;
	const row = database
		.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?")
		.get(INHERITED_PREFIX_REPLAY_KEY);
	if (row?.value === BACKFILL_COMPLETE) return;
	const files = database
		.query<{ session_file: string }, []>("SELECT session_file FROM file_offsets")
		.all()
		.map(offset => offset.session_file);
	const fileById = new Map<string, string>();
	const forks: { sessionFile: string; parentSession?: string }[] = [];
	for (let start = 0; start < files.length; start += INHERITED_PREFIX_SCAN_FILES) {
		const batch = files.slice(start, start + INHERITED_PREFIX_SCAN_FILES);
		const headers = await Promise.all(batch.map(readResetFork));
		headers.forEach((header, index) => {
			if (!header) return;
			if (header.id !== undefined) fileById.set(header.id, batch[index]);
			if (header.resetFork) forks.push({ sessionFile: batch[index], parentSession: header.parentSession });
		});
	}
	const dropCursor = database.query("DELETE FROM file_offsets WHERE session_file = ?");
	database.transaction(() => {
		for (const { sessionFile, parentSession } of forks) {
			dropCursor.run(sessionFile);
			// A fork names its parent by session id; a branch, by file.
			if (parentSession !== undefined) dropCursor.run(fileById.get(parentSession) ?? parentSession);
		}
		database
			.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)")
			.run(INHERITED_PREFIX_REPLAY_KEY, BACKFILL_COMPLETE);
	})();
}

/**
 * Drop the arm columns of a database written while sessions drew arms, once
 * (while `spotlight_sessions.arm` exists). Sessions of any arm but the one that shipped
 * were never shaped with the shipped algorithm: their Spotlight rows go now,
 * so the dashboard leaves them out before the {@link SPOTLIGHT_TOGGLE_BACKFILL_KEY}
 * re-parse (which also clears their parser state) runs.
 */
function dropSpotlightArms(database: Database): void {
	const columns = database.query<{ name: string }, []>("PRAGMA table_info(spotlight_sessions)").all();
	if (!columns.some(column => column.name === "arm")) return;
	database.transaction(() => {
		const legacy = "SELECT session_file FROM spotlight_sessions WHERE arm <> 'vylv5'";
		// `spotlight_sessions` (first in the list) goes last: the other deletes select through it.
		for (const table of SPOTLIGHT_TABLES.toReversed()) {
			database.run(`DELETE FROM ${table} WHERE session_file IN (${legacy})`);
		}
		for (const column of ["arm", "find_ranker", "source"]) {
			database.run(`ALTER TABLE spotlight_sessions DROP COLUMN ${column}`);
		}
		database.run("ALTER TABLE spotlight_sessions RENAME COLUMN assigned_at TO marked_at");
		database.run("ALTER TABLE spotlight_results DROP COLUMN arm");
		// The retired guard-rail comparison cached its history reference here.
		database.run("DELETE FROM meta WHERE key LIKE 'spotlight_guard_history:%'");
	})();
}

/**
 * Re-parse, once per key, every experiment session (the transcripts
 * `spotlight_sessions` names, never the whole history) by dropping their
 * cursors; the next sync rebuilds them from byte zero, replacing their
 * Spotlight rows. Keys: {@link SPOTLIGHT_EDITS_BACKFILL_KEY} (calls get
 * `edits`), {@link SPOTLIGHT_NEEDS_BACKFILL_KEY} (results get heat, kept runs,
 * plain sizes and the score-free flag, shaped reads needed lines),
 * {@link SPOTLIGHT_ARG_TOKENS_BACKFILL_KEY} (calls get argument tokens).
 */
function reparseSpotlightSessions(database: Database, key: string): void {
	const row = database.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?").get(key);
	if (row?.value === BACKFILL_COMPLETE) return;
	database.transaction(() => {
		database.run("DELETE FROM file_offsets WHERE session_file IN (SELECT session_file FROM spotlight_sessions)");
		database.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(key, BACKFILL_COMPLETE);
	})();
}

/** Persisted transcript identity and parser cursor used to resume stats ingestion. */
export interface FileOffset {
	offset: number;
	lastModified: number;
	parserState?: SessionParserState;
}

interface FileOffsetRow {
	session_file: string;
	offset: number;
	last_modified: number;
	parser_state: string | null;
}

function decodeFileOffset(row: FileOffsetRow): FileOffset {
	let parserState: SessionParserState | undefined;
	if (row.parser_state) {
		try {
			const state: SessionParserState = JSON.parse(row.parser_state);
			if (state?.version === 1 && state.offset === row.offset) parserState = state;
		} catch {
			/* A missing cursor is reconstructed from the transcript. */
		}
	}
	return { offset: row.offset, lastModified: row.last_modified, parserState };
}

/** Read one persisted cursor for callers inspecting an individual transcript. */
export function getFileOffset(sessionFile: string): FileOffset | null {
	if (!db) return null;
	const row = db
		.query<FileOffsetRow, [string]>(
			"SELECT session_file, offset, last_modified, parser_state FROM file_offsets WHERE session_file = ?",
		)
		.get(sessionFile);
	return row ? decodeFileOffset(row) : null;
}

/** Read a bounded sync work set's cursors with one SQLite snapshot instead of one lookup per file. */
export function getFileOffsets(sessionFiles: string[]): Map<string, FileOffset> {
	const offsets = new Map<string, FileOffset>();
	if (!db || sessionFiles.length === 0) return offsets;
	const placeholders = sessionFiles.map(() => "?").join(",");
	const rows = db
		.query<FileOffsetRow, string[]>(
			`SELECT session_file, offset, last_modified, parser_state FROM file_offsets WHERE session_file IN (${placeholders})`,
		)
		.all(...sessionFiles);
	for (const row of rows) offsets.set(row.session_file, decodeFileOffset(row));
	return offsets;
}

/**
 * Update the stored offset for a session file.
 */
export function setFileOffset(
	sessionFile: string,
	offset: number,
	lastModified: number,
	parserState?: SessionParserState,
): void {
	if (!db) return;

	const stmt = db.query(`
		INSERT OR REPLACE INTO file_offsets (session_file, offset, last_modified, parser_state)
		VALUES (?, ?, ?, ?)
	`);
	stmt.run(sessionFile, offset, lastModified, parserState ? JSON.stringify(parserState) : null);
}

/**
 * Run `fn` atomically: inline when the caller already holds a transaction,
 * otherwise in a fresh one. Nesting `db.transaction` would open a savepoint,
 * which copies every page the batch touches into the statement journal; each
 * statement end then rewinds that ever-growing journal, so a long batch
 * degrades quadratically.
 */
function atomically<T>(database: Database, fn: () => T): T {
	return database.inTransaction ? fn() : database.transaction(fn)();
}

/** Parsed transcript queued by the sync loop for an atomic database batch. */
export interface ParsedSession {
	sessionFile: string;
	result: ParseSessionResult;
	rebuild: boolean;
	/** Recover missing rows from a full-history scan without rewriting unchanged records. */
	replay: boolean;
}

function* parsedRows<T>(
	results: ParseSessionResult[],
	select: (result: ParseSessionResult) => Iterable<T>,
): Generator<T> {
	for (const result of results) yield* select(result);
}

function isValidAiuNano(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * Commit distinct transcripts' rows, reconciliation state, and cursors together; failure rolls back the batch.
 * `changes` counts stored rows inserted, updated or deleted (cursor bookkeeping excluded), so callers can
 * tell a batch that changed nothing.
 */
export function applySessionParseResults(sessions: ParsedSession[]): {
	processed: number;
	files: number;
	reconcile: boolean;
	changes: number;
} {
	if (!db) return { processed: 0, files: 0, reconcile: false, changes: 0 };
	const database = db;
	return database.transaction(() => {
		let processed = 0;
		let files = 0;
		let reconcile = false;
		let changes = 0;
		const writes: ParseSessionResult[] = [];
		for (const { sessionFile, result, rebuild, replay } of sessions) {
			const parserState = result.parserState;
			if (!parserState) continue;
			let rows = result;
			if (result.reset || rebuild || replay) {
				const messages = database
					.query<{ entry_id: string; timestamp: number }, [string]>(
						"SELECT entry_id, timestamp FROM messages WHERE session_file = ?",
					)
					.all(sessionFile);
				const users = database
					.query<{ entry_id: string; timestamp: number; model: string | null }, [string]>(
						"SELECT entry_id, timestamp, model FROM user_messages WHERE session_file = ?",
					)
					.all(sessionFile);
				const tools = database
					.query<
						{ entry_id: string; timestamp: number; tool_call_id: string; result_chars: number | null },
						[string]
					>("SELECT entry_id, timestamp, tool_call_id, result_chars FROM tool_calls WHERE session_file = ?")
					.all(sessionFile);
				const replace = result.reset || rebuild;
				if (replace) {
					// Only removed owners require another full replay, not an identity-only file replacement.
					if (!reconcile && (messages.length > 0 || users.length > 0 || tools.length > 0)) {
						const retainedMessages = new Set(
							result.stats.map(row => JSON.stringify([row.entryId, row.timestamp])),
						);
						const retainedUsers = new Set(
							result.userStats.map(row => JSON.stringify([row.entryId, row.timestamp])),
						);
						const retainedTools = new Set(
							result.toolCalls.map(row => JSON.stringify([row.entryId, row.timestamp, row.toolCallId])),
						);
						reconcile =
							messages.some(row => !retainedMessages.has(JSON.stringify([row.entry_id, row.timestamp]))) ||
							users.some(row => !retainedUsers.has(JSON.stringify([row.entry_id, row.timestamp]))) ||
							tools.some(
								row => !retainedTools.has(JSON.stringify([row.entry_id, row.timestamp, row.tool_call_id])),
							);
					}
				} else {
					// A reconciliation replay only needs missing rows and unfinished links. Keep stable request
					// IDs and avoid rewriting every table/index for transcripts whose contents did not change.
					const messageById = new Map(messages.map(row => [row.entry_id, row.timestamp]));
					const userById = new Map(users.map(row => [row.entry_id, row]));
					const toolById = new Map(tools.map(row => [row.tool_call_id, row]));
					const absentMessages = new Set(messageById.keys());
					const absentUsers = new Set(userById.keys());
					const absentTools = new Set(toolById.keys());
					const stats = result.stats.filter(row => {
						if (messageById.get(row.entryId) !== row.timestamp) return true;
						absentMessages.delete(row.entryId);
						return false;
					});
					const userStats = result.userStats.filter(row => {
						if (userById.get(row.entryId)?.timestamp !== row.timestamp) return true;
						absentUsers.delete(row.entryId);
						return false;
					});
					const toolCalls = result.toolCalls.filter(row => {
						const stored = toolById.get(row.toolCallId);
						if (stored?.entry_id !== row.entryId || stored.timestamp !== row.timestamp) return true;
						absentTools.delete(row.toolCallId);
						return false;
					});
					rows = {
						...result,
						stats,
						userStats,
						toolCalls,
						// A reused ID needs fresh linkage after its old identity is removed.
						userLinks: result.userLinks.filter(
							row => absentUsers.has(row.entryId) || userById.get(row.entryId)?.model == null,
						),
						toolResults: result.toolResults.filter(
							row => absentTools.has(row.toolCallId) || toolById.get(row.toolCallId)?.result_chars == null,
						),
					};
					// Repair stale owners without invalidating IDs of records still present in the transcript.
					if (absentMessages.size > 0 || absentUsers.size > 0 || absentTools.size > 0) {
						reconcile = true;
						for (const id of absentMessages) {
							changes += database
								.query("DELETE FROM messages WHERE session_file = ? AND entry_id = ?")
								.run(sessionFile, id).changes;
						}
						for (const id of absentUsers) {
							changes += database
								.query("DELETE FROM user_messages WHERE session_file = ? AND entry_id = ?")
								.run(sessionFile, id).changes;
						}
						for (const id of absentTools) {
							changes += database
								.query("DELETE FROM tool_calls WHERE session_file = ? AND tool_call_id = ?")
								.run(sessionFile, id).changes;
						}
					}
				}
				if (replace) {
					for (const table of SPOTLIGHT_TABLES) {
						changes += database.query(`DELETE FROM ${table} WHERE session_file = ?`).run(sessionFile).changes;
					}
					const parsedApprovalIds = new Set(result.toolApprovals.map(row => row.toolCallId));
					const storedApprovals = database
						.query<{ tool_call_id: string }, [string]>(
							"SELECT tool_call_id FROM tool_approvals WHERE session_file = ?",
						)
						.all(sessionFile);
					if (storedApprovals.some(row => !parsedApprovalIds.has(row.tool_call_id))) {
						reconcile = true;
					}
					if (storedApprovals.length > 0) {
						changes += database
							.query("DELETE FROM tool_approvals WHERE session_file = ?")
							.run(sessionFile).changes;
					}
				}
				// The parse covers the whole transcript: drop compactions it no longer holds or has
				// rewritten. A removed one may live on in a fork, which only another replay can credit.
				const parsedCompactions = new Map(result.snapcompactCompactions.map(row => [row.entryId, row]));
				const storedCompactions = database
					.query<{ entry_id: string; timestamp: number; tokens_before: number; tokens_after: number }, [string]>(
						"SELECT entry_id, timestamp, tokens_before, tokens_after FROM snapcompact_compactions WHERE session_file = ?",
					)
					.all(sessionFile);
				for (const stored of storedCompactions) {
					const parsed = parsedCompactions.get(stored.entry_id);
					if (parsed?.timestamp !== stored.timestamp) {
						reconcile = true;
					} else if (parsed.tokensBefore === stored.tokens_before && parsed.tokensAfter === stored.tokens_after) {
						continue;
					}
					changes += database
						.query("DELETE FROM snapcompact_compactions WHERE session_file = ? AND entry_id = ?")
						.run(sessionFile, stored.entry_id).changes;
				}
				if (replace) {
					if (messages.length > 0) {
						changes += database.query("DELETE FROM messages WHERE session_file = ?").run(sessionFile).changes;
					}
					if (users.length > 0) {
						changes += database
							.query("DELETE FROM user_messages WHERE session_file = ?")
							.run(sessionFile).changes;
					}
					if (tools.length > 0) {
						changes += database.query("DELETE FROM tool_calls WHERE session_file = ?").run(sessionFile).changes;
					}
				}
			}
			writes.push(rows);
			const count = rows.stats.length + rows.userStats.length;
			processed += count;
			if (count > 0) files++;
		}
		// Remove replaced rows before choosing new fork owners, then write each table once per batch.
		changes +=
			insertMessageStats(parsedRows(writes, result => result.stats)) +
			insertUserMessageStats(parsedRows(writes, result => result.userStats)) +
			updateUserMessageLinks(parsedRows(writes, result => result.userLinks)) +
			insertToolCalls(parsedRows(writes, result => result.toolCalls)) +
			updateToolResults(parsedRows(writes, result => result.toolResults)) +
			upsertToolApprovals(parsedRows(writes, result => result.toolApprovals)) +
			insertSnapcompactCompactions(parsedRows(writes, result => result.snapcompactCompactions)) +
			insertSpotlightSessions(parsedRows(writes, result => result.spotlight.sessions)) +
			updateSpotlightTitles(parsedRows(writes, result => result.spotlight.titles)) +
			upsertSpotlightShapes(parsedRows(writes, result => result.spotlight.shapes)) +
			insertSpotlightCalls(parsedRows(writes, result => result.spotlight.calls)) +
			updateSpotlightCallResults(parsedRows(writes, result => result.spotlight.callResults)) +
			insertSpotlightRequests(parsedRows(writes, result => result.spotlight.requests)) +
			upsertSpotlightNeeds(parsedRows(writes, result => result.spotlight.needs));
		for (const { sessionFile, result } of sessions) {
			if (result.parserState) {
				setFileOffset(sessionFile, result.newOffset, result.parserState.mtimeMs, result.parserState);
			}
		}
		if (reconcile) {
			database.query("INSERT OR REPLACE INTO meta (key, value) VALUES ('session_reconciliation', 'pending')").run();
		}
		return { processed, files, reconcile, changes };
	})();
}

/**
 * SQLite `PRAGMA data_version` of the open connection, or null before
 * {@link initDb}. It moves only when another connection (another omp process)
 * commits, so a caller can detect foreign writes without scanning.
 */
export function getDataVersion(): number | null {
	if (!db) return null;
	return db.query<{ data_version: number }, []>("PRAGMA data_version").get()?.data_version ?? null;
}

export function prepareSessionSync(): boolean {
	return Boolean(db?.query("SELECT 1 FROM meta WHERE key = 'session_reconciliation'").get());
}

export function completeSessionSync(reconcile: boolean): void {
	if (!reconcile) db?.query("DELETE FROM meta WHERE key = 'session_reconciliation'").run();
}

/**
 * Insert message stats into the database.
 *
 * Forked / branched sessions (see `SessionManager.fork()` and
 * `createBranchedSession()` in `@oh-my-pi/pi-coding-agent`) deep-copy a parent
 * session's entries into a new JSONL — same `entry_id`, `timestamp`, `model`,
 * `provider`, token counts, and `responseId`. The `UNIQUE(session_file,
 * entry_id)` constraint alone keys each row by file, so without the guard
 * below the same provider request would land twice and inflate every
 * aggregate. The {@link ChunkedInsert} fork guard skips inserts whose
 * `(entry_id, timestamp)` already exists under a different `session_file` —
 * first-write-wins across the lineage. Same-file re-syncs still hit the
 * `ON CONFLICT(session_file, entry_id)` upsert below, which re-derives the
 * stored cost (orchestration-aware) and keeps `premium_requests` monotonic, so
 * a forced re-parse repairs historical `premium_requests` and cost fix-ups. It
 * also rewrites the parser-derived `purpose`, `duration` and `ttft`, so a row
 * stored by a build that did not read them from `model_usage` entries is
 * repaired by the same re-parse.
 */
export function insertMessageStats(stats: Iterable<MessageStatsInput>): number {
	if (!db) return 0;
	const writer = new ChunkedInsert(db, {
		verb: "INSERT",
		table: "messages",
		columns: [
			"session_file",
			"entry_id",
			"folder",
			"model",
			"provider",
			"api",
			"timestamp",
			"duration",
			"ttft",
			"stop_reason",
			"error_message",
			"input_tokens",
			"output_tokens",
			"cache_read_tokens",
			"cache_write_tokens",
			"total_tokens",
			"premium_requests",
			"aiu_nano",
			"cost_input",
			"cost_output",
			"cost_cache_read",
			"cost_cache_write",
			"cost_total",
			"cost_no_cache_input",
			"cost_unpriced",
			"agent_type",
			"service_tier",
			"purpose",
		],
		identity: ["entry_id", "timestamp"],
		upsert: `ON CONFLICT(session_file, entry_id) DO UPDATE SET
			duration = excluded.duration,
			ttft = excluded.ttft,
			purpose = excluded.purpose,
			premium_requests = MAX(messages.premium_requests, excluded.premium_requests),
			aiu_nano = excluded.aiu_nano,
			cost_input = excluded.cost_input,
			cost_output = excluded.cost_output,
			cost_cache_read = excluded.cost_cache_read,
			cost_cache_write = excluded.cost_cache_write,
			cost_total = excluded.cost_total,
			cost_no_cache_input = excluded.cost_no_cache_input,
			cost_unpriced = excluded.cost_unpriced,
			service_tier = excluded.service_tier`,
	});
	return atomically(db, () => {
		for (const s of stats) {
			const { cost, unpriced } = resolveStoredCost(s);
			const noCacheInputCost = calculateNoCacheInputCost(s.provider, s.model, s.usage, s.timestamp) ?? 0;
			const reportedNano = s.usage.aiu?.nano;
			const aiuNano = isValidAiuNano(reportedNano) ? reportedNano : null;
			writer.add(
				s.sessionFile,
				[s.entryId, s.timestamp],
				[
					s.sessionFile,
					s.entryId,
					s.folder,
					s.model,
					s.provider,
					s.api,
					s.timestamp,
					s.duration,
					s.ttft,
					s.stopReason,
					s.errorMessage,
					s.usage.input,
					s.usage.output,
					s.usage.cacheRead,
					s.usage.cacheWrite,
					s.usage.totalTokens,
					s.usage.premiumRequests ?? 0,
					aiuNano,
					cost.input,
					cost.output,
					cost.cacheRead,
					cost.cacheWrite,
					cost.total,
					noCacheInputCost,
					unpriced ? 1 : 0,
					s.agentType,
					s.serviceTier ?? null,
					s.purpose ?? null,
				],
			);
		}
		return writer.finish();
	});
}

/**
 * Get total message count.
 */
export function getMessageCount(): number {
	if (!db) return 0;
	const stmt = db.query("SELECT COUNT(*) as count FROM messages");
	const row = stmt.get() as { count: number };
	return row.count;
}

/**
 * Close the database connection.
 */
export function closeDb(): void {
	if (db) {
		db.close();
		db = null;
	}
}

function rowToMessageStats(row: any): MessageStats {
	return {
		id: row.id,
		sessionFile: row.session_file,
		entryId: row.entry_id,
		folder: row.folder,
		model: row.model,
		provider: row.provider,
		api: row.api,
		timestamp: row.timestamp,
		duration: row.duration,
		ttft: row.ttft,
		stopReason: row.stop_reason as StopReason,
		errorMessage: row.error_message,
		usage: {
			input: row.input_tokens,
			output: row.output_tokens,
			cacheRead: row.cache_read_tokens,
			cacheWrite: row.cache_write_tokens,
			totalTokens: row.total_tokens,
			premiumRequests: row.premium_requests ?? 0,
			...(row.aiu_nano !== null && row.aiu_nano !== undefined ? { aiu: { nano: row.aiu_nano as number } } : {}),
			cost: {
				input: row.cost_input,
				output: row.cost_output,
				cacheRead: row.cost_cache_read,
				cacheWrite: row.cost_cache_write,
				total: row.cost_total,
			},
		},
		agentType: (row.agent_type as AgentType) ?? "main",
		purpose: (row.purpose as string | null) ?? null,
		serviceTier: (row.service_tier as ServiceTier | null) ?? null,
		costUnpriced: row.cost_unpriced === 1,
	};
}

export function getRecentRequests(limit = 100): MessageStats[] {
	if (!db) return [];
	const stmt = db.query(`
		SELECT * FROM messages 
		ORDER BY timestamp DESC 
		LIMIT ?
	`);
	return stmt.all(limit).map(rowToMessageStats);
}

export function getRecentErrors(limit = 100, cutoff?: number | null): MessageStats[] {
	if (!db) return [];
	const hasCutoff = cutoff !== undefined && cutoff !== null;
	const stmt = db.query(`
		SELECT * FROM messages
		WHERE stop_reason = 'error'
		${hasCutoff ? "AND timestamp >= ?" : ""}
		ORDER BY timestamp DESC
		LIMIT ?
	`);
	const rows = hasCutoff ? stmt.all(cutoff, limit) : stmt.all(limit);
	return rows.map(rowToMessageStats);
}

export function getMessageById(id: number): MessageStats | null {
	if (!db) return null;
	const stmt = db.query("SELECT * FROM messages WHERE id = ?");
	const row = stmt.get(id);
	return row ? rowToMessageStats(row) : null;
}
/**
 * Per-local-day activity aggregates for the last `days` days, oldest first.
 * Self-initializing (opens the stats DB on first use) so the coding-agent TUI
 * can query without the dashboard server's init flow. Days use the machine's
 * timezone — this is a localhost tool, same rationale as
 * {@link getProviderHourlyBurn}. Reads the hourly rollup, falling back to the
 * raw rows while its rebuild backlog is too large for exact reads.
 */
export async function getDailyActivity(days = 371): Promise<DailyActivityPoint[]> {
	return dailyActivity(await initDb(), days);
}

/**
 * {@link getDailyActivity} from the stored rows through a connection of its
 * own that never writes: no schema setup or one-time pass runs first, so
 * another process holding the write lock never delays or fails it (WAL
 * readers do not wait for writers). Returns null when the stats database
 * cannot be opened, as before one exists.
 */
export function readDailyActivity(days = 371): DailyActivityPoint[] | null {
	let reader: Database;
	try {
		reader = new Database(getStatsDbPath(), { readwrite: true, create: false });
	} catch {
		// `create: false` refuses to open a database that does not exist yet.
		return null;
	}
	try {
		reader.run(busyTimeoutPragma());
		reader.run("PRAGMA query_only = 1");
		return dailyActivity(reader, days);
	} finally {
		reader.close();
	}
}

function dailyActivity(database: Database, days: number): DailyActivityPoint[] {
	const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
	const rolled = getDailyActivityFromRollup(cutoff, database);
	if (rolled) return rolled;
	const stmt = database.query(`
		SELECT
			date(timestamp / 1000, 'unixepoch', 'localtime') as day,
			SUM(cost_total) as cost,
			COUNT(*) as requests,
			SUM(total_tokens) as total_tokens
		FROM messages
		WHERE timestamp >= ?
		GROUP BY day
		ORDER BY day ASC
	`);
	const rows = stmt.all(cutoff) as Array<{
		day: string;
		cost: number | null;
		requests: number;
		total_tokens: number | null;
	}>;
	return rows.map(row => ({
		day: row.day,
		cost: row.cost ?? 0,
		requests: row.requests,
		totalTokens: row.total_tokens ?? 0,
	}));
}

/**
 * Reset `file_offsets` (and any existing `user_messages` rows) so the next
 * successful sync re-parses every session and re-derives behavioral metrics.
 * Run once per metric-definition bump; the meta sentinel is only marked
 * complete after `syncAllSessions` finishes. Older timestamp sentinel values
 * are treated as pending so a failed compiled-binary sync cannot permanently
 * suppress the backfill.
 *
 * - v1: initial introduction of `user_messages`.
 * - v2: yelling-sentence metric replaces caps-word counts; existing rows are
 *   computed under the old definition and must be discarded.
 * - v3: drama runs collapsed into `anguish` (drama + elongated interjections
 *   + `dude` + dot runs), scored on a stripped prose body and gated on
 *   line count. Existing rows used the narrower definition.
 * - v4: added `negation` / `repetition` / `blame` signals and fixed a
 *   latent word-boundary bug in the profanity / anguish regexes that had
 *   left those metrics matching nothing in real prose.
 * - v5: renamed `yelling_sentences` column to `yelling` to match the other
 *   single-word signal columns (profanity, anguish, negation, ...).
 * - v6: dropped `git` from the profanity word list - it collided with the
 *   version-control tool name, so existing rows over-counted profanity.
 * - v7: false-positive trim measured against the real corpus: dot runs
 *   (`..`/`...`) no longer count as anguish; profanity list dropped
 *   technical-collision words (`dummy`, `blast`, `knob`, `trash`, `crud`,
 *   `garbage`, ...), opinion/dislike words (`useless`, `awful`, `hate`,
 *   `meh`, ...) and moved `ugh`/`argh`/`grr` interjections to anguish;
 *   yelling now requires multi-word caps (filenames like `AGENTS.md` no
 *   longer fragment into all-caps sentences); bare leading `no` only
 *   counts as negation when used as an interjection, not a determiner.
 * - v8: `no-op`-style compounds no longer count as corrective negation
 *   (hyphen after bare `no` only counts as a separator when it isn't
 *   gluing a compound word), and three measured false-negative clusters
 *   were recovered: sad emoticons (`:(`) score anguish, `why (would|did)
 *   you` scores blame, `makes (no|zero) sense` scores negation. v7
 *   shipped briefly without these, so any database that completed the v7
 *   backfill needs one more re-derive.
 * - v9: stored judge prose (`prose` / `prose_hash`) for the frustration
 *   judge, so every session re-parses once to populate it. Verdicts live in
 *   `frustration_verdicts`, keyed by prose hash, which this reset never touches.
 * - v10: excluded agent-attributed user-role messages, which diluted user
 *   frustration rates and could be judged as user complaints.
 *
 * Existing `messages` rows are unaffected - `INSERT OR IGNORE` keeps them.
 */
function backfillUserMessages(database: Database): void {
	const row = database.query("SELECT value FROM meta WHERE key = ?").get(USER_MESSAGES_BACKFILL_KEY) as
		| { value: string }
		| undefined;
	if (!shouldResetBackfill(row?.value)) return;

	database.run("DELETE FROM user_messages");
	database.run("DELETE FROM file_offsets");
	database
		.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)")
		.run(USER_MESSAGES_BACKFILL_KEY, BACKFILL_PENDING);
}

/**
 * One-shot wipe of `tool_calls` + `file_offsets` when the `tool_calls` table
 * is introduced (or its schema version bumps), so the next sync re-parses
 * every session and ingests historical tool calls. `messages` and
 * `user_messages` re-inserts are idempotent, so the offset reset is safe.
 * Same sentinel protocol as {@link backfillUserMessages}: the PENDING value
 * written here prevents re-wiping on subsequent inits.
 */
function backfillToolCalls(database: Database): void {
	const row = database.query("SELECT value FROM meta WHERE key = ?").get(TOOL_CALLS_BACKFILL_KEY) as
		| { value: string }
		| undefined;
	if (!shouldResetBackfill(row?.value)) return;

	database.run("DELETE FROM tool_calls");
	database.run("DELETE FROM file_offsets");
	database
		.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)")
		.run(TOOL_CALLS_BACKFILL_KEY, BACKFILL_PENDING);
}

/**
 * One-shot `file_offsets` wipe so the next sync re-parses every session and
 * re-prices `messages` from source. Pre-fix ingests priced subscription rows
 * from the four stored token buckets only, dropping `Usage.orchestration`
 * (never a stored column), so multi-agent Grok and any other orchestration-
 * billed model were understated and could not reach the inclusive 200K tier.
 * The re-parse reruns the orchestration-aware pricing in `resolveStoredCost`
 * and the cost-refreshing UPSERT in {@link insertMessageStats} writes it back.
 * `messages`/`user_messages`/`tool_calls` re-inserts are idempotent, so the
 * offset reset is safe. Same sentinel protocol as {@link backfillToolCalls}.
 */
function backfillReingestCosts(database: Database): void {
	const row = database.query("SELECT value FROM meta WHERE key = ?").get(COST_REINGEST_BACKFILL_KEY) as
		| { value: string }
		| undefined;
	if (!shouldResetBackfill(row?.value)) return;

	database.run("DELETE FROM file_offsets");
	database
		.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)")
		.run(COST_REINGEST_BACKFILL_KEY, BACKFILL_PENDING);
}

/**
 * One-shot `file_offsets` wipe so the next sync re-parses every session and
 * re-derives `cost_unpriced` from `resolveStoredCost`. Rows ingested before the
 * marker existed defaulted to 0, and `INSERT ... ON CONFLICT DO UPDATE` only
 * refreshes them when the session is re-parsed — which the spent reingest
 * sentinel above will never do again. The re-parse also re-prices the
 * previously absent legacy `cost` charges, since `resolveStoredCost` now reads
 * absence as absence. Same sentinel protocol as {@link backfillReingestCosts}.
 */
function backfillUnpricedCosts(database: Database): void {
	const row = database.query("SELECT value FROM meta WHERE key = ?").get(COST_UNPRICED_BACKFILL_KEY) as
		| { value: string }
		| undefined;
	if (!shouldResetBackfill(row?.value)) return;

	database.run("DELETE FROM file_offsets");
	database
		.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)")
		.run(COST_UNPRICED_BACKFILL_KEY, BACKFILL_PENDING);
}

/**
 * Reclassify pre-existing `messages` rows by agent type once, after the
 * `agent_type` column is added to an older database (every prior row defaulted
 * to 'main' on the ALTER). Classification is purely path-based — derived from
 * the stored `session_file` — so no session re-parse is needed. Idempotent and
 * crash-safe: enrolled (PENDING) only at migration time in {@link initDb} and
 * marked COMPLETE inside the same transaction that applies the updates, so an
 * interrupted run rolls back and retries on the next init.
 */
function backfillAgentType(database: Database): void {
	const row = database.query("SELECT value FROM meta WHERE key = ?").get(AGENT_TYPE_BACKFILL_KEY) as
		| { value: string }
		| undefined;
	if (row?.value !== BACKFILL_PENDING) return;

	const sessionFiles = database.query("SELECT DISTINCT session_file FROM messages").all() as {
		session_file: string;
	}[];
	const markComplete = database.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)");
	const apply = database.transaction(() => {
		const updates: [string, string][] = [];
		for (const { session_file } of sessionFiles) {
			const agentType = classifyAgentType(session_file);
			// Rows already default to 'main'; only the nested transcripts move.
			if (agentType !== "main") updates.push([session_file, agentType]);
		}
		updateFromValues(
			database,
			updates,
			values =>
				`UPDATE messages SET agent_type = v.column2 FROM (VALUES ${values}) AS v WHERE messages.session_file = v.column1`,
		);
		markComplete.run(AGENT_TYPE_BACKFILL_KEY, BACKFILL_COMPLETE);
	});
	apply();
}

/**
 * One-shot collapse of forked-session duplicates that landed under the old
 * `UNIQUE(session_file, entry_id)`-only invariant. `SessionManager.fork()`
 * and `createBranchedSession()` deep-copy a parent's entries into the new
 * JSONL — same `entry_id`, `timestamp`, `model`, `responseId`, token counts,
 * cost — and the previous insert path counted both files toward request /
 * token / cost totals. The migration keeps the lowest-`id` row per
 * `(entry_id, timestamp)` group (almost always the parent — sessions are
 * filename-timestamped and sync processes them in name order, so the
 * originating file lands first) and drops every other copy. Same fix on
 * `user_messages` since forks copy user entries too. Idempotent and
 * crash-safe: enrolled at module-load via the `meta` sentinel, marked
 * COMPLETE inside the same transaction so an aborted run rolls back and
 * retries on the next init.
 */
function backfillForkDuplicates(database: Database): void {
	const row = database.query("SELECT value FROM meta WHERE key = ?").get(FORK_DEDUPE_KEY) as
		| { value: string }
		| undefined;
	if (row?.value === BACKFILL_COMPLETE) return;

	const markComplete = database.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)");
	const apply = database.transaction(() => {
		database.run(`
			DELETE FROM messages
			WHERE id NOT IN (
				SELECT MIN(id) FROM messages GROUP BY entry_id, timestamp
			)
		`);
		database.run(`
			DELETE FROM user_messages
			WHERE id NOT IN (
				SELECT MIN(id) FROM user_messages GROUP BY entry_id, timestamp
			)
		`);
		markComplete.run(FORK_DEDUPE_KEY, BACKFILL_COMPLETE);
	});
	apply();
}

/**
 * Re-parse, once, every session holding a user message without a responding
 * model, by dropping its cursor; the next sync re-reads it from byte zero and
 * the guarded `updateUserMessageLinks` UPDATE fills each row whose reply is now
 * found. Every other cursor stays, so this never re-parses the whole history.
 */
function repairUserMessageLinks(database: Database): void {
	const row = database
		.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?")
		.get(USER_MESSAGE_LINKS_REPAIR_KEY);
	if (row?.value === BACKFILL_COMPLETE) return;
	database.transaction(() => {
		database.run(
			"DELETE FROM file_offsets WHERE session_file IN (SELECT session_file FROM user_messages WHERE model IS NULL)",
		);
		database
			.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)")
			.run(USER_MESSAGE_LINKS_REPAIR_KEY, BACKFILL_COMPLETE);
	})();
}

/**
 * One-shot wipe of `file_offsets` so the next sync re-parses every session
 * and re-derives `premium_requests` from recorded `service_tier_change`
 * entries. Earlier ingestions captured priority OpenAI traffic with
 * `premium_requests = 0` because the AI layer only set the field for GitHub
 * Copilot traffic. The parser now folds priority requests into the same
 * counter; combined with the UPSERT in `insertMessageStats`, a single sync
 * pass brings the messages table up to date without touching any other
 * column. Idempotent: gated by a sentinel row in `meta`.
 */
function backfillPriorityPremiumRequests(database: Database): void {
	const row = database.query("SELECT value FROM meta WHERE key = ?").get(PRIORITY_PREMIUM_REQUESTS_BACKFILL_KEY) as
		| { value: string }
		| undefined;
	if (!shouldResetBackfill(row?.value)) return;

	database.run("DELETE FROM file_offsets");
	database
		.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)")
		.run(PRIORITY_PREMIUM_REQUESTS_BACKFILL_KEY, BACKFILL_PENDING);
}

/**
 * Settle every full-session backfill after a successful sync pass.
 */
export function markSessionBackfillsComplete(): void {
	if (!db) return;
	const markComplete = db.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)");
	const apply = db.transaction(() => {
		for (const key of [
			USER_MESSAGES_BACKFILL_KEY,
			TOOL_CALLS_BACKFILL_KEY,
			PRIORITY_PREMIUM_REQUESTS_BACKFILL_KEY,
			COST_REINGEST_BACKFILL_KEY,
			COST_UNPRICED_BACKFILL_KEY,
		]) {
			markComplete.run(key, BACKFILL_COMPLETE);
		}
	});
	apply();
}

/**
 * Insert user-message stats. Idempotent via UNIQUE(session_file, entry_id).
 * The fork guard matches {@link insertMessageStats}: forks copy user entries
 * verbatim into the child JSONL, so the same `(entry_id, timestamp)` must not
 * land twice across different session files.
 */
export function insertUserMessageStats(stats: Iterable<UserMessageStats>): number {
	if (!db) return 0;
	const writer = new ChunkedInsert(db, {
		verb: "INSERT OR IGNORE",
		table: "user_messages",
		columns: [
			"session_file",
			"entry_id",
			"folder",
			"timestamp",
			"model",
			"provider",
			"chars",
			"words",
			"yelling",
			"profanity",
			"anguish",
			"negation",
			"repetition",
			"blame",
			"prose",
			"prose_hash",
		],
		identity: ["entry_id", "timestamp"],
	});
	return atomically(db, () => {
		for (const s of stats) {
			writer.add(
				s.sessionFile,
				[s.entryId, s.timestamp],
				[
					s.sessionFile,
					s.entryId,
					s.folder,
					s.timestamp,
					s.model,
					s.provider,
					s.chars,
					s.words,
					s.yelling,
					s.profanity,
					s.anguish,
					s.negation,
					s.repetition,
					s.blame,
					s.prose,
					s.proseHash,
				],
			);
		}
		return writer.finish();
	});
}

/**
 * Backfill the responding `model`/`provider` on user-message rows that were
 * persisted before their assistant reply was parsed by an incremental tail
 * read. Each row is updated at most once because the `model IS NULL` guard
 * short-circuits subsequent passes.
 *
 * Returns the number of rows actually updated.
 */
export function updateUserMessageLinks(links: Iterable<UserMessageLink>): number {
	if (!db) return 0;

	const stmt = db.query(`
		UPDATE user_messages
		   SET model = ?, provider = ?
		 WHERE session_file = ? AND entry_id = ? AND model IS NULL
	`);

	let updated = 0;
	atomically(db, () => {
		for (const link of links) {
			const result = stmt.run(link.model, link.provider, link.sessionFile, link.entryId);
			if (result.changes > 0) updated++;
		}
	});
	return updated;
}

/** Frustration tallies of one responding (model, provider) pair, before identity merging. */
export interface FrustrationModelRow extends FrustrationCounts {
	model: string;
	provider: string | null;
	/** Earliest message timestamp (ms) in range. */
	firstSeen: number;
}

/** One unique unjudged prose text: identical messages share a hash and one verdict. */
export interface PendingProse {
	hash: string;
	prose: string;
}

/** Cached judge verdict for one prose hash. */
export interface FrustrationVerdict {
	proseHash: string;
	/** P(clearly annoyed) + P(angry) on the `annoyed` score question. */
	pAnnoyed: number;
	/** P(angry, hostile, or swearing). */
	pAngry: number;
	/** Most likely `target` choice: `assistant`, `other`, or `none`. */
	target: string;
	/** `provider/model` that produced the verdict. */
	judge: string;
	judgedAt: number;
}

interface FrustrationCountsRow {
	messages: number;
	judged: number;
	annoyed: number;
	at_assistant: number;
	angry: number;
}

interface FrustrationModelSqlRow extends FrustrationCountsRow {
	model: string;
	provider: string | null;
	first_seen: number;
}

// Each message is classified once: by its cached verdict when `v` joined,
// else by the regex signals stored at ingest. Keep in sync with the rules
// documented on `FrustrationCounts` / `frustration.ts`.
const JUDGED_SQL = "v.prose_hash IS NOT NULL";
const JUDGED_ANNOYED_SQL = "v.p_annoyed >= 0.5";
const JUDGED_AT_ASSISTANT_SQL = `${JUDGED_ANNOYED_SQL} AND v.target = 'assistant'`;
const REGEX_AT_ASSISTANT_SQL = "u.negation + u.repetition + u.blame > 0";
const FRUSTRATION_COUNTS_SQL = `
	COUNT(*) AS messages,
	COALESCE(SUM(${JUDGED_SQL}), 0) AS judged,
	COALESCE(SUM(CASE WHEN ${JUDGED_SQL} THEN ${JUDGED_ANNOYED_SQL}
		ELSE u.yelling + u.profanity + u.anguish + u.negation + u.repetition + u.blame > 0 END), 0) AS annoyed,
	COALESCE(SUM(CASE WHEN ${JUDGED_SQL} THEN ${JUDGED_AT_ASSISTANT_SQL}
		ELSE ${REGEX_AT_ASSISTANT_SQL} END), 0) AS at_assistant,
	COALESCE(SUM(CASE WHEN ${JUDGED_SQL} THEN ${JUDGED_AT_ASSISTANT_SQL} AND v.p_angry >= 0.5
		ELSE ${REGEX_AT_ASSISTANT_SQL} AND (u.profanity > 0 OR u.yelling > 0) END), 0) AS angry
`;

function hasRangeCutoff(cutoff: number | null | undefined): cutoff is number {
	return cutoff !== null && cutoff !== undefined && cutoff > 0;
}

function toFrustrationCounts(row: FrustrationCountsRow | undefined): FrustrationCounts {
	return {
		messages: row?.messages ?? 0,
		judged: row?.judged ?? 0,
		annoyed: row?.annoyed ?? 0,
		atAssistant: row?.at_assistant ?? 0,
		angry: row?.angry ?? 0,
	};
}

/** Frustration tallies over every user message with prose in range, linked to a model or not. */
export function getFrustrationOverall(cutoff?: number | null): FrustrationCounts {
	if (!db) return toFrustrationCounts(undefined);
	const hasCutoff = hasRangeCutoff(cutoff);
	const stmt = db.query(`
		SELECT ${FRUSTRATION_COUNTS_SQL}
		FROM user_messages u
		LEFT JOIN frustration_verdicts v ON v.prose_hash = u.prose_hash
		WHERE u.prose != ''${hasCutoff ? " AND u.timestamp >= ?" : ""}
	`);
	const row = (hasCutoff ? stmt.get(cutoff) : stmt.get()) as FrustrationCountsRow | undefined;
	return toFrustrationCounts(row);
}

/**
 * Frustration tallies per responding (model, provider) over the range. User
 * messages that never got a reply (null model) are only in the overall tally.
 */
export function getFrustrationByModel(cutoff?: number | null): FrustrationModelRow[] {
	if (!db) return [];
	const hasCutoff = hasRangeCutoff(cutoff);
	const stmt = db.query(`
		SELECT u.model AS model, u.provider AS provider, MIN(u.timestamp) AS first_seen, ${FRUSTRATION_COUNTS_SQL}
		FROM user_messages u
		LEFT JOIN frustration_verdicts v ON v.prose_hash = u.prose_hash
		WHERE u.prose != '' AND u.model IS NOT NULL${hasCutoff ? " AND u.timestamp >= ?" : ""}
		GROUP BY u.model, u.provider
	`);
	const rows = (hasCutoff ? stmt.all(cutoff) : stmt.all()) as FrustrationModelSqlRow[];
	return rows.map(row => ({
		model: row.model,
		provider: row.provider,
		firstSeen: row.first_seen,
		...toFrustrationCounts(row),
	}));
}

/** Unique unjudged prose in range, one row per prose hash. */
function pendingProseSql(hasCutoff: boolean): string {
	return `
		SELECT u.prose_hash AS hash, MIN(u.prose) AS prose
		FROM user_messages u
		WHERE u.prose != ''${hasCutoff ? " AND u.timestamp >= ?" : ""}
		  AND NOT EXISTS (SELECT 1 FROM frustration_verdicts v WHERE v.prose_hash = u.prose_hash)
		GROUP BY u.prose_hash
	`;
}

/** Unique prose texts in range that have no cached verdict yet. */
export function getPendingFrustrationProse(cutoff?: number | null): PendingProse[] {
	if (!db) return [];
	const hasCutoff = hasRangeCutoff(cutoff);
	const stmt = db.query(pendingProseSql(hasCutoff));
	return (hasCutoff ? stmt.all(cutoff) : stmt.all()) as PendingProse[];
}

/** Count and total characters of {@link getPendingFrustrationProse} without loading the text. */
export function getPendingFrustrationTotals(cutoff?: number | null): { messages: number; chars: number } {
	if (!db) return { messages: 0, chars: 0 };
	const hasCutoff = hasRangeCutoff(cutoff);
	const stmt = db.query(
		`SELECT COUNT(*) AS messages, COALESCE(SUM(LENGTH(prose)), 0) AS chars FROM (${pendingProseSql(hasCutoff)})`,
	);
	const row = (hasCutoff ? stmt.get(cutoff) : stmt.get()) as { messages: number; chars: number } | undefined;
	return { messages: row?.messages ?? 0, chars: row?.chars ?? 0 };
}

/**
 * Cache (or replace) verdicts, all in one transaction: a judge run lands
 * dozens per second, and a commit per verdict would contend with ingest for
 * the write lock every time.
 */
export function upsertFrustrationVerdicts(verdicts: readonly FrustrationVerdict[]): void {
	if (!db || verdicts.length === 0) return;
	const database = db;
	const stmt = database.query(
		`INSERT OR REPLACE INTO frustration_verdicts (prose_hash, p_annoyed, p_angry, target, judge, judged_at)
		 VALUES (?, ?, ?, ?, ?, ?)`,
	);
	database.transaction(() => {
		for (const v of verdicts) stmt.run(v.proseHash, v.pAnnoyed, v.pAngry, v.target, v.judge, v.judgedAt);
	})();
}

/**
 * Insert tool-call rows. Idempotent via UNIQUE(session_file, tool_call_id);
 * the fork guard mirrors {@link insertMessageStats}: forked
 * sessions deep-copy assistant entries (same `entry_id`, `timestamp`, and
 * tool-call ids under a new file), so first-write-wins across the lineage
 * keeps aggregates from double counting. Keyed on the assistant entry
 * identity, not the call id alone — provider call ids are not a global
 * namespace across unrelated sessions.
 */
export function insertToolCalls(calls: Iterable<ToolCallStats>): number {
	if (!db) return 0;
	const writer = new ChunkedInsert(db, {
		verb: "INSERT OR IGNORE",
		table: "tool_calls",
		columns: [
			"session_file",
			"entry_id",
			"tool_call_id",
			"folder",
			"tool_name",
			"model",
			"provider",
			"timestamp",
			"agent_type",
			"calls_in_turn",
			"args_chars",
			"result_chars",
			"is_error",
		],
		identity: ["entry_id", "timestamp", "tool_call_id"],
	});
	return atomically(db, () => {
		for (const c of calls) {
			writer.add(
				c.sessionFile,
				[c.entryId, c.timestamp, c.toolCallId],
				[
					c.sessionFile,
					c.entryId,
					c.toolCallId,
					c.folder,
					c.toolName,
					c.model,
					c.provider,
					c.timestamp,
					c.agentType,
					c.callsInTurn,
					c.argsChars,
					c.resultChars ?? null,
					c.isError === undefined ? null : c.isError ? 1 : 0,
				],
			);
		}
		return writer.finish();
	});
}

/**
 * Attach result size / error flag to persisted tool-call rows. Results can
 * land in a later incremental sync pass than the call that produced them, so
 * this is an UPDATE keyed by (session_file, tool_call_id). The `IS NULL`
 * guard makes re-syncs idempotent; rows skipped by the fork guard simply
 * never match.
 */
export function updateToolResults(links: Iterable<ToolResultLink>): number {
	if (!db) return 0;

	const stmt = db.query(`
		UPDATE tool_calls
		SET result_chars = ?, is_error = ?
		WHERE session_file = ? AND tool_call_id = ? AND result_chars IS NULL
	`);

	let updated = 0;
	atomically(db, () => {
		for (const link of links) {
			const result = stmt.run(link.resultChars, link.isError ? 1 : 0, link.sessionFile, link.toolCallId);
			updated += result.changes;
		}
	});
	return updated;
}

/**
 * Insert snapcompact compaction rows. Forked transcripts copy compaction
 * entries verbatim, so the fork guard keeps one row per entry across the lineage.
 */
export function insertSnapcompactCompactions(rows: Iterable<SnapcompactCompactionStats>): number {
	if (!db) return 0;
	const writer = new ChunkedInsert(db, {
		verb: "INSERT OR IGNORE",
		table: "snapcompact_compactions",
		columns: ["session_file", "entry_id", "folder", "timestamp", "tokens_before", "tokens_after"],
		identity: ["entry_id", "timestamp"],
	});
	return atomically(db, () => {
		for (const row of rows) {
			writer.add(
				row.sessionFile,
				[row.entryId, row.timestamp],
				[row.sessionFile, row.entryId, row.folder, row.timestamp, row.tokensBefore, row.tokensAfter],
			);
		}
		return writer.finish();
	});
}

/**
 * Upsert tool approval prompt records. Request and resolution entries can land
 * in different incremental sync passes; `COALESCE` merges whichever arrives
 * later without clobbering fields already persisted. Fork copies sharing the
 * same `tool_call_id` route to the existing owner's `session_file` so a new
 * outcome recorded only in a fork still merges into the deduplicated row.
 */
export function upsertToolApprovals(rows: Iterable<ToolApprovalStats>): number {
	if (!db) return 0;
	const mergeColumns = [
		"parent_tool_call_id",
		"approval_mode",
		"requested_at",
		"request_reason",
		"approved",
		"resolved_at",
		"resolve_reason",
	] as const;
	const coalesce = (column: string) => `${column} = COALESCE(tool_approvals.${column}, excluded.${column})`;
	const changed = (column: string) =>
		`COALESCE(tool_approvals.${column}, excluded.${column}) IS NOT tool_approvals.${column}`;
	const writer = new ChunkedInsert(db, {
		verb: "INSERT",
		table: "tool_approvals",
		columns: [
			"session_file",
			"tool_call_id",
			"parent_tool_call_id",
			"folder",
			"tool_name",
			"approval_mode",
			"requested_at",
			"request_reason",
			"approved",
			"resolved_at",
			"resolve_reason",
		],
		identity: ["tool_call_id"],
		upsert: `ON CONFLICT(session_file, tool_call_id) DO UPDATE SET
			${mergeColumns.map(coalesce).join(",\n")}
			WHERE ${mergeColumns.map(changed).join("\n\t\t\tOR ")}`,
	});
	const findOwner = db.query<{ session_file: string }, [string]>(
		"SELECT session_file FROM tool_approvals WHERE tool_call_id = ? LIMIT 1",
	);
	const ownerByCallId = new Map<string, string>();
	return atomically(db, () => {
		for (const row of rows) {
			let owner = ownerByCallId.get(row.toolCallId);
			if (owner === undefined) {
				owner = findOwner.get(row.toolCallId)?.session_file ?? row.sessionFile;
				ownerByCallId.set(row.toolCallId, owner);
			}
			writer.add(
				owner,
				[row.toolCallId],
				[
					owner,
					row.toolCallId,
					row.parentToolCallId ?? null,
					row.folder,
					row.toolName,
					row.approvalMode ?? null,
					row.requestedAt ?? null,
					row.requestReason ?? null,
					row.approved === undefined ? null : row.approved ? 1 : 0,
					row.resolvedAt ?? null,
					row.resolveReason ?? null,
				],
			);
		}
		return writer.finish();
	});
}

/** Tables the parser fills for the Spotlight dashboard, all keyed by `session_file`. */
const SPOTLIGHT_TABLES = [
	"spotlight_sessions",
	"spotlight_results",
	"spotlight_calls",
	"spotlight_requests",
	"spotlight_needs",
] as const;

/** Record each experiment session's first Spotlight marker; a later one (a resumed session) never replaces it. */
export function insertSpotlightSessions(rows: Iterable<SpotlightSessionRow>): number {
	if (!db) return 0;
	const stmt = db.query(`
		INSERT OR IGNORE INTO spotlight_sessions (session_file, folder, marked_at, cwd, title)
		VALUES (?, ?, ?, ?, ?)
	`);
	let changes = 0;
	atomically(db, () => {
		for (const r of rows) {
			changes += stmt.run(r.sessionFile, r.folder, r.markedAt, r.cwd, r.title).changes;
		}
	});
	return changes;
}

export function updateSpotlightTitles(rows: Iterable<{ sessionFile: string; title: string }>): number {
	if (!db) return 0;
	const stmt = db.query("UPDATE spotlight_sessions SET title = ? WHERE session_file = ?");
	let changes = 0;
	atomically(db, () => {
		for (const r of rows) changes += stmt.run(r.title, r.sessionFile).changes;
	});
	return changes;
}

/**
 * Upsert evaluated results. The shape entry and the result message can land in
 * different tail parses: the shape entry brings Spotlight's usage and timing,
 * the result's details the hidden lines and named artifacts, and either may
 * come first. Fork copies of a call (same tool call id under another
 * transcript) are skipped, first writer wins.
 */
export function upsertSpotlightShapes(rows: Iterable<SpotlightShapeRow>): number {
	if (!db) return 0;
	const fromDetails = (column: string) =>
		`${column} = CASE WHEN excluded.has_details = 1 THEN excluded.${column} ELSE spotlight_results.${column} END`;
	const coalesce = (column: string) => `${column} = COALESCE(excluded.${column}, spotlight_results.${column})`;
	const writer = new ChunkedInsert(db, {
		verb: "INSERT",
		table: "spotlight_results",
		columns: [
			"session_file",
			"tool_call_id",
			"timestamp",
			"tool",
			"in_chars",
			"out_chars",
			"in_tokens",
			"out_tokens",
			"steps",
			"has_details",
			"holdout",
			"original_url",
			"path",
			"start_line",
			"lines",
			"hidden",
			"hidden_lines",
			"artifacts",
			"sp_calls",
			"sp_failures",
			"sp_failure_causes",
			"sp_ms",
			"sp_cost",
			"shape_ms",
			"plain_chars",
			"plain_tokens",
			"capped_tokens",
			"score_free",
			"heat",
			"kept",
			"gated",
			"windows",
		],
		identity: ["tool_call_id"],
		upsert: `ON CONFLICT(session_file, tool_call_id) DO UPDATE SET
			${["tool", "in_chars", "out_chars", "in_tokens", "out_tokens", "steps", "hidden_lines"].map(fromDetails).join(",\n")},
			${["original_url", "path", "start_line", "lines", "hidden", "artifacts", "sp_calls", "sp_failures", "sp_failure_causes", "sp_ms", "sp_cost", "shape_ms", "plain_chars", "plain_tokens", "capped_tokens", "heat", "kept", "windows"].map(coalesce).join(",\n")},
			has_details = MAX(spotlight_results.has_details, excluded.has_details),
			holdout = MAX(spotlight_results.holdout, excluded.holdout),
			score_free = MAX(spotlight_results.score_free, excluded.score_free),
			gated = MAX(spotlight_results.gated, excluded.gated)`,
	});
	return atomically(db, () => {
		for (const r of rows) {
			const o = r.original;
			writer.add(
				r.sessionFile,
				[r.toolCallId],
				[
					r.sessionFile,
					r.toolCallId,
					r.timestamp,
					r.tool,
					r.inChars,
					r.outChars,
					r.inTokens,
					r.outTokens,
					JSON.stringify(r.steps),
					r.hasDetails ? 1 : 0,
					r.holdout ? 1 : 0,
					o?.url ?? null,
					o?.path ?? null,
					o ? o.start : null,
					o ? o.lines : null,
					o ? JSON.stringify(o.hidden) : null,
					o?.hiddenLines ?? 0,
					r.artifacts ? JSON.stringify(r.artifacts) : null,
					r.spotlight?.calls ?? null,
					r.spotlight?.failures ?? null,
					r.spotlight?.failureCauses ? JSON.stringify(r.spotlight.failureCauses) : null,
					r.spotlight?.ms ?? null,
					r.spotlight?.costUsd ?? null,
					r.shapeMs,
					r.plainChars,
					r.plainTokens,
					r.cappedTokens,
					r.scoreFree ? 1 : 0,
					o?.heat ?? null,
					o ? JSON.stringify(o.kept) : null,
					r.gated ? 1 : 0,
					o && o.windows.length > 1 ? JSON.stringify(o.windows) : null,
				],
			);
		}
		return writer.finish();
	});
}

/** A `spotlight_needs` row a batch of {@link upsertSpotlightNeeds} writes, keyed by its tool call id. */
interface WrittenSpotlightNeed {
	sessionFile: string;
	file: string;
	open: number;
	reread: string;
	edit: string;
}

/** What a batch of {@link upsertSpotlightNeeds} reads for each of its needs before writing. */
interface StoredSpotlightNeed {
	/** Index of the need in its batch. */
	i: number;
	/** 1 when another transcript already stored the need's call. */
	claimed: number;
	file: string | null;
	reread: string | null;
	edit: string | null;
}

/**
 * Merge needed lines of shaped reads: ranges add to the stored ones (a tail parse brings only its own calls'),
 * `open` takes the latest. A fork's copy of another transcript's read is skipped, first writer wins.
 * Each batch is read with one statement and written with one, with the outcome of writing need by need.
 */
export function upsertSpotlightNeeds(rows: Iterable<SpotlightNeedRow>): number {
	if (!db) return 0;
	const database = db;
	const ranges = (json: string | null): [number, number][] => {
		if (!json) return [];
		const value: unknown = JSON.parse(json);
		return Array.isArray(value)
			? value.filter(
					(pair): pair is [number, number] =>
						Array.isArray(pair) && typeof pair[0] === "number" && typeof pair[1] === "number",
				)
			: [];
	};
	const pending = [...rows];
	// The write binds six values per need, the read three.
	const batchRows = rowsPerStatement(6);
	let changes = 0;
	atomically(database, () => {
		for (let start = 0; start < pending.length; start += batchRows) {
			const batch = pending.slice(start, start + batchRows);
			using lookup = database.prepare<StoredSpotlightNeed, SQLQueryBindings[]>(`
				SELECT v.column1 AS i,
					EXISTS (
						SELECT 1 FROM spotlight_needs AS other
						WHERE other.tool_call_id = v.column3 AND other.session_file <> v.column2
					) AS claimed,
					stored.file, stored.reread, stored.edit
				FROM (VALUES ${valuesList(batch.length, 3)}) AS v
				LEFT JOIN spotlight_needs AS stored ON stored.session_file = v.column2 AND stored.tool_call_id = v.column3
			`);
			const found: StoredSpotlightNeed[] = [];
			for (const row of lookup.all(...batch.flatMap((r, i) => [i, r.sessionFile, r.toolCallId]))) {
				found[row.i] = row;
			}
			// The read predates the batch's own writes, so a call an earlier need of the batch wrote is held by that
			// need's transcript and carries what it wrote, as when written need by need.
			const written = new Map<string, WrittenSpotlightNeed>();
			for (const [i, r] of batch.entries()) {
				const earlier = written.get(r.toolCallId);
				if (earlier ? earlier.sessionFile !== r.sessionFile : found[i].claimed) continue;
				const prior = earlier ?? found[i];
				written.set(r.toolCallId, {
					sessionFile: r.sessionFile,
					// A list read's later parse may first touch another window: the stored file stays.
					file: prior.file ?? r.file,
					open: r.open ? 1 : 0,
					reread: JSON.stringify(mergeRanges([...ranges(prior.reread), ...r.reread])),
					edit: JSON.stringify(mergeRanges([...ranges(prior.edit), ...r.edit])),
				});
				changes++;
			}
			if (written.size === 0) continue;
			using write = database.prepare(
				`INSERT OR REPLACE INTO spotlight_needs (session_file, tool_call_id, file, open, reread, edit) VALUES ${valuesList(written.size, 6)}`,
			);
			write.run(
				...[...written].flatMap(([toolCallId, w]) => [w.sessionFile, toolCallId, w.file, w.open, w.reread, w.edit]),
			);
		}
	});
	return changes;
}

/** Insert experiment-session tool calls; fork copies are skipped as for `tool_calls`. */
export function insertSpotlightCalls(rows: Iterable<SpotlightCallRow>): number {
	if (!db) return 0;
	const writer = new ChunkedInsert(db, {
		verb: "INSERT OR IGNORE",
		table: "spotlight_calls",
		columns: [
			"session_file",
			"tool_call_id",
			"entry_id",
			"timestamp",
			"seq",
			"tool_name",
			"calls_in_turn",
			"target",
			"edits",
			"arg_tokens",
		],
		identity: ["entry_id", "timestamp", "tool_call_id"],
	});
	return atomically(db, () => {
		for (const r of rows) {
			writer.add(
				r.sessionFile,
				[r.entryId, r.timestamp, r.toolCallId],
				[
					r.sessionFile,
					r.toolCallId,
					r.entryId,
					r.timestamp,
					r.seq,
					r.toolName,
					r.callsInTurn,
					r.target,
					r.edits ? JSON.stringify(r.edits) : null,
					r.argTokens ? JSON.stringify(r.argTokens) : null,
				],
			);
		}
		return writer.finish();
	});
}

/** Attach result size and named artifacts to recorded calls (results can land in a later tail parse). */
export function updateSpotlightCallResults(links: Iterable<SpotlightCallResultLink>): number {
	if (!db) return 0;
	const stmt = db.query(`
		UPDATE spotlight_calls SET result_chars = ?, artifacts = ?
		WHERE session_file = ? AND tool_call_id = ? AND result_chars IS NULL
	`);
	let changes = 0;
	atomically(db, () => {
		for (const l of links) {
			changes += stmt.run(l.resultChars, JSON.stringify(l.artifacts), l.sessionFile, l.toolCallId).changes;
		}
	});
	return changes;
}

/** Insert experiment-session main-loop requests; fork copies are skipped as for `messages`. */
export function insertSpotlightRequests(rows: Iterable<SpotlightRequestRow>): number {
	if (!db) return 0;
	const writer = new ChunkedInsert(db, {
		verb: "INSERT OR IGNORE",
		table: "spotlight_requests",
		columns: ["session_file", "entry_id", "timestamp"],
		identity: ["entry_id", "timestamp"],
	});
	return atomically(db, () => {
		for (const r of rows)
			writer.add(r.sessionFile, [r.entryId, r.timestamp], [r.sessionFile, r.entryId, r.timestamp]);
		return writer.finish();
	});
}
