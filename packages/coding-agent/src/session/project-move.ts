import { Database, type SQLQueryBindings } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import { pipeline } from "node:stream/promises";
import {
	errorMessage,
	type FileLockHandle,
	getComposerCacheDbPath,
	getCustomSessionFilesDir,
	getHistoryDbPath,
	getSessionsDir,
	getTerminalSessionsDir,
	getTranscriptIndexDbPath,
	hashPath,
	hasFsCode,
	isEnoent,
	relativePathWithinNormalizedRoot,
	resolveEquivalentPath,
	tryAcquireFileLock,
} from "@oh-my-pi/pi-utils";
import { getDbBusyTimeoutMs } from "@oh-my-pi/pi-utils/env";
import { CliUsageError } from "@oh-my-pi/pi-utils/cli";
import { mapWithConcurrencyLimit } from "../task/parallel";
import { packJournal, readJournalArchive } from "../commit/selective/journal-file";
import {
	CHANGE_BLOBS_DIR,
	CHANGE_JOURNAL_ARCHIVE_FILE,
	CHANGE_JOURNAL_FILE,
	LOCAL_ROOT_DIR,
} from "./artifacts-dir-entries";
import { readSessionHeaderPrefix, type SessionHeaderPrefix } from "./session-header-id";
import { parseTerminalBreadcrumb, sessionDirForCwd, sessionDirNamesForCwd } from "./session-paths";
import { ProjectMoveBroker } from "./project-move-broker";
import type { ProjectPathMove, SessionOwnerInfo } from "./move-control";

type Rename = ProjectPathMove;

const CHANGE_FILES: readonly string[] = [CHANGE_JOURNAL_FILE, CHANGE_JOURNAL_ARCHIVE_FILE];

type MapPath = (value: string) => string;

function mapPath(value: string, ...moves: readonly Rename[]): string {
	if (!path.isAbsolute(value)) return value;
	for (const { from, to } of moves) {
		const relative = relativePathWithinNormalizedRoot(from, value);
		if (relative !== null) return path.join(to, relative);
	}
	return value;
}

async function lstat(file: string): Promise<fs.Stats | undefined> {
	try {
		return await fs.promises.lstat(file);
	} catch (err) {
		if (!isEnoent(err)) throw err;
		return undefined;
	}
}

async function list(dir: string): Promise<fs.Dirent[]> {
	try {
		return await fs.promises.readdir(dir, { withFileTypes: true });
	} catch (err) {
		if (!isEnoent(err)) throw err;
		return [];
	}
}

/** Whether `file` itself is a symlink; a path that cannot be read is not. */
function isSymlink(file: string): boolean {
	try {
		return fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
	} catch {
		return false;
	}
}

async function requireAbsent(file: string): Promise<void> {
	if (await lstat(file)) throw new CliUsageError(`Destination already exists: ${file}`);
}

interface Journal {
	file: string;
	prefix: SessionHeaderPrefix;
}

async function journalAt(file: string): Promise<Journal | undefined> {
	const prefix = await readSessionHeaderPrefix(file);
	return prefix ? { file, prefix } : undefined;
}

interface SessionsToMove {
	buckets: Rename[];
	journals: Map<string, Journal>;
	changeFiles: Set<string>;
	/** Ids of every top-level journal in the sessions root. */
	onDisk: Set<string>;
}

