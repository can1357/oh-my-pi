import * as os from "node:os";
import * as path from "node:path";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import { Ellipsis } from "@oh-my-pi/pi-natives";
import { expandWindowsLongPath, getWindowsShortPath } from "@oh-my-pi/pi-natives/path";
import { flattenLine } from "@oh-my-pi/pi-tui/text/sanitize";
import { pluralize, sanitizeText } from "@oh-my-pi/pi-utils";
import { stripInlineMarkdown } from "../plan-mode/plan-toc";
import { replaceTabs, truncateToWidth } from "./text-width";

/** A thinking selector configured as a concrete level or automatic selection. */
export type ConfiguredThinkingLevel = ThinkingLevel | "auto";

/**
 * Normalize stray carriage returns in model-authored display text. Some models
 * (observed with GLM via OpenRouter) degenerate into injecting `\r` runs between
 * words inside JSON string values; CommonMark treats a lone `\r` as a line
 * ending, which splatters the text one word per row. CRLF becomes LF, CR runs
 * collapse to a single space — word separators in prose, one indent unit in
 * mangled code previews.
 */
export function sanitizeCarriageReturns(text: string): string {
	if (!text.includes("\r")) return text;
	return text.replaceAll("\r\n", "\n").replace(/\r+/g, " ");
}

/**
 * Sanitize raw ask option labels into unique, action-safe display copies.
 * Degenerate input can sanitize alike (`Retry\rnow`/`Retry now`) or match a
 * runtime action row (`Other (type your own)`); both would answer the wrong
 * row, so colliding entries take a numeric suffix. Order and length are
 * preserved, so indices still align with the original labels for mapping
 * answers and dialog state back. Every ask race participant (local dialog,
 * guest selector) must call this with the same `reservedLabels` so a
 * question renders identically wherever it is answered.
 */
export function disambiguateDisplayLabels(rawLabels: string[], reservedLabels: readonly string[]): string[] {
	const taken = new Set<string>(reservedLabels);
	return rawLabels.map(raw => {
		const base = sanitizeCarriageReturns(raw);
		let candidate = base;
		for (let suffix = 2; taken.has(candidate); suffix++) candidate = `${base} (${suffix})`;
		taken.add(candidate);
		return candidate;
	});
}

/** Preview limits for collapsed/expanded views */
export const PREVIEW_LIMITS = {
	/** Lines shown in collapsed view */
	COLLAPSED_LINES: 3,
	/** Lines shown in expanded view */
	EXPANDED_LINES: 12,
	/** Items (files, results) shown in collapsed view */
	COLLAPSED_ITEMS: 8,
	/** Definition, type-definition and implementation locations shown in collapsed view */
	LOCATIONS_COLLAPSED: 2,
	/** Output preview lines in collapsed view */
	OUTPUT_COLLAPSED: 3,
	/** Output preview lines in expanded view */
	OUTPUT_EXPANDED: 10,
	/** Computer script lines shown in collapsed view */
	COMPUTER_CODE_COLLAPSED: 10,
	/** Max hunks shown when collapsed (edit tool) */
	DIFF_COLLAPSED_HUNKS: 8,
	/** Max diff lines shown when collapsed (edit tool) */
	DIFF_COLLAPSED_LINES: 40,
	/** Targets a one-tool run's summary row names (`display.toolActivity: grouped`) */
	RUN_TARGETS: 2,
} as const;

