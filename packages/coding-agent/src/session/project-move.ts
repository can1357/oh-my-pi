import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import { pipeline } from "node:stream/promises";
import {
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
import { readSessionHeaderPrefix, type SessionHeaderPrefix } from "./session-header-id";
import { parseTerminalBreadcrumb, sessionDirForCwd, sessionDirNamesForCwd } from "./session-paths";
import { tryAcquireSessionLease } from "./session-storage";

interface Rename {
	from: string;
	to: string;
}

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
}

async function collectManaged(roots: readonly Rename[], sessions: string, rebase: MapPath): Promise<SessionsToMove> {
	const { to } = roots[0];
	const names = new Set(roots.flatMap(root => [...sessionDirNamesForCwd(root.from)]));
	const descendantPrefixes = [...names].map(name =>
		name.endsWith("--") ? `${name.slice(0, -2)}-` : name === "-" ? "-" : `${name}-`,
	);
	const buckets: Rename[] = [];
	const journals = new Map<string, Journal>();
	for (const entry of await list(sessions)) {
		const exact = names.has(entry.name);
		if (
			!exact &&
			!descendantPrefixes.some(prefix => entry.name.startsWith(prefix)) &&
			!/^(?:abs|home|tmp)-.+-[a-f0-9]{64}$/.test(entry.name)
		)
			continue;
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
			const cwd = journal.prefix.header.cwd;
			if (typeof cwd !== "string") continue;
			const newCwd = rebase(cwd);
			if (newCwd === cwd) continue;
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
			if (item.isDirectory() && !item.name.startsWith(".")) await collectNested(path.join(dir, item.name), journals);
		}
	}
	return { buckets, journals };
}

async function collectNested(dir: string, journals: Map<string, Journal>): Promise<void> {
	for (const item of await list(dir)) {
		if (item.name.startsWith(".") || item.name === "local" || item.name === "blobs") continue;
		const file = path.join(dir, item.name);
		if (item.isDirectory()) await collectNested(file, journals);
		else if (item.isFile() && item.name.endsWith(".jsonl") && item.name !== "changes.jsonl") {
			const journal = await journalAt(file);
			if (journal) journals.set(file, journal);
		}
	}
}

interface TextEdit {
	file: string;
	target: string;
	text: string;
}

async function collectPointers(
	journals: Map<string, Journal>,
	rebase: MapPath,
	moveFile: MapPath,
): Promise<TextEdit[]> {
	const edits: TextEdit[] = [];
	const custom = getCustomSessionFilesDir();
	for (const marker of await list(custom)) {
		if (!marker.isFile() || marker.name.startsWith(".")) continue;
		const file = path.join(custom, marker.name);
		const stored = await Bun.file(file).text();
		const session = stored.trim();
		if (!path.isAbsolute(session)) continue;
		const target = moveFile(session);
		if (target !== session) edits.push({ file, target: path.join(custom, hashPath(target)), text: target });
		if (!journals.has(session) && (await lstat(session))?.isFile()) {
			const journal = await journalAt(session);
			const cwd = journal?.prefix.header.cwd;
			if (journal && typeof cwd === "string" && (rebase(cwd) !== cwd || target !== session))
				journals.set(session, journal);
		}
	}
	const terminal = getTerminalSessionsDir();
	for (const pointer of await list(terminal)) {
		if (!pointer.isFile() || pointer.name.startsWith(".")) continue;
		const file = path.join(terminal, pointer.name);
		const raw = await Bun.file(file).text();
		const crumb = parseTerminalBreadcrumb(raw);
		if (!crumb) continue;
		const cwd = rebase(crumb.cwd);
		const resolved = path.resolve(crumb.cwd, crumb.sessionFile);
		const moved = moveFile(resolved);
		if (cwd === crumb.cwd && moved === resolved) continue;
		const session = path.isAbsolute(crumb.sessionFile) ? moved : path.relative(cwd, moved);
		const [, , ...extra] = raw.split("\n");
		edits.push({ file, target: file, text: [cwd, session, ...extra].join("\n") });
	}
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
): Promise<StagedEdit> {
	const stat = await fs.promises.stat(file);
	const dir = await fs.promises.mkdtemp(path.join(path.dirname(file), ".omp-mv-"));
	scratch.push(dir);
	const next = path.join(dir, "new");
	await write(next, stat.mode & 0o777);
	await fs.promises.utimes(next, stat.atime, stat.mtime);
	return { file, target, next, backup: path.join(dir, "original"), stat };
}