async function collectManaged(roots: readonly Rename[], sessions: string, rebase: MapPath): Promise<SessionsToMove> {
	const { to } = roots[0];
	const names = new Set(roots.flatMap(root => [...sessionDirNamesForCwd(root.from)]));

	const buckets: Rename[] = [];
	const journals = new Map<string, Journal>();
	const changeFiles = new Set<string>();
	const onDisk = new Set<string>();
	const gone = new Map<string, boolean>();
	const vanished = async (dir: string): Promise<boolean> => {
		let result = gone.get(dir);
		if (result === undefined) gone.set(dir, (result = path.isAbsolute(dir) && !(await lstat(dir))));
		return result;
	};
	for (const entry of await list(sessions)) {
		const exact = names.has(entry.name);
		const dir = path.join(sessions, entry.name);
		if (entry.isSymbolicLink() && exact) throw new CliUsageError(`Session directory is a symlink: ${dir}`);
		if (!entry.isDirectory()) continue;
		const entries = await list(dir);
		const top = entries.filter(file => !file.name.startsWith(".") && file.name.endsWith(".jsonl"));
		const { results: found } = await mapWithConcurrencyLimit(top, 16, async item =>
			item.isFile() ? journalAt(path.join(dir, item.name)) : undefined,
		);
		const destProjects = new Set<string>();
		let matched = 0;
		for (const journal of found) {
			if (!journal) continue;
			if (typeof journal.prefix.header.id === "string") onDisk.add(journal.prefix.header.id);
			const cwd = journal.prefix.header.cwd;
			if (typeof cwd !== "string") continue;
			const newCwd = rebase(cwd);
			const extra = journal.prefix.header.additionalDirectories;
			if (newCwd === cwd) {
				if (
					(Array.isArray(extra) &&
						extra.some(directory => typeof directory === "string" && rebase(directory) !== directory)) ||
					journal.prefix.header.parentSession
				)
					journals.set(journal.file, journal);
				// The project's own bucket keeps sessions recorded under a path that no longer exists
				// (an earlier location of the project): no other project claims them, so they travel unchanged.
				if (exact && (await vanished(cwd))) matched++;
				continue;
			}
			// Dashes in the bucket name do not distinguish siblings from descendants.
			if (!sessionDirNamesForCwd(cwd).has(entry.name)) continue;
			matched++;
			destProjects.add(newCwd);
			journals.set(journal.file, journal);
		}
		if (!matched && (!exact || top.length)) {
			if (exact && found.some(item => !item)) throw new CliUsageError(`Unreadable session in ${dir}`);
			continue;
		}
		if (matched !== top.length || destProjects.size > 1) {
			throw new CliUsageError(`Session directory contains files from different projects: ${dir}`);
		}
		const target = sessionDirForCwd(destProjects.values().next().value ?? to, sessions);
		if (target !== dir) buckets.push({ from: dir, to: target });
		for (const item of entries) {
			if (item.isDirectory() && !item.name.startsWith("."))
				await collectNested(path.join(dir, item.name), journals, changeFiles);
		}
	}
	return { buckets, journals, changeFiles, onDisk };
}

async function collectNested(dir: string, journals: Map<string, Journal>, changeFiles: Set<string>): Promise<void> {
	for (const item of await list(dir)) {
		if (item.name.startsWith(".") || item.name === LOCAL_ROOT_DIR || item.name === CHANGE_BLOBS_DIR) continue;
		const file = path.join(dir, item.name);
		if (item.isDirectory()) await collectNested(file, journals, changeFiles);
		else if (item.isFile() && CHANGE_FILES.includes(item.name)) changeFiles.add(file);
		else if (item.isFile() && item.name.endsWith(".jsonl")) {
			const journal = await journalAt(file);
			if (journal) journals.set(file, journal);
		}
	}
}

interface TextEdit {
	file: string;
	target: string;
	text: string;
	stat: fs.Stats;
}

async function readPointer(file: string): Promise<{ text: string; stat: fs.Stats }> {
	const handle = await fs.promises.open(file);
	try {
		const stat = await handle.stat();
		return { stat, text: await handle.readFile("utf8") };
	} finally {
		await handle.close();
	}
}

interface Pointer {
	file: string;
	text: string;
	stat: fs.Stats;
}

/** Read every pointer in `dir` and hand it to `visit`, many at a time: a registry holds one small file per session. */
async function forEachPointer(dir: string, visit: (pointer: Pointer) => Promise<void> | void): Promise<void> {
	const entries = (await list(dir)).filter(entry => entry.isFile() && !entry.name.startsWith("."));
	await mapWithConcurrencyLimit(entries, 16, async entry => {
		const file = path.join(dir, entry.name);
		await visit({ file, ...(await readPointer(file)) });
	});
}

