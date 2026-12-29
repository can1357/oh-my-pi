/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * `changes`: the files one bash run or eval cell changed outside the edit tools, as one card
 * (`session/transcript/file-change-calls.ts` groups only large batches). Folded, the head
 * (`Write 32 files in vendor/sysinfo +4812`) over a wrap of file chips, each
 * with its `+a −r`; unfolded, each file's own edit or write card.
 *
 * Terminal look: `changes` (`src/ui/styles/tools/changes.ts`), fed by {@link ChangesTerm}.
 */
import * as path from "node:path";
import { isRecord, sanitizeText } from "@oh-my-pi/pi-utils";
import type { TspSpan, TspText } from "@oh-my-pi/pi-wire";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import {
	changedPaths,
	type FileChangeDispatch,
	type FileChangesArgs,
} from "../../session/transcript/file-change-calls";
import { diffStats } from "../../tools/details/edit";
import type { ToolActivity, ToolPresenter, ToolView, ToolViewState } from "./contract";
import { displayPath, FileSection, fileHref, statsMeta } from "./file-common";
import { registerToolPresenter } from "./registry";
import { FileChip } from "./search-common";
import { toolCommandView } from "./tool-command";

/** What a call did to one file. */
export type ChangeKind = "created" | "edited" | "deleted" | "moved";

/** One changed file as the card shows it. */
export interface ChangedFile {
	readonly kind: ChangeKind;
	/** Absolute path: the file, or where a move put it. */
	readonly file: string;
	/** The path under the card's directory, else as shown (cwd-relative, `~` for home). */
	readonly label: string;
	/** Where a moved file was, labeled alike. */
	readonly from?: string;
	readonly added: number;
	readonly removed: number;
}

/** Terminal-only facts of a `changes` card (`term`). */
export interface ChangesTerm {
	readonly look: "changes";
	readonly title: string;
	/** `32 files`, then ` in <dir>` when they share one. */
	readonly count: string;
	/** The directory every file is under, as shown. */
	readonly dir?: string;
	readonly files: readonly ChangedFile[];
	readonly lineChanges: { readonly added: number; readonly removed: number };
}

const TITLES: Readonly<Record<ChangeKind, string>> = {
	created: "Write",
	edited: "Edit",
	deleted: "Delete",
	moved: "Move",
};

/** Nested cards of an unfolded card: settled, each unfolded with it. */
const NESTED: ToolViewState = { expanded: true, isPartial: false, argsComplete: true, executionStarted: true };

/** Lines of a written file: a final newline ends the last line rather than starting one. */
function lineCount(text: string): number {
	return text ? text.split("\n").length - (text.endsWith("\n") ? 1 : 0) : 0;
}

function changedFile(dispatch: FileChangeDispatch, dir: string | undefined): ChangedFile {
	const label = (file: string): string => sanitizeText(dir ? path.relative(dir, file) : displayPath(file));
	const [file = "", moved] = changedPaths(dispatch);
	if (dispatch.tool === "write") {
		const content = typeof dispatch.args.content === "string" ? dispatch.args.content : "";
		return { kind: "created", file, label: label(file), added: lineCount(content), removed: 0 };
	}
	const inner = isRecord(dispatch.inner) ? dispatch.inner : {};
	const { added, removed } = diffStats(typeof inner.diff === "string" ? inner.diff : "");
	if (moved) return { kind: "moved", file: moved, label: label(moved), from: label(file), added, removed };
	return { kind: inner.op === "delete" ? "deleted" : "edited", file, label: label(file), added, removed };
}

/** A file's `+a −r`, colored as diffs are. */
function statsSpans(file: ChangedFile): TspSpan[] {
	const spans: TspSpan[] = [];
	if (file.added > 0) spans.push({ s: "ins", t: `+${file.added}` });
	if (file.removed > 0) spans.push({ s: "del", t: `${spans.length > 0 ? " " : ""}−${file.removed}` });
	return spans;
}

function ChangeChip(props: { readonly file: ChangedFile }): JSXNode {
	const { file } = props;
	return (
		<FileChip
			path={displayPath(file.file)}
			href={file.kind === "deleted" ? undefined : fileHref(file.file)}
			label={file.from ? `${file.from} → ${file.label}` : file.label}
			// A linked file's chip wears its file type's icon; a deleted one has no file to link.
			icon={file.kind === "deleted" ? "trash" : undefined}
			meta={statsSpans(file)}
		/>
	);
}

/** The card's facts as the terminal reads them ({@link ChangesTerm}). */
function changeFacts(
	changes: readonly FileChangeDispatch[],
	dir: string | undefined,
): Omit<ChangesTerm, "look" | "lineChanges"> {
	const files = changes.map(dispatch => changedFile(dispatch, dir));
	const kind = files[0]?.kind;
	return {
		title: kind && files.every(file => file.kind === kind) ? TITLES[kind] : "Edit",
		count: `${files.length} file${files.length === 1 ? "" : "s"}`,
		...(dir ? { dir: sanitizeText(displayPath(dir)) } : {}),
		files,
	};
}

/** The changes and their shared directory of a card's args (as given: the transcript made them, no model did). */
function argsChanges(args: FileChangesArgs): { changes: readonly FileChangeDispatch[]; dir?: string } {
	return {
		changes: Array.isArray(args.changes) ? args.changes : [],
		...(typeof args.path === "string" ? { dir: args.path } : {}),
	};
}

function changesView(args: FileChangesArgs, state: ToolViewState): ToolView {
	const { changes, dir } = argsChanges(args);
	const facts = changeFacts(changes, dir);
	const { files } = facts;
	const href = dir ? fileHref(dir) : undefined;
	const target: TspText = facts.dir
		? [
				{ t: facts.count },
				{ s: "dim", t: " in " },
				href ? { s: "path", t: facts.dir, href } : { s: "path", t: facts.dir },
			]
		: facts.count;
	let added = 0;
	let removed = 0;
	for (const file of files) {
		added += file.added;
		removed += file.removed;
	}
	const meta = statsMeta(added, removed);
	const body = state.expanded ? (
		changes.map((dispatch, index) => {
			const file = files[index]!;
			// The file's own edit or write card: its body here, its facts for the terminal look.
			const view = toolCommandView({ dispatch: { ...dispatch, mode: "execute", exitCode: 0 } }, NESTED);
			return (
				<FileSection
					path={file.file}
					added={file.added}
					removed={file.removed}
					term={{ ...view.term, expanded: true }}
				>
					{view.body}
				</FileSection>
			);
		})
	) : (
		<row role="omp.tool.files" gap="xs" wrap>
			{files.map(file => (
				<ChangeChip file={file} />
			))}
		</row>
	);
	return {
		head: { title: facts.title, target, targetKind: "text", ...(meta ? { meta: [meta] } : {}) },
		body,
		// Folded, the chips stay whole: they are the card's summary, not a clamped body.
		preview: "children",
		inline: true,
		term: { look: "changes", ...facts, lineChanges: { added, removed } } satisfies ChangesTerm,
	};
}

export const changesPresenter: ToolPresenter<FileChangesArgs> = {
	merge: true,
	call: changesView,
	activity(args): ToolActivity {
		const { changes, dir } = argsChanges(args);
		const facts = changeFacts(changes, dir);
		return { label: facts.title, detail: facts.dir ? `${facts.count} in ${facts.dir}` : facts.count };
	},
};

registerToolPresenter("changes", changesPresenter);
