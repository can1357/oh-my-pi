/**
 * The files one tool call changed outside the edit tools, for its result's `details.changes`: a bash
 * run's builtins and redirections and the Python it ran, an eval cell's own file I/O, `sh()` and
 * `write()`. The transcript draws each as the card of the edit or write call that would have made it.
 */
import { editDiffString } from "@oh-my-pi/pi-natives";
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

/** Cap on inline text a card persists in `details.changes` (UTF-16 code units), keeping session JSONL bounded. */
const MAX_CHANGE_CARD_BYTES = 64 * 1024;

/** Text as the edit tool compares it: LF line ends, no BOM; returned as is when already so. */
function normalizeText(text: string): string {
	if (text.charCodeAt(0) !== 0xfeff && !text.includes("\r")) return text;
	return normalizeToLF(stripBom(text).text);
}

/** `text` cut at a line end within {@link MAX_CHANGE_CARD_BYTES}, noting how many lines were omitted. */
function boundCardText(text: string): string {
	if (text.length <= MAX_CHANGE_CARD_BYTES) return text;
	const cut = text.lastIndexOf("\n", MAX_CHANGE_CARD_BYTES);
	const end = cut > 0 ? cut : MAX_CHANGE_CARD_BYTES;
	let omittedLines = 0;
	for (let i = text.indexOf("\n", end + 1); i !== -1; i = text.indexOf("\n", i + 1)) omittedLines++;
	if (!text.endsWith("\n")) omittedLines++;
	return `${text.slice(0, end)}\n… (truncated, ${omittedLines} more ${omittedLines === 1 ? "line" : "lines"})`;
}

/**
 * One changed file as the card of the tool that would have made the change: `before` `null` (the
 * file did not exist) is a `write` of `after`; otherwise an `edit` with the diff from `before` to
 * `after`, a delete when `after` is `null`.
 */
function fileChangeDispatch({ path, before, after }: FileChange): ToolCommandDispatch {
	if (before === null) {
		const inner: WriteToolDetails = { resolvedPath: path };
		return {
			tool: "write",
			mode: "execute",
			exitCode: 0,
			args: { path, content: boundCardText(after ?? "") },
			inner,
		};
	}
	// Compared as the edit tool compares: LF line ends, no BOM.
	const { diff, firstChangedLine } = editDiffString(
		normalizeText(before),
		after === null ? "" : normalizeText(after),
		path,
	);
	const deleted = after === null ? ({ op: "delete" } as const) : {};
	const inner: EditToolDetails = { diff: boundCardText(diff), firstChangedLine, path, ...deleted };
	return { tool: "edit", mode: "execute", exitCode: 0, args: { path, ...deleted }, inner };
}

/** The files one call changed, by path: what each held before the call first changed it, and after its last change. */
export class FileChanges {
	#files = new Map<string, { before: string | null; after: string | null }>();

	/** The call changed a file. */
	add({ path, before, after }: FileChange): void {
		const earlier = this.#files.get(path);
		this.#files.set(path, { before: earlier ? earlier.before : before, after });
	}

	/** `details.changes`: each changed file's card, in the order first changed; `undefined` for none. */
	dispatches(): ToolCommandDispatch[] | undefined {
		const changes: ToolCommandDispatch[] = [];
		for (const [path, { before, after }] of this.#files) {
			// Changed and changed back within the call: nothing to show.
			if (before !== after) changes.push(fileChangeDispatch({ path, before, after }));
		}
		return changes.length > 0 ? changes : undefined;
	}
}
