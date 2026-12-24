import type { Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEexist, isEnoent, isEnotdir, logger, pathIsWithinLexical } from "@oh-my-pi/pi-utils";
import { type FileSnapshot, readSnapshot } from "../commit/selective/journal";
import type { ChangedFile, JudgeFiles } from "../tools/earlier-calls";
import { formatPathRelativeToCwd, removalDestination, writeDestination } from "../tools/path-utils";
import type { FileChangeReport } from "../tools/registry";
import { ToolError, throwIfAborted } from "../tools/tool-errors";
import type {
	CreateFile,
	CreateFileOptions,
	DeleteFile,
	DeleteFileOptions,
	Position,
	Range,
	RenameFile,
	RenameFileOptions,
	TextDocumentEdit,
	TextEdit,
	WorkspaceEdit,
} from "./types";
import { uriToFile } from "./uri";
import { readTextFromDisk } from "./utils";

// =============================================================================
// Text Edit Application
// =============================================================================

/**
 * Apply text edits to a string in-memory.
 * Edits are applied in reverse order (bottom-to-top) to preserve line/character indices.
 */
export function applyTextEditsToString(content: string, edits: TextEdit[]): string {
	const lines = content.split("\n");
	const sortedEdits = sortAndValidateTextEdits(edits);

	for (const edit of sortedEdits) {
		const { start, end } = edit.range;

		// Single-line edit: replace substring within same line
		if (start.line === end.line) {
			const line = lines[start.line] || "";
			lines[start.line] = line.slice(0, start.character) + edit.newText + line.slice(end.character);
		} else {
			// Multi-line edit: splice across multiple lines
			const startLine = lines[start.line] || "";
			const endLine = lines[end.line] || "";
			const newContent = startLine.slice(0, start.character) + edit.newText + endLine.slice(end.character);
			lines.splice(start.line, end.line - start.line + 1, ...newContent.split("\n"));
		}
	}

	return lines.join("\n");
}

export function comparePosition(a: Position, b: Position): number {
	return a.line === b.line ? a.character - b.character : a.line - b.line;
}
export function positionsEqual(a: Position, b: Position): boolean {
	return a.line === b.line && a.character === b.character;
}

function rangesEqual(a: Range, b: Range): boolean {
	return positionsEqual(a.start, b.start) && positionsEqual(a.end, b.end);
}

export function isEmptyRange(range: Range): boolean {
	return positionsEqual(range.start, range.end);
}

function formatRange(range: Range): string {
	return `${range.start.line + 1}:${range.start.character + 1}-${range.end.line + 1}:${range.end.character + 1}`;
}

/** True when two ranges overlap (share any position other than a touching boundary). */
export function rangesOverlap(a: Range, b: Range): boolean {
	return comparePosition(a.start, b.end) < 0 && comparePosition(b.start, a.end) < 0;
}

/**
 * Sort edits bottom-to-top for in-place application and reject overlaps.
 * Equal start positions tiebreak by original array index descending so that,
 * applied bottom-up, inserts at the same position land in array order
 * (LSP spec: the order of edits in the array defines the order in the result).
 * Byte-identical non-empty range edits are idempotent, so duplicate server
 * output is collapsed before overlap validation.
 */
function rejectSnippetTextEdits(edits: TextEdit[]): void {
	for (const edit of edits) {
		if ("insertTextFormat" in edit && edit.insertTextFormat === 2) {
			throw new ToolError("snippet-formatted LSP edits are unsupported");
		}
	}
}

export function sortAndValidateTextEdits(edits: TextEdit[]): TextEdit[] {
	rejectSnippetTextEdits(edits);
	const sorted = edits
		.map((edit, index) => ({ edit, index }))
		.sort((a, b) => {
			if (a.edit.range.start.line !== b.edit.range.start.line) {
				return b.edit.range.start.line - a.edit.range.start.line;
			}
			if (a.edit.range.start.character !== b.edit.range.start.character) {
				return b.edit.range.start.character - a.edit.range.start.character;
			}
			return b.index - a.index;
		})
		.map(entry => entry.edit);
	const unique: TextEdit[] = [];
	for (const edit of sorted) {
		const prev = unique[unique.length - 1];
		if (prev && !isEmptyRange(edit.range) && rangesEqual(prev.range, edit.range) && prev.newText === edit.newText) {
			continue;
		}
		unique.push(edit);
	}

	// Detect overlapping ranges: in reverse-sorted order, each edit's start
	// must be >= the next edit's end. If not, the edits would clobber each other
	// once applied bottom-up.
	for (let i = 0; i < unique.length - 1; i++) {
		const later = unique[i].range;
		const earlier = unique[i + 1].range;
		if (comparePosition(earlier.end, later.start) > 0) {
			throw new ToolError(
				`overlapping LSP edits: ${formatRange(earlier)} conflicts with ${formatRange(later)}; LSP produced inconsistent edits`,
			);
		}
	}

	return unique;
}

