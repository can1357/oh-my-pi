import { highlightSpans } from "@oh-my-pi/pi-tui/text/highlight";
import type { TspText } from "@oh-my-pi/pi-wire";
import type { BashLineFilter, BashOutputFormat } from "./classify";
import { DIGITS, nameTable } from "./args";
import { fileLanguage, fileOutputFormat, PATH_LINE_DELIMITER, selectedLines } from "./file";
import { PATH_COUNT, PATH_LIST } from "./list";

export interface NumberedSearchOutput {
	readonly kind: "numbered";
	/** With one rg/recursive grep operand, it may be a file or a directory. */
	readonly paths: "always" | "never" | "auto";
	/** Grammar for a number-only row from a single explicit file. */
	readonly language?: string;
	/** Context rows use hyphens, not colons, around the line number. */
	readonly context?: boolean;
	/** Rows were renumbered or clipped, so consecutive numbers don't prove whole, adjacent source lines. */
	readonly standalone?: boolean;
}

// Short options by their letter, long ones in full. Switches that change only match or
// traversal policy, never the printed record:
const GREP_POLICY = nameTable(
	"E F G I P i s v w x --fixed-strings --ignore-case --invert-match --word-regexp --line-regexp",
);
const RG_POLICY = nameTable(
	". F L P S i s u v w x --fixed-strings --smart-case --ignore-case --invert-match --word-regexp --line-regexp --hidden --no-ignore --no-heading --no-column --follow",
);
const GREP_RECURSIVE = nameTable("r R --recursive --dereference-recursive");
const CONTEXT_OPTIONS = nameTable("A B C --after-context --before-context --context");
// Options whose value only selects which files are searched.
const GREP_FILTERS = nameTable("--include --exclude --exclude-dir");
const RG_FILTERS = nameTable("g t T --glob --iglob --type --type-not");
const SORT_KEYS = nameTable("none path modified accessed created");

const LINE_BREAK = /[\r\n]/;
/** A file name like `12:` can impersonate a number-only row prefix. */
const NUMBER_NAME = /^\d+:/;

const LINE_NUMBER_PREFIX = /^0*([1-9]\d*):/;
const PATH_LINE_PREFIX = /^((?:[A-Za-z]:(?!\d+:))?[^:]+):0*([1-9]\d*):/;
/** `file.ts-2-other.py:7:...` may be a context row whose source looks like a match. */
const CONTEXT_NAME = /(?:^|-)\d+-/;

function parseSearch(argv: readonly string[]) {
	const grep = argv[0] === "grep";
	const policy = grep ? GREP_POLICY : RG_POLICY;
	const filters = grep ? GREP_FILTERS : RG_FILTERS;
	const files: string[] = [];
	let optionsEnded = false;
	let hasPattern = false;
	let recursive = false;
	let numbered = false;
	let context = false;
	let maxCount = false;
	let paths: NumberedSearchOutput["paths"] = "auto";
	let summary: "files" | "names" | "count" | undefined;

	for (let i = 1; i < argv.length; i++) {
		const arg = argv[i]!;
		if (optionsEnded || arg === "-" || !arg.startsWith("-")) {
			files.push(arg);
			continue;
		}
		if (arg === "--") {
			optionsEnded = true;
			continue;
		}
		if (arg === "--color=never") continue;

		// A long option is one name. A short cluster runs letter by letter until an option takes the rest as its value.
		const long = arg.startsWith("--");
		const equals = long ? arg.indexOf("=") : -1;
		let j = 1;
		do {
			const opt = !long ? arg[j++]! : equals < 0 ? arg : arg.slice(0, equals);
			let next = summary;
			if (opt === "n" || opt === "--line-number") numbered = true;
			else if (!grep && (opt === "N" || opt === "--no-line-number")) numbered = false;
			else if (!grep && opt === "--files") next = "files";
			else if (
				opt === "l" ||
				opt === "--files-with-matches" ||
				opt === "--files-without-match" ||
				(grep && opt === "L")
			)
				next = "names";
			else if (opt === "c" || opt === "--count" || (!grep && opt === "--count-matches")) next = "count";
			else if (opt === "H" || opt === "--with-filename") {
				// With both switches the embedded rg suppresses paths, whereas system rg uses the last switch.
				if (!grep && paths === "never") return undefined;
				paths = "always";
			} else if (opt === (grep ? "h" : "I") || opt === "--no-filename") paths = "never";
			else if (grep && Object.hasOwn(GREP_RECURSIVE, opt)) recursive = true;
			else if (!Object.hasOwn(policy, opt)) {
				let attached: string | undefined;
				if (long) attached = equals < 0 ? undefined : arg.slice(equals + 1);
				else if (j < arg.length) attached = arg.slice(j);
				const value = attached ?? argv[++i];
				if (value === undefined) return undefined;
				if (opt === "e" || opt === "--regexp") hasPattern = true;
				// A pattern may start with a dash; any other detached value that does is a misplaced switch.
				else if (attached === undefined && value.startsWith("-")) return undefined;
				else if (!grep && opt === "--color") {
					if (value !== "never") return undefined;
				} else if (!grep && (opt === "--sort" || opt === "--sortr")) {
					if (!Object.hasOwn(SORT_KEYS, value)) return undefined;
				} else if (Object.hasOwn(CONTEXT_OPTIONS, opt)) {
					if (!DIGITS.test(value)) return undefined;
					context = true;
				} else if (opt === "m" || opt === "--max-count" || (!grep && opt === "--max-depth")) {
					if (!DIGITS.test(value)) return undefined;
					if (opt !== "--max-depth") maxCount = true;
				} else if (!Object.hasOwn(filters, opt)) return undefined;
				break;
			}
			if (next !== summary) {
				if (summary) return undefined;
				summary = next;
			}
			if (equals >= 0) return undefined; // A switch given a value.
		} while (!long && j < arg.length);
	}

	if (summary === "files" && hasPattern) return undefined;
	// Without -e, the first operand is the pattern.
	if (summary !== "files" && !hasPattern && files.shift() === undefined) return undefined;
	if (files.some(path => !path || LINE_BREAK.test(path))) return undefined;
	return { files, grep, recursive, numbered, context, paths, maxCount, summary };
}