async function collectPointers(
	journals: Map<string, Journal>,
	rebase: MapPath,
	moveFile: MapPath,
): Promise<TextEdit[]> {
	const edits: TextEdit[] = [];
	const custom = getCustomSessionFilesDir();
	await forEachPointer(custom, async ({ file, text, stat }) => {
		const session = text.trim();
		// Marker text is untrusted: a NUL byte cannot name any file.
		if (!path.isAbsolute(session) || session.includes("\0")) return;
		const target = moveFile(session);
		if (target !== session) edits.push({ file, target: path.join(custom, hashPath(target)), text: target, stat });
		if (!journals.has(session) && (await lstat(session))?.isFile()) {
			const journal = await journalAt(session);
			const cwd = journal?.prefix.header.cwd;
			if (journal && typeof cwd === "string" && (rebase(cwd) !== cwd || target !== session))
				journals.set(session, journal);
		}
	});
	await forEachPointer(getTerminalSessionsDir(), ({ file, text: raw, stat }) => {
		const crumb = parseTerminalBreadcrumb(raw);
		if (!crumb) return;
		const cwd = rebase(crumb.cwd);
		const resolved = path.resolve(crumb.cwd, crumb.sessionFile);
		const moved = moveFile(resolved);
		if (cwd === crumb.cwd && moved === resolved) return;
		const session = path.isAbsolute(crumb.sessionFile) ? moved : path.relative(cwd, moved);
		const [, , ...extra] = raw.split("\n");
		edits.push({ file, target: file, text: [cwd, session, ...extra].join("\n"), stat });
	});
	return edits;
}

type Undo = () => Promise<void>;

interface StagedEdit {
	file: string;
	target: string;
	next: string;
	backup: string;
	stat: fs.Stats;
}

async function stage(
	file: string,
	target: string,
	scratch: string[],
	write: (staged: string, mode: number) => Promise<unknown>,
	priorStat?: fs.Stats,
): Promise<StagedEdit> {
	const stat = priorStat ?? (await fs.promises.stat(file));
	const dir = await fs.promises.mkdtemp(path.join(path.dirname(file), ".omp-mv-"));
	scratch.push(dir);
	const next = path.join(dir, "new");
	await write(next, stat.mode & 0o777);
	await fs.promises.utimes(next, stat.atime, stat.mtime);
	return { file, target, next, backup: path.join(dir, "original"), stat };
}

async function publishEdit(edit: StagedEdit, undo: Undo[]): Promise<void> {
	const current = await fs.promises.lstat(edit.file);
	if (
		current.dev !== edit.stat.dev ||
		current.ino !== edit.stat.ino ||
		current.size !== edit.stat.size ||
		current.mtimeMs !== edit.stat.mtimeMs ||
		current.ctimeMs !== edit.stat.ctimeMs
	) {
		throw new CliUsageError(`Changed during the move: ${edit.file}; retry`);
	}
	if (edit.file !== edit.target) await requireAbsent(edit.target);
	// Keep the original name live until the replacement is ready to publish.
	await fs.promises.link(edit.file, edit.backup);
	await fs.promises.rename(edit.next, edit.target);
	if (edit.file === edit.target) {
		undo.push(() => fs.promises.rename(edit.backup, edit.file));
	} else {
		undo.push(() => fs.promises.unlink(edit.target));
		await fs.promises.unlink(edit.file);
		undo.push(() => fs.promises.rename(edit.backup, edit.file));
	}
}

async function publishRename(move: Rename, undo: Undo[]): Promise<void> {
	await requireAbsent(move.to);
	await fs.promises.rename(move.from, move.to);
	undo.push(() => fs.promises.rename(move.to, move.from));
}

/** Move every entry of the bucket `move.from` into the existing bucket `move.to`, then drop the emptied source. */
async function publishMerge(move: Rename, undo: Undo[]): Promise<void> {
	for (const name of await fs.promises.readdir(move.from)) {
		const from = path.join(move.from, name);
		const to = path.join(move.to, name);
		await requireAbsent(to);
		await fs.promises.rename(from, to);
		undo.push(() => fs.promises.rename(to, from));
	}
	await fs.promises.rmdir(move.from);
	undo.push(() => fs.promises.mkdir(move.from));
}