/**
 * Flatten a WorkspaceEdit's text edits into a Map<uri, TextEdit[]>.
 * Resource operations (create/rename/delete) are ignored — callers handle them separately.
 */
export function flattenWorkspaceTextEdits(edit: WorkspaceEdit): Map<string, TextEdit[]> {
	const out = new Map<string, TextEdit[]>();
	const push = (uri: string, edits: TextEdit[]) => {
		if (edits.length === 0) return;
		const prev = out.get(uri);
		if (prev) prev.push(...edits);
		else out.set(uri, [...edits]);
	};
	if (edit.changes) {
		const changes = edit.changes;
		for (const uri in changes) push(uri, changes[uri]);
	}
	if (edit.documentChanges) {
		for (const change of edit.documentChanges) {
			if ("textDocument" in change && change.textDocument && "edits" in change && change.edits) {
				const tdc = change as TextDocumentEdit;
				const textEdits = tdc.edits.filter((e): e is TextEdit => "range" in e && "newText" in e);
				push(tdc.textDocument.uri, textEdits);
			}
		}
	}
	return out;
}

/**
 * Apply text edits to a file and return the text written.
 * Edits are applied in reverse order (bottom-to-top) to preserve line/character indices.
 */
export async function applyTextEdits(filePath: string, edits: TextEdit[]): Promise<string> {
	const content = await readTextFromDisk(filePath);
	const result = applyTextEditsToString(content, edits);
	await Bun.write(filePath, result);
	return result;
}

/** A reference file and the text edits a rename computed for it. */
export interface RenameReferenceEdit {
	filePath: string;
	edits: TextEdit[];
}

/**
 * Apply a rename's reference edits and then move `source` → `dest` as one unit.
 *
 * The reference edits (import/usage rewrites in other files) must be written
 * before the move so their positions match the pre-move file contents, but a
 * failed move must not leave those files half-rewritten: each edited file is
 * snapshotted first, and if `mkdir`/`rename` throws, every snapshot is restored
 * before the error propagates. A failed move therefore leaves the source,
 * destination, and every reference file exactly as they were.
 *
 * `recordFileChange` receives the edits and the move once both are on disk; a rolled-back rename reports nothing.
 *
 * @throws the original `mkdir`/`rename` error, after rolling back the edits.
 */
export async function applyEditsThenRename(
	references: RenameReferenceEdit[],
	source: string,
	dest: string,
	recordFileChange?: RecordFileChange,
): Promise<void> {
	const backups: Array<{ filePath: string; original: string }> = [];
	const edited: FileChangeReport[] = [];
	for (const { filePath, edits } of references) {
		backups.push({ filePath, original: await readTextFromDisk(filePath) });
		await applyJournaledTextEdits(filePath, edits, recordFileChange && (change => edited.push(change)));
	}
	const moved = recordFileChange ? await snapshotFiles(source) : [];
	try {
		await fs.mkdir(path.dirname(dest), { recursive: true });
		await fs.rename(source, dest);
	} catch (err) {
		await Promise.all(backups.map(({ filePath, original }) => Bun.write(filePath, original)));
		throw err;
	}
	if (recordFileChange) {
		for (const change of edited) recordFileChange(change);
		journalMove(moved, source, dest, [], recordFileChange);
	}
}

// =============================================================================
// Workspace Edit Application
// =============================================================================

export type WorkspaceEditOp =
	| { kind: "text"; uri: string; edits: TextEdit[] }
	| { kind: "create"; uri: string; options?: CreateFileOptions }
	| { kind: "rename"; oldUri: string; newUri: string; options?: RenameFileOptions }
	| { kind: "delete"; uri: string; options?: DeleteFileOptions };

