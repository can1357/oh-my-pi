/** `always-ask-cached` grants: per-conversation memory plus `approval-cache.db`, which only recording creates. */
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ToolTier } from "@oh-my-pi/pi-agent-core";
import {
	getAgentDir,
	isUnresolvableEquivalentPath,
	logger,
	resolveEquivalentPath,
	type UnresolvableEquivalentPath,
} from "@oh-my-pi/pi-utils";

export const APPROVAL_CACHE_FILENAME = "approval-cache.db";

/** `busy_timeout` for two instances writing at once. */
const BUSY_TIMEOUT_MS = 5000;

const OPEN_OPTIONS = {
	read: { readonly: true },
	write: { create: true },
	clear: { readwrite: true },
} as const;

/** Grant key pinning the capability tier it authorized, so a read grant never lets a write through. */
export function approvalGrantKey(capability: ToolTier, subject: string): string {
	return `${capability}\0${subject}`;
}

/** Read surface shared by the resolver's checks: which of `keys` any tier holds. */
export interface ApprovalGrantStore {
	present(keys: readonly string[]): ReadonlySet<string>;
}

/** Where a grant lives: this conversation's memory (`session`) or the shared database (`global`). */
export type ApprovalTier = "session" | "global";

/** SQLite grant store for one agent directory. */
export class ApprovalCache implements ApprovalGrantStore {
	readonly filePath: string;

	constructor(agentDir: string) {
		this.filePath = path.join(agentDir, APPROVAL_CACHE_FILENAME);
	}

	#use<T>(action: keyof typeof OPEN_OPTIONS, run: (db: Database) => T): T | undefined {
		let db: Database | undefined;
		try {
			if (action === "write") fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
			db = new Database(this.filePath, OPEN_OPTIONS[action]);
			if (action !== "read") db.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
			return run(db);
		} catch (err) {
			// A missing database only matters when recording: checks and clears have nothing to do.
			if (db || action === "write") {
				const log = action === "read" ? logger.debug : logger.warn;
				log(`approval cache: ${action} failed`, { err: String(err), path: this.filePath });
			}
			return undefined;
		} finally {
			db?.close();
		}
	}

	present(keys: readonly string[]): ReadonlySet<string> {
		if (keys.length === 0) return new Set();
		const rows = this.#use("read", db =>
			db
				.query<{ key: string }, string[]>(`SELECT key FROM grants WHERE key IN (${keys.map(() => "?").join(",")})`)
				.all(...keys),
		);
		return new Set(rows?.map(row => row.key));
	}

	record(key: string, tool: string): void {
		this.#use("write", db => {
			db.run(
				"CREATE TABLE IF NOT EXISTS grants (key TEXT PRIMARY KEY, tool TEXT NOT NULL, approved_at TEXT NOT NULL)",
			);
			db.query("INSERT INTO grants (key, tool, approved_at) VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING").run(
				key,
				tool,
				new Date().toISOString(),
			);
		});
	}

	/** Delete every remembered grant; a missing database has nothing to forget. */
	clear(): void {
		this.#use("clear", db => db.run("DELETE FROM grants"));
	}
}

/** One conversation's session tier plus its agent directory's database. */
export class ApprovalGrants implements ApprovalGrantStore {
	constructor(
		readonly session: Set<string>,
		readonly global: ApprovalCache,
	) {}

	present(keys: readonly string[]): ReadonlySet<string> {
		const found = new Set(keys.filter(key => this.session.has(key)));
		for (const key of this.global.present(keys.filter(key => !found.has(key)))) found.add(key);
		return found;
	}

	record(key: string, tool: string, tier: ApprovalTier): void {
		if (tier === "global") this.global.record(key, tool);
		else this.session.add(key);
	}
}

function caseFold(resolved: string): string {
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Cache key for a filesystem target: absolute, symlinks resolved (through the deepest existing
 * ancestor for a path that does not exist yet, following a final symlink whose target does not exist
 * yet to where the write would create it), case-folded on Windows.
 *
 * A path with no physical destination — a symlink cycle, a chain past the hop limit, a link that runs
 * past a missing directory, or a path that cannot be read — returns the {@link UnresolvableEquivalentPath}
 * itself. That value is not a grant key: two such targets must not approve each other, and the sentinel
 * is not passed through `path.resolve` (which would cancel its `..` segments into a real path). Callers
 * that only allow a call when its key sits inside an approved folder therefore fail closed on it, and
 * callers that record grants skip it so the prompt stays per-call.
 */
export function approvalCacheKeyForPath(target: string): string | UnresolvableEquivalentPath {
	const resolved = resolveEquivalentPath(target, { throughMissing: true });
	if (isUnresolvableEquivalentPath(resolved)) return resolved;
	return caseFold(resolved);
}

/** Whether `target` has a physical destination that a remembered grant may name. */
export function isRememberableApprovalPath(target: unknown): target is string {
	return typeof target === "string" && !isUnresolvableEquivalentPath(target);
}

/**
 * The directory key as a string, for a directory the caller knows exists.
 *
 * {@link approvalDirectoryKey} also returns the unresolvable sentinel, and a test that builds a grant
 * for a real directory cannot pass that union where a grant key is read as text. This throws instead of
 * silently stringifying the sentinel into a key every unresolvable directory would share.
 */
export function rememberableDirectoryKey(directory: string): string {
	const key = approvalDirectoryKey(directory);
	if (!isRememberableApprovalPath(key)) {
		throw new Error(`No physical directory to grant: ${directory}`);
	}
	return key;
}

/**
 * Cache key for a directory grant: {@link approvalCacheKeyForPath} plus a trailing separator.
 * A directory with no physical destination returns the sentinel's own text. That text contains `..`,
 * so it is inside no folder a caller compares, and grant recording skips any target that is not a path.
 */
export function approvalDirectoryKey(directory: string): string | UnresolvableEquivalentPath {
	const key = approvalCacheKeyForPath(directory);
	// A directory that cannot be resolved is not a folder. Returning its text would let a trailing
	// separator (or a `tree` prefix a caller adds later) slip past the sentinel check and become a
	// grant key shared by every unresolvable directory. The object itself is what callers exclude.
	if (!isRememberableApprovalPath(key)) return key;
	return key.endsWith(path.sep) ? key : `${key}${path.sep}`;
}

/** One agent directory's database plus its session tiers by conversation id. */
type DirTiers = { cache: ApprovalCache; sessions: Map<string, Set<string>> };
const tiersByDir = new Map<string, DirTiers>();

function dirTiers(agentDir: string): DirTiers {
	const resolved = path.resolve(agentDir);
	const dirKey = caseFold(resolved);
	let tiers = tiersByDir.get(dirKey);
	if (!tiers) {
		tiers = { cache: new ApprovalCache(resolved), sessions: new Map() };
		tiersByDir.set(dirKey, tiers);
	}
	return tiers;
}

/** Grants for one conversation; without a `sessionId` the session tier is a fresh, unshared store. */
export function getApprovalGrants(agentDir: string = getAgentDir(), sessionId?: string): ApprovalGrants {
	const { cache, sessions } = dirTiers(agentDir);
	if (sessionId === undefined) return new ApprovalGrants(new Set(), cache);
	let session = sessions.get(sessionId);
	if (!session) {
		session = new Set();
		sessions.set(sessionId, session);
	}
	return new ApprovalGrants(session, cache);
}

/** Forget every remembered approval under an agent directory: the database and every session tier. */
export function clearApprovalGrants(agentDir: string = getAgentDir()): void {
	const { cache, sessions } = dirTiers(agentDir);
	for (const session of sessions.values()) session.clear();
	cache.clear();
}