interface IndexShift {
	end: number;
	delta: number;
}

async function stageJournal(
	journal: Journal,
	rebase: MapPath,
	moveFile: MapPath,
	scratch: string[],
): Promise<{ edit: StagedEdit; shift: IndexShift } | undefined> {
	const {
		file,
		prefix: { header, start, end },
	} = journal;
	if (typeof header.cwd !== "string") return undefined;
	const cwd = rebase(header.cwd);
	const additional = Array.isArray(header.additionalDirectories) ? header.additionalDirectories : undefined;
	const dirs = additional?.map(dir => (typeof dir === "string" ? rebase(dir) : dir));
	const parentSession =
		typeof header.parentSession === "string" ? moveFile(header.parentSession) : header.parentSession;
	if (
		cwd === header.cwd &&
		parentSession === header.parentSession &&
		!dirs?.some((dir, index) => dir !== additional?.[index])
	)
		return undefined;
	const updated = Buffer.from(
		JSON.stringify({ ...header, cwd, parentSession, ...(dirs && { additionalDirectories: dirs }) }),
	);
	const delta = Math.max(0, updated.length - (end - start));
	const edit = await stage(file, file, scratch, async (staged, mode) => {
		if (delta === 0) {
			// Leave the indexed byte offsets unchanged when the header still fits.
			await fs.promises.copyFile(file, staged, fs.constants.COPYFILE_FICLONE);
			const handle = await fs.promises.open(staged, "r+");
			try {
				const bytes = Buffer.alloc(end - start, 0x20);
				updated.copy(bytes);
				for (let i = 0; i < bytes.length;) {
					const { bytesWritten } = await handle.write(bytes, i, bytes.length - i, start + i);
					if (bytesWritten === 0) throw new Error(`Incomplete session header write: ${file}`);
					i += bytesWritten;
				}
			} finally {
				await handle.close();
			}
			return;
		}
		await pipeline(
			async function* () {
				if (start > 0) yield* fs.createReadStream(file, { end: start - 1 });
				yield updated;
				yield* fs.createReadStream(file, { start: end });
			},
			fs.createWriteStream(staged, { flags: "wx", mode }),
		);
	});
	return { edit, shift: { end, delta } };
}

interface IndexFile {
	id: number;
	path: string;
	cwd: string;
}

/** One statement of an index move. */
interface IndexWrite {
	sql: string;
	args: SQLQueryBindings[];
}

/**
 * The writes that relocate the stores' rows; absent stores/tables contain nothing to relocate.
 * Only reads, so it may run outside the write transaction.
 */
function planIndexMoves(
	db: Database,
	rebase: MapPath,
	moveFile: MapPath,
	shifts: ReadonlyMap<string, IndexShift>,
): IndexWrite[] {
	const writes: IndexWrite[] = [];
	const tableExists = (schema: string, table: string) =>
		db.query(`SELECT 1 FROM ${schema}.sqlite_master WHERE type = 'table' AND name = ?`).get(table) !== null;
	for (const table of ["history", "session_recaps"]) {
		if (!tableExists("history", table)) continue;
		const sql = `UPDATE history.${table} SET cwd = ? WHERE cwd = ?`;
		for (const { cwd } of db
			.query<{ cwd: string }, []>(`SELECT DISTINCT cwd FROM history.${table} WHERE cwd IS NOT NULL`)
			.all()) {
			const mapped = rebase(cwd);
			if (mapped !== cwd) writes.push({ sql, args: [mapped, cwd] });
		}
	}
	if (tableExists("history", "composer_prediction_offers")) {
		const sql = "UPDATE history.composer_prediction_offers SET session_path = ? WHERE session_path = ?";
		for (const { session_path } of db
			.query<{ session_path: string }, []>("SELECT DISTINCT session_path FROM history.composer_prediction_offers")
			.all()) {
			const mapped = moveFile(session_path);
			if (mapped !== session_path) writes.push({ sql, args: [mapped, session_path] });
		}
	}
	if (tableExists("transcripts", "files")) {
		const sql =
			"UPDATE transcripts.files SET path = ?, cwd = ?, indexed = indexed + CASE WHEN indexed >= ? THEN ? ELSE 0 END WHERE id = ?";
		for (const row of db.query<IndexFile, []>("SELECT id, path, cwd FROM transcripts.files").all()) {
			const file = moveFile(row.path);
			const cwd = rebase(row.cwd);
			const shift = shifts.get(row.path);
			if (file !== row.path || cwd !== row.cwd || shift?.delta)
				writes.push({ sql, args: [file, cwd, shift?.end ?? 0, shift?.delta ?? 0, row.id] });
		}
	}
	if (tableExists("composer", "entries")) {
		// Speculation only: a row the destination already has came from its own last launch and wins.
		for (const { project } of db
			.query<{ project: string }, []>("SELECT DISTINCT project FROM composer.entries")
			.all()) {
			const mapped = rebase(project);
			if (mapped === project) continue;
			writes.push({
				sql: "UPDATE OR IGNORE composer.entries SET project = ? WHERE project = ?",
				args: [mapped, project],
			});
			writes.push({ sql: "DELETE FROM composer.entries WHERE project = ?", args: [project] });
		}
	}
	return writes;
}

