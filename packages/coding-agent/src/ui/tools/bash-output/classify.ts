import { fileLanguage, type SelectedLinesOutput, selectedLines } from "./file";
import { type NumberedSearchOutput, searchFilter, searchFormat } from "./search";

export type BashOutputFormat = string | SelectedLinesOutput | NumberedSearchOutput;

/** How a stdin filter changes the rows it passes on. */
export interface BashLineFilter {
	/**
	 * `keep`: rows pass unchanged and stay adjacent; `select`: whole rows, possibly no longer
	 * adjacent; `number`: rows gain an `N:` prefix; `prefix`: each row is clipped to its start.
	 * Selected and clipped rows may have lost a comment's or string's closing delimiter.
	 */
	readonly rows: "keep" | "select" | "number" | "prefix";
	/** The filter may stop reading early (`head`, `grep -m`), which explains an upstream SIGPIPE. */
	readonly limit: boolean;
}

const KEEP: BashLineFilter = { rows: "keep", limit: false };
const LIMIT: BashLineFilter = { rows: "keep", limit: true };
const SELECT: BashLineFilter = { rows: "select", limit: false };
const PREFIX: BashLineFilter = { rows: "prefix", limit: false };

// Match the entire script, not just its final `p`: substitutions and other sed commands can change the rows.
const SED_LINE = String.raw`(?:\d+|\$)`;
const SED_ADDRESS = String.raw`(?:${SED_LINE}|/(?:\\[^\r\n]|[^/\\\r\n])*/)`;

function sedPrint(address: string): string {
	return `[ \\t]*(?:${address}(?:[ \\t]*,[ \\t]*${address})?[ \\t]*)?p[ \\t]*`;
}

const SED_PRINT_SCRIPT = new RegExp(`^${sedPrint(SED_ADDRESS)}(?:;${sedPrint(SED_ADDRESS)})*;?$`);
/** One print command whose addresses are line numbers: the printed rows stay adjacent. */
const SED_RANGE_SCRIPT = new RegExp(`^${sedPrint(SED_LINE)};?$`);
const CAT_OPTION = /^(?:-[us]+|--squeeze-blank)$/;
/** `head -5`: the obsolete form of `-n 5`. */
const LINE_COUNT_OPTION = /^-\d+$/;
/** A `head`/`tail` line count: `N`, `+N` from the start, `-N` from the end. */
const LINE_COUNT_VALUE = /^[+-]?\d+$/;
const CUT_CHARACTERS = /^(?:-c|--characters=)(.*)$/;
/** A `cut` range that keeps each row's start. */
const CUT_PREFIX_RANGE = /^1-[1-9]\d*$/;

/** One input only. A missing operand or a literal `-` reads stdin, including after `--`. */
function singleInput(argv: readonly string[], i: number, optionsEnded = false): string | undefined {
	if (!optionsEnded && argv[i] === "--") {
		optionsEnded = true;
		i++;
	}
	if (i === argv.length) return "-";
	const path = argv[i];
	return i === argv.length - 1 && path && (path === "-" || optionsEnded || !path.startsWith("-")) ? path : undefined;
}

/** The input of a print-only `sed -n`, and whether its rows can be non-adjacent. */
function sedInput(argv: readonly string[]): { input: string; select: boolean } | undefined {
	let i = 1;
	let quiet = false;
	let scripts = 0;
	let script = "";
	for (; i < argv.length; i++) {
		const arg = argv[i]!;
		if (arg === "-n" || arg === "--quiet" || arg === "--silent") {
			quiet = true;
			continue;
		}
		let expression: string | undefined;
		if (arg === "--expression") expression = argv[++i];
		else if (arg.startsWith("--expression=")) expression = arg.slice("--expression=".length);
		else if (arg.startsWith("-ne") || arg.startsWith("-e")) {
			const combined = arg.startsWith("-ne");
			if (combined) quiet = true;
			expression = arg.slice(combined ? 3 : 2) || argv[++i];
		} else break;
		if (!expression || !SED_PRINT_SCRIPT.test(expression)) return undefined;
		scripts++;
		script = expression;
	}
	if (!quiet) return undefined;
	const ended = argv[i] === "--";
	if (ended) i++;
	if (!scripts) {
		script = argv[i++] ?? "";
		if (!SED_PRINT_SCRIPT.test(script)) return undefined;
		scripts = 1;
	}
	const input = singleInput(argv, i, ended);
	// Two print commands, or a pattern address, can print rows that were never adjacent.
	return input ? { input, select: scripts > 1 || !SED_RANGE_SCRIPT.test(script) } : undefined;
}

function catOptionsEnd(argv: readonly string[]): number {
	let i = 1;
	while (i < argv.length && CAT_OPTION.test(argv[i]!)) i++;
	return i;
}

