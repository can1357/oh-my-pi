/**
 * SQLite-backed cache for rendered forge issue/PR/MR views plus the cache-aware lookup
 * shared by tool ops and protocol handlers. One lazy process-wide connection; every helper
 * swallows open/IO failures and degrades to "no cache" so a broken DB never blocks a `gh` call.
 *
 * Within soft TTL the row is returned (open issues/PRs use a shorter window); past it a
 * synchronous refresh falls back to the row on failure; past hard TTL is a miss. Diff rows
 * are reused only while their probed live revision matches. Generations pinned by `/review`
 * are insert-only and expire by the hard TTL counted from when they were retained.
 *
 * Concurrent lookups of one row run one fetch: one caller's abort ends only its own wait, and the
 * fetch is aborted once every waiter has left. Warm reads of an unchanged row share its decoded
 * copy while a caller holds that copy's payload, so lookup results are read-only.
 */

import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getGithubCacheDbPath, isEnoent, logger, untilAborted } from "@oh-my-pi/pi-utils";
import { WeakValueMap } from "@oh-my-pi/pi-utils/weak-value-map";
import type { Settings } from "../config/settings";
import { defaultGhHost, parseRepoRef } from "./gh-common";
import { cfgGithubCacheEnabled, cfgGithubCacheHardTtlSec, cfgGithubCacheSoftTtlSec } from "./settings";
import { ToolAbortError, throwIfAborted } from "./tool-errors";

export type CacheKind = "issue" | "pr" | "pr-diff" | "mr" | "mr-diff" | "gl-issue";

const DEFAULT_CACHE_AUTH_KEY = "default";

export interface PutCachedInput<T = unknown> {
	authKey?: string;
	repo: string;
	kind: CacheKind;
	number: number;
	includeComments: boolean;
	payload: T;
	rendered: string;
	sourceUrl?: string;
	revision?: string;
	fetchedAt?: number;
}

// A mapped type over `unknown` produces `{}`; untyped payloads must stay `unknown`.
type ReadonlyPayload<T> = Readonly<T> | (unknown extends T ? T : never);

export interface CachedView<T = unknown> extends Omit<PutCachedInput<T>, "payload"> {
	authKey: string;
	fetchedAt: number;
	readonly payload: ReadonlyPayload<T>;
	sourceUrl: string | undefined;
}

type RowKeyInput = Pick<PutCachedInput, "authKey" | "repo" | "kind" | "number" | "includeComments">;

interface Row {
	auth_key: string;
	repo: string;
	kind: CacheKind;
	number: number;
	include_comments: number;
	fetched_at: number;
	payload: string;
	rendered: string;
	source_url: string | null;
	revision?: string | null;
}

/** Every cache table with the timestamp its retention runs from. */
const TABLE_RETENTION = [
	["github_view_cache", "fetched_at"],
	["github_view_cache_generation", "retained_at"],
	["github_forge_index", "fetched_at"],
] as const;

const KEY_WHERE = "auth_key = ? AND repo = ? AND kind = ? AND number = ? AND include_comments = ?";
const GENERATION_WHERE = `${KEY_WHERE} AND fetched_at = ?`;

let cachedDb: Database | null = null;
let openAttempted = false;

/**
 * Bumped by every invalidation; a fetch started before a bump returns its result but
 * does not cache it, so a pre-mutation response cannot repopulate a dropped row, and a
 * lookup started after a bump never joins a fetch started before it.
 */
let invalidationEpoch = 0;

function protectDbFiles(dbPath = getGithubCacheDbPath()): void {
	for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
		try {
			fs.chmodSync(file, 0o600);
		} catch (err) {
			if (!isEnoent(err)) logger.debug("github cache: chmod failed", { err: String(err), path: file });
		}
	}
}

