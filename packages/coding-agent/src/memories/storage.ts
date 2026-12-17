import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import type { VcsRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import {
	initializeSqliteSchema,
	isEnotdir,
	isSqliteBusyError,
	logger,
	resolveEquivalentPath,
	standardizeProjectPath,
} from "@oh-my-pi/pi-utils";

export interface MemoryThread {
	id: string;
	updatedAt: number;
	rolloutPath: string;
	cwd: string;
	sourceKind: string;
}

export interface MemoryScopeMove {
	from: string;
	to: string;
	source: string;
	fromSyntheticScope?: boolean;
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
 * Fold a project cwd into its memory scope key.
 *
 * Memory belongs to the repository, not to one checkout: a linked git worktree
 * and every directory inside it map to the same path under the repository's
 * primary checkout, so all checkouts of one repository read, feed and
 * consolidate one memory, the way Hindsight names its project. A bare
 * repository's worktrees map under the bare repository itself. Everything else
 * keeps its cwd: plain checkouts, submodules, jj workspaces, other directories,
 * removed worktrees and any other directory that is gone, any directory the
 * repository does not confirm as one of its worktrees, and any worktree folder
 * whose counterpart is not a folder of the primary checkout itself (another
 * checkout or repository is kept there). A thread recorded while its worktree
 * existed already carries the primary path, and {@link upsertThreads} keeps it
 * there once the worktree is gone.
 *
 * The re-rooted path is spelled the way a session in the primary checkout spells its cwd ({@link standardizeProjectPath}:
 * on macOS `/tmp/app` for `/private/tmp/app`, on Windows long names for 8.3 aliases), because a repository records the
 * resolved path of its primary checkout, while the process directory of a session there is standardized. Nothing else is
 * rewritten: a cwd keeps the spelling it was given, so the memory of a project reached through a symlink stays where it is,
 * and its worktrees, which map onto the resolved path the repository recorded, do not share it.
 *
 * On win32 the key is also folded: separators to `\` and case to lower.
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
 *
 * Separators drift the same way: a session keeps the cwd it was created with
 * (an embedding may hand over `C:/repos/app`), while a re-rooted worktree path
 * comes out of `path.resolve` as `C:\repos\app`, and `encodeProjectPath` maps
 * both separators to one memory root. Keys that differ only by separator would
 * split that root across two scopes in the same way, so the key uses the
 * separator `path.resolve` gives.
 */
export function normalizeScopeCwd(cwd: string, platform: NodeJS.Platform = process.platform): string {
	const scope = primaryCheckoutPath(cwd, platform) ?? cwd;
	return platform === "win32" ? scope.replaceAll("/", "\\").toLowerCase() : scope;
}

/**
 * The repository around `dir`, the nearest one of either kind (a git directory stops the search), or `undefined` when there
 * is none or when the answer depends on how `dir` is read. The detector finds a path's git repository by where the path
 * leads, as git does, but finds its jj workspace along the path as spelled: a link into a workspace kept in a worktree
 * (`<worktree>/service` -> `<worktree>/jj/service`) is a folder of the worktree as spelled and a folder of the workspace as
 * resolved. Such a path belongs to no repository here, so it keeps its own scope. Both readings are asked of the detector:
 * what owns a path stays its decision, and the one comparison made here is whether the two name the same root. The answer
 * is the one for the path as spelled, which is what a prefix and a key are made of.
 */
function ownerOf(dir: string): VcsRepo | undefined {
	const spelled = vcs.repo(dir, { gitDirs: true });
	if (!spelled) return undefined;
	const resolved = resolveEquivalentPath(dir, { throughMissing: true });
	// No link on the way: there is only one reading.
	if (resolved === path.resolve(dir)) return spelled;
	const there = vcs.repo(resolved, { gitDirs: true });
	return there && resolveEquivalentPath(there.root()) === resolveEquivalentPath(spelled.root()) ? spelled : undefined;
}

/**
 * The folder of the primary checkout that `prefix` names, spelled like a session there. macOS volumes are commonly
 * case-insensitive: the worktree's `docs` and the primary checkout's `Docs` are one folder, but two SQLite keys. Read the
 * directory entries to adopt the destination's casing without resolving symlinks. A case-sensitive volume has no such
 * alias (`existsSync` rejects the differently-cased spelling), so it keeps every component as spelled; a missing suffix
 * keeps its spelling too, after any existing ancestors have been matched.
 */
function primaryFolderPath(primaryRoot: string, prefix: string, platform: NodeJS.Platform): string {
	const root = standardizeProjectPath(primaryRoot, platform);
	if (platform !== "darwin") return path.resolve(root, prefix);
	const components = prefix.split("/").filter(Boolean);
	const spelling: string[] = [];
	let current = primaryRoot;
	for (let index = 0; index < components.length; index++) {
		const component = components[index];
		let entries: string[];
		try {
			entries = fs.readdirSync(current);
		} catch (error) {
			if (!isEnotdir(error)) throw error;
			// Another branch has a regular file here. Like a missing component, it
			// cannot provide casing for the remaining suffix, but it does not break sharing.
			spelling.push(...components.slice(index));
			break;
		}
		let match = entries.find(entry => entry === component);
		if (match === undefined && fs.existsSync(path.join(current, component))) {
			const matches = entries.filter(entry => entry.toLowerCase() === component.toLowerCase());
			if (matches.length === 1) match = matches[0];
		}
		if (match === undefined) {
			spelling.push(...components.slice(index));
			break;
		}
		spelling.push(match);
		current = path.join(current, match);
	}
	return path.resolve(root, ...spelling);
}

/**
 * `cwd` re-rooted under its repository's primary checkout, or `undefined` when it keeps its own scope. Discovery accepts any
 * `.git` pointer, so the repository has to confirm the worktree: it lists it (`registered`). And one rule decides both
 * ends: a path belongs to the nearest repository around it ({@link ownerOf}: of either kind, a git directory stopping the
 * search, the same one whether the path is read as spelled or resolved through its links). The cwd has to belong to a
 * worktree of the repository, and the folder it lands on to the primary checkout itself of the same Git repository (the
 * same resolved common directory, not merely a checkout rooted at the primary path: an independent checkout can keep its
 * `.git` inside a bare repository's directory). So whatever is kept inside a worktree (a bare repository, a checkout, a
 * submodule, a jj workspace) is a repository of its own, and so is whatever the primary checkout, or a bare repository's
 * directory, keeps there, another worktree of the repository or a copy of one included: they map onto the primary checkout,
 * or keep their own path, themselves. jj workspaces are not re-rooted: the natives expose nothing that confirms a workspace
 * belongs to its repository. The result is a path of the primary checkout itself, which is never re-rooted, so it is its own
 * scope, as a scope key has to be: it is normalized again wherever it is read back (thread rows, job keys). It is spelled
 * like the cwd of a session in the primary checkout (see {@link normalizeScopeCwd}).
 */
function primaryCheckoutPath(cwd: string, platform: NodeJS.Platform): string | undefined {
	// Only an absolute path that exists is re-rooted. Discovery reads a relative path against the process cwd, and walks up
	// from a directory that is gone to whatever encloses its path, which can be another repository's worktree: such a cwd
	// keeps itself, an empty one too (a session file without a header cwd). Only the cwd has to exist: the primary checkout
	// may lack the folder it lands on, a package only the worktree has.
	if (!path.isAbsolute(cwd) || !fs.existsSync(cwd)) return undefined;
	try {
		// An embedding may spell any component of a Windows cwd with its 8.3 alias. Expand
		// those before deriving the transferable prefix, not just in the destination root.
		const source = platform === "win32" ? standardizeProjectPath(cwd, platform) : cwd;
		const git = ownerOf(source)?.asGit();
		const linked = git?.linkedWorktree();
		if (!git || !linked?.registered) return undefined;
		// No prefix when cwd was reached through a symlink out of the checkout's own path.
		const prefix = git.prefixOf(source);
		if (prefix === null) return undefined;
		const destination = ownerOf(path.resolve(linked.primaryRoot, prefix))?.asGit();
		if (
			!destination ||
			path.resolve(destination.info().repoRoot) !== path.resolve(linked.primaryRoot) ||
			resolveEquivalentPath(destination.info().commonDir) !== resolveEquivalentPath(git.info().commonDir)
		) {
			return undefined;
		}
		return primaryFolderPath(linked.primaryRoot, prefix, platform);
	} catch (error) {
		// A `.git` pointer that cannot be read (or is not UTF-8) makes discovery throw: the cwd keeps its own scope.
		logger.debug("Memory scope kept the cwd: its repository could not be confirmed", { cwd, error: String(error) });
		return undefined;
	}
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
	source_cwd TEXT,
	source_common_dir TEXT
);

CREATE TABLE IF NOT EXISTS lesson_migrations (
	source_scope TEXT NOT NULL,
	target_scope TEXT NOT NULL,
	source_cwd TEXT NOT NULL,
	PRIMARY KEY (source_scope, target_scope)
);

CREATE TABLE IF NOT EXISTS lesson_migration_generations (
	scope TEXT PRIMARY KEY,
	generation INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS learned_captures (
	cwd TEXT NOT NULL,
	source_cwd TEXT PRIMARY KEY,
	source_common_dir TEXT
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

export function openMemoryDb(dbPath: string): Database {
	const db = new Database(dbPath);
	try {
		// Install the busy handler BEFORE any lock-taking statement. See #2421.
		db.exec("PRAGMA busy_timeout = 5000");
		for (let attempt = 0; ; attempt++) {
			try {
				db.run("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;");
				initializeSqliteSchema(db, () => {
					db.exec(MEMORY_SCHEMA);
					const columns = db.prepare<{ name: string }, []>("PRAGMA table_info(threads)").all();
					if (!columns.some(column => column.name === "source_cwd")) {
						db.run("ALTER TABLE threads ADD COLUMN source_cwd TEXT");
					}
					if (!columns.some(column => column.name === "source_common_dir")) {
						db.run("ALTER TABLE threads ADD COLUMN source_common_dir TEXT");
					}
				});
				break;
			} catch (error) {
				// Journal-mode changes can report BUSY immediately while another process
				// initializes the same file, despite the connection's busy timeout.
				if (!isSqliteBusyError(error) || attempt >= 50) throw error;
				Bun.sleepSync(100);
			}
		}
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
 * the consolidation job is keyed by `global:<cwd>`. Rows filed under a legacy worktree cwd are re-keyed first: otherwise
 * the scoped deletes miss them, and the next startup's re-key pass would move their threads and extracted outputs back
 * into the scope that was just cleared.
 */
export function clearMemoryData(db: Database, cwd: string): MemoryScopeMove[] {
	rekeyStoredThreads(db);
	const scope = normalizeScopeCwd(cwd);
	const clear = db.transaction(() => {
		db.prepare("DELETE FROM stage1_outputs WHERE thread_id IN (SELECT id FROM threads WHERE cwd = ?)").run(scope);
		db.prepare("DELETE FROM jobs WHERE kind = ? AND job_key IN (SELECT id FROM threads WHERE cwd = ?)").run(
			STAGE1_KIND,
			scope,
		);
		db.prepare("DELETE FROM jobs WHERE kind = ? AND job_key = ?").run(GLOBAL_KIND, globalJobKey(cwd));
		db.prepare("DELETE FROM threads WHERE cwd = ?").run(scope);
		db.prepare("DELETE FROM learned_captures WHERE cwd = ?").run(scope);
	});
	clear();
	return listPendingLessonMigrations(db);
}

/**
 * Record threads under their project scope ({@link normalizeScopeCwd} of the cwd their session header names). A thread
 * whose directory is gone keeps the scope it was filed under, and a thread that moves into another scope marks that
 * scope's consolidation dirty: for its extracted output, or for a consolidation still pending under the scope it left.
 */
export function upsertThreads(db: Database, threads: MemoryThread[]): MemoryScopeMove[] {
	if (threads.length === 0) return [];
	const stmt = db.prepare(`
INSERT INTO threads (id, updated_at, rollout_path, cwd, source_kind, source_cwd, source_common_dir)
VALUES (?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET
	updated_at = excluded.updated_at,
	rollout_path = excluded.rollout_path,
	cwd = excluded.cwd,
	source_kind = excluded.source_kind,
	source_cwd = excluded.source_cwd,
	source_common_dir = excluded.source_common_dir
`);
	const stored = db.prepare<
		{ cwd: string; sourceCwd: string | null; sourceCommonDir: string | null; sourceUpdatedAt: number | null },
		[string]
	>(`
SELECT t.cwd AS cwd, t.source_cwd AS sourceCwd, t.source_common_dir AS sourceCommonDir, o.source_updated_at AS sourceUpdatedAt
FROM threads t LEFT JOIN stage1_outputs o ON o.thread_id = t.id
WHERE t.id = ?
`);
	// The sessions of one folder share their cwd: resolve each distinct one once, not per thread.
	const scopes = new Map<string, string>();
	const commonDirs = new Map<string, string | null>();
	const previousCommonDirs = new Map<MemoryScopeMove, string | null>();
	const scopeMoves: MemoryScopeMove[] = [];
	const tx = db.transaction((rows: MemoryThread[]) => {
		for (const row of rows) {
			let scope = scopes.get(row.cwd);
			if (scope === undefined) {
				scope = normalizeScopeCwd(row.cwd);
				scopes.set(row.cwd, scope);
				commonDirs.set(row.cwd, commonDirOf(row.cwd) ?? null);
			}
			const before = stored.get(row.id);
			// The directory the thread recorded is gone (a worktree removed after its sessions were filed under the primary
			// checkout), so it cannot be re-rooted any more. That is no evidence that the thread changed projects: it keeps the
			// scope it was filed under. A directory that exists is a project of its own, as after a session's `/move`.
			const filedUnder = before && before.cwd !== scope && !fs.existsSync(row.cwd) ? before.cwd : scope;
			// An extracted output that moves into another scope (a worktree's rows re-keyed onto the primary checkout)
			// now belongs to that scope's consolidation, which nothing else marks dirty: the output is not re-extracted.
			// A scope's consolidation that is still pending moves too, even when no output survives (a stage-1 no_output
			// queues an empty-input cleanup under the old key).
			const movedWork =
				before && before.cwd !== filedUnder
					? (before.sourceUpdatedAt ?? pendingScopeConsolidation(db, before.cwd) ?? null)
					: null;
			if (before) {
				if (before.cwd !== filedUnder) {
					const move: MemoryScopeMove = {
						from: before.cwd,
						to: filedUnder,
						source: row.cwd,
						fromSyntheticScope: before.sourceCwd === row.cwd,
					};
					previousCommonDirs.set(move, before.sourceCommonDir);
					scopeMoves.push(move);
				}
			} else if (row.cwd !== filedUnder) {
				// The first normalized insertion also carries artifacts left by an older version
				// under the worktree's own scope, even though there is no stored row to move from it.
				scopeMoves.push({ from: row.cwd, to: filedUnder, source: row.cwd, fromSyntheticScope: true });
			}
			stmt.run(
				row.id,
				row.updatedAt,
				row.rolloutPath,
				filedUnder,
				row.sourceKind,
				row.cwd,
				commonDirs.get(row.cwd) ?? null,
			);
			if (before && before.cwd !== filedUnder && before.sourceUpdatedAt !== null) {
				markMovedOutputAtKey(db, before.cwd, `global:${before.cwd}`, before.sourceUpdatedAt);
			}
			if (movedWork !== null) {
				markMovedOutput(db, filedUnder, movedWork);
			}
		}
		return finishScopeMoves(db, scopeMoves, previousCommonDirs);
	});
	// The transaction reads before it writes. A deferred one already holds a read lock when it reaches the write, and SQLite
	// then fails it at once, without the busy timeout, if another session holds the write lock (SQLITE_BUSY) or has committed
	// since the read (SQLITE_BUSY_SNAPSHOT). IMMEDIATE takes the write lock first and waits for it like any other write.
	return tx.immediate(threads) as MemoryScopeMove[];
}

/** Register the current session's ownership migration without indexing it for extraction. */
export function registerCurrentSessionScope(db: Database, cwd: string): MemoryScopeMove[] {
	const scope = normalizeScopeCwd(cwd);
	if (scope === cwd) return [];
	const move: MemoryScopeMove = { from: cwd, to: scope, source: cwd, fromSyntheticScope: true };
	recordLearnedCapture(db, cwd);
	return finishScopeMoves(db, [move], new Map([[move, commonDirOf(cwd) ?? null]]));
}

/** Remember where a captured lesson was filed even when its originating session is not indexed as a thread. */
export function recordLearnedCapture(db: Database, cwd: string, scope = normalizeScopeCwd(cwd)): void {
	db.prepare("INSERT OR IGNORE INTO learned_captures (cwd, source_cwd, source_common_dir) VALUES (?, ?, ?)").run(
		scope,
		cwd,
		commonDirOf(cwd) ?? null,
	);
}

function commonDirOf(cwd: string): string | undefined {
	try {
		const owner = ownerOf(cwd);
		const git = owner?.asGit();
		if (git) return git.info().commonDir;
		return owner?.asJj() ? `jj:${resolveEquivalentPath(owner.root())}` : undefined;
	} catch {
		return undefined;
	}
}

/** Only scope-wide migrations transfer project-level captures; one session's `/move` leaves them with the sessions that stay. */
function wholeScopeMoves(
	db: Database,
	moves: MemoryScopeMove[],
	previousCommonDirs = new Map<MemoryScopeMove, string | null>(),
): MemoryScopeMove[] {
	if (moves.length === 0) return moves;
	const retainedThreads = db.prepare<{ sourceCwd: string | null; sourceCommonDir: string | null }, [string]>(
		"SELECT source_cwd AS sourceCwd, source_common_dir AS sourceCommonDir FROM threads WHERE cwd = ?",
	);
	const retainedCaptures = db.prepare<{ sourceCwd: string | null; sourceCommonDir: string | null }, [string]>(
		"SELECT source_cwd AS sourceCwd, source_common_dir AS sourceCommonDir FROM learned_captures WHERE cwd = ?",
	);
	return moves.filter(move => {
		// A session whose header cwd changed is an ordinary `/move`, not an evacuation:
		// every retained session in the source scope keeps the project captures there.
		if (!move.fromSyntheticScope) return !retainedThreads.get(move.from);
		const rows = [...retainedThreads.all(move.from), ...retainedCaptures.all(move.from)];
		const originalSource = previousCommonDirs.has(move)
			? previousCommonDirs.get(move)
			: db
					.prepare<{ sourceCommonDir: string | null }, [string]>(
						"SELECT source_common_dir AS sourceCommonDir FROM threads WHERE source_cwd = ? LIMIT 1",
					)
					.get(move.source)?.sourceCommonDir;
		const canonicalOriginalSource = originalSource == null ? originalSource : resolveEquivalentPath(originalSource);
		return !rows.some(row => {
			if (row.sourceCwd === null || row.sourceCommonDir === null) return true;
			if (normalizeScopeCwd(row.sourceCwd) !== move.from) return false;
			// An unchanged primary occupant has the same original common dir as the source
			// worktree. A newly indexed independent owner has a different common dir, even
			// when its session header spells the same Windows path differently.
			return (
				canonicalOriginalSource == null || resolveEquivalentPath(row.sourceCommonDir) === canonicalOriginalSource
			);
		});
	});
}

function finishScopeMoves(
	db: Database,
	moves: MemoryScopeMove[],
	previousCommonDirs?: Map<MemoryScopeMove, string | null>,
): MemoryScopeMove[] {
	const wholeMoves = wholeScopeMoves(db, moves, previousCommonDirs);
	const retarget = db.prepare(`
INSERT OR IGNORE INTO lesson_migrations (source_scope, target_scope, source_cwd)
SELECT source_scope, ?, source_cwd FROM lesson_migrations WHERE target_scope = ?
`);
	const superseded = db.prepare("DELETE FROM lesson_migrations WHERE target_scope = ?");
	for (const move of wholeMoves) {
		// A pending A→B migration must follow B→C, not disappear with B. Its source
		// file is still at A, so compose it into A→C while preserving that provenance.
		retarget.run(move.to, move.from);
	}
	// Retarget every split destination before deleting or enqueueing anything, so a
	// later destination still sees the same incoming migration as the first one.
	for (const move of wholeMoves) superseded.run(move.from);
	const queue = db.prepare(
		"INSERT OR IGNORE INTO lesson_migrations (source_scope, target_scope, source_cwd) VALUES (?, ?, ?)",
	);
	for (const move of wholeMoves) queue.run(move.from, move.to, move.source);
	return wholeMoves;
}

export function listPendingLessonMigrations(db: Database): MemoryScopeMove[] {
	return db
		.prepare<{ sourceScope: string; targetScope: string; sourceCwd: string }, []>(
			"SELECT source_scope AS sourceScope, target_scope AS targetScope, source_cwd AS sourceCwd FROM lesson_migrations",
		)
		.all()
		.map(row => ({ from: row.sourceScope, to: row.targetScope, source: row.sourceCwd }));
}

export function clearLessonMigration(db: Database, move: MemoryScopeMove): void {
	db.prepare("DELETE FROM lesson_migrations WHERE source_scope = ? AND target_scope = ?").run(move.from, move.to);
}

export function getLessonMigrationGeneration(db: Database, scope: string): number {
	return (
		db
			.prepare<{ generation: number }, [string]>(
				"SELECT generation FROM lesson_migration_generations WHERE scope = ?",
			)
			.get(scope)?.generation ?? 0
	);
}

/** Mark an applied migration and durably invalidate snapshots of both scopes, including startups on other connections. */
export function completeLessonMigrationGroup(db: Database, moves: MemoryScopeMove[]): void {
	const complete = () => {
		const bump = db.prepare(`
INSERT INTO lesson_migration_generations (scope, generation) VALUES (?, 1)
ON CONFLICT(scope) DO UPDATE SET generation = generation + 1
`);
		const scopes = new Set(moves.flatMap(move => [move.from, move.to]));
		for (const scope of scopes) bump.run(scope);
		for (const move of moves) clearLessonMigration(db, move);
	};
	if (db.inTransaction) return complete();
	db.transaction(complete).immediate();
}

export function clearLessonMigrationGroup(db: Database, moves: MemoryScopeMove[]): void {
	const clear = () => {
		for (const move of moves) clearLessonMigration(db, move);
	};
	if (db.inTransaction) return clear();
	db.transaction(clear).immediate();
}

/**
 * Re-key the thread rows already stored to the scope their cwd resolves to now. A startup scans the session folder of its
 * own checkout only, while claims and the listing of a consolidation read the whole table, so the rows an earlier version
 * filed under a worktree's own path (a worktree that has not started since) would be extracted into the primary
 * checkout's scope yet stay out of its listing, and that consolidation would run without them. They move onto the
 * primary checkout's scope with the rules of {@link upsertThreads}: a directory that is gone keeps its filing, and a
 * move marks the target scope's consolidation dirty for the extracted output or the pending consolidation it carries.
 * Rows under their own scope are not written, and each distinct source cwd is resolved once, not once per row.
 * `source_cwd` is the header cwd that produced a row's scope; a synthetic destination that later becomes another
 * repository's worktree is therefore never mistaken for the original source. Legacy rows have no provenance until
 * their first move, which records the cwd they were filed under as their source.
 */
export function rekeyStoredThreads(db: Database): MemoryScopeMove[] {
	const moves: Array<{
		from: string;
		to: string;
		source: string;
		storedSource: string | null;
		sourceCommonDir: string | null;
		storedSourceCommonDir: string | null;
	}> = [];
	const rows = db
		.prepare<{ cwd: string; sourceCwd: string | null; sourceCommonDir: string | null }, []>(
			"SELECT DISTINCT cwd, source_cwd AS sourceCwd, source_common_dir AS sourceCommonDir FROM threads",
		)
		.all();
	const scopes = new Map<string, string>();
	for (const { cwd, sourceCwd, sourceCommonDir: storedSourceCommonDir } of rows) {
		const source = sourceCwd ?? cwd;
		// As in upsertThreads, a source that is gone cannot be re-rooted and keeps its filing.
		if (sourceCwd !== null && !fs.existsSync(source)) continue;
		let scope = scopes.get(source);
		if (scope === undefined) {
			scope = normalizeScopeCwd(source);
			scopes.set(source, scope);
		}
		if (scope !== cwd) {
			const sourceCommonDir = storedSourceCommonDir ?? commonDirOf(source) ?? null;
			moves.push({
				from: cwd,
				to: scope,
				source,
				storedSource: sourceCwd,
				sourceCommonDir,
				storedSourceCommonDir,
			});
		}
	}
	const captureMoves: Array<{
		from: string;
		to: string;
		source: string;
		sourceCommonDir: string | null;
		storedSourceCommonDir: string | null;
	}> = [];
	const captures = db
		.prepare<{ cwd: string; sourceCwd: string; sourceCommonDir: string | null }, []>(
			"SELECT cwd, source_cwd AS sourceCwd, source_common_dir AS sourceCommonDir FROM learned_captures",
		)
		.all();
	for (const { cwd, sourceCwd, sourceCommonDir: storedSourceCommonDir } of captures) {
		if (!fs.existsSync(sourceCwd)) continue;
		let scope = scopes.get(sourceCwd);
		if (scope === undefined) {
			scope = normalizeScopeCwd(sourceCwd);
			scopes.set(sourceCwd, scope);
		}
		if (scope !== cwd) {
			captureMoves.push({
				from: cwd,
				to: scope,
				source: sourceCwd,
				sourceCommonDir: storedSourceCommonDir ?? commonDirOf(sourceCwd) ?? null,
				storedSourceCommonDir,
			});
		}
	}
	if (moves.length === 0 && captureMoves.length === 0) return [];
	const newestOutput = db.prepare<{ sourceUpdatedAt: number | null }, [string, string | null]>(`
SELECT MAX(o.source_updated_at) AS sourceUpdatedAt
FROM threads t JOIN stage1_outputs o ON o.thread_id = t.id
WHERE t.cwd = ? AND t.source_cwd IS ?
`);
	const move = db.prepare(
		"UPDATE threads SET cwd = ?, source_cwd = ?, source_common_dir = ? WHERE cwd = ? AND source_cwd IS ? AND source_common_dir IS ?",
	);
	const moveCapture = db.prepare(
		"UPDATE learned_captures SET cwd = ?, source_common_dir = ? WHERE cwd = ? AND source_cwd = ? AND source_common_dir IS ?",
	);
	const tx = db.transaction(() => {
		const previousCommonDirs = new Map<MemoryScopeMove, string | null>();
		const scopeMoves: MemoryScopeMove[] = [];
		for (const { from, to, source, storedSource, sourceCommonDir, storedSourceCommonDir } of moves) {
			const movedOutput = newestOutput.get(from, storedSource)?.sourceUpdatedAt ?? null;
			const movedWork = movedOutput ?? pendingScopeConsolidation(db, from) ?? null;
			const rekeyed = move.run(to, source, sourceCommonDir, from, storedSource, storedSourceCommonDir);
			if (Number(rekeyed.changes ?? 0) === 0) continue;
			const scopeMove: MemoryScopeMove = { from, to, source, fromSyntheticScope: from !== source };
			// Keep this row group's identity attached to its move. Another sibling may have
			// been upserted with the destination repository's identity before this pass.
			previousCommonDirs.set(scopeMove, sourceCommonDir);
			scopeMoves.push(scopeMove);
			if (movedOutput !== null) markMovedOutputAtKey(db, from, `global:${from}`, movedOutput);
			if (movedWork !== null) markMovedOutput(db, to, movedWork);
		}
		for (const { from, to, source, sourceCommonDir, storedSourceCommonDir } of captureMoves) {
			const rekeyed = moveCapture.run(to, sourceCommonDir, from, source, storedSourceCommonDir);
			if (Number(rekeyed.changes ?? 0) === 0) continue;
			const scopeMove: MemoryScopeMove = { from, to, source, fromSyntheticScope: true };
			previousCommonDirs.set(scopeMove, sourceCommonDir);
			scopeMoves.push(scopeMove);
		}
		return finishScopeMoves(db, scopeMoves, previousCommonDirs);
	});
	// IMMEDIATE, for the reason given in upsertThreads: the rows are read before they are written.
	return tx.immediate() as MemoryScopeMove[];
}

function ensureStage1Job(db: Database, threadId: string): void {
	db.prepare(`
INSERT OR IGNORE INTO jobs (kind, job_key, status, retry_remaining, input_watermark, last_success_watermark)
VALUES (?, ?, 'pending', ?, 0, 0)
`).run(STAGE1_KIND, threadId, DEFAULT_RETRY_REMAINING);
}

function ensureGlobalJob(db: Database, cwd: string, jobKey = globalJobKey(cwd)): void {
	db.prepare(`
INSERT OR IGNORE INTO jobs (kind, job_key, status, retry_remaining, input_watermark, last_success_watermark)
VALUES (?, ?, 'pending', ?, 0, 0)
`).run(GLOBAL_KIND, jobKey, DEFAULT_RETRY_REMAINING);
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
	const runningCountRow = db
		.prepare(
			"SELECT COUNT(*) AS count FROM jobs WHERE kind = ? AND status = 'running' AND lease_until IS NOT NULL AND lease_until > ?",
		)
		.get(STAGE1_KIND, nowSec) as { count?: number } | undefined;
	let runningCount = runningCountRow?.count ?? 0;
	if (runningCount >= runningConcurrencyCap) return [];
	const candidateRows = db
		.prepare("SELECT id, updated_at, rollout_path, cwd, source_kind FROM threads ORDER BY updated_at DESC LIMIT ?")
		.all(threadScanLimit) as Array<{
		id: string;
		updated_at: number;
		rollout_path: string;
		cwd: string;
		source_kind: string;
	}>;
	const claims: Stage1Claim[] = [];
	const excluded = new Set(excludeThreadIds);
	for (const row of candidateRows) {
		if (claims.length >= maxRolloutsPerStartup) break;
		if (excluded.has(row.id)) continue;
		if (row.source_kind !== "cli" && row.source_kind !== "app") continue;
		if (nowSec - row.updated_at > maxAgeSec) continue;
		if (nowSec - row.updated_at < minIdleSec) continue;
		if (runningCount >= runningConcurrencyCap) break;
		const stage1 = db.prepare("SELECT source_updated_at FROM stage1_outputs WHERE thread_id = ?").get(row.id) as
			| { source_updated_at?: number }
			| undefined;
		if ((stage1?.source_updated_at ?? 0) >= row.updated_at) continue;
		ensureStage1Job(db, row.id);
		const ownershipToken = crypto.randomUUID();
		const leaseUntil = nowSec + leaseSeconds;
		const claimed = db
			.prepare(`
UPDATE jobs
SET status = 'running', worker_id = ?, ownership_token = ?, started_at = ?, finished_at = NULL,
	lease_until = ?, retry_at = NULL, last_error = NULL, input_watermark = ?,
	retry_remaining = CASE
		WHEN input_watermark IS NULL THEN ?
		WHEN input_watermark < ? THEN ?
		ELSE retry_remaining
	END
WHERE kind = ? AND job_key = ?
	AND (last_success_watermark IS NULL OR last_success_watermark < ?)
	AND NOT (status = 'running' AND lease_until IS NOT NULL AND lease_until > ?)
	AND (
		input_watermark IS NULL
		OR input_watermark < ?
		OR (
			retry_remaining > 0
			AND (retry_at IS NULL OR retry_at <= ?)
		)
	)
`)
			.run(
				workerId,
				ownershipToken,
				nowSec,
				leaseUntil,
				row.updated_at,
				DEFAULT_RETRY_REMAINING,
				row.updated_at,
				DEFAULT_RETRY_REMAINING,
				STAGE1_KIND,
				row.id,
				row.updated_at,
				nowSec,
				row.updated_at,
				nowSec,
			);
		if (Number(claimed.changes ?? 0) <= 0) continue;
		claims.push({
			threadId: row.id,
			ownershipToken,
			inputWatermark: row.updated_at,
			sourceUpdatedAt: row.updated_at,
			rolloutPath: row.rollout_path,
			cwd: row.cwd,
		});
		runningCount += 1;
	}
	return claims;
}

export function enqueueGlobalWatermark(
	db: Database,
	sourceUpdatedAt: number,
	cwd: string,
	params?: { forceDirtyWhenNotAdvanced?: boolean },
): void {
	enqueueGlobalWatermarkAtKey(db, sourceUpdatedAt, cwd, globalJobKey(cwd), params?.forceDirtyWhenNotAdvanced ?? false);
}

function enqueueGlobalWatermarkAtKey(
	db: Database,
	sourceUpdatedAt: number,
	cwd: string,
	jobKey: string,
	forceDirtyWhenNotAdvanced: boolean,
): void {
	ensureGlobalJob(db, cwd, jobKey);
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
		jobKey,
	);
}

/**
 * The input watermark of the consolidation `scope` was queued for, read at the key it was filed under (`global:<scope>`,
 * not the scope it normalizes to now), when that job is still dirty (has work its last success does not cover); undefined
 * otherwise. An older version filed threads and their consolidation under a cwd that normalizes elsewhere now (a
 * worktree's own path, a Windows path with forward slashes): the work must move with the rows, or nothing ever runs it.
 */
function pendingScopeConsolidation(db: Database, scope: string): number | undefined {
	const job = db
		.prepare<{ input_watermark: number | null; last_success_watermark: number | null }, [string, string]>(
			"SELECT input_watermark, last_success_watermark FROM jobs WHERE kind = ? AND job_key = ?",
		)
		.get(GLOBAL_KIND, `global:${scope}`);
	if (job?.input_watermark == null) return undefined;
	if (job.last_success_watermark !== null && job.input_watermark <= job.last_success_watermark) return undefined;
	return job.input_watermark;
}

/**
 * An extracted output has moved into `cwd`'s scope, so that scope's consolidation has to run again. An idle one is marked
 * dirty the way any new output marks it. One that is running marks success at the watermark it claimed, whatever moved in
 * after it listed its outputs: an older output, which does not raise the input watermark, also steps it past that.
 * The scope gets a fresh retry budget, as one that gains a newer output does: the output moves once, so nothing notifies
 * the scope again, and a job that ran out of retries, or waits out the delay of a failed attempt, would never claim it.
 */
function markMovedOutput(db: Database, cwd: string, sourceUpdatedAt: number): void {
	markMovedOutputAtKey(db, cwd, globalJobKey(cwd), sourceUpdatedAt);
}

function markMovedOutputAtKey(db: Database, cwd: string, jobKey: string, sourceUpdatedAt: number): void {
	enqueueGlobalWatermarkAtKey(db, sourceUpdatedAt, cwd, jobKey, true);
	db.prepare(`
UPDATE jobs
SET input_watermark = CASE WHEN status = 'running' THEN input_watermark + 1 ELSE input_watermark END,
	retry_remaining = ?, retry_at = NULL
WHERE kind = ? AND job_key = ?
`).run(DEFAULT_RETRY_REMAINING, GLOBAL_KIND, jobKey);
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

function currentThreadScope(db: Database, threadId: string, claimedScope: string): string {
	return (
		db.prepare<{ cwd: string }, [string]>("SELECT cwd FROM threads WHERE id = ?").get(threadId)?.cwd ?? claimedScope
	);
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

		enqueueGlobalWatermark(db, sourceUpdatedAt, currentThreadScope(db, threadId, cwd), {
			forceDirtyWhenNotAdvanced: true,
		});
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
		enqueueGlobalWatermark(db, sourceUpdatedAt, currentThreadScope(db, threadId, cwd), {
			forceDirtyWhenNotAdvanced: true,
		});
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