/** Discover paths before freezing, and again after any live writer drains: its last write can create a journal. */
async function planSessions(
	roots: readonly Rename[],
	sessions: string,
	rebase: MapPath,
	virtual: boolean,
	owners: readonly SessionOwnerInfo[],
) {
	const { buckets, journals, changeFiles, onDisk } = await collectManaged(roots, sessions, rebase);
	const targets = new Set<string>();
	const renames: Rename[] = [];
	const merges: Rename[] = [];
	for (const move of buckets) {
		if (targets.has(move.to)) throw new CliUsageError(`Multiple session directories would land at ${move.to}`);
		targets.add(move.to);
		const existing = await lstat(move.to);
		if (!existing) renames.push(move);
		else if (virtual && existing.isDirectory()) {
			for (const name of await fs.promises.readdir(move.from)) await requireAbsent(path.join(move.to, name));
			merges.push(move);
		} else throw new CliUsageError(`Destination already exists: ${move.to}`);
	}
	const moveFile: MapPath = value => {
		const moved = mapPath(value, ...buckets);
		return moved === value ? rebase(value) : moved;
	};
	const pointers = await collectPointers(journals, rebase, moveFile);
	for (const owner of owners) {
		if (journals.has(owner.file) || !affectsOwner(owner, onDisk, moveFile, rebase)) continue;
		// SDK hosts can write an explicit journal outside the profile's managed buckets.
		try {
			const journal = await journalAt(owner.file);
			if (journal?.prefix.header.id !== owner.id)
				throw new CliUsageError(`Live session ${owner.id} no longer matches ${owner.file}; retry after it settles`);
			journals.set(owner.file, journal);
		} catch (error) {
			if (!isEnoent(error)) throw error; // A registered draft need not have materialized a journal yet.
		}
	}
	const ids = new Set<string>();
	for (const [file, { prefix }] of journals) {
		const { id, cwd, parentSession, additionalDirectories } = prefix.header;
		if (
			moveFile(file) === file &&
			!(typeof cwd === "string" && rebase(cwd) !== cwd) &&
			!(
				Array.isArray(additionalDirectories) &&
				additionalDirectories.some(dir => typeof dir === "string" && rebase(dir) !== dir)
			) &&
			!(typeof parentSession === "string" && moveFile(parentSession) !== parentSession)
		) {
			journals.delete(file);
			continue;
		}
		ids.add(id);
		for (const name of CHANGE_FILES) {
			const changes = path.join(file.slice(0, -6), name);
			if ((await lstat(changes))?.isFile()) changeFiles.add(changes);
		}
	}
	return { ids, buckets, journals, changeFiles, onDisk, renames, merges, moveFile, pointers };
}