/**
 * Flatten documentChanges into an ordered op list. Text edits are accumulated
 * per-URI and flushed before any resource op that touches the same URI (or,
 * for folder rename/delete, any descendant URI) so that renames, creates, and
 * deletes always see the correct prior file state.
 */
function planDocumentChanges(documentChanges: NonNullable<WorkspaceEdit["documentChanges"]>): WorkspaceEditOp[] {
	const ops: WorkspaceEditOp[] = [];
	const pending = new Map<string, TextEdit[]>();

	const flushUri = (uri: string) => {
		const edits = pending.get(uri);
		if (!edits) return;
		pending.delete(uri);
		ops.push({ kind: "text", uri, edits });
	};

	// Flush the exact URI plus every pending descendant (for folder-level
	// resource ops where the queued edits target child files of the target).
	const flushSubtree = (uri: string) => {
		const prefix = uri.endsWith("/") ? uri : `${uri}/`;
		const matches: string[] = [];
		for (const candidate of pending.keys()) {
			if (candidate === uri || candidate.startsWith(prefix)) matches.push(candidate);
		}
		for (const target of matches) {
			flushUri(target);
		}
	};

	for (const change of documentChanges) {
		if ("textDocument" in change && change.textDocument && "edits" in change && change.edits) {
			const tdc = change as TextDocumentEdit;
			const uri = tdc.textDocument.uri;
			const textEdits = tdc.edits.filter((e): e is TextEdit => "range" in e && "newText" in e);
			if (textEdits.length > 0) {
				const prev = pending.get(uri);
				if (prev) prev.push(...textEdits);
				else pending.set(uri, [...textEdits]);
			}
		} else if ("kind" in change && change.kind) {
			if (change.kind === "create") {
				const createOp = change as CreateFile;
				flushUri(createOp.uri);
				ops.push({ kind: "create", uri: createOp.uri, options: createOp.options });
			} else if (change.kind === "rename") {
				const renameOp = change as RenameFile;
				// Per LSP §3.16.2 documentChanges are applied in declared order.
				// Flush both the source subtree (so prior edits land before the move)
				// AND the destination subtree (so prior edits land on whatever exists
				// at newUri before the rename overwrites/replaces it — relevant under
				// `options.overwrite` and `options.ignoreIfExists`).
				flushSubtree(renameOp.oldUri);
				flushSubtree(renameOp.newUri);
				ops.push({
					kind: "rename",
					oldUri: renameOp.oldUri,
					newUri: renameOp.newUri,
					options: renameOp.options,
				});
			} else if (change.kind === "delete") {
				const deleteOp = change as DeleteFile;
				flushSubtree(deleteOp.uri);
				ops.push({ kind: "delete", uri: deleteOp.uri, options: deleteOp.options });
			}
		}
	}

	// Flush text edits not followed by a resource op.
	for (const uri of Array.from(pending.keys())) {
		flushUri(uri);
	}

	return ops;
}

/** The operations of `edit` in the order {@link applyWorkspaceEdit} runs them. */
export function workspaceEditOps(edit: WorkspaceEdit): WorkspaceEditOp[] {
	if (edit.documentChanges) return planDocumentChanges(edit.documentChanges);
	return Object.entries(edit.changes ?? {}).map(([uri, edits]) => ({ kind: "text", uri, edits }));
}

/**
 * Has `judgeFiles` judge every file `ops` change, and rejects when it refuses one or `signal` aborted meanwhile. Every
 * edit a language server decides on passes here before its first write, whatever applies it, with its operations in the
 * order they will run. The files are listed at most once, and only when `judgeFiles` asks for them.
 */
export async function judgeWorkspaceEdit(
	ops: readonly WorkspaceEditOp[],
	judgeFiles: JudgeFiles | undefined,
	signal?: AbortSignal,
): Promise<void> {
	let files: Promise<ChangedFile[]> | undefined;
	await judgeFiles?.(() => (files ??= changedFiles(ops)));
	throwIfAborted(signal);
}