/** What a `grep`/`rg` reading files prints. */
export function searchFormat(argv: readonly string[]): BashOutputFormat | undefined {
	const search = parseSearch(argv);
	if (!search) return undefined;
	const { files, grep, recursive, numbered, context, summary } = search;
	let { paths } = search;
	const count = files.length;
	if (files.includes("-")) return undefined;
	if (context && (!numbered || summary)) return undefined;
	if (summary) {
		if (summary === "files") return PATH_LIST;
		if (!count && grep && !recursive) return undefined;
		if (summary === "count" && (paths === "never" || (paths !== "always" && grep && !recursive && count === 1)))
			return undefined;
		return summary === "names" ? PATH_LIST : PATH_COUNT;
	}
	let language: string | undefined;
	if (count === 0) {
		// rg and recursive grep can search the cwd. Require names on the resulting rows.
		if (!numbered || (grep && !recursive) || paths === "never") return undefined;
		paths = "always";
	} else if (count > 1 || paths === "always") {
		if (!numbered || paths === "never") return undefined;
		paths = "always";
	} else {
		// rg searches a directory operand too, and -I drops the paths that would show it did.
		if (!grep && paths === "never") return undefined;
		if (recursive && (!numbered || paths === "never")) return undefined;
		if (!numbered) {
			// Rows are no longer adjacent: a match or an inverted search can drop a comment's closing line.
			const format = fileOutputFormat(files[0]!);
			return format && selectedLines(format, grep ? undefined : files[0]);
		}
		language = fileLanguage(files[0]!);
		if (grep && !recursive) paths = "never";
		if (paths === "never" && !language) return undefined;
	}
	// An explicit name like `old.ts:2:new.py` can impersonate a different path and line number.
	if (
		paths !== "never" &&
		files.some(path => PATH_LINE_DELIMITER.test(path) || (paths === "auto" && NUMBER_NAME.test(path)))
	)
		return undefined;
	return { kind: "numbered", paths, ...(language && { language }), ...(context && { context: true }) };
}

/** How a `grep`/`rg` reading stdin changes the rows it passes on. */
export function searchFilter(argv: readonly string[]): BashLineFilter | undefined {
	const search = parseSearch(argv);
	if (!search || search.summary || search.recursive || search.context || search.paths === "always") return undefined;
	const { files } = search;
	if (files.length > 1 || (files.length === 1 && files[0] !== "-")) return undefined;
	const rows = search.numbered ? "number" : "select";
	return { rows, limit: search.maxCount };
}

