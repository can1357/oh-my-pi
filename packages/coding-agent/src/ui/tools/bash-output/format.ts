import { fileLanguage, type SelectedLinesOutput } from "./file";
import { PATH_LIST, type PathListOutput } from "./list";
import { MATCH_ROWS, type MatchRowsOutput, type NumberedSearchOutput } from "./search";
import { GIT_SUMMARY, type GitSummaryOutput } from "./summary";

/** How a run's stdout is drawn: a grammar name for the native highlighter, or a row renderer. */
export type BashOutputFormat =
	| string
	| SelectedLinesOutput
	| NumberedSearchOutput
	| MatchRowsOutput
	| PathListOutput
	| GitSummaryOutput;

const JSON_LINES_EXTENSIONS: Readonly<Record<string, true>> = { jsonl: true, ndjson: true };

/**
 * The renderer for omp-shell's verdict on what a command prints (`ShellTrace.formats`,
 * `classifyShellOutput`). The shell names a file's extension, not a grammar: the renderer owns that mapping.
 */
export function shellOutputFormat(fmt: string): BashOutputFormat | undefined {
	const colon = fmt.indexOf(":");
	const kind = colon < 0 ? fmt : fmt.slice(0, colon);
	const ext = colon < 0 ? undefined : fmt.slice(colon + 1);
	const language =
		ext === undefined ? undefined : Object.hasOwn(JSON_LINES_EXTENSIONS, ext) ? "json" : fileLanguage(`x.${ext}`);
	switch (kind) {
		case "diff":
		case "patch-rows":
			// Rows a filter kept from a patch are still diff rows: the grammar colors each by its marker.
			return "diff";
		case "json":
		case "markdown":
			return kind;
		case "file":
			return language;
		case "rows":
			// Selected rows lost their neighbors: each is colored alone, as is each JSON Lines record.
			return language && { kind: "lines", language };
		case "numbered":
			// Rows carry `N:` or `path:N:` prefixes; each row's own path names its grammar when present.
			return { kind: "numbered", language };
		case "matches":
			return MATCH_ROWS;
		case "paths":
			return PATH_LIST;
		case "summary":
			return GIT_SUMMARY;
		default:
			return undefined;
	}
}
