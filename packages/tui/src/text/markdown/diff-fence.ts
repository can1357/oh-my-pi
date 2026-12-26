/**
 * ```` ```diff ```` / ```` ```patch ```` fences: every line classed (file
 * header, hunk header, added, removed, note, context) and grouped into file
 * sections, each with the path it changes when the fence names one.
 */

/** A diff line's class. */
export type DiffLineKind = "header" | "hunk" | "add" | "del" | "note" | "context";

/** One line of a diff fence. */
export interface DiffLine {
	readonly kind: DiffLineKind;
	readonly text: string;
	/** A hunk header's old and new start lines, when it states them. */
	readonly oldStart?: number;
	readonly newStart?: number;
}

/** The lines of one changed file. */
export interface DiffSection {
	/** The file's path; undefined when the fence does not name it. */
	readonly path: string | undefined;
	readonly lines: DiffLine[];
}

/** Whether a fence's language makes it a diff fence. */
export function isDiffLanguage(lang: string | undefined): boolean {
	return lang === "diff" || lang === "patch";
}

const HEADER = /^(?:diff |index |--- |\+\+\+ |new file|deleted file|similarity|rename)/;
const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
const GIT = /^diff --git a\/(\S+) b\/(\S+)/;

/** A `--- `/`+++ ` header's path: up to a tab (a timestamp follows), without its `a/`/`b/` prefix. */
function headerPath(line: string, prefix: "a/" | "b/"): string | undefined {
	const raw = line.slice(4).split("\t")[0]!.trim();
	if (!raw) return undefined;
	return raw.startsWith(prefix) ? raw.slice(2) : raw;
}

interface Building {
	readonly lines: DiffLine[];
	/** Whether the section's first hunk started (header lines end there). */
	hunks: boolean;
	minus?: string;
	plus?: string;
	git?: string;
}

/**
 * The file sections of a diff fence's `code`, whose info string is `info`.
 * The info string's second word names the first file; otherwise a section's
 * `+++ ` path (the `--- ` one when it is `/dev/null`), else its `diff --git`
 * target. A `diff --git` line, or a `--- `/`+++ ` pair after a hunk, starts a
 * new section.
 */
export function diffSections(code: string, info: string | undefined): DiffSection[] {
	const sections: Building[] = [];
	let section: Building = { lines: [], hunks: false };
	const start = (): void => {
		if (section.lines.length > 0) sections.push(section);
		section = { lines: [], hunks: false };
	};
	const lines = code.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const text = lines[i]!;
		if (text.startsWith("diff ")) {
			start();
			section.git = GIT.exec(text)?.[2];
			section.lines.push({ kind: "header", text });
			continue;
		}
		if (section.hunks && text.startsWith("--- ") && lines[i + 1]?.startsWith("+++ ")) start();
		if (!section.hunks && HEADER.test(text)) {
			if (text.startsWith("--- ")) section.minus = headerPath(text, "a/");
			else if (text.startsWith("+++ ")) section.plus = headerPath(text, "b/");
			section.lines.push({ kind: "header", text });
			continue;
		}
		if (text.startsWith("@@")) {
			section.hunks = true;
			const hunk = HUNK.exec(text);
			section.lines.push(
				hunk
					? { kind: "hunk", text, oldStart: Number(hunk[1]), newStart: Number(hunk[2]) }
					: { kind: "hunk", text },
			);
			continue;
		}
		const kind: DiffLineKind =
			text[0] === "+" ? "add" : text[0] === "-" ? "del" : text[0] === "\\" ? "note" : "context";
		section.lines.push({ kind, text });
	}
	start();
	const named = info?.trim().split(/\s+/)[1];
	return sections.map((built, index) => ({
		path: (index === 0 ? named : undefined) ?? (built.plus === "/dev/null" ? built.minus : built.plus) ?? built.git,
		lines: built.lines,
	}));
}
