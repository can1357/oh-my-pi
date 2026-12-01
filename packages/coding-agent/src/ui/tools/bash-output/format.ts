import { fileLanguage, type SelectedLinesOutput } from "./file";
import type { GitOutput } from "./git";
import { type BashJsonOutput, JSON_LINES_OUTPUT, JSON_OUTPUT } from "./json";
import { type BashListOutput, DISK_USAGE, LONG_LIST, PATH_COUNT, PATH_LIST, WORD_COUNTS } from "./list";
import type { NumberedSearchOutput } from "./search";

/** How a run's stdout is drawn: a grammar name for a file's rows, or a row renderer. */
export type BashOutputFormat =
	| string
	| SelectedLinesOutput
	| NumberedSearchOutput
	| BashListOutput
	| BashJsonOutput
	| GitOutput;

const PATCH: GitOutput = { kind: "git", view: "patch" };
const JSON_LINES_EXTENSIONS: Readonly<Record<string, true>> = { jsonl: true, ndjson: true };

/** Classes whose renderer checks every row's shape itself. */
const ROW_SHAPES: Readonly<Record<string, BashOutputFormat>> = {
	paths: PATH_LIST,
	"path-count": PATH_COUNT,
	matches: { kind: "git", view: "grep" },
	"ls-long": LONG_LIST,
	du: DISK_USAGE,
	wc: WORD_COUNTS,
	"git-status": { kind: "git", view: "status" },
	"git-branch": { kind: "git", view: "branch" },
	"git-worktree": { kind: "git", view: "worktree" },
	summary: { kind: "git", view: "summary" },
	"patch-rows": { kind: "git", view: "patch-rows" },
};

/**
 * The renderer for omp-shell's verdict on what a command prints (`ShellTrace.formats`,
 * `classifyShellOutput`). The shell names a file's extension, not a grammar: the renderer owns that mapping.
 */
export function shellOutputFormat(fmt: string): BashOutputFormat | undefined {
	const colon = fmt.indexOf(":");
	const kind = colon < 0 ? fmt : fmt.slice(0, colon);
	const ext = colon < 0 ? undefined : fmt.slice(colon + 1);
	const records = ext !== undefined && Object.hasOwn(JSON_LINES_EXTENSIONS, ext);
	const language = ext === undefined ? undefined : fileLanguage(`x.${ext}`);
	switch (kind) {
		case "diff":
			return PATCH;
		case "json":
			return JSON_OUTPUT;
		case "markdown":
			return "markdown";
		case "file":
			return records ? JSON_LINES_OUTPUT : language;
		case "rows":
			// Selected rows lost their neighbors: each is colored alone. JSON Lines records stand alone anyway.
			return records ? JSON_LINES_OUTPUT : language && { kind: "lines", language };
		case "numbered":
			// Rows carry `N:` or `path:N:` prefixes; each row's own path names its grammar when present.
			return { kind: "numbered", language };
		default:
			return Object.hasOwn(ROW_SHAPES, kind) ? ROW_SHAPES[kind] : undefined;
	}
}
