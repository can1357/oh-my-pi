import { classifyShellOutput } from "@oh-my-pi/pi-natives";
import { supportsLanguage } from "@oh-my-pi/pi-tui/text/highlight";
import { languageFromPath } from "@oh-my-pi/pi-tui/text/lang";

/** Whole source lines a selection (`grep`, `sed -n '/re/p'`) left without their neighbors: each row is colored alone. */
interface SelectedLinesOutput {
	readonly kind: "lines";
	readonly language: string;
}

/** Search rows prefixed `N:` / `path:N:` (context rows `N-` / `path-N-`), or `cat -n` rows (`     N<TAB>`). */
export interface NumberedSearchOutput {
	readonly kind: "numbered";
	/** Grammar for a number-only row: the one file its command read. */
	readonly language?: string;
}

/** One path per row (`find`, `ls -1`, `grep -l`). */
export const PATH_LIST = { kind: "paths" } as const;
/** `path:text` match rows without line numbers (`git grep`, `grep -r`). */
const MATCH_ROWS = { kind: "matches" } as const;
/** `git log` / `git show --stat` rows: commit headers, oneline hashes and diffstat rows. */
const GIT_SUMMARY = { kind: "summary" } as const;

/** How a run's stdout is drawn: a grammar name for the native highlighter, or a row renderer. */
export type BashOutputFormat =
	| string
	| SelectedLinesOutput
	| NumberedSearchOutput
	| typeof MATCH_ROWS
	| typeof PATH_LIST
	| typeof GIT_SUMMARY;

const JSON_LINES_EXTENSIONS: Readonly<Record<string, true>> = { jsonl: true, ndjson: true };

export function fileLanguage(path: string): string | undefined {
	const lang = languageFromPath(path);
	return lang && supportsLanguage(lang) ? lang : undefined;
}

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

interface BashOutputVerdict {
	readonly format: BashOutputFormat;
	readonly exitOneOk: boolean;
}

/** The last command classified: a settled card re-renders on every expand toggle and shell-view action. */
let lastVerdict: { readonly command: string; readonly verdict: BashOutputVerdict | undefined } | undefined;

/**
 * Display hint for a run without a trace, from omp-shell's format model on the command's text. Only a
 * literal pipeline qualifies; the command is never evaluated and the filesystem never inspected.
 */
export function bashOutputVerdict(command: string | undefined): BashOutputVerdict | undefined {
	if (!command) return undefined;
	if (lastVerdict?.command === command) return lastVerdict.verdict;
	const native = classifyShellOutput(command);
	const format = native ? shellOutputFormat(native.fmt) : undefined;
	const verdict = native && format !== undefined ? { format, exitOneOk: native.exitOneOk } : undefined;
	lastVerdict = { command, verdict };
	return verdict;
}

/**
 * {@link bashOutputVerdict}'s format. `differencesOnly`: the run exited 1, which only a standalone
 * `diff` explains without a journal.
 */
export function bashOutputFormat(command: string | undefined, differencesOnly = false): BashOutputFormat | undefined {
	const verdict = bashOutputVerdict(command);
	return verdict && (!differencesOnly || verdict.exitOneOk) ? verdict.format : undefined;
}