/** Include registered drafts without trusting a draft-time cwd over a materialized journal's header. */
function affectsOwner(
	owner: SessionOwnerInfo,
	onDisk: ReadonlySet<string>,
	moveFile: MapPath,
	rebase: MapPath,
): boolean {
	if (onDisk.has(owner.id)) return false;
	return (
		moveFile(owner.file) !== owner.file ||
		(owner.cwd !== undefined && rebase(owner.cwd) !== owner.cwd) ||
		owner.directories?.some(dir => rebase(dir) !== dir) === true
	);
}

/** How a project move treats the filesystem; see {@link ProjectMoveOptions.virtual}. */
export interface ProjectMoveOptions {
	/**
	 * Rebase OMP's saved state to the new location without touching the directory:
	 * the caller already moved it, so `source` may be gone and `destination` may
	 * already exist. Sessions merge into a destination's existing session folders;
	 * an entry name present in both refuses the move.
	 */
	virtual?: boolean;
}

/** Move a directory and its current profile's local OMP session state without rewriting conversation text. */
export async function moveProject(
	source: string,
	destination: string,
	{ virtual = false }: ProjectMoveOptions = {},
): Promise<string> {
	const given = path.resolve(source);
	const info = await lstat(given);
	if (info && !info.isDirectory()) throw new CliUsageError(`Source is not a directory: ${given}`);
	if (!info && !virtual) throw new CliUsageError(`Source is not a directory: ${given}`);
	const from = info ? await fs.promises.realpath(given) : given;
	const absoluteDest = path.resolve(destination);
	const parent = await fs.promises.realpath(path.dirname(absoluteDest));
	const to = path.join(parent, path.basename(absoluteDest));
	if (!virtual) await requireAbsent(to);
	if (relativePathWithinNormalizedRoot(from, to) !== null)
		throw new CliUsageError("Cannot move a directory into itself");
	// rename(2) cannot cross filesystems: such a move copies the tree and deletes the source once committed.
	const crossDevice = !virtual && info !== undefined && (await fs.promises.stat(parent)).dev !== info.dev;
	const roots = [{ from, to }];
	if (given !== from) roots.push({ from: given, to });
	// Stores share few directories across many paths (and dead ones across many dangling pointers):
	// resolve each directory once.
	const physicalPaths = new Map<string, string>();
	const physicalPath = (value: string) => resolveEquivalentPath(value, { throughMissing: true, cache: physicalPaths });
	const rebasePhysical: MapPath = value => {
		// A path resolves into a root only from a directory at or inside the root's parent, or through
		// its own symlink: any other path keeps its spelling without a realpath of its leaf.
		const resolved = path.resolve(value);
		const dir = physicalPath(path.dirname(resolved));
		const near = roots.some(
			root => dir === path.dirname(root.from) || relativePathWithinNormalizedRoot(root.from, dir) !== null,
		);
		if (!near && !isSymlink(resolved)) return value;
		const physical = physicalPath(value);
		const mapped = mapPath(physical, ...roots);
		return mapped === physical ? value : mapped;
	};
	// Stores repeat the same cwd across many sessions and rows.
	const rebased = new Map<string, string>();
	const rebase: MapPath = value => {
		const lexical = mapPath(value, ...roots);
		if (lexical !== value || !path.isAbsolute(value)) return lexical;
		let result = rebased.get(value);
		if (result === undefined) rebased.set(value, (result = rebasePhysical(value)));
		return result;
	};
	const sessions = getSessionsDir();
	const stores = [
		["history", getHistoryDbPath()],
		["transcripts", getTranscriptIndexDbPath()],
		["composer", getComposerCacheDbPath()],
	];
	for (const internal of [
		sessions,
		getTerminalSessionsDir(),
		getCustomSessionFilesDir(),
		...stores.map(([, file]) => file),
	]) {
		const canonical = physicalPath(internal);
		if (rebase(canonical) !== canonical) throw new CliUsageError("Cannot move the active OMP profile directory");
	}

	await fs.promises.mkdir(sessions, { recursive: true });
	const broker = await ProjectMoveBroker.begin(sessions);
	const locks: FileLockHandle[] = [];
	let safeToThaw = true;
	let committed = false;
	let failure: unknown;
	const scratch: string[] = [];
	const undo: Undo[] = [];
	let movedPath: MapPath = value => value;
	let keepBackups = false;
	let markerWritten = false;
	const marker = path.join(sessions, ".project-move-incomplete.json");
	try {
		if (await lstat(marker))
			throw new CliUsageError(`A previous OMP project move was interrupted; inspect ${marker} before retrying`);
		const active = broker?.owners ?? [];
		let plan = await planSessions(roots, sessions, rebase, virtual, active);
		const paths = new Map<string, string>();
		if (broker) {
			const frozen = new Set<string>();
			const owners = new Map(broker.owners.map(owner => [owner.id, owner]));
			for (;;) {
				for (const owner of owners.values()) {
					if (affectsOwner(owner, plan.onDisk, plan.moveFile, rebase)) plan.ids.add(owner.id);
				}
				const next = [...plan.ids].filter(id => !frozen.has(id));
				if (!next.length) break;
				await broker.freeze(next);
				let drained = false;
				for (const id of next) {
					frozen.add(id);
					if (owners.has(id)) drained = true;
				}
				if (!drained) break;
				plan = await planSessions(roots, sessions, rebase, virtual, active);
			}
			for (const owner of owners.values()) {
				if (!frozen.has(owner.id)) continue;
				for (const dir of [owner.cwd, ...(owner.directories ?? [])]) {
					if (!dir) continue;
					const mapped = rebase(dir);
					if (mapped !== dir) paths.set(dir, mapped);
				}
				if (owner.cwd && rebase(owner.cwd) !== owner.cwd) {
					// A draft may have a promised journal path whose bucket does not exist yet.
					const bucket = sessionDirForCwd(owner.cwd, sessions);
					if (relativePathWithinNormalizedRoot(bucket, owner.file) !== null)
						paths.set(bucket, sessionDirForCwd(rebase(owner.cwd), sessions));
				}
				const mapped = plan.moveFile(owner.file);
				if (mapped !== owner.file) paths.set(owner.file, mapped);
			}
		}
		const { buckets, journals, changeFiles, renames, merges, moveFile, pointers } = plan;
		for (const { from, to } of [...buckets, ...roots]) paths.set(from, to);

		const shifts = new Map<string, IndexShift>();
		const edits: StagedEdit[] = [];
		for (const journal of journals.values()) {
			// Resume may have appended after discovery but cannot modify the journal after its lease is taken.
			const current = await journalAt(journal.file);
			if (!current || current.prefix.header.id !== journal.prefix.header.id) {
				throw new CliUsageError(`Session changed during the move: ${journal.file}; retry`);
			}
			const staged = await stageJournal(current, rebase, moveFile, scratch);
			if (!staged) continue;
			edits.push(staged.edit);
			shifts.set(journal.file, staged.shift);
		}
		for (const pointer of pointers) {
			edits.push(
				await stage(
					pointer.file,
					pointer.target,
					scratch,
					(file, mode) => Bun.write(file, pointer.text, { mode }),
					pointer.stat,
				),
			);
		}

		for (const file of changeFiles) {
			const archived = path.basename(file) === CHANGE_JOURNAL_ARCHIVE_FILE;
			const { text, stat } = archived
				? { stat: await fs.promises.stat(file), text: (await readJournalArchive(file)).toString("utf8") }
				: await readPointer(file);
			let changed = false;
			const lines = text.split("\n").map(line => {
				if (!line.trim()) return line;
				let record: { type?: unknown; path?: unknown };
				try {
					record = JSON.parse(line);
				} catch {
					return line;
				}
				if (record?.type !== "change" || typeof record.path !== "string") return line;
				const mapped = rebase(record.path);
				if (mapped === record.path) return line;
				changed = true;
				return JSON.stringify({ ...record, path: mapped });
			});
			if (changed) {
				const content = archived ? await packJournal(lines.join("\n")) : lines.join("\n");
				edits.push(await stage(file, file, scratch, (next, mode) => Bun.write(next, content, { mode }), stat));
			}
		}

		const transcriptDb = getTranscriptIndexDbPath();
		if (await lstat(transcriptDb)) {
			const indexLock = tryAcquireFileLock(`${transcriptDb}.sync`);
			if (!indexLock) throw new CliUsageError("OMP transcript indexing is in progress; retry shortly");
			locks.push(indexLock);
		}
		// The copy lands beside the destination so publishing it stays an atomic rename.
		let tree = from;
		if (crossDevice) {
			const dir = await fs.promises.mkdtemp(path.join(parent, ".omp-mv-"));
			scratch.push(dir);
			tree = path.join(dir, "tree");
			await fs.promises.cp(from, tree, {
				recursive: true,
				preserveTimestamps: true,
				verbatimSymlinks: true,
				errorOnExist: true,
				force: false,
			});
		}
		using db = new Database(":memory:");
		db.run(`PRAGMA busy_timeout = ${getDbBusyTimeoutMs()}`);
		for (const [schema, file] of stores) {
			db.run(`ATTACH DATABASE ? AS ${schema}`, [(await lstat(file)) ? file : ":memory:"]);
		}
		// Resolve every stored path before taking the write lock. Under it the plan re-reads the rows,
		// since other processes may have written since, but rebase answers them from its memo.
		planIndexMoves(db, rebase, moveFile, shifts);
		await broker?.publishing();
		db.run("BEGIN IMMEDIATE");
		for (const { sql, args } of planIndexMoves(db, rebase, moveFile, shifts)) db.query(sql).run(...args);
		const intent = await fs.promises.open(marker, "wx", 0o600);
		markerWritten = true;
		try {
			await intent.writeFile(
				JSON.stringify({
					roots,
					...(tree !== from && { copy: tree }),
					buckets: renames,
					merges,
					edits: edits.map(({ file, target, backup }) => ({ file, target, backup })),
				}),
			);
		} finally {
			await intent.close();
		}
		for (const edit of edits) await publishEdit(edit, undo);
		if (tree !== from) {
			// The copy predates the edits just published inside the source tree; carry them over.
			for (const { target } of edits) {
				const moved = rebase(target);
				if (moved !== target)
					await fs.promises.cp(target, path.join(tree, path.relative(to, moved)), { preserveTimestamps: true });
			}
		}
		for (const move of renames) await publishRename(move, undo);
		for (const move of merges) await publishMerge(move, undo);
		if (!virtual) await publishRename({ from: tree, to }, undo);
		db.run("COMMIT");
		committed = true;
		// Committed: nothing past this point may roll back.
		undo.length = 0;
		movedPath = moveFile;
		if (broker) {
			safeToThaw = false;
			try {
				await broker.moved([...paths].map(([from, to]) => ({ from, to })));
				safeToThaw = true;
			} catch (error) {
				keepBackups = true;
				throw new CliUsageError(
					`Moved to ${to}, but live sessions have not confirmed the new paths: ${errorMessage(error)}. Inspect ${marker}; do not repeat the move.`,
				);
			}
		}
		if (tree !== from) {
			try {
				await fs.promises.rm(from, { recursive: true });
			} catch (err) {
				throw new CliUsageError(`Moved to ${to}, but could not remove ${from}: ${errorMessage(err)}`);
			}
		}
		return to;
	} catch (err) {
		failure = err;
		const errors: unknown[] = [];
		for (const rollback of undo.reverse()) {
			try {
				await rollback();
			} catch (error) {
				errors.push(error);
			}
		}
		if (errors.length) {
			keepBackups = true;
			safeToThaw = false;
			throw new AggregateError(
				[err, ...errors],
				`Move could not be rolled back; originals remain in ${scratch.join(", ")}`,
			);
		}
		if (hasFsCode(err, "EXDEV"))
			throw new CliUsageError(
				"Source and destination are on different mounts; move the directory yourself, then run `omp mv --virtual`",
			);
		throw err;
	} finally {
		try {
			if (!keepBackups) {
				for (const dir of scratch) await fs.promises.rm(movedPath(dir), { recursive: true, force: true });
				if (markerWritten) await fs.promises.rm(marker, { force: true });
			}
		} finally {
			try {
				for (const held of locks.reverse()) held.release();
			} finally {
				await broker?.close({ thaw: safeToThaw, movedTo: committed ? to : undefined, failure });
			}
		}
	}
}