async function publishEdit(edit: StagedEdit, undo: Undo[]): Promise<void> {
	const current = await fs.promises.lstat(edit.file);
	if (current.ino !== edit.stat.ino || current.size !== edit.stat.size || current.mtimeMs !== edit.stat.mtimeMs) {
		throw new CliUsageError(`Changed during the move: ${edit.file}; retry`);
	}
	if (edit.file !== edit.target) await requireAbsent(edit.target);
	await fs.promises.rename(edit.file, edit.backup);
	undo.push(() => fs.promises.rename(edit.backup, edit.file));
	await fs.promises.rename(edit.next, edit.target);
	undo.push(() => fs.promises.unlink(edit.target));
}

async function publishRename(move: Rename, undo: Undo[]): Promise<void> {
	await requireAbsent(move.to);
	await fs.promises.rename(move.from, move.to);
	undo.push(() => fs.promises.rename(move.to, move.from));
}

interface IndexShift {
	end: number;
	delta: number;
}

async function stageJournal(
	journal: Journal,
	rebase: MapPath,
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
	if (cwd === header.cwd && !dirs?.some((dir, index) => dir !== additional?.[index])) return undefined;
	const updated = Buffer.from(JSON.stringify({ ...header, cwd, ...(dirs && { additionalDirectories: dirs }) }));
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

/** Open existing stores as one transaction; absent stores/tables contain nothing to relocate. */
function moveIndexes(db: Database, rebase: MapPath, moveFile: MapPath, shifts: ReadonlyMap<string, IndexShift>): void {
	const tableExists = (schema: string, table: string) =>
		db.query(`SELECT 1 FROM ${schema}.sqlite_master WHERE type = 'table' AND name = ?`).get(table) !== null;
	for (const table of ["history", "session_recaps"]) {
		if (!tableExists("history", table)) continue;
		const paths = db
			.query<{ cwd: string }, []>(`SELECT DISTINCT cwd FROM history.${table} WHERE cwd IS NOT NULL`)
			.all();
		const update = db.query(`UPDATE history.${table} SET cwd = ? WHERE cwd = ?`);
		for (const { cwd } of paths) {
			const mapped = rebase(cwd);
			if (mapped !== cwd) update.run(mapped, cwd);
		}
	}
	if (tableExists("transcripts", "files")) {
		const update = db.query(
			"UPDATE transcripts.files SET path = ?, cwd = ?, indexed = indexed + CASE WHEN indexed >= ? THEN ? ELSE 0 END WHERE id = ?",
		);
		for (const row of db.query<IndexFile, []>("SELECT id, path, cwd FROM transcripts.files").all()) {
			const file = moveFile(row.path);
			const cwd = rebase(row.cwd);
			const shift = shifts.get(row.path);
			if (file !== row.path || cwd !== row.cwd || shift?.delta)
				update.run(file, cwd, shift?.end ?? 0, shift?.delta ?? 0, row.id);
		}
	}
	if (tableExists("composer", "entries")) {
		const update = db.query("UPDATE composer.entries SET project = ? WHERE project = ?");
		for (const { project } of db
			.query<{ project: string }, []>("SELECT DISTINCT project FROM composer.entries")
			.all()) {
			const mapped = rebase(project);
			if (mapped !== project) update.run(mapped, project);
		}
	}
}

/** Move a directory and its current profile's local OMP session state without rewriting conversation text. */
export async function moveProject(source: string, destination: string): Promise<string> {
	const given = path.resolve(source);
	const info = await lstat(given);
	if (!info?.isDirectory()) throw new CliUsageError(`Source is not a directory: ${given}`);
	const from = await fs.promises.realpath(given);
	const absoluteDest = path.resolve(destination);
	const parent = await fs.promises.realpath(path.dirname(absoluteDest));
	const to = path.join(parent, path.basename(absoluteDest));
	await requireAbsent(to);
	if (relativePathWithinNormalizedRoot(from, to) !== null)
		throw new CliUsageError("Cannot move a directory into itself");
	if ((await fs.promises.stat(parent)).dev !== info.dev)
		throw new CliUsageError("Source and destination must be on the same filesystem");
	const roots = [{ from, to }];
	if (given !== from) roots.push({ from: given, to });
	const rebase: MapPath = value => mapPath(value, ...roots);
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
		const canonical = resolveEquivalentPath(internal, { throughMissing: true });
		if (rebase(canonical) !== canonical) throw new CliUsageError("Cannot move the active OMP profile directory");
	}

	await fs.promises.mkdir(sessions, { recursive: true });
	const lock = tryAcquireFileLock(path.join(sessions, ".project-move"));
	if (!lock) throw new CliUsageError("Another OMP project move is in progress; retry shortly");
	const locks: FileLockHandle[] = [lock];
	const scratch: string[] = [];
	const undo: Undo[] = [];
	let movedPath: MapPath = value => value;
	let keepBackups = false;
	try {
		const { buckets, journals } = await collectManaged(roots, sessions, rebase);
		const targets = new Set<string>();
		for (const move of buckets) {
			if (targets.has(move.to)) throw new CliUsageError(`Multiple session directories would land at ${move.to}`);
			targets.add(move.to);
			await requireAbsent(move.to);
		}
		const moveFile: MapPath = value => mapPath(value, ...buckets, ...roots);
		const pointers = await collectPointers(journals, rebase, moveFile);
		for (const id of new Set([...journals.values()].map(journal => journal.prefix.header.id))) {
			const lease = tryAcquireSessionLease(id);
			if (!lease) throw new CliUsageError(`Close active OMP session ${id} before moving this directory`);
			locks.push(lease);
		}

		const shifts = new Map<string, IndexShift>();
		const edits: StagedEdit[] = [];
		for (const journal of journals.values()) {
			// Resume may have appended after discovery but cannot modify the journal after its lease is taken.
			const current = await journalAt(journal.file);
			if (!current || current.prefix.header.id !== journal.prefix.header.id) {
				throw new CliUsageError(`Session changed during the move: ${journal.file}; retry`);
			}
			const staged = await stageJournal(current, rebase, scratch);
			if (!staged) continue;
			edits.push(staged.edit);
			shifts.set(journal.file, staged.shift);
		}
		for (const pointer of pointers) {
			edits.push(
				await stage(pointer.file, pointer.target, scratch, (file, mode) => Bun.write(file, pointer.text, { mode })),
			);
		}

		const transcriptDb = getTranscriptIndexDbPath();
		if (await lstat(transcriptDb)) {
			const indexLock = tryAcquireFileLock(`${transcriptDb}.sync`);
			if (!indexLock) throw new CliUsageError("OMP transcript indexing is in progress; retry shortly");
			locks.push(indexLock);
		}
		using db = new Database(":memory:");
		db.run(`PRAGMA busy_timeout = ${getDbBusyTimeoutMs()}`);
		for (const [schema, file] of stores) {
			db.run(`ATTACH DATABASE ? AS ${schema}`, [(await lstat(file)) ? file : ":memory:"]);
		}
		db.run("BEGIN IMMEDIATE");
		moveIndexes(db, rebase, moveFile, shifts);
		for (const edit of edits) await publishEdit(edit, undo);
		for (const move of buckets) await publishRename(move, undo);
		await publishRename(roots[0], undo);
		db.run("COMMIT");
		movedPath = moveFile;
		return to;
	} catch (err) {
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
			throw new AggregateError(
				[err, ...errors],
				`Move could not be rolled back; originals remain in ${scratch.join(", ")}`,
			);
		}
		if (hasFsCode(err, "EXDEV")) throw new CliUsageError("Source and destination must be on the same filesystem");
		throw err;
	} finally {
		try {
			if (!keepBackups)
				for (const dir of scratch) await fs.promises.rm(movedPath(dir), { recursive: true, force: true });
		} finally {
			for (const held of locks.reverse()) held.release();
		}
	}
}