function catFormat(argv: readonly string[]): string | undefined {
	let i = catOptionsEnd(argv);
	const optionsEnded = argv[i] === "--";
	if (optionsEnded) i++;
	let language: string | undefined;
	for (; i < argv.length; i++) {
		const path = argv[i]!;
		if (path === "-" || (!optionsEnded && path.startsWith("-"))) return undefined;
		const next = fileLanguage(path);
		if (!next || (language && next !== language)) return undefined;
		language = next;
	}
	return language;
}

/** The input of `head`/`tail`, and whether reading stops early. */
function lineCountInput(argv: readonly string[]): { input: string; limit: boolean } | undefined {
	let i = 1;
	let limit = argv[0] === "head";
	let counted = false;
	for (; i < argv.length; i++) {
		const arg = argv[i]!;
		if (arg === "-q" || arg === "--quiet" || arg === "--silent") continue;
		let count: string | undefined;
		if (arg === "-n" || arg === "--lines") count = argv[++i];
		else if (arg.startsWith("-n")) count = arg.slice(2);
		else if (arg.startsWith("--lines=")) count = arg.slice("--lines=".length);
		else if (LINE_COUNT_OPTION.test(arg)) count = arg.slice(1);
		else break;
		if (counted || !count || !LINE_COUNT_VALUE.test(count)) return undefined;
		counted = true;
		// `head -n -N` must drain stdin to discard the last N lines; it cannot explain an upstream SIGPIPE.
		if (count.startsWith("-")) limit = false;
	}
	const input = singleInput(argv, i);
	return input ? { input, limit } : undefined;
}

/** `cut -c1-N` reading stdin: each row keeps its start. */
function cutKeepsPrefix(argv: readonly string[]): boolean {
	const option = argv[1] ?? "";
	const split = option === "-c" || option === "--characters";
	const range = split ? argv[2] : CUT_CHARACTERS.exec(option)?.[1];
	return range !== undefined && CUT_PREFIX_RANGE.test(range) && singleInput(argv, split ? 3 : 2) === "-";
}

/** Classify actual argv values, never shell-parse or unescape them a second time. */
export function bashArgvOutputFormat(argv: readonly string[]): BashOutputFormat | undefined {
	switch (argv[0]) {
		case "cat":
			return catFormat(argv);
		case "rg":
		case "grep":
			return searchFormat(argv);
		case "head":
		case "tail": {
			const input = lineCountInput(argv)?.input;
			return input && input !== "-" ? fileLanguage(input) : undefined;
		}
		case "sed": {
			const sed = sedInput(argv);
			if (!sed || sed.input === "-") return undefined;
			const language = fileLanguage(sed.input);
			return language && sed.select ? selectedLines(language) : language;
		}
	}
}

/** Inherit upstream styling only for stdin filters. */
export function bashLineFilter(argv: readonly string[]): BashLineFilter | undefined {
	switch (argv[0]) {
		case "cat":
			return singleInput(argv, catOptionsEnd(argv)) === "-" ? KEEP : undefined;
		case "head":
		case "tail": {
			const count = lineCountInput(argv);
			return count?.input === "-" ? (count.limit ? LIMIT : KEEP) : undefined;
		}
		case "sed": {
			const sed = sedInput(argv);
			return sed?.input === "-" ? (sed.select ? SELECT : KEEP) : undefined;
		}
		case "grep":
		case "rg":
			return searchFilter(argv);
		case "cut":
			return cutKeepsPrefix(argv) ? PREFIX : undefined;
		default:
			return undefined;
	}
}

function filterBashOutput(format: BashOutputFormat, filter: BashLineFilter): BashOutputFormat | undefined {
	switch (filter.rows) {
		case "keep":
			return format;
		case "select":
			return typeof format === "string" ? selectedLines(format) : format;
		case "prefix":
			if (typeof format === "string") return selectedLines(format);
			return format.kind === "numbered" ? { ...format, standalone: true } : format;
		case "number":
			// Rows of a whole file or of one line range: consecutive numbers still mean adjacent lines.
			if (typeof format === "string") return { kind: "numbered", paths: "never", language: format };
			// A second layer of numbers obscures the inner filename/number boundary, and rg's directory prefix.
			// Selected or clipped rows are numbered one after another, however far apart they were.
			return format.kind === "lines" && !format.operand
				? { kind: "numbered", paths: "never", language: format.language, standalone: true }
				: undefined;
	}
}

/** What a pipeline prints: its reader's format, transformed by each downstream filter in turn. */
export function pipelineFormat(
	reader: BashOutputFormat | undefined,
	filters: readonly (BashLineFilter | undefined)[],
): BashOutputFormat | undefined {
	let format = reader;
	for (const filter of filters) {
		format = format && filter ? filterBashOutput(format, filter) : undefined;
	}
	return format;
}
