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