/**
 * The files `ops` change, create, move or delete, with the text they write to each. A directory they move or delete
 * counts with every file in it, a moved one at both ends, and so does a directory that a move overwrites. Each operation
 * is followed through the links as the ones before it leave them: a write to a link they moved changes the file it leads
 * to from there.
 */
async function changedFiles(ops: readonly WorkspaceEditOp[]): Promise<ChangedFile[]> {
	const planned = new PlannedFiles();
	const written: ChangedFile[] = [];
	const moved = new Map<string, ChangedFile>();
	/** Adds what is `inside` the directory `root`, or `root` itself for `""`; `entry` is where `root` really is. */
	const addMoved = (root: string, entry: string | undefined, inside: readonly string[]) => {
		for (const name of inside) {
			const file = path.join(root, name);
			const destination = entry === undefined ? undefined : path.join(entry, name);
			moved.set(`${file}\0${destination}`, { path: file, moved: true, destination });
		}
	};
	const contents = async (entry: string | undefined) => ["", ...(entry ? await planned.below(entry) : [])];
	for (const op of ops) {
		if (op.kind === "text") {
			const file = uriToFile(op.uri);
			const destination = await writeDestination(file, planned.diskPath);
			written.push({ path: file, text: op.edits.map(({ newText }) => newText), destination });
		} else if (op.kind === "create") {
			const file = uriToFile(op.uri);
			const destination = await writeDestination(file, planned.diskPath);
			written.push({ path: file, destination });
			if (destination !== undefined && !(await planned.exists(destination))) await planned.create(destination);
		} else if (op.kind === "delete") {
			const root = uriToFile(op.uri);
			const entry = await removalDestination(root, planned.diskPath);
			addMoved(root, entry, await contents(entry));
			if (entry !== undefined) planned.remove(entry);
		} else {
			const source = uriToFile(op.oldUri);
			const dest = uriToFile(op.newUri);
			const from = await removalDestination(source, planned.diskPath);
			const to = await removalDestination(dest, planned.diskPath);
			addMoved(dest, to, await contents(to));
			const carried = await contents(from);
			addMoved(source, from, carried);
			addMoved(dest, to, carried);
			if (from === undefined || to === undefined) continue;
			// Without `overwrite`, a move to an existing entry is skipped or fails.
			if (op.options?.overwrite || !(await planned.exists(to))) await planned.move(from, to);
		}
	}
	return [...written, ...moved.values()];
}

/** What is at an entry: what the disk has at `disk` now, a file or directory an operation created, or nothing. */
type HeldEntry = { disk: string } | "file" | "directory" | undefined;

/**
 * The files as operations that have not run yet will leave them. An entry is an absolute path with the links of its
 * directory followed.
 */
class PlannedFiles {
	/** What the operations moved, created or removed, by entry; everything else stays as it is on disk. */
	readonly #entries = new Map<string, HeldEntry>();

