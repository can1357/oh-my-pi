import { languageFromPath } from "@oh-my-pi/pi-tui/text/lang";
import type { TspSpan, TspText } from "@oh-my-pi/pi-wire";
import { splitPath } from "../search-common";
import { DIGITS, nameTable } from "./args";

export const PATH_LIST = { kind: "paths" } as const;
const DATE_FIELDS = {
	locale: /^[\p{L}\d][\p{L}\p{M}\d.]* +\d{1,2} +(?:\d{2}:\d{2}|\d{4}) /u,
	iso: /^(?:\d{4}-\d{2}-\d{2} {1,2}|\d{2}-\d{2} \d{2}:\d{2} )/,
	"long-iso": /^\d{4}-\d{2}-\d{2} \d{2}:\d{2} /,
	"full-iso": /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)? [+-]\d{4} /,
	"+%H:%M": /^\d{2}:\d{2} /,
	"+%T": /^\d{2}:\d{2}:\d{2} /,
};
type TimeStyle = keyof typeof DATE_FIELDS;
type LongList = { kind: "ls-long"; timeStyle?: TimeStyle };
export const PATH_COUNT = { kind: "path-count" } as const;
type DiskUsage = { kind: "du"; total: boolean };
type WordCounts = { kind: "wc"; columns: number; total: boolean };
export type BashListOutput = typeof PATH_LIST | LongList | typeof PATH_COUNT | DiskUsage | WordCounts;

/** `wc` switch letters, one per output column. */
const WC_FIELDS = "clwmL";
const WC_SWITCHES = new RegExp(`^[${WC_FIELDS}]+$`);
const WC_LONG: Readonly<Record<string, string>> = {
	"--bytes": "c",
	"--lines": "l",
	"--words": "w",
	"--chars": "m",
	"--max-line-length": "L",
};
const WC_ROWS = Array.from(
	{ length: WC_FIELDS.length },
	(_, i) => new RegExp(`^([ \\t]*\\d+(?:[ \\t]+\\d+){${i}})([ \\t])(.+)$`),
);

const LS_SWITCHES = /^-[1aAdhlprRStU]+$/;
const TIME_STYLE = "--time-style=";
const DU_SWITCHES = /^-[ahskmxcbL]+$/;
const DU_LONG = /^--(?:summarize|human-readable|apparent-size|si|max-depth=\d+)$/;
/** A cluster ending in `-d`, with its depth attached or as the next argument. */
const DU_DEPTH = /^-[ahskmxcbL]*d(\d*)$/;

const FIND_ROOT = /^[^-!()]/;
const FIND_SYMLINK_MODES = nameTable("-H -L -P");
const FIND_OPERATORS = nameTable("! ( ) -a -o -and -or -not -print -prune -depth -xdev -empty -follow");
/** Tests that take one argument and only select which paths are printed. */
const FIND_TESTS = nameTable(
	"-name -iname -path -ipath -type -xtype -mindepth -maxdepth -size -mtime -mmin -newer -perm",
);

function wcFormat(argv: readonly string[]): WordCounts | undefined {
	let fields = "";
	let inputs = 0;
	let optionsEnded = false;
	for (let i = 1; i < argv.length; i++) {
		const arg = argv[i]!;
		if (!optionsEnded && arg === "--") optionsEnded = true;
		else if (!optionsEnded && arg.startsWith("-") && arg !== "-") {
			const switches = arg.startsWith("--") ? WC_LONG[arg] : arg.slice(1);
			if (!switches || !WC_SWITCHES.test(switches)) return undefined;
			for (const field of switches) if (!fields.includes(field)) fields += field;
		} else inputs++;
	}
	return inputs ? { kind: "wc", columns: fields.length || 3, total: inputs > 1 } : undefined;
}

function lsFormat(argv: readonly string[]): BashListOutput | undefined {
	let long = false;
	let timeStyle: TimeStyle | undefined;
	for (let i = 1; i < argv.length; i++) {
		const arg = argv[i]!;
		if (arg === "--") break;
		if (!arg.startsWith("-") || arg === "--color=never") continue;
		if (arg.startsWith(TIME_STYLE)) {
			const style = arg.slice(TIME_STYLE.length);
			if (!Object.hasOwn(DATE_FIELDS, style)) return undefined;
			timeStyle = style as TimeStyle;
			continue;
		}
		if (!LS_SWITCHES.test(arg)) return undefined;
		if (arg.includes("l")) long = true;
	}
	return long ? { kind: "ls-long", timeStyle } : PATH_LIST;
}