export function openDb(): Database | null {
	if (cachedDb) return cachedDb;
	if (openAttempted) return null;
	openAttempted = true;
	try {
		const dbPath = getGithubCacheDbPath();
		try {
			fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
		} catch (err) {
			logger.debug("github cache: failed to create private parent dir", { err: String(err) });
		}
		const db = new Database(dbPath);
		// Install the busy handler BEFORE any lock-taking statement. See #2421.
		db.run("PRAGMA busy_timeout = 5000");
		db.run("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;");
		// Pre-v5 live rows used an obsolete kind constraint and are regenerable.
		const userVersion = (db.query("PRAGMA user_version").get() as { user_version?: number } | undefined)
			?.user_version;
		if (userVersion !== undefined && userVersion < 5) {
			db.run("DROP TABLE IF EXISTS github_view_cache");
		}
		db.run(`
			CREATE TABLE IF NOT EXISTS github_view_cache (
				auth_key        TEXT    NOT NULL,
				repo             TEXT    NOT NULL,
				kind             TEXT    NOT NULL CHECK (kind IN ('issue','pr','pr-diff','mr','mr-diff','gl-issue')),
				number           INTEGER NOT NULL,
				include_comments INTEGER NOT NULL,
				fetched_at       INTEGER NOT NULL,
				payload          TEXT    NOT NULL,
				rendered         TEXT    NOT NULL,
				source_url       TEXT,
				revision         TEXT,
				PRIMARY KEY (auth_key, repo, kind, number, include_comments)
			);
			CREATE TABLE IF NOT EXISTS github_view_cache_generation (
				auth_key        TEXT    NOT NULL,
				repo             TEXT    NOT NULL,
				kind             TEXT    NOT NULL CHECK (kind IN ('issue','pr','pr-diff')),
				number           INTEGER NOT NULL,
				include_comments INTEGER NOT NULL,
				fetched_at       INTEGER NOT NULL,
				retained_at      INTEGER NOT NULL,
				payload          TEXT    NOT NULL,
				rendered         TEXT    NOT NULL,
				source_url       TEXT,
				PRIMARY KEY (auth_key, repo, kind, number, include_comments, fetched_at)
			);
			CREATE TABLE IF NOT EXISTS github_forge_index (
				auth_key   TEXT    NOT NULL,
				repo       TEXT    NOT NULL,
				kind       TEXT    NOT NULL CHECK (kind IN ('pr','issue')),
				number     INTEGER NOT NULL,
				title      TEXT    NOT NULL,
				state      TEXT    NOT NULL,
				author     TEXT    NOT NULL,
				updated_at TEXT    NOT NULL,
				fetched_at INTEGER NOT NULL,
				PRIMARY KEY (auth_key, repo, kind, number)
			);
			CREATE INDEX IF NOT EXISTS idx_github_view_cache_fetched ON github_view_cache(fetched_at);
			CREATE INDEX IF NOT EXISTS idx_github_view_cache_generation_retained ON github_view_cache_generation(retained_at);
			CREATE INDEX IF NOT EXISTS idx_github_forge_index_repo ON github_forge_index(auth_key, repo, fetched_at DESC);
		`);
		db.transaction(() => {
			const viewColumns = db.query("PRAGMA table_info(github_view_cache)").all() as { name: string }[];
			if (!viewColumns.some(column => column.name === "revision")) {
				db.run("ALTER TABLE github_view_cache ADD COLUMN revision TEXT");
			}
		}).immediate();
		db.run("PRAGMA user_version = 6");
		protectDbFiles(dbPath);
		cachedDb = db;
		// No eviction on open: settings are not loaded yet, so only the default hard TTL
		// is known. `sweepIfDue()` enforces the configured `github.cache.hardTtlSec`.
		return db;
	} catch (err) {
		logger.warn("github cache: failed to open DB; cache disabled", { err: String(err) });
		return null;
	}
}

/** Run `fn` against the cache DB; `fallback` when it is unavailable or `fn` throws. */
function withDb<R>(action: string, fallback: R, fn: (db: Database) => R): R {
	const db = openDb();
	if (!db) return fallback;
	try {
		return fn(db);
	} catch (err) {
		logger.debug(`github cache: ${action} failed`, { err: String(err) });
		return fallback;
	}
}

/** Sweep throttle: caps on-disk exposure at about `hardTtlMs + SWEEP_INTERVAL_MS` without a DELETE per read. */
const SWEEP_INTERVAL_MS = 60_000;
let lastSweepAt = 0;

function sweepIfDue(hardTtlMs: number): void {
	const now = Date.now();
	if (now - lastSweepAt < SWEEP_INTERVAL_MS) return;
	withDb("eviction", undefined, db => {
		lastSweepAt = now;
		const cutoff = Date.now() - hardTtlMs;
		for (const [table, column] of TABLE_RETENTION) {
			db.query(`DELETE FROM ${table} WHERE ${column} < ?`).run(cutoff);
		}
	});
}

function getGhConfigDir(): string {
	const override = process.env.GH_CONFIG_DIR;
	if (override) return override;
	const xdg = process.env.XDG_CONFIG_HOME;
	return xdg ? path.join(xdg, "gh") : path.join(os.homedir(), ".config", "gh");
}

/** glab config in glab's order (`GLAB_CONFIG_DIR`, legacy `~/.config/glab-cli`, XDG): first existing, else first. */
export function getGlabConfigPath(): string {
	const override = process.env.GLAB_CONFIG_DIR;
	if (override) return path.join(override, "config.yml");
	const home = os.homedir();
	const candidates = [path.join(home, ".config", "glab-cli", "config.yml")];
	const xdg = process.env.XDG_CONFIG_HOME;
	if (xdg) {
		candidates.push(path.join(xdg, "glab-cli", "config.yml"));
	} else if (process.platform === "darwin") {
		candidates.push(path.join(home, "Library", "Application Support", "glab-cli", "config.yml"));
	} else if (process.platform === "win32") {
		const localAppData = process.env.LOCALAPPDATA ?? path.join(home, "AppData", "Local");
		candidates.push(path.join(localAppData, "glab-cli", "config.yml"));
	}
	return candidates.find(candidate => fs.existsSync(candidate)) ?? candidates[0]!;
}