	#heldAt(entry: string): HeldEntry {
		for (let at = entry; ; at = path.dirname(at)) {
			if (this.#entries.has(at)) {
				const held = this.#entries.get(at);
				if (at === entry) return held;
				return typeof held === "object" ? { disk: path.join(held.disk, path.relative(at, entry)) } : undefined;
			}
			if (at === path.dirname(at)) return { disk: entry };
		}
	}

	/** Where the disk has now what will be at `entry`; undefined when nothing on disk will be there. */
	readonly diskPath = (entry: string): string | undefined => {
		const held = this.#heldAt(entry);
		return typeof held === "object" ? held.disk : undefined;
	};

	async exists(entry: string): Promise<boolean> {
		const held = this.#heldAt(entry);
		return typeof held === "object" ? (await entryStat(held.disk)) !== undefined : held !== undefined;
	}

	/** The paths, relative to `root`, of the files and links in it and the directories below it; no link is entered. */
	async below(root: string): Promise<string[]> {
		const names: string[] = [];
		const inside = [...this.#entries].filter(([entry]) => entry !== root && pathIsWithinLexical(root, entry));
		for (const [entry, held] of [[root, this.#heldAt(root)] as const, ...inside]) {
			const name = path.relative(root, entry);
			if (held === "file") names.push(name);
			if (typeof held !== "object") continue;
			const stat = await entryStat(held.disk);
			if (!stat?.isDirectory()) {
				if (stat) names.push(name);
				continue;
			}
			for await (const { path: file } of entriesBelow(held.disk)) {
				const below = path.relative(held.disk, file);
				// Skips what an operation moved away, removed or replaced.
				if (this.diskPath(path.join(entry, below)) === file) names.push(path.join(name, below));
			}
		}
		return names.filter(name => name !== "");
	}

	/** Creates the missing directories above `entry`, as each operation that puts something there does. */
	async #createParents(entry: string): Promise<void> {
		for (let at = path.dirname(entry); !(await this.exists(at)); at = path.dirname(at)) {
			this.#entries.set(at, "directory");
		}
	}

	async create(entry: string): Promise<void> {
		await this.#createParents(entry);
		this.#entries.set(entry, "file");
	}

	remove(entry: string): void {
		for (const inner of this.#entries.keys()) if (pathIsWithinLexical(entry, inner)) this.#entries.delete(inner);
		this.#entries.set(entry, undefined);
	}

	async move(from: string, to: string): Promise<void> {
		if (from === to) return;
		await this.#createParents(to);
		const held = this.#heldAt(from);
		const inside = [...this.#entries].filter(([entry]) => entry !== from && pathIsWithinLexical(from, entry));
		this.remove(to);
		this.remove(from);
		this.#entries.set(to, held);
		for (const [entry, inner] of inside) this.#entries.set(path.join(to, path.relative(from, entry)), inner);
	}
}

/** What `file` itself is, a link not followed; undefined when it is missing. */
async function entryStat(file: string): Promise<Stats | undefined> {
	try {
		return await fs.lstat(file);
	} catch (error) {
		if (isEnoent(error) || isEnotdir(error)) return undefined;
		throw error;
	}
}

/**
 * Everything in the directory `root` and the directories below it, except those directories. A link is listed and never
 * entered, as a move or deletion of `root` treats it; a recursive `readdir` would enter it, and fail on a cycle.
 */
export async function* entriesBelow(root: string): AsyncGenerator<{ path: string; isFile: boolean }> {
	const directories = [root];
	for (const directory of directories) {
		for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
			const entryPath = path.join(directory, entry.name);
			if (entry.isDirectory()) directories.push(entryPath);
			else yield { path: entryPath, isFile: entry.isFile() };
		}
	}
}

/** One filesystem mutation actually performed by {@link applyWorkspaceEdit}. */
export type ExecutedWorkspaceChange =
	| { kind: "edit"; uri: string }
	| { kind: "create"; uri: string }
	| { kind: "rename"; oldUri: string; newUri: string }
	| { kind: "delete"; uri: string };

/** Observers of the writes {@link applyWorkspaceEdit} performs. */
export interface WorkspaceEditHooks {
	/** Fires after each filesystem mutation, including those of an edit that later throws. */
	onExecuted?: (change: ExecutedWorkspaceChange) => void;
	/**
	 * Journals the contents of each file an operation changed, before and after it (`tool: "lsp"`), so
	 * `commit.draft()` attributes the change to the calling agent. A move is a deletion and a creation.
	 */
	recordFileChange?: RecordFileChange;
}

/** The session's journal hook, `ToolSession.recordFileChange`. */
export type RecordFileChange = (change: FileChangeReport) => void;

/** Apply `edits` to `filePath`, reporting the write through `recordFileChange` when given. */
async function applyJournaledTextEdits(
	filePath: string,
	edits: TextEdit[],
	recordFileChange: RecordFileChange | undefined,
): Promise<void> {
	const before = recordFileChange && (await readSnapshot(filePath));
	const after = await applyTextEdits(filePath, edits);
	if (before) recordFileChange?.({ path: filePath, tool: "lsp", before: before.text, after });
}

interface FileContents extends FileSnapshot {
	path: string;
}

/** Contents of the regular files at or below `root`. Symlinks and what cannot be read go unjournaled. */
async function snapshotFiles(root: string): Promise<FileContents[]> {
	const files: string[] = [];
	try {
		const stat = await fs.lstat(root);
		if (stat.isDirectory()) {
			for await (const entry of entriesBelow(root)) if (entry.isFile) files.push(entry.path);
		} else if (stat.isFile()) {
			files.push(root);
		}
	} catch {
		return [];
	}
	const contents: FileContents[] = [];
	for (const file of files) {
		const snapshot = await readSnapshot(file);
		if (snapshot) contents.push({ path: file, text: snapshot.text });
	}
	return contents;
}

function journalDelete(files: readonly FileContents[], recordFileChange: RecordFileChange): void {
	for (const file of files) recordFileChange({ path: file.path, tool: "lsp", before: file.text, after: null });
}

/** Report the move of `source`, holding `moved`, to `dest`, where it replaced `overwritten`. */
function journalMove(
	moved: readonly FileContents[],
	source: string,
	dest: string,
	overwritten: readonly FileContents[],
	recordFileChange: RecordFileChange,
): void {
	journalDelete(moved, recordFileChange);
	const replaced = new Map(overwritten.map(file => [file.path, file]));
	for (const file of moved) {
		const target = path.join(dest, path.relative(source, file.path));
		recordFileChange({ path: target, tool: "lsp", before: replaced.get(target)?.text ?? null, after: file.text });
		replaced.delete(target);
	}
	journalDelete([...replaced.values()], recordFileChange);
}

/** What {@link applyWorkspaceEdit} did: human-readable summaries plus the ops that really ran. */
export interface WorkspaceEditResult {
	applied: string[];
	/** Ops that mutated the filesystem — skipped `ignoreIfExists`/`ignoreIfNotExists` ops are excluded. */
	executed: ExecutedWorkspaceChange[];
}

/**
 * Apply a workspace edit (collection of file changes).
 * All text-edit batches are overlap-validated before anything is written so a
 * conflict throws without leaving the workspace half-applied.
 *
 * `hooks.onExecuted` fires after each filesystem mutation. When a later op throws,
 * the callback has already reported the executed prefix — callers that must
 * reconcile external state (e.g. LSP overlays) rely on this because the
 * returned {@link WorkspaceEditResult} is lost on failure. `hooks.recordFileChange`
 * likewise journals each operation as it lands.
 */
export async function applyWorkspaceEdit(
	edit: WorkspaceEdit,
	cwd: string,
	hooks: WorkspaceEditHooks = {},
): Promise<WorkspaceEditResult> {
	const { recordFileChange } = hooks;
	const applied: string[] = [];
	const executed: ExecutedWorkspaceChange[] = [];
	const record = (change: ExecutedWorkspaceChange) => {
		executed.push(change);
		hooks.onExecuted?.(change);
	};

	if (edit.documentChanges) {
		const ops = planDocumentChanges(edit.documentChanges);
		for (const op of ops) {
			if (op.kind === "text") sortAndValidateTextEdits(op.edits);
		}
		for (const op of ops) {
			if (op.kind === "text") {
				const filePath = uriToFile(op.uri);
				await applyJournaledTextEdits(filePath, op.edits, recordFileChange);
				applied.push(`Applied ${op.edits.length} edit(s) to ${formatPathRelativeToCwd(filePath, cwd)}`);
				record({ kind: "edit", uri: op.uri });
			} else if (op.kind === "create") {
				const filePath = uriToFile(op.uri);
				await fs.mkdir(path.dirname(filePath), { recursive: true });
				// Without `overwrite` the create lands only where nothing existed.
				const before = op.options?.overwrite ? recordFileChange && (await readSnapshot(filePath)) : { text: null };
				try {
					if (op.options?.overwrite) {
						await Bun.write(filePath, "");
					} else {
						const handle = await fs.open(filePath, "wx");
						await handle.close();
					}
				} catch (error) {
					if (!(op.options?.ignoreIfExists && !op.options.overwrite && isEexist(error))) {
						throw error;
					}
					continue;
				}
				if (before) recordFileChange?.({ path: filePath, tool: "lsp", before: before.text, after: "" });
				applied.push(`Created ${formatPathRelativeToCwd(filePath, cwd)}`);
				record({ kind: "create", uri: op.uri });
			} else if (op.kind === "rename") {
				const oldPath = uriToFile(op.oldUri);
				const newPath = uriToFile(op.newUri);
				await fs.mkdir(path.dirname(newPath), { recursive: true });
				if (oldPath !== newPath) {
					// Displace an overwritten destination into a kernel-reserved sibling
					// temp dir (same filesystem, so the moves stay atomic) instead of
					// deleting it, so a failed rename (EXDEV, permissions) can restore
					// it and leave the workspace exactly as it was.
					let displaced: { dir: string; file: string } | undefined;
					let overwritten: FileContents[] = [];
					try {
						const targetStat = await fs.lstat(newPath);
						if (!op.options?.overwrite) {
							if (op.options?.ignoreIfExists) continue;
							throw new ToolError(`rename target already exists: ${formatPathRelativeToCwd(newPath, cwd)}`);
						}
						// Only displace the destination when it is a distinct file. On a
						// case-insensitive filesystem a case-only rename resolves both
						// paths to the same inode; moving newPath aside would move the
						// source, so let fs.rename change the case in place instead.
						const sourceStat = await fs.lstat(oldPath);
						if (sourceStat.dev !== targetStat.dev || sourceStat.ino !== targetStat.ino) {
							if (recordFileChange) overwritten = await snapshotFiles(newPath);
							const holdDir = await fs.mkdtemp(path.join(path.dirname(newPath), ".omp-displaced-"));
							const holdFile = path.join(holdDir, path.basename(newPath));
							try {
								await fs.rename(newPath, holdFile);
							} catch (error) {
								await fs.rm(holdDir, { recursive: true, force: true }).catch(() => {});
								throw error;
							}
							displaced = { dir: holdDir, file: holdFile };
						}
					} catch (error) {
						if (!isEnoent(error)) throw error;
					}
					const moved = recordFileChange ? await snapshotFiles(oldPath) : [];
					try {
						await fs.rename(oldPath, newPath);
					} catch (error) {
						if (displaced) {
							try {
								await fs.rename(displaced.file, newPath);
							} catch {
								// Restoration failed: the destination really is gone, so
								// report it to reconciliation as an executed delete.
								if (recordFileChange) journalDelete(overwritten, recordFileChange);
								record({ kind: "delete", uri: op.newUri });
							}
							await fs.rm(displaced.dir, { recursive: true, force: true }).catch(() => {});
						}
						throw error;
					}
					if (recordFileChange) journalMove(moved, oldPath, newPath, overwritten, recordFileChange);
					if (displaced) {
						await fs.rm(displaced.dir, { recursive: true, force: true }).catch((error: unknown) => {
							logger.debug("LSP rename: failed to remove displaced overwrite target", {
								displaced: displaced?.dir,
								error: error instanceof Error ? error.message : String(error),
							});
						});
					}
				}
				applied.push(`Renamed ${formatPathRelativeToCwd(oldPath, cwd)} → ${formatPathRelativeToCwd(newPath, cwd)}`);
				record({ kind: "rename", oldUri: op.oldUri, newUri: op.newUri });
			} else {
				const filePath = uriToFile(op.uri);
				const deleted = recordFileChange ? await snapshotFiles(filePath) : [];
				try {
					const stat = await fs.lstat(filePath);
					if (stat.isDirectory() && !stat.isSymbolicLink() && !op.options?.recursive) {
						await fs.rmdir(filePath);
					} else {
						await fs.rm(filePath, { recursive: op.options?.recursive ?? false });
					}
				} catch (error) {
					if (!(op.options?.ignoreIfNotExists && isEnoent(error))) throw error;
					continue;
				}
				if (recordFileChange) journalDelete(deleted, recordFileChange);
				applied.push(`Deleted ${formatPathRelativeToCwd(filePath, cwd)}`);
				record({ kind: "delete", uri: op.uri });
			}
		}
	} else if (edit.changes) {
		// Legacy changes-map path: validate every file's edits before writing any.
		const changes = edit.changes;
		for (const uri in changes) {
			sortAndValidateTextEdits(changes[uri]);
		}
		for (const uri in changes) {
			const textEdits = changes[uri];
			if (textEdits.length === 0) continue;
			const filePath = uriToFile(uri);
			await applyJournaledTextEdits(filePath, textEdits, recordFileChange);
			applied.push(`Applied ${textEdits.length} edit(s) to ${formatPathRelativeToCwd(filePath, cwd)}`);
			record({ kind: "edit", uri });
		}
	}

	return { applied, executed };
}
