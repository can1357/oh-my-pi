/**
 * The files one tool call changed outside the edit tools, for its result's `details.changes`: a bash
 * run's builtins and redirections and the Python it ran, an eval cell's own file I/O, `sh()` and
 * `write()`. The transcript draws each as the card of the edit or write call that would have made it.
 */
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

/** Inline text limits in UTF-16 code units, before computing a diff and before persisting cards. */
const MAX_DIFF_INPUT_CHARS = 256 * 1024;
const MAX_CHANGE_CARD_CHARS = 64 * 1024;
const MAX_DIFF_LINE_EDITS = 256;

/** Most file-change cards persisted and mounted for one tool call. */
export const MAX_CHANGE_CARDS = 20;
/** Total inline card text (UTF-16 code units) persisted across one call's cards. */
export const MAX_TOTAL_CHANGE_CHARS = 256 * 1024;

/** Settled file-change payload for `details.changes` and `details.changesOmitted`. */
export interface FileChangeSummary {
	changes?: ToolCommandDispatch[];
	changesOmitted?: number;
}

/** Text as the edit tool compares it: LF line ends, no BOM; returned as is when already so. */
function normalizeText(text: string): string {
	if (text.charCodeAt(0) !== 0xfeff && !text.includes("\r")) return text;
	return normalizeToLF(stripBom(text).text);
}

/** Compact fingerprint for overflow paths so bulk runs don't retain full file bodies in memory. */
function fingerprint(text: string | null): string | null {
	if (text === null) return null;
	return `${text.length}:${Bun.hash(text).toString(36)}`;
}

/** Cut the card at a line end when possible, without scanning the omitted text. */
function boundCardText(text: string, limit = MAX_CHANGE_CARD_CHARS): string {
	if (text.length <= limit) return text;
	if (limit <= 0) return "… (truncated)";
	const cut = text.lastIndexOf("\n", limit);
	return `${text.slice(0, cut > 0 ? cut : limit)}\n… (truncated)`;
}

/**
 * One changed file as the card of the tool that would have made the change: `before` `null` (the
 * file did not exist) is a `write` of `after`; otherwise an `edit` with the diff from `before` to
 * `after`, a delete when `after` is `null`.
 */
async function fileChangeDispatch(
	{ path, before, after }: FileChange,
	remainingChars: number,
): Promise<{ dispatch: ToolCommandDispatch; inlineChars: number }> {
	const limit = Math.min(MAX_CHANGE_CARD_CHARS, remainingChars);
	if (before === null) {
		const inner: WriteToolDetails = { resolvedPath: path };
		const content = boundCardText(after ?? "", limit);
		return {
			dispatch: {
				tool: "write",
				mode: "execute",
				exitCode: 0,
				args: { path, content },
				inner,
			},
			inlineChars: content.length,
		};
	}
	const preview =
		limit > 0 && before.length + (after?.length ?? 0) <= MAX_DIFF_INPUT_CHARS
			? await editDiffPreview(normalizeText(before), normalizeText(after ?? ""), path, MAX_DIFF_LINE_EDITS)
			: null;
	const deleted = after === null ? ({ op: "delete" } as const) : {};
	const diff = preview ? boundCardText(preview.diff, limit) : "";
	const inner: EditToolDetails = preview
		? { diff, firstChangedLine: preview.firstChangedLine, path, ...deleted }
		: { diff: "", diffOmitted: true, path, ...deleted };
	return {
		dispatch: { tool: "edit", mode: "execute", exitCode: 0, args: { path, ...deleted }, inner },
		inlineChars: diff.length,
	};
}

/** The files one call changed, by path: what each held before the call first changed it, and after its last change. */
export class FileChanges {
	#files = new Map<string, { before: string | null; after: string | null }>();
	#overflow = new Map<string, string | null>();

	/** The call changed a file. */
	add({ path, before, after }: FileChange): void {
		const earlier = this.#files.get(path);
		if (earlier) {
			// Changed and changed back within the call: drop so the slot is reusable.
			if (earlier.before === after) this.#files.delete(path);
			else this.#files.set(path, { before: earlier.before, after });
			return;
		}
		if (this.#overflow.has(path)) {
			const overflowBefore = this.#overflow.get(path) ?? null;
			if (overflowBefore === fingerprint(after)) this.#overflow.delete(path);
			return;
		}
		if (before === after) return;
		if (this.#files.size < MAX_CHANGE_CARDS) {
			this.#files.set(path, { before, after });
			return;
		}
		this.#overflow.set(path, fingerprint(before));
	}

	/** Bounded `details.changes` cards plus `details.changesOmitted` when the call changed more than {@link MAX_CHANGE_CARDS} files. */
	async collect(): Promise<FileChangeSummary> {
		const changes: ToolCommandDispatch[] = [];
		let remainingChars = MAX_TOTAL_CHANGE_CHARS;
		for (const [path, { before, after }] of this.#files) {
			if (before === after) continue;
			const { dispatch, inlineChars } = await fileChangeDispatch({ path, before, after }, remainingChars);
			remainingChars = Math.max(0, remainingChars - inlineChars);
			changes.push(dispatch);
		}
		const omitted = this.#overflow.size;
		return {
			...(changes.length > 0 ? { changes } : {}),
			...(omitted > 0 ? { changesOmitted: omitted } : {}),
		};
	}

	/** `details.changes`: each changed file's card, in the order first changed; `undefined` for none. */
	async dispatches(): Promise<ToolCommandDispatch[] | undefined> {
		return (await this.collect()).changes;
	}
}