function pathSeparator(char: string | undefined): boolean {
	return char === "/" || char === "\\";
}

/** `line` starts under directory `dir`. rg prints walked paths with `/` on Windows too, so either separator matches. */
function underDirectory(line: string, dir: string): boolean {
	if (!pathSeparator(line[dir.length])) return false;
	for (let i = 0; i < dir.length; i++) {
		if (line[i] !== dir[i] && !(pathSeparator(line[i]) && pathSeparator(dir[i]))) return false;
	}
	return true;
}

/** A search of a directory prefixes every row with the path under it. */
export function searchedDirectory(lines: readonly string[], first: number, end: number, operand: string): boolean {
	for (let i = first; i < end; i++) if (underDirectory(lines[i]!, operand)) return true;
	return false;
}

/** A match row's source line: where its text starts, its file (none without a path prefix) and its number. */
interface SearchMatch {
	readonly start: number;
	readonly path: string | undefined;
	readonly number: number;
}

/** Match only a leading, one-based line number. Later colons (including numbers) belong to the source. */
function searchMatch(line: string, format: NumberedSearchOutput): SearchMatch | undefined {
	const number = format.paths !== "always" && LINE_NUMBER_PREFIX.exec(line);
	if (number) return { start: number[0].length, path: undefined, number: Number(number[1]) };
	if (format.paths === "never") return undefined;
	const match = PATH_LINE_PREFIX.exec(line);
	if (!match || (format.context && CONTEXT_NAME.test(match[1]!))) return undefined;
	return { start: match[0].length, path: match[1], number: Number(match[2]) };
}

/** Where the source of `line` starts if it is line `number` of `path` printed as context (`path-N-`, `N-`); else -1. */
function contextStart(line: string, path: string | undefined, number: number): number {
	let start = 0;
	if (path !== undefined) {
		if (!line.startsWith(path) || line[path.length] !== "-") return -1;
		start = path.length + 1;
	}
	const digits = String(number);
	return line.startsWith(digits, start) && line[start + digits.length] === "-" ? start + digits.length + 1 : -1;
}

/**
 * Numbered search rows from `firstStyled` on: the source after each path and line number. Rows whose
 * numbers show they are adjacent lines of one file (a match and the context printed around it) are
 * highlighted as one block, so a comment or string spanning them keeps its color. Context rows that
 * no match vouches for stay plain.
 */
export function styleSearchRows(
	lines: readonly string[],
	rows: TspText[],
	first: number,
	end: number,
	firstStyled: number,
	format: NumberedSearchOutput,
): void {
	// Where each row of the current run starts its source.
	const starts: number[] = [];
	let previousEnd = first;
	for (let i = first; i < end; i++) {
		const match = searchMatch(lines[i]!, format);
		if (!match) continue;
		const { path, number } = match;
		starts.length = 0;
		let runFirst = i;
		// Context printed before the match (`-B`), back to the previous run.
		while (format.context && runFirst > previousEnd) {
			const start = contextStart(lines[runFirst - 1]!, path, number - (i - runFirst) - 1);
			if (start < 0) break;
			starts.push(start);
			runFirst--;
		}
		starts.reverse();
		starts.push(match.start);
		let runEnd = i + 1;
		for (; runEnd < end; runEnd++) {
			const line = lines[runEnd]!;
			const next = number + (runEnd - i);
			const following = searchMatch(line, format);
			let start = following && following.path === path && following.number === next ? following.start : -1;
			if (start < 0 && format.context) start = contextStart(line, path, next);
			if (start < 0) break;
			starts.push(start);
		}
		previousEnd = runEnd;
		i = runEnd - 1;

		const language = path === undefined ? format.language : fileLanguage(path);
		if (!language || runEnd <= firstStyled) continue;
		// Clipped or renumbered rows may have lost a closing delimiter: each is colored alone.
		const block = format.standalone
			? undefined
			: highlightSpans(starts.map((start, k) => lines[runFirst + k]!.slice(start)).join("\n"), language);
		for (let k = Math.max(0, firstStyled - runFirst); k < starts.length; k++) {
			const line = lines[runFirst + k]!;
			const start = starts[k]!;
			if (start === line.length) continue;
			const source = block ? block[k]! : highlightSpans(line.slice(start), language)[0]!;
			rows[runFirst + k] = [{ t: line.slice(0, start) }, ...source];
		}
	}
}