/** Match a Markdown fenced-code opener and capture its indentation and marker. */
const FENCE_RE = /^( {0,3})([`~]{3,})/;

/** The fence `line` opens (marker char and length), or `undefined`; a backtick fence's info string may not contain a backtick. */
export function openingFence(line: string): { char: string; len: number } | undefined {
	const open = FENCE_RE.exec(line);
	if (!open) return undefined;
	const marker = open[2]!;
	const char = marker[0]!;
	if (char === "`" && line.slice(open[1]!.length + marker.length).includes("`")) return undefined;
	return { char, len: marker.length };
}

/** Whether `line` closes a fence opened with `char` × `len`: the same char, at least as long, with nothing else on the line. */
export function closesFence(line: string, char: string, len: number): boolean {
	const close = FENCE_RE.exec(line);
	return (
		close !== null &&
		close[2]![0] === char &&
		close[2]!.length >= len &&
		line.slice(close[1]!.length + close[2]!.length).trim() === ""
	);
}

/** Default display width reserved for a resolved model badge. */
export const FEED_MODEL_BADGE_WIDTH = 30;

let feedModelBadgeEnabled = false;

/** Set whether feed rows (task, wait and eval agent rows) show their resolved model badge (`task.showResolvedModelBadge`). */
export function setFeedModelBadgeEnabled(enabled: boolean): void {
	feedModelBadgeEnabled = enabled;
}

/** Whether feed rows show their resolved model badge; false until settings load. */
export function isFeedModelBadgeEnabled(): boolean {
	return feedModelBadgeEnabled;
}

/** Truncation lengths for different content types */
export const TRUNCATE_LENGTHS = {
	/** Short titles, labels */
	TITLE: 60,
	/** Medium-length content (messages, previews) */
	CONTENT: 80,
	/** Longer content (code, explanations) */
	LONG: 100,
	/** Full line content */
	LINE: 110,
	/** Very short (task previews, badges) */
	SHORT: 40,
	/** Idle recap status line (~40-word LLM reply) */
	RECAP: 280,
	/** A call's target in a grouped run's summary row */
	RUN_TARGET: 24,
} as const;

/**
 * Collapse a possibly multi-line string into a single line, then truncate it to
 * `maxWidth` display cells. {@link truncateToWidth} alone caps width but
 * newlines are zero-width, so multi-line content (markdown briefs, tool args,
 * provider errors) would otherwise spill a single status row across several
 * visual lines.
 */
export function previewLine(text: string, maxWidth: number, ellipsis?: Ellipsis): string {
	return truncateToWidth(flattenLine(text), maxWidth, ellipsis);
}

/**
 * Build a "more items" suffix line for truncated lists.
 * Uses consistent wording pattern.
 */
export function formatMoreItems(remaining: number, itemType: string): string {
	const safeRemaining = Number.isFinite(remaining) ? remaining : 0;
	return `… ${safeRemaining} more ${pluralize(itemType, safeRemaining)}`;
}

/**
 * Split multi-line tool text into TUI-safe display lines.
 * Splits CRLF/LF, collapses stray `\r` progress overwrites to the final
 * segment (mirroring terminal rendering), and expands tabs — so raw
 * subprocess or fetched output (e.g. Windows ssh emitting CRLF, tab-indented
 * web content) can't corrupt the framed block layout with cursor-moving
 * control characters or tab-stop width mismatches.
 */
export function sanitizeDisplayLines(text: string): string[] {
	return text.split(/\r?\n/).map(line => {
		const idx = line.lastIndexOf("\r");
		return replaceTabs(sanitizeText(idx < 0 ? line : line.slice(idx + 1)));
	});
}

// =============================================================================
// Code Frame Formatting
// =============================================================================

/** Marker displayed in the gutter of a code frame. */
export type CodeFrameMarker = "" | " " | "*" | "+" | "-" | ">";

/** Format a code-frame row with a padded line-number gutter. */
export function formatCodeFrameLine(
	marker: CodeFrameMarker,
	lineNumber: string | number,
	content: string,
	lineNumberWidth: number,
): string {
	const markerText = marker.trim();
	const lineNumberText = String(lineNumber).trim();
	const gutterText = markerText && lineNumberText ? `${markerText}${lineNumberText}` : lineNumberText || markerText;
	return `${gutterText.padStart(lineNumberWidth + 1, " ")}│${content}`;
}

// =============================================================================
// Path Utilities
// =============================================================================

let cachedHomeDir: string | undefined;

let cachedHomedir: typeof os.homedir | undefined;

function defaultHomeDir(): string {
	const homedir = os.homedir;
	if (cachedHomeDir === undefined || cachedHomedir !== homedir) {
		cachedHomedir = homedir;
		cachedHomeDir = homedir();
	}
	return cachedHomeDir;
}

interface HomePattern {
	leading: RegExp;
	embedded: RegExp;
	/** Any spelling of home anywhere in a string: without one, no rewrite applies. */
	present: RegExp;
	/** Any spelling of home starting exactly at `lastIndex` (sticky). */
	at: RegExp;
}

const homePatternCache = new Map<string, HomePattern>();

/** The last home resolved, so repeated calls skip the style probe and key building. */
let lastHomePattern: { home: string; pattern: HomePattern } | undefined;

function homePatternFor(homeDir: string): HomePattern {
	if (lastHomePattern?.home === homeDir) return lastHomePattern.pattern;
	const windowsStyle = /^[A-Za-z]:[\\/]/.test(homeDir) || homeDir.startsWith("\\\\");
	const key = `${windowsStyle ? 1 : 0} ${homeDir}`;
	let pattern = homePatternCache.get(key);
	if (pattern === undefined) {
		// A trailing separator (`C:\Users\me\`, `/home/me/`) must still match `<home>/child`;
		// roots such as `/` and `C:\` keep theirs.
		const home = homeDir.replace(/(?<=[^\\/:])[\\/]+$/, "");
		let escapedHome = RegExp.escape(home);
		if (windowsStyle) {
			// Query only home, once per cached pattern: descendants need not exist,
			// and rendering must neither resolve junctions nor probe output paths.
			const parts = home.replaceAll("/", "\\").split("\\");
			const longHome = expandWindowsLongPath(home);
			const aliases = [longHome, getWindowsShortPath(longHome)]
				.map(alias => alias.replaceAll("/", "\\").split("\\"))
				.filter(alias => alias.length === parts.length);
			escapedHome = parts
				.map((part, index) => {
					// Each component may independently use its long or short spelling.
					const names = [...new Set([part, ...aliases.map(alias => alias[index]!)])].map(name =>
						RegExp.escape(name),
					);
					return names.length === 1 ? names[0]! : `(?:${names.join("|")})`;
				})
				.join("[\\\\/]");
		}
		// `*` and `_` are also identifier and glob characters (`/home/me_old`, `src/**/home/me/**`), so they
		// bound the home directory only as Markdown emphasis: opened at start or after whitespace, and
		// closed before end, whitespace, or punctuation.
		const end = `[\\\\/\\s"'\\x60)\\]},;:<>&|]`;
		pattern = {
			leading: new RegExp(`^${escapedHome}(?=$|[\\\\/])`, windowsStyle ? "i" : ""),
			embedded: new RegExp(
				`[a-zA-Z][a-zA-Z0-9+.-]*://[^\\s"'<>]+` +
					`|(^|[\\s"'\\x60([{=,:<>&|])(${escapedHome})(?=$|${end})` +
					`|((?:^|\\s)[*_]{1,3})(${escapedHome})(?=$|${end}|[*_]{1,3}(?=$|[\\s.,;:!?)\\]}"'\\x60]))`,
				windowsStyle ? "gi" : "g",
			),
			present: new RegExp(escapedHome, windowsStyle ? "i" : ""),
			at: new RegExp(escapedHome, windowsStyle ? "iy" : "y"),
		};
		if (homePatternCache.size >= 16) homePatternCache.clear();
		homePatternCache.set(key, pattern);
	}
	lastHomePattern = { home: homeDir, pattern };
	return pattern;
}

/** `filePath` with a leading home replaced by `~` and its separators made `/`; unchanged without one. */
function shortenLeadingHome(filePath: string, pattern: HomePattern): string {
	const match = pattern.leading.exec(filePath);
	if (!match) return filePath;
	return `~${filePath.slice(match[0].length).replaceAll(path.win32.sep, path.posix.sep)}`;
}

/** Punctuation that may open a space-separated path segment (see {@link shortenSegment}). */
const SEGMENT_OPENERS = "(\"'`[";

/** One space-separated segment with its wrapping punctuation kept and a home-relative path made `~/…`. */
function shortenSegment(segment: string, pattern: HomePattern): string {
	const leading = segment.match(/^[("'`[]*/)?.[0] ?? "";
	const trailing = segment.match(/[)"'`,.;:\]]*$/)?.[0] ?? "";
	const end = segment.length - trailing.length;
	if (leading.length >= end) return segment;
	const shortened = shortenLeadingHome(segment.slice(leading.length, end), pattern);
	const normalized = shortened.startsWith("~") ? shortened.replaceAll(path.win32.sep, path.posix.sep) : shortened;
	return `${leading}${normalized}${trailing}`;
}

/**
 * Rewrite the space-separated segments that start (after opening punctuation) with home or `~`; every other
 * segment is left as is, so text without such a segment comes back unchanged without being split.
 */
function shortenSegments(text: string, pattern: HomePattern): string {
	const at = pattern.at;
	let out: string | undefined;
	let copied = 0;
	for (let start = 0; start <= text.length;) {
		let stop = text.indexOf(" ", start);
		if (stop < 0) stop = text.length;
		let i = start;
		while (i < stop && SEGMENT_OPENERS.includes(text[i]!)) i++;
		if (i < stop) {
			at.lastIndex = i;
			if (text.charCodeAt(i) === 0x7e || at.test(text)) {
				const segment = text.slice(start, stop);
				const rewritten = shortenSegment(segment, pattern);
				if (rewritten !== segment) {
					out = `${out ?? ""}${text.slice(copied, start)}${rewritten}`;
					copied = stop;
				}
			}
		}
		start = stop + 1;
	}
	return out === undefined ? text : out + text.slice(copied);
}

/** Entries, and characters of source and derived text, a {@link HomeTextMemo} keeps before it starts over. */
const HOME_TEXT_MEMO_LIMIT = 4096;
const HOME_TEXT_MEMO_CHARS = 1 << 22;

/**
 * A pure derivation of display text that shortens home paths (see {@link shortenEmbeddedPaths}), memoised
 * by its source so text redrawn on every rebuild is derived once; forgotten when the home directory changes.
 */
export class HomeTextMemo {
	readonly #derive: (source: string) => string;
	readonly #entries = new Map<string, string>();
	#chars = 0;
	#home: string | undefined;

	constructor(derive: (source: string) => string) {
		this.#derive = derive;
	}

	/** The derived text for `source`. */
	get(source: string): string {
		const home = defaultHomeDir();
		if (home !== this.#home) {
			this.#entries.clear();
			this.#chars = 0;
			this.#home = home;
		}
		let text = this.#entries.get(source);
		if (text === undefined) {
			text = this.#derive(source);
			const chars = source.length + text.length;
			if (this.#entries.size >= HOME_TEXT_MEMO_LIMIT || this.#chars + chars > HOME_TEXT_MEMO_CHARS) {
				this.#entries.clear();
				this.#chars = 0;
			}
			this.#entries.set(source, text);
			this.#chars += chars;
		}
		return text;
	}
}

/** Replace a leading home directory with a portable tilde prefix. */
export function shortenPath(filePath: unknown, homeDir?: string): string {
	if (typeof filePath !== "string") {
		return "";
	}
	const home = homeDir ?? defaultHomeDir();
	if (!home) return filePath;
	return shortenLeadingHome(filePath, homePatternFor(home));
}

/** Shorten embedded home paths; normalize Windows separators unless the caller preserves native error text. */
export function shortenEmbeddedPaths(text: string, homeDir?: string, preserveSeparators = false): string {
	const resolvedHome = homeDir ?? defaultHomeDir();
	if (!resolvedHome || resolvedHome.length <= 1) return text;
	const homePattern = homePatternFor(resolvedHome);
	// Without home in the text the embedded pass rewrites nothing (URLs it matches are kept verbatim).
	if (!homePattern.present.test(text)) return preserveSeparators ? text : shortenSegments(text, homePattern);
	const textWithShortenedHome = text.replace(
		homePattern.embedded,
		(
			match,
			boundary: string | undefined,
			candidate: string | undefined,
			emphasis: string | undefined,
			emphasized: string | undefined,
		) => (candidate !== undefined ? `${boundary}~` : emphasized !== undefined ? `${emphasis}~` : match),
	);
	if (preserveSeparators) return textWithShortenedHome;
	return shortenSegments(textWithShortenedHome, homePattern);
}

/**
 * Shorten filesystem and command arguments without rewriting literal search patterns. A producer that
 * names no argument key gets the general embedded-path shortening.
 */
export function shortenToolArgumentPaths(text: string, key: string | undefined, homeDir?: string): string {
	if (key === "url") {
		try {
			const url = new URL(text);
			if (url.protocol === "file:") {
				let decodedPath = url.pathname;
				try {
					decodedPath = decodeURIComponent(decodedPath);
				} catch {
					/* Retain malformed percent escapes as literal path bytes. */
				}
				const filePath = url.hostname
					? `//${url.hostname}${decodedPath}`
					: /^[A-Za-z]:$/.test(decodedPath.slice(1, 3))
						? decodedPath.slice(1)
						: decodedPath;
				return shortenEmbeddedPaths(filePath, homeDir);
			}
		} catch {
			// Preserve malformed and non-file URL arguments verbatim.
		}
		return text;
	}
	return key === undefined ||
		key === "path" ||
		key === "file_path" ||
		key === "command" ||
		key === "task" ||
		key === "prompt"
		? shortenEmbeddedPaths(text, homeDir)
		: text;
}

/** Sanitize warning text before showing it in TUI, including embedded home paths. */
export function sanitizeDisplayWarning(text: string): string {
	return shortenEmbeddedPaths(
		replaceTabs(sanitizeText(text))
			.replace(/[\r\n]+/g, " ")
			.trim(),
	);
}

/** Sanitize and bound warning text before showing it in TUI. */
export function sanitizeDisplayWarnings(warnings: readonly string[]): string[] {
	const visible = warnings
		.slice(0, PREVIEW_LIMITS.COLLAPSED_ITEMS)
		.map(warning => truncateToWidth(sanitizeDisplayWarning(warning), TRUNCATE_LENGTHS.LONG));
	const hidden = warnings.length - visible.length;
	if (hidden > 0) visible.push(`… ${hidden} more ${pluralize("warning", hidden)}`);
	return visible;
}

/** Maximum number of parse errors displayed in expanded details. */
export const PARSE_ERRORS_LIMIT = 20;

/** Deduplicate parse errors while preserving their original order. */
export function dedupeParseErrors(errors: string[] | undefined): string[] {
	if (!errors || errors.length === 0) return [];
	const seen = new Set<string>();
	const deduped: string[] = [];
	for (const error of errors) {
		if (seen.has(error)) continue;
		seen.add(error);
		deduped.push(error);
	}
	return deduped;
}

/** Format deduplicated parse errors with a bounded detail list. */
export function formatParseErrors(errors: string[], total?: number): string[] {
	const deduped = dedupeParseErrors(errors);
	if (deduped.length === 0) return [];
	const fullCount = total ?? deduped.length;
	const capped = deduped.slice(0, PARSE_ERRORS_LIMIT);
	const header = fullCount > capped.length ? `Parse issues (${capped.length} / ${fullCount}):` : "Parse issues:";
	return [header, ...capped.map(err => `- ${err}`)];
}

/**
 * Cap an upstream parse-error list to {@link PARSE_ERRORS_LIMIT} unique entries,
 * preserving the original deduplicated total. Use this at the source so tool
 * details never carry thousands of per-file parse errors into traces or
 * renderers.
 */
export function capParseErrors(
	errors: string[] | undefined,
	limit: number = PARSE_ERRORS_LIMIT,
): { errors: string[]; total: number } {
	const deduped = dedupeParseErrors(errors);
	return { errors: deduped.slice(0, limit), total: deduped.length };
}

/**
 * Parse a JSON-encoded array of path strings (e.g. `'["a.ts","b.ts"]'`).
 * Returns `null` when the input is not a bracketed JSON string array, so the
 * caller can fall back to treating the input as a single literal path.
 */
function parseStringEncodedPathArray(input: string): string[] | null {
	const trimmed = input.trim();
	if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return null;

	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return null;
	}

	if (!Array.isArray(parsed) || parsed.some(entry => typeof entry !== "string")) {
		return null;
	}
	return parsed;
}

/**
 * Normalize a path argument that may arrive as a single string, a JSON-encoded
 * string array (`'["a.ts"]'`), or an actual array into a flat `string[]`.
 * Delimited single strings (`"a.ts b.ts"`) remain literal.
 */
export function toPathList(input: string | string[] | undefined): string[] {
	if (typeof input === "string") return parseStringEncodedPathArray(input) ?? [input];
	return input ?? [];
}

/** Which characters separate the parts of a flattened path list ({@link splitTopLevelDelimitedPath}). */
export type DelimitedPathSplitMode = "comma" | "semicolon" | "whitespace" | "mixed";

const TOP_LEVEL_WHITESPACE_RE = /\s/;

function isDelimitedPathSeparator(ch: string, mode: DelimitedPathSplitMode): boolean {
	if (mode === "comma") return ch === ",";
	if (mode === "semicolon") return ch === ";";
	if (mode === "whitespace") return TOP_LEVEL_WHITESPACE_RE.test(ch);
	return ch === "," || ch === ";" || TOP_LEVEL_WHITESPACE_RE.test(ch);
}

/** Find the next unescaped separator outside braces, starting at a part boundary. */
export function nextPathSeparator(entry: string, mode: DelimitedPathSplitMode, start = 0): number {
	if ((mode === "semicolon" || mode === "comma") && entry.indexOf(mode === "semicolon" ? ";" : ",", start) < 0) {
		return -1;
	}
	let braceDepth = 0;
	for (let i = start; i < entry.length; i++) {
		const ch = entry[i];
		if (ch === "\\" && i + 1 < entry.length) {
			i++;
			continue;
		}
		if (ch === "{") {
			braceDepth++;
			continue;
		}
		if (ch === "}") {
			if (braceDepth > 0) braceDepth--;
			continue;
		}
		if (braceDepth === 0 && isDelimitedPathSeparator(ch, mode)) return i;
	}
	return -1;
}

/** One line of model-written or tool text for a card or receipt: sanitised, home paths shortened, cut to `width`. */
export function cardLine(value: string, width: number): string {
	return previewLine(shortenEmbeddedPaths(replaceTabs(sanitizeText(value))), width);
}

/** {@link plainLine}'s result lines, cut to {@link TRUNCATE_LENGTHS.CONTENT}. */
const plainLineTexts = new HomeTextMemo(text => cardLine(text, TRUNCATE_LENGTHS.CONTENT));

/** A code fence's opening or closing line. */
const FENCE_LINE = /^\s{0,3}(`{3,}|~{3,})/;
/** A thematic break (`---`, `***`, `___`). */
const RULE_LINE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
/** A markdown heading (`## Files changed`): a section's name, not what was done. */
const HEADING_LINE = /^\s{0,3}#{1,6}\s/;

/**
 * The first line of model-written markdown that says something, as plain
 * text: fences and rules skipped, quote, heading and list markers dropped,
 * inline markup stripped. Empty when no line has text. The tray's outcome
 * lines and the fleet's receipts read through it.
 */
export function plainLine(lines: readonly string[]): string {
	for (const raw of lines) {
		if (FENCE_LINE.test(raw) || RULE_LINE.test(raw)) continue;
		const text = raw
			.trim()
			.replace(/^(>\s?)+/, "")
			.replace(/^#{1,6}(\s+|$)/, "")
			.replace(/^([-*+]|\d+[.)])(\s+|$)/, "")
			.replace(/^\[[ xX]\](\s+|$)/, "");
		const plain = stripInlineMarkdown(text, { keepIntrawordUnderscores: true });
		if (plain) return plainLineTexts.get(plain);
	}
	return "";
}

/** What a receipt says of an agent's report: its first line that says something and is no heading, plainly. */
export function reportLine(lines: readonly string[]): string {
	return plainLine(lines.filter(line => !HEADING_LINE.test(line))) || plainLine(lines);
}

/** Split a flattened path list at its top-level separators. */
export function splitTopLevelDelimitedPath(entry: string, mode: DelimitedPathSplitMode): string[] {
	const parts: string[] = [];
	let start = 0;
	for (let i = nextPathSeparator(entry, mode); i >= 0; i = nextPathSeparator(entry, mode, start)) {
		parts.push(entry.slice(start, i));
		start = i + 1;
	}
	parts.push(entry.slice(start));
	return parts;
}
