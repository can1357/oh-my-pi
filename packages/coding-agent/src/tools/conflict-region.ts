/** Recorded merge-conflict region: 1-indexed lines of the `<<<<<<<`, `=======`, `>>>>>>>`, `|||||||` (diff3) markers. */
export interface ConflictBlock {
	startLine: number;
	separatorLine: number;
	endLine: number;
	baseLine?: number;
	oursLabel?: string;
	baseLabel?: string;
	theirsLabel?: string;
	oursLines: string[];
	baseLines?: string[];
	theirsLines: string[];
}

/** Recorded merge-conflict identity and paths. */
export interface ConflictEntry extends ConflictBlock {
	id: number;
	absolutePath: string;
	displayPath: string;
	/** Index conflict kind of the file, set by `merge://`. */
	unmerged?: UnmergedKind;
}

/** How the git index holds an unresolved path (which stages exist). */
export type UnmergedKind =
	| "content"
	| "add-add"
	| "deleted-by-us"
	| "deleted-by-them"
	| "both-deleted"
	| "added-by-us"
	| "added-by-them";

/** How a whole unmerged path can be resolved. */
export type ResolveChoice = "ours" | "theirs" | "base" | "rerere" | "delete" | "worktree" | "union";

/** The operation a checkout is in the middle of, as `merge://` names it. */
export function describeOperation(operation: string | null | undefined): string {
	switch (operation) {
		case "merge":
		case "rebase":
		case "cherry-pick":
		case "revert":
			return operation;
		case "am":
			return "git am";
		case "unmerged-index":
			return "index conflict (no operation in progress)";
		default:
			return "";
	}
}

/** Plain-language meaning of an index conflict kind. */
export function describeKind(kind: UnmergedKind): string {
	switch (kind) {
		case "content":
			return "both sides changed lines (markers in the file)";
		case "add-add":
			return "both sides added the file";
		case "deleted-by-us":
			return "we deleted, they modified (their version is in the worktree)";
		case "deleted-by-them":
			return "they deleted, we modified (our version is in the worktree)";
		case "both-deleted":
			return "both sides deleted the file";
		case "added-by-us":
			return "added only on our side";
		case "added-by-them":
			return "added only on their side";
	}
}

/** Choices that can resolve a path of this kind. */
export function kindOptions(kind: UnmergedKind): readonly ResolveChoice[] {
	switch (kind) {
		case "content":
		case "add-add":
			return ["ours", "theirs", "base", "union", "rerere", "worktree"];
		case "deleted-by-us":
		case "added-by-them":
			return ["theirs", "base", "delete"];
		case "deleted-by-them":
		case "added-by-us":
			return ["ours", "delete"];
		case "both-deleted":
			return ["base", "delete"];
	}
}

/** The command that finishes the operation, or `""` outside one. */
export function continueCommand(operation: string | null | undefined): string {
	switch (operation) {
		case "merge":
		case "rebase":
		case "cherry-pick":
		case "revert":
		case "am":
			return `git ${operation} --continue`;
		default:
			return "";
	}
}

/** The command that abandons the operation, or `""` outside one. */
export function abortCommand(operation: string | null | undefined): string {
	switch (operation) {
		case "merge":
		case "rebase":
		case "cherry-pick":
		case "revert":
		case "am":
			return `git ${operation} --abort`;
		default:
			return "";
	}
}

/** A selectable side of a recorded conflict. */
export type ConflictScope = "ours" | "theirs" | "base";

/** Reconstruct a marker line with its optional branch label. */
function markerLine(prefix: string, label: string | undefined): string {
	return label ? `${prefix} ${label}` : prefix;
}

/**
 * Materialise a conflict block for `conflict://<N>` reads: bare returns the full block with markers, a scope
 * only that side's body (`base` throws for a 2-way merge). `startLine` is the file line of `lines[0]`, so the
 * read formatter labels hashline anchors with the original positions.
 */
export function renderConflictRegion(
	entry: ConflictEntry,
	scope: ConflictScope | undefined,
): { lines: string[]; startLine: number } {
	if (scope === "ours") return { lines: [...entry.oursLines], startLine: entry.startLine + 1 };
	if (scope === "theirs") return { lines: [...entry.theirsLines], startLine: entry.separatorLine + 1 };
	if (scope === "base") {
		if (entry.baseLines === undefined || entry.baseLine === undefined) {
			throw new Error(
				`Conflict #${entry.id} has no base section (2-way merge). 'conflict://${entry.id}/base' is only valid for diff3 conflicts.`,
			);
		}
		return { lines: [...entry.baseLines], startLine: entry.baseLine + 1 };
	}
	const base = entry.baseLines === undefined ? [] : [markerLine("|||||||", entry.baseLabel), ...entry.baseLines];
	const lines = [
		markerLine("<<<<<<<", entry.oursLabel),
		...entry.oursLines,
		...base,
		"=======",
		...entry.theirsLines,
		markerLine(">>>>>>>", entry.theirsLabel),
	];
	return { lines, startLine: entry.startLine };
}