function duFormat(argv: readonly string[]): DiskUsage | undefined {
	let total = false;
	for (let i = 1; i < argv.length; i++) {
		const arg = argv[i]!;
		if (arg === "--") break;
		if (!arg.startsWith("-")) continue;
		if (arg === "--total") {
			total = true;
			continue;
		}
		if (DU_LONG.test(arg)) continue;
		if (!arg.startsWith("--") && arg.includes("c")) total = true;
		if (DU_SWITCHES.test(arg)) continue;
		const depth = DU_DEPTH.exec(arg);
		if (depth?.[1]) continue;
		if ((depth || arg === "--max-depth") && DIGITS.test(argv[++i] ?? "")) continue;
		return undefined;
	}
	return { kind: "du", total };
}

function findListsPaths(argv: readonly string[]): boolean {
	// Positive list: -exec, -printf, -ls, -print0, etc. need not print paths one per line.
	let roots = 0;
	let expression = false;
	for (let i = 1; i < argv.length; i++) {
		const arg = argv[i]!;
		if (!expression && FIND_ROOT.test(arg)) {
			roots++;
			continue;
		}
		if (!expression && Object.hasOwn(FIND_SYMLINK_MODES, arg)) continue;
		expression = true;
		if (Object.hasOwn(FIND_OPERATORS, arg)) continue;
		if (!Object.hasOwn(FIND_TESTS, arg)) return false;
		if (++i === argv.length) return false;
	}
	// With just two ordinary operands, Windows FIND may be printing matching file content.
	return roots <= 1 || expression;
}

export function bashListOutputFormat(argv: readonly string[]): BashListOutput | undefined {
	switch (argv[0]) {
		case "wc":
			return wcFormat(argv);
		case "du":
			return duFormat(argv);
		case "ls":
			return lsFormat(argv);
		case "find":
			return findListsPaths(argv) ? PATH_LIST : undefined;
	}
}

// Common POSIX/BSD and GNU ISO long rows. Don't guess the filename boundary in a custom or unfamiliar layout.
const LONG_FIELDS =
	/^([bcdlps-])[r-][w-][xSs-][r-][w-][xSs-][r-][w-][xTt-][.@+]? +\d+ +\S+ +\S+ +(?:\d+, *\d+|\d+(?:[.,]\d+)?[KMGTPEZYRQ]?) +/;
// Without an explicit style, also recognize the commonly configured ISO layouts, longest first.
const DEFAULT_DATE = new RegExp(
	[DATE_FIELDS.locale, DATE_FIELDS["full-iso"], DATE_FIELDS["long-iso"], DATE_FIELDS.iso]
		.map(re => re.source)
		.join("|"),
	"u",
);
const PATH_COUNT_ROW = /^(.+)(:)(\d+)$/;
const DU_ROW = /^(\d+(?:[.,]\d+)?[kKMGTPEZYRQ]?(?:i?B)?)(\t)(.+)$/;

/** A path as the terminal's file rows paint it (`pathText`): the directory dim, the name in the file color. */
export function filePathSpans(path: string): TspSpan[] {
	const { dir, name } = splitPath(path);
	const file: TspSpan = { t: name, s: "customMessageLabel" };
	return dir ? [{ t: dir, s: "dim" }, file] : [file];
}

export function bashListRow(line: string, format: BashListOutput): TspText {
	if (format.kind === "paths") {
		// A terminal ls may use columns even without -C. Keep ambiguous rows and directory headings plain.
		if (!line || line.includes("\t") || line.includes("  ") || line.endsWith(":")) return line;
		return line.endsWith("/") || languageFromPath(line) ? filePathSpans(line) : line;
	}
	if (format.kind === "wc" || format.kind === "du" || format.kind === "path-count") {
		const pathFirst = format.kind === "path-count";
		const pattern = pathFirst ? PATH_COUNT_ROW : format.kind === "du" ? DU_ROW : WC_ROWS[format.columns - 1]!;
		const match = pattern.exec(line);
		if (!match) return line;
		const [, left, separator, right] = match;
		const path = pathFirst ? left! : right!;
		const number = { t: pathFirst ? right! : left!, s: "num" };
		const label = !pathFirst && format.total && path === "total" ? [{ t: path }] : filePathSpans(path);
		return pathFirst ? [...label, { t: separator! }, number] : [number, { t: separator! }, ...label];
	}

	const fields = LONG_FIELDS.exec(line);
	if (!fields) return line;
	const date = (format.timeStyle ? DATE_FIELDS[format.timeStyle] : DEFAULT_DATE).exec(line.slice(fields[0].length));
	if (!date) return line;
	const start = fields[0].length + date[0].length;
	const name = line.slice(start);
	if (!name) return line;
	if (fields[1] === "l") {
		const arrow = name.indexOf(" -> ");
		if (arrow < 1 || arrow + 4 === name.length || arrow !== name.lastIndexOf(" -> ")) return line;
		return [{ t: line.slice(0, start) }, { t: name.slice(0, arrow), s: "link" }, { t: name.slice(arrow) }];
	}
	const isPath = fields[1] === "d" || languageFromPath(name);
	return isPath ? [{ t: line.slice(0, start) }, ...filePathSpans(name)] : line;
}