const AUTH_KEY_TOKEN_ENV_VARS = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"];
/** Env vars glab reads tokens from; they apply to every host glab talks to. */
export const GITLAB_TOKEN_ENV_VARS = ["GITLAB_TOKEN", "GITLAB_ACCESS_TOKEN", "OAUTH_TOKEN"];

/** Memo for {@link resolveCliCacheAuthKey}, recomputed only when token env vars or the config path/mtime change. */
const authKeyMemo = new Map<string, { sig: string; value?: string }>();

function resolveCliCacheAuthKey(
	host: string,
	tokenEnvVars: readonly string[],
	configPath: string,
	configLabel: string,
): string | undefined {
	const tokenParts = tokenEnvVars.flatMap(name => {
		const value = process.env[name];
		return value ? [`${name}:${value}`] : [];
	});
	let configMtimeMs = -1;
	try {
		configMtimeMs = fs.statSync(configPath, { throwIfNoEntry: false })?.mtimeMs ?? -1;
	} catch (err) {
		logger.debug("github cache: failed to stat CLI config for cache identity", { err: String(err) });
	}
	// Env values and paths cannot contain NUL, so the join is unambiguous.
	const sig = [...tokenParts, configPath, configMtimeMs].join("\0");
	const memoKey = `${configLabel}:${host}`;
	const memo = authKeyMemo.get(memoKey);
	if (memo?.sig === sig) return memo.value;

	const parts = [`host:${host}`, ...tokenParts];
	try {
		parts.push(`${configLabel}:${fs.readFileSync(configPath, "utf8")}`);
	} catch (err) {
		if (!isEnoent(err)) {
			logger.debug("github cache: failed to read CLI config for cache identity", { err: String(err) });
		}
	}
	// Any token or a readable config counts as credential material; without it, bypass the cache.
	const value =
		parts.length > 1
			? `${host}:${Bun.hash(parts.map(part => `${part.length}:${part}`).join("|")).toString(36)}`
			: undefined;
	authKeyMemo.set(memoKey, { sig, value });
	return value;
}

/** Fingerprint of the active GitHub CLI credentials (token env vars, hosts.yml) so cache hits never cross accounts. */
export function resolveGithubCacheAuthKey(host: string = defaultGhHost()): string | undefined {
	return resolveCliCacheAuthKey(host, AUTH_KEY_TOKEN_ENV_VARS, path.join(getGhConfigDir(), "hosts.yml"), "hosts");
}

/** GitLab counterpart of {@link resolveGithubCacheAuthKey}: glab token env vars and/or glab's config.yml. */
export function resolveGitlabCacheAuthKey(host: string): string | undefined {
	return resolveCliCacheAuthKey(host, GITLAB_TOKEN_ENV_VARS, getGlabConfigPath(), "glab-config");
}

/**
 * Row identity for a repo: a prefix naming `gh`'s default host is dropped so
 * `github.com/o/r` and `o/r` share a row; under `GH_HOST` an explicit `github.com/`
 * prefix stays, so it never answers with another host's issue.
 */
function normalizeRepo(repo: string, kind?: CacheKind): string {
	const lower = repo.toLowerCase();
	if (kind === "mr" || kind === "mr-diff" || kind === "gl-issue") return lower;
	const ref = parseRepoRef(lower);
	return ref.host && ref.host !== defaultGhHost() ? `${ref.host}/${ref.slug}` : ref.slug;
}

/** GitHub and GitLab forms of a repo named without its forge, for live-row deletes. */
function repoForms(repo: string): [string, string] {
	return [normalizeRepo(repo), normalizeRepo(repo, "mr")];
}

function rowKey(key: RowKeyInput): [string, string, CacheKind, number, number] {
	const { authKey = DEFAULT_CACHE_AUTH_KEY, repo, kind, number, includeComments } = key;
	return [authKey, normalizeRepo(repo, kind), kind, number, includeComments ? 1 : 0];
}

function toView<T>(row: Row, label: string): CachedView<T> | null {
	let payload: ReadonlyPayload<T>;
	try {
		payload = JSON.parse(row.payload) as ReadonlyPayload<T>;
	} catch (err) {
		logger.debug(`github cache: corrupt ${label} row, ignoring`, {
			err: String(err),
			repo: row.repo,
			kind: row.kind,
			number: row.number,
		});
		return null;
	}
	return {
		authKey: row.auth_key,
		repo: row.repo,
		kind: row.kind,
		number: row.number,
		includeComments: row.include_comments === 1,
		fetchedAt: row.fetched_at,
		payload,
		rendered: row.rendered,
		sourceUrl: row.source_url ?? undefined,
		revision: row.revision ?? undefined,
	};
}

/** A live row's stored version: a rewrite changes `fetched_at` and, in most cases, `rowid`. */
interface RowStamp {
	rowid: number;
	fetched_at: number;
	revision: string | null;
}

