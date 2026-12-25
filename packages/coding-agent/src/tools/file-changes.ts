/**
 * The files one tool call changed outside the edit tools, for its result's `details.changes`: a bash
 * run's builtins and redirections and the Python it ran, an eval cell's own file I/O, `sh()` and
 * `write()`. The transcript draws each as the card of the edit or write call that would have made it;
 * a file deleted and recreated elsewhere with the same content (`mv`) as one move.
 */
import * as path from "node:path";
import { editDiffPreview } from "@oh-my-pi/pi-natives";
import { normalizeToLF, stripBom } from "../edit/normalize";
import type { EditToolDetails } from "./details/edit";
import type { WriteToolDetails } from "./details/write";
import type { ToolCommandDispatch } from "./tool-commands";

/** One changed file's content before and after (`null`: no file). */
export interface FileChange {
	/** Absolute path. */
	path: string;
	before: string | null;
	after: string | null;
}

/** Inline text limits in UTF-16 code units, before computing a diff and before persisting a card. */
const MAX_DIFF_INPUT_CHARS = 256 * 1024;
const MAX_CHANGE_CARD_CHARS = 64 * 1024;
const MAX_DIFF_LINE_EDITS = 256;
/**
 * Cards one call's `details.changes` holds at most, and their text (diffs, written content) in total;
 * changed files past either cap get no card, only a count (`changesOmitted`).
 */
const MAX_CHANGE_CARDS = 32;
const MAX_CHANGES_CHARS = 256 * 1024;

/** Text as the edit tool compares it: LF line ends, no BOM; returned as is when already so. */
function normalizeText(text: string): string {
	if (text.charCodeAt(0) !== 0xfeff && !text.includes("\r")) return text;
	return normalizeToLF(stripBom(text).text);
}

/** Cut the card at a line end when possible, without scanning the omitted text. */
function boundCardText(text: string): string {
	if (text.length <= MAX_CHANGE_CARD_CHARS) return text;
	const cut = text.lastIndexOf("\n", MAX_CHANGE_CARD_CHARS);
	return `${text.slice(0, cut > 0 ? cut : MAX_CHANGE_CARD_CHARS)}\n… (truncated)`;
}

/** One changed file's card and the length of its text (diff or written content). */
interface ChangeCard {
	dispatch: ToolCommandDispatch;
	chars: number;
}

/**
 * One changed file as the card of the tool that would have made the change: `before` `null` (the
 * file did not exist) is a `write` of `after`; otherwise an `edit` with the diff from `before` to
 * `after`, a delete when `after` is `null`.
 */
async function fileChangeCard({ path, before, after }: FileChange): Promise<ChangeCard> {
	if (before === null) {
		const inner: WriteToolDetails = { resolvedPath: path };
		const content = boundCardText(after ?? "");
		return {
			dispatch: { tool: "write", mode: "execute", exitCode: 0, args: { path, content }, inner },
			chars: content.length,
		};
	}
	const preview =
		before.length + (after?.length ?? 0) <= MAX_DIFF_INPUT_CHARS
			? await editDiffPreview(normalizeText(before), normalizeText(after ?? ""), path, MAX_DIFF_LINE_EDITS)
			: null;
	const deleted = after === null ? ({ op: "delete" } as const) : {};
	const inner: EditToolDetails = preview
		? { diff: boundCardText(preview.diff), firstChangedLine: preview.firstChangedLine, path, ...deleted }
		: { diff: "", diffOmitted: true, path, ...deleted };
	return {
		dispatch: { tool: "edit", mode: "execute", exitCode: 0, args: { path, ...deleted }, inner },
		chars: inner.diff.length,
	};
}

/** A file the call moved: `from` deleted, `to` created with its content. */
interface Move {
	from: string;
	to: string;
}

/** A deleted file's content before, or a created file's after, and its place in the call's changes. */
interface Snapshot {
	file: string;
	content: string;
	order: number;
}

/** A move as the card of an edit that renamed the file without changing it. */
function moveCard({ from, to }: Move): ChangeCard {
	const inner: EditToolDetails = { diff: "", path: to, sourcePath: from, move: to };
	return {
		dispatch: { tool: "edit", mode: "execute", exitCode: 0, args: { path: from, rename: to }, inner },
		chars: 0,
	};
}

/**
 * The call's moves: each deleted file paired with a file the call created holding the same content,
 * one of the same name first. Empty files pair only by name, since any two match. Keyed by both
 * paths: the one changed first maps to the move, the other to `null`, so the move's card takes the
 * first's place in the list.
 */
function pairMoves(
	files: ReadonlyMap<string, { before: string | null; after: string | null }>,
): Map<string, Move | null> {
	const moves = new Map<string, Move | null>();
	const deleted: Snapshot[] = [];
	const created: Snapshot[] = [];
	let order = 0;
	for (const [file, { before, after }] of files) {
		if (after === null) {
			if (before !== null) deleted.push({ file, content: before, order });
		} else if (before === null) created.push({ file, content: after, order });
		order++;
	}
	if (deleted.length === 0 || created.length === 0) return moves;
	const byContent = Map.groupBy(created, entry => entry.content);
	for (const from of deleted) {
		// Absent, or emptied by earlier pairs when more files of this content were deleted than created.
		const targets = byContent.get(from.content);
		if (!targets?.length) continue;
		const name = path.basename(from.file);
		let index = targets.findIndex(target => path.basename(target.file) === name);
		if (index < 0 && from.content !== "") index = 0;
		if (index < 0) continue;
		const [to] = targets.splice(index, 1);
		const move = { from: from.file, to: to.file };
		moves.set(from.file, from.order < to.order ? move : null);
		moves.set(to.file, from.order < to.order ? null : move);
	}
	return moves;
}

/** `details.changes` and `details.changesOmitted` of one call; both absent when it changed nothing. */
export interface FileChangeDetails {
	changes?: ToolCommandDispatch[];
	changesOmitted?: number;
}

/** The files one call changed, by path: what each held before the call first changed it, and after its last change. */
export class FileChanges {
	#files = new Map<string, { before: string | null; after: string | null }>();

	/** The call changed a file. */
	add({ path, before, after }: FileChange): void {
		const earlier = this.#files.get(path);
		this.#files.set(path, { before: earlier ? earlier.before : before, after });
	}

	/**
	 * `details.changes`: the changed files' cards in the order first changed, up to {@link MAX_CHANGE_CARDS}
	 * cards and {@link MAX_CHANGES_CHARS} of card text; `details.changesOmitted`: the changed files after
	 * the first that did not fit, which get no card and no diff.
	 */
	async details(): Promise<FileChangeDetails> {
		const moves = pairMoves(this.#files);
		const changes: ToolCommandDispatch[] = [];
		let chars = 0;
		let omitted = 0;
		for (const [file, { before, after }] of this.#files) {
			// Changed and changed back within the call: nothing to show.
			if (before === after) continue;
			const move = moves.get(file);
			// The other file of a move listed at its first.
			if (move === null) continue;
			if (omitted === 0 && changes.length < MAX_CHANGE_CARDS) {
				const card = move ? moveCard(move) : await fileChangeCard({ path: file, before, after });
				if (chars + card.chars <= MAX_CHANGES_CHARS) {
					changes.push(card.dispatch);
					chars += card.chars;
					continue;
				}
			}
			omitted += move ? 2 : 1;
		}
		return {
			...(changes.length > 0 ? { changes } : {}),
			...(omitted > 0 ? { changesOmitted: omitted } : {}),
		};
	}
}