/**
 * The payload of the decoded copy {@link getCached} last returned, by row identity. The rest of the copy and
 * the stamp of the row it was decoded from hang off the payload in {@link decodedViews}, so warm reads of an
 * unchanged row share one `payload` and `rendered` while some caller holds that payload, and the copy goes
 * when the last one drops it.
 */
const decodedRows = new WeakValueMap<string, object>();
/** Each shared payload's decoded view and its row's stamp; a `WeakMap` value lives exactly as long as its key. */
const decodedViews = new WeakMap<object, { view: CachedView<unknown>; stamp: RowStamp }>();
/** The property under which an object built from a shared decoded copy holds it; see {@link keepSharedCopy}. */
const SHARED_COPY = Symbol("sharedCopy");

/**
 * Keeps a lookup's shared decoded copy alive for as long as `holder`, an object built from it, is reachable.
 * `holder` holds it in an enumerable own property under a private symbol, so a spread of `holder` (such as the
 * router's copy of a handler's resource) holds it too; `JSON.stringify` and structured clones leave it out.
 */
export function keepSharedCopy<T extends object>(holder: T, shared: unknown): T {
	Reflect.set(holder, SHARED_COPY, shared);
	return holder;
}

/**
 * Read a live row. Warm reads of an unchanged row return one shared decoded view while a caller holds its
 * `payload`, so the view is read-only.
 */
export function getCached<T = unknown>(
	repo: string,
	kind: CacheKind,
	number: number,
	includeComments: boolean,
	authKey: string = DEFAULT_CACHE_AUTH_KEY,
): CachedView<T> | null {
	return withDb("read", null, db => {
		const key = rowKey({ repo, kind, number, includeComments, authKey });
		const stamp = db
			.query(`SELECT rowid, fetched_at, revision FROM github_view_cache WHERE ${KEY_WHERE}`)
			.get(...key) as RowStamp | undefined;
		if (!stamp) return null;
		const id = JSON.stringify(key);
		const held = decodedRows.get(id);
		const decoded = held && decodedViews.get(held);
		if (
			decoded &&
			decoded.stamp.rowid === stamp.rowid &&
			decoded.stamp.fetched_at === stamp.fetched_at &&
			decoded.stamp.revision === stamp.revision
		) {
			return decoded.view as CachedView<T>;
		}
		const row = db.query(`SELECT rowid, * FROM github_view_cache WHERE ${KEY_WHERE}`).get(...key) as
			| (Row & { rowid: number })
			| undefined;
		if (!row) return null;
		const view = toView<T>(row, "payload");
		const payload: unknown = view?.payload;
		// A null or primitive payload cannot be held weakly, so its view is returned unshared.
		if (!view || payload === null || typeof payload !== "object") return view;
		decodedRows.set(id, payload);
		decodedViews.set(payload, {
			view,
			stamp: { rowid: row.rowid, fetched_at: row.fetched_at, revision: row.revision ?? null },
		});
		return view;
	});
}

/** Caps a pathological run of distinct snapshots claiming the same millisecond. */
const MAX_GENERATION_ID_STEPS = 1000;

function isSqliteConstraint(err: unknown): boolean {
	if (!(err instanceof Error)) return false;
	const code = (err as { code?: string }).code;
	return (
		code === "SQLITE_CONSTRAINT_PRIMARYKEY" ||
		code === "SQLITE_CONSTRAINT" ||
		err.message.includes("UNIQUE constraint failed")
	);
}

/**
 * Keep one immutable pr-diff generation, addressed by review URLs via `fetchedAt` so a
 * live-row refresh cannot retarget a file index. Re-storing the same snapshot returns its
 * id and restarts its retention clock; a different snapshot on the same millisecond gets
 * the next free id, which the caller must publish. Returns null when the DB is unavailable.
 */
export function retainCachedGeneration<T = unknown>(input: PutCachedInput<T>): number | null {
	return withDb("generation write", null, db => {
		const key = rowKey(input);
		const payloadJson = JSON.stringify(input.payload);
		let fetchedAt = input.fetchedAt ?? Date.now();
		const retainedAt = Date.now();
		for (let step = 0; step < MAX_GENERATION_ID_STEPS; step++, fetchedAt++) {
			const existing = db
				.query(
					`SELECT (payload = ? AND rendered = ?) AS same FROM github_view_cache_generation WHERE ${GENERATION_WHERE}`,
				)
				.get(payloadJson, input.rendered, ...key, fetchedAt) as { same: number } | undefined;
			if (existing?.same === 1) {
				db.query(`UPDATE github_view_cache_generation SET retained_at = ? WHERE ${GENERATION_WHERE}`).run(
					retainedAt,
					...key,
					fetchedAt,
				);
				return fetchedAt;
			}
			if (existing) continue;
			try {
				db.query(
					"INSERT INTO github_view_cache_generation (auth_key, repo, kind, number, include_comments, fetched_at, retained_at, payload, rendered, source_url) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				).run(...key, fetchedAt, retainedAt, payloadJson, input.rendered, input.sourceUrl ?? null);
				protectDbFiles();
				return fetchedAt;
			} catch (err) {
				if (!isSqliteConstraint(err)) throw err;
			}
		}
		logger.debug("github cache: generation id retries exhausted", {
			repo: key[1],
			kind: input.kind,
			number: input.number,
		});
		return null;
	});
}

/** A generation stored by {@link retainCachedGeneration}, with the time it was saved. */
export interface CachedGeneration<T = unknown> extends CachedView<T> {
	retainedAt: number;
}

/** Read a pr-diff generation stored by {@link retainCachedGeneration}. */
export function getCachedGeneration<T = unknown>(
	repo: string,
	kind: CacheKind,
	number: number,
	includeComments: boolean,
	fetchedAt: number,
	authKey: string = DEFAULT_CACHE_AUTH_KEY,
): CachedGeneration<T> | null {
	return withDb("generation read", null, db => {
		const row = db
			.query(`SELECT * FROM github_view_cache_generation WHERE ${GENERATION_WHERE}`)
			.get(...rowKey({ repo, kind, number, includeComments, authKey }), fetchedAt) as
			| (Row & { retained_at: number })
			| undefined;
		const view = row && toView<T>(row, "generation");
		return view ? { ...view, retainedAt: row.retained_at } : null;
	});
}

/** Read a generation under the kill switch and hard TTL (from retention); expired ones are deleted. */
export function getRetainedGeneration<T = unknown>(
	repo: string,
	kind: CacheKind,
	number: number,
	includeComments: boolean,
	fetchedAt: number,
	authKey: string = DEFAULT_CACHE_AUTH_KEY,
	settings?: Settings,
): CachedGeneration<T> | null {
	const ttl = resolveCacheTtl(settings);
	// Pinned-only sessions never enter `getOrFetchView`, so the sweep has to
	// run here too. Disabled lookups sweep as well; they just refuse the read.
	sweepIfDue(ttl.hardMs);
	if (!ttl.enabled) return null;
	const row = getCachedGeneration<T>(repo, kind, number, includeComments, fetchedAt, authKey);
	if (!row || Date.now() - row.retainedAt <= ttl.hardMs) return row;
	withDb("generation delete", undefined, db => {
		const key = rowKey({ repo, kind, number, includeComments, authKey });
		db.query(`DELETE FROM github_view_cache_generation WHERE ${GENERATION_WHERE}`).run(...key, fetchedAt);
	});
	return null;
}

export interface ForgeIndexEntry {
	readonly kind: "pr" | "issue";
	readonly number: number;
	readonly title: string;
	readonly state: string;
	readonly author: string;
	readonly updatedAt: string;
	readonly fetchedAt: number;
}

type ForgeIndexSummary = Omit<ForgeIndexEntry, "fetchedAt">;

const FORGE_INDEX_READ_LIMIT = 200;

function stringField(record: Record<string, unknown>, key: string): string | undefined {
	const value = record[key];
	return typeof value === "string" ? value : undefined;
}

function extractForgeIndexSummary(kind: CacheKind, number: number, payload: unknown): ForgeIndexSummary | null {
	if (kind !== "pr" && kind !== "issue") return null;
	if (payload === null || typeof payload !== "object") return null;
	const record = payload as Record<string, unknown>;
	const title = stringField(record, "title");
	if (title === undefined) return null;
	const author =
		record.author !== null && typeof record.author === "object"
			? stringField(record.author as Record<string, unknown>, "login")
			: stringField(record, "author");
	return {
		kind,
		number,
		title,
		state: stringField(record, "state") ?? "",
		author: author ?? "",
		updatedAt: stringField(record, "updatedAt") ?? stringField(record, "updated_at") ?? "",
	};
}

function upsertForgeIndexRows(
	db: Database,
	authKey: string,
	normalizedRepo: string,
	entries: readonly ForgeIndexSummary[],
	fetchedAt: number,
): void {
	const stmt = db.query(
		"INSERT OR REPLACE INTO github_forge_index (auth_key, repo, kind, number, title, state, author, updated_at, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
	);
	db.transaction(() => {
		for (const e of entries) {
			stmt.run(authKey, normalizedRepo, e.kind, e.number, e.title, e.state, e.author, e.updatedAt, fetchedAt);
		}
	})();
}

/** Cached PR/issue summaries for autocomplete, newest-updated first; `[]` when `authKey === null` or no DB. */
export function readForgeIndexSync(repo: string, authKey?: string | null): ForgeIndexEntry[] {
	if (authKey === null) return [];
	return withDb("forge index read", [], db => {
		const query = db.query(
			"SELECT kind, number, title, state, author, updated_at AS updatedAt, fetched_at AS fetchedAt FROM github_forge_index WHERE auth_key = ? AND repo = ? ORDER BY updated_at DESC, number DESC LIMIT ?",
		);
		return query.all(
			authKey ?? DEFAULT_CACHE_AUTH_KEY,
			normalizeRepo(repo),
			FORGE_INDEX_READ_LIMIT,
		) as ForgeIndexEntry[];
	});
}

/** Latest `fetched_at` of a repo's forge index; `null` when empty, unavailable, or `authKey === null`. */
export function getForgeIndexFreshnessSync(repo: string, authKey?: string | null): number | null {
	if (authKey === null) return null;
	return withDb("forge index freshness read", null, db => {
		const row = db
			.query("SELECT MAX(fetched_at) AS latest FROM github_forge_index WHERE auth_key = ? AND repo = ?")
			.get(authKey ?? DEFAULT_CACHE_AUTH_KEY, normalizeRepo(repo)) as { latest: number | null } | undefined;
		return typeof row?.latest === "number" ? row.latest : null;
	});
}

/** Upsert PR/issue summaries in one transaction; no-op when `authKey === null` or `entries` is empty. */
export function upsertForgeIndex(repo: string, entries: readonly ForgeIndexSummary[], authKey?: string | null): void {
	if (authKey === null || entries.length === 0) return;
	withDb("forge index write", undefined, db => {
		upsertForgeIndexRows(db, authKey ?? DEFAULT_CACHE_AUTH_KEY, normalizeRepo(repo), entries, Date.now());
		protectDbFiles();
	});
}

export function putCached<T = unknown>(input: PutCachedInput<T>): void {
	withDb("write", undefined, db => {
		const key = rowKey(input);
		const fetchedAt = input.fetchedAt ?? Date.now();
		db.query(
			"INSERT OR REPLACE INTO github_view_cache (auth_key, repo, kind, number, include_comments, fetched_at, payload, rendered, source_url, revision) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
		).run(
			...key,
			fetchedAt,
			JSON.stringify(input.payload),
			input.rendered,
			input.sourceUrl ?? null,
			input.revision ?? null,
		);
		decodedRows.delete(JSON.stringify(key));
		const summary = extractForgeIndexSummary(input.kind, input.number, input.payload);
		if (summary) upsertForgeIndexRows(db, key[0], key[1], [summary], fetchedAt);
		protectDbFiles();
	});
}

/** Bump the invalidation epoch and forget every decoded row, then run a best-effort delete. */
function invalidateRows(action: string, fn: (db: Database) => void): void {
	invalidationEpoch++;
	decodedRows.clear();
	withDb(action, undefined, fn);
}

/**
 * Drop live rows and the autocomplete index entry for an issue/PR number across auth keys and kinds (narrowed to
 * `repo` when given), so a renamed or closed item never resurfaces with its old title or state.
 */
export function invalidateAllForNumber(number: number, repo?: string): void {
	invalidateRows("invalidateAllForNumber", db => {
		if (repo === undefined) {
			db.query("DELETE FROM github_view_cache WHERE number = ?").run(number);
			db.query("DELETE FROM github_forge_index WHERE number = ?").run(number);
			return;
		}
		const [ghRepo, glRepo] = repoForms(repo);
		db.query("DELETE FROM github_view_cache WHERE number = ? AND repo IN (?, ?)").run(number, ghRepo, glRepo);
		db.query("DELETE FROM github_forge_index WHERE number = ? AND repo = ?").run(number, ghRepo);
	});
}

/** Drop every cached row. Test helper. */
export function clearAll(): void {
	invalidateRows("clear", db => {
		for (const [table] of TABLE_RETENTION) db.query(`DELETE FROM ${table}`).run();
	});
}

/** Drop every live row for a repo, or all rows when unknown: over-invalidation for mutations naming no PR. */
export function invalidateAllForRepo(repo?: string): void {
	invalidateRows("invalidateAllForRepo", db => {
		if (repo === undefined) {
			db.query("DELETE FROM github_view_cache").run();
			db.query("DELETE FROM github_forge_index").run();
			return;
		}
		const [ghRepo, glRepo] = repoForms(repo);
		db.query("DELETE FROM github_view_cache WHERE repo IN (?, ?)").run(ghRepo, glRepo);
		db.query("DELETE FROM github_forge_index WHERE repo = ?").run(ghRepo);
	});
}

/** Drop live PR rows after a push, leaving issues and retained snapshots alone. */
export function invalidatePullRequestsForRepo(repo: string): void {
	invalidateRows("invalidatePullRequestsForRepo", db => {
		const [ghRepo, glRepo] = repoForms(repo);
		db.query(
			"DELETE FROM github_view_cache WHERE (repo = ? AND kind IN ('pr', 'pr-diff')) OR (repo = ? AND kind IN ('mr', 'mr-diff'))",
		).run(ghRepo, glRepo);
		db.query("DELETE FROM github_forge_index WHERE repo = ? AND kind = 'pr'").run(ghRepo);
	});
}

/** Close and forget the connection so the next access reopens (possibly at a different DB path). */
export function resetForTests(): void {
	invalidationEpoch++;
	decodedRows.clear();
	try {
		cachedDb?.close();
	} catch {
		// Closing failures are non-fatal.
	}
	cachedDb = null;
	openAttempted = false;
	lastSweepAt = 0;
	authKeyMemo.clear();
}

export type FreshResult<T> = Pick<CachedView<T>, "rendered" | "sourceUrl" | "payload">;

export interface CacheLookupOptions<T> extends Omit<RowKeyInput, "authKey"> {
	/** Credential namespace for rows: omit only in storage tests; `null` bypasses the persistent cache. */
	authKey?: string | null;
	/** The caller's signal: an abort ends only this call's wait; a shared fetch aborts once every waiter has left. */
	signal?: AbortSignal;
	/** Live view; a shared lookup calls it with the lookup's own signal, so it must use only the signal it is given. */
	fetchFresh: (signal?: AbortSignal) => Promise<FreshResult<T>>;
	/** Live key identifying both the base and head revisions of a diff; same signal rule as `fetchFresh`. */
	fetchRevision?: (signal?: AbortSignal) => Promise<string | undefined>;
	settings?: Settings | undefined;
	now?: number;
}

export type CacheStatus = "miss" | "fresh" | "refreshed" | "stale" | "disabled";

export interface CacheLookupResult<T> extends FreshResult<T> {
	status: CacheStatus;
	fetchedAt: number;
}

export function resolveCacheTtl(settings?: Settings): { softMs: number; hardMs: number; enabled: boolean } {
	const softSec = settings ? cfgGithubCacheSoftTtlSec.get(settings) : cfgGithubCacheSoftTtlSec.default;
	const hardSec = settings ? cfgGithubCacheHardTtlSec.get(settings) : cfgGithubCacheHardTtlSec.default;
	return {
		softMs: Math.max(0, softSec) * 1000,
		hardMs: Math.max(0, hardSec) * 1000,
		enabled: settings ? cfgGithubCacheEnabled.get(settings) : cfgGithubCacheEnabled.default,
	};
}

/** Live diff revision, or undefined when the probe cannot identify one (aborts still throw). */
async function probeRevision<T>(options: CacheLookupOptions<T>, signal?: AbortSignal): Promise<string | undefined> {
	try {
		return await options.fetchRevision?.(signal);
	} catch (err) {
		if (err instanceof ToolAbortError) throw err;
		logger.debug("github cache: diff revision probe failed; fetching live without cache", {
			err: String(err),
			repo: options.repo,
			kind: options.kind,
			number: options.number,
		});
		return undefined;
	}
}

/**
 * A shared lookup's fetch, run with the lookup's signal (never a caller's), which aborts once every waiter has
 * left. An aborted fetch stores nothing, even when `fetchFresh` ignored the signal and answered.
 */
async function fetchAndStore<T>(
	options: CacheLookupOptions<T>,
	authKey: string,
	status: "miss" | "refreshed",
	signal: AbortSignal,
	revision?: string,
): Promise<CacheLookupResult<T>> {
	const epoch = invalidationEpoch;
	const fresh = await options.fetchFresh(signal);
	throwIfAborted(signal);
	const fetchedAt = Date.now();
	// The revision must bracket the separately fetched patch before it can be
	// reused or pinned as the current review snapshot.
	let store = true;
	if (revision !== undefined) {
		const after = await probeRevision(options, signal);
		throwIfAborted(signal);
		if (after === undefined) store = false;
		else if (after !== revision) throw new Error("Diff revision changed while fetching; try again.");
	}
	if (store && epoch === invalidationEpoch) {
		const { repo, kind, number, includeComments } = options;
		const { payload, rendered, sourceUrl } = fresh;
		putCached({ authKey, repo, kind, number, includeComments, payload, rendered, sourceUrl, fetchedAt, revision });
	}
	return { ...fresh, status, fetchedAt };
}

/** Soft TTL for open issues/PRs: they can be merged, closed or reopened at any moment, often by the agent itself. */
const OPEN_STATE_SOFT_TTL_MS = 15_000;

/** Whether `payload` is an open issue/PR view, whose state can still change. */
function isOpenView(kind: CacheKind, payload: unknown): boolean {
	const state = payload !== null && typeof payload === "object" && "state" in payload ? payload.state : undefined;
	if (typeof state !== "string") return false;
	if (kind === "issue" || kind === "pr") return state.toUpperCase() === "OPEN";
	if (kind === "mr" || kind === "gl-issue") return state.toLowerCase() === "opened";
	return false;
}

function fromCache<T>(cached: CachedView<T>, status: CacheStatus): CacheLookupResult<T> {
	const { rendered, sourceUrl, payload, fetchedAt } = cached;
	return { rendered, sourceUrl, payload, status, fetchedAt };
}

/** A shared lookup in flight: its fetch's controller, and how many callers wait on it. */
interface InflightLookup {
	promise: Promise<CacheLookupResult<unknown>>;
	controller: AbortController;
	waiters: number;
}

/**
 * Lookups in flight by row identity, invalidation epoch and probed diff revision; each leaves when it settles
 * or when its last waiter aborts.
 */
const inflightLookups = new Map<string, InflightLookup>();

/**
 * Join the row's lookup in flight, or start one with `start`, which must use only the signal it is given.
 * The caller's signal ends only its own wait: the lookup goes on for the other waiters, and once every waiter
 * has left, its fetch is aborted and the next call starts a new one.
 */
async function sharedLookup<T>(
	options: CacheLookupOptions<T>,
	authKey: string,
	revision: string,
	start: (signal: AbortSignal) => Promise<CacheLookupResult<T>>,
): Promise<CacheLookupResult<T>> {
	throwIfAborted(options.signal);
	const id = JSON.stringify([...rowKey({ ...options, authKey }), invalidationEpoch, revision]);
	let lookup = inflightLookups.get(id);
	if (!lookup) {
		const controller = new AbortController();
		const started: InflightLookup = { promise: start(controller.signal), controller, waiters: 0 };
		const settled = () => {
			if (inflightLookups.get(id) === started) inflightLookups.delete(id);
		};
		void started.promise.then(settled, settled);
		inflightLookups.set(id, started);
		lookup = started;
	}
	// Counted before any await, so a caller that joins while another leaves keeps the fetch going.
	lookup.waiters += 1;
	try {
		return await untilAborted(options.signal, lookup.promise as Promise<CacheLookupResult<T>>);
	} catch (err) {
		// An aborted caller leaves a lookup still in flight; the last one to leave aborts its fetch.
		if (options.signal?.aborted && inflightLookups.get(id) === lookup && --lookup.waiters === 0) {
			inflightLookups.delete(id);
			lookup.controller.abort();
		}
		throwIfAborted(options.signal);
		throw err;
	}
}

export async function getOrFetchView<T>(options: CacheLookupOptions<T>): Promise<CacheLookupResult<T>> {
	const ttl = resolveCacheTtl(options.settings);
	const now = options.now ?? Date.now();
	const authKey = options.authKey === undefined ? DEFAULT_CACHE_AUTH_KEY : options.authKey;

	if (!ttl.enabled || authKey === null) {
		return { ...(await options.fetchFresh(options.signal)), status: "disabled", fetchedAt: now };
	}

	// Enforce the *configured* hard TTL against on-disk rows.
	sweepIfDue(ttl.hardMs);

	const { repo, kind, number, includeComments } = options;
	const dropCached = () =>
		invalidateRows("invalidate", db => {
			db.query(`DELETE FROM github_view_cache WHERE ${KEY_WHERE}`).run(...rowKey({ ...options, authKey }));
		});

	if ((kind === "pr-diff" || kind === "mr-diff") && options.fetchRevision) {
		const revision = await probeRevision(options, options.signal);
		if (revision === undefined) {
			return sharedLookup(options, authKey, "", async signal => ({
				...(await options.fetchFresh(signal)),
				status: "miss",
				fetchedAt: Date.now(),
			}));
		}
		let cached = getCached<T>(repo, kind, number, includeComments, authKey);
		if (cached && (options.now ?? Date.now()) - cached.fetchedAt > ttl.hardMs) {
			dropCached();
			cached = null;
		}
		if (cached?.revision === revision) return fromCache(cached, "fresh");
		const status = cached ? "refreshed" : "miss";
		return sharedLookup(options, authKey, revision, signal =>
			fetchAndStore(options, authKey, status, signal, revision),
		);
	}

	const cached = getCached<T>(repo, kind, number, includeComments, authKey);
	if (cached) {
		const age = now - cached.fetchedAt;
		const softMs = isOpenView(kind, cached.payload) ? Math.min(ttl.softMs, OPEN_STATE_SOFT_TTL_MS) : ttl.softMs;
		if (age > ttl.hardMs) {
			// Drop eagerly so the on-disk exposure window stays bounded even if the fetch fails.
			dropCached();
		} else if (age <= softMs) {
			return fromCache(cached, "fresh");
		} else {
			return sharedLookup(options, authKey, "", async signal => {
				try {
					return await fetchAndStore(options, authKey, "refreshed", signal);
				} catch (err) {
					if (err instanceof ToolAbortError) throw err;
					logger.debug("github cache: synchronous refresh failed; returning stale view", {
						err: String(err),
						repo,
						kind,
						number,
					});
					return fromCache(cached, "stale");
				}
			});
		}
	}

	return sharedLookup(options, authKey, "", signal => fetchAndStore(options, authKey, "miss", signal));
}

/** Human-friendly freshness note for protocol-handler `notes[]` rendering. */
export function formatFreshnessNote(status: CacheStatus, fetchedAtMs: number, now: number = Date.now()): string {
	if (status === "miss" || status === "refreshed") return "Fetched live";
	if (status === "disabled") return "Cache disabled; fetched live";
	const ageSec = Math.max(0, Math.round((now - fetchedAtMs) / 1000));
	const human =
		ageSec < 60
			? `${ageSec}s ago`
			: ageSec < 3600
				? `${Math.round(ageSec / 60)}m ago`
				: `${Math.round(ageSec / 3600)}h ago`;
	if (status === "stale") return `WARNING: showing cached content from ${human}; live refresh failed`;
	return `Cached: ${human}`;
}
