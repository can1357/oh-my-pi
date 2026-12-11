/**
 * Spotlight experiment facts the parser extracts from a session journal, for the Spotlight dashboard
 * (`spotlight-aggregator.ts`).
 *
 * A session is an experiment session from its first Spotlight marker on (see {@link experimentMarker}); from then the
 * parser records every evaluated result, every tool call (target, order, result size, the artifacts its result names)
 * and every main-loop request, so recoveries of hidden output can be detected later. Evaluated results come from two
 * entries that may land in different tail parses: the `spotlight:shape` journal entry (Spotlight's bill, timing) and
 * the result message's `details.spotlight` (what the model saw, the hidden lines). Both upsert the same row.
 *
 * Each shaped read (applied, held out or score-free) also collects the original lines the agent needed later (see
 * {@link SpotlightCollector}): its open reads ride in the parser state, so a later tail parse keeps collecting, and the
 * lines land in `spotlight_needs`.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	getSessionsDir,
	isEnoent,
	isRecord,
	parseSpillUrl,
	spillFileName,
	spillUrl,
	spillUrlIds,
} from "@oh-my-pi/pi-utils";
import { patchInputDialect, patchInputPaths } from "@oh-my-pi/pi-utils/edit-input-paths";
import { visitSloppyHistory } from "./sloppy-history";

/**
 * Whether a custom entry marks its session as a Spotlight experiment session: pi's `spotlight:session` entry, which
 * every session with the experiment on writes. Journals from before the experiment became a toggle carry
 * `spotlight:assignment` instead, naming the arm the session drew; only the arm that shipped shaped with the shipped
 * algorithm, so sessions of any other arm (`native`, `plain`, …) are not experiment sessions.
 */
export function experimentMarker(customType: unknown, data: Record<string, unknown>): boolean {
	if (customType === "spotlight:session") return true;
	return customType === "spotlight:assignment" && data.arm === "vylv5";
}

/** Longest stored call target. */
export const SPOTLIGHT_TARGET_CHARS = 500;

/**
 * A window of a shaped read still collecting the lines the agent needs later (see {@link SpotlightCollector}): a
 * `;`/`,` list read opens one per window that shows a file, all under its call.
 */
export interface SpotlightOpenRead {
	toolCallId: string;
	/** The read file, resolved against the session's working directory. */
	file: string;
	/** First file line of the window and its line count. */
	start: number;
	lines: number;
	/** 0-based position of the window's first line in the original; absent (0) in states persisted before windows. */
	at?: number;
	/** `original.url`: the session artifact holding the original text. */
	url: string | null;
	/** Opened by a reset fork's copied entry: the parent's read, whose needs this transcript never files. */
	inherited?: true;
}

/** Spotlight state a tail parse needs from earlier bytes of the same transcript. */
export interface SpotlightParserState {
	/** A Spotlight marker was seen: results, calls and requests are recorded from here on. */
	experiment: boolean;
	/** Tool calls recorded so far (the next call's order). */
	seq: number;
	/** The session header's working directory, for resolving relative read paths. */
	cwd: string | null;
	/** Latest session title. */
	title: string | null;
	/** Shaped reads still collecting needed lines; absent in cursors persisted before them. */
	open?: SpotlightOpenRead[];
}

export function emptySpotlightState(): SpotlightParserState {
	return { experiment: false, seq: 0, cwd: null, title: null, open: [] };
}

/** `spotlight_sessions` row: the session's first Spotlight marker. */
export interface SpotlightSessionRow {
	sessionFile: string;
	folder: string;
	markedAt: number;
	cwd: string | null;
	title: string | null;
}

/** `spotlight_results` row (upserted): one evaluated result, from its shape entry, its result details, or both. */
export interface SpotlightShapeRow {
	sessionFile: string;
	toolCallId: string;
	timestamp: number;
	tool: string;
	inChars: number;
	outChars: number;
	inTokens: number;
	outTokens: number;
	/** What pi would have shown unshaped (`plain`) for the call; null on traces written before pi recorded it. */
	plainChars: number | null;
	plainTokens: number | null;
	/**
	 * A cut wider than `plain` that pi did not apply (steps end with `plain-cap`): the would-be cut's tokens; the model
	 * got `plain`'s text (`outTokens`). Null otherwise.
	 */
	cappedTokens: number | null;
	/** The score-free coin skipped Spotlight: the no-score fallback rules shaped the result. */
	scoreFree: boolean;
	steps: string[];
	/** The result message carried `details.spotlight`. */
	hasDetails: boolean;
	/**
	 * Held out at random: Spotlight would have shortened it, but the model saw it unshaped; the token counts and
	 * `original` describe the would-be cut.
	 */
	holdout: boolean;
	/**
	 * A read pi's former edit gate (removed) kept whole, in transcripts journaled while it ran: the model saw
	 * `plain`'s page; like a held-out result, the token counts and `original` describe the would-be cut.
	 */
	gated: boolean;
	/** `details.spotlight.original` (present only when shaping changed the text). */
	original: SpotlightOriginalFacts | null;
	/**
	 * Artifact ids the result names (its text's spill URLs, `local://N.log` or legacy `artifact://N`, plus
	 * `original.url`); null before the result lands.
	 */
	artifacts: number[] | null;
	/**
	 * The ranker's usage, from the shape entry; null before it lands. `failureCauses` counts failed calls by cause
	 * (`no_credential`, `timeout`, …); null when none failed or the entry predates it. `reranked`: the `auto` ranker's
	 * fallback (the judge) answered every chunk after Spotlight failed, so the cut is ranked; `costUsd` includes the
	 * fallback's spend.
	 */
	spotlight: {
		calls: number;
		failures: number;
		failureCauses: Record<string, number> | null;
		ms: number;
		costUsd: number;
		reranked: boolean;
	} | null;
	/** Wall time shaping took, from the shape entry. */
	shapeMs: number | null;
}

/**
 * One window of an original (`details.spotlight.original.windows`, else the one window the original is): the lines of
 * one read it shows.
 */
export interface SpotlightWindowFacts {
	/** The file it shows; null for text no file names. */
	path: string | null;
	/** Line number of its first line (1-based file line for reads, else 1). */
	start: number;
	lines: number;
	/** 0-based position of its first line in the original. */
	at: number;
	/** Hidden absolute line ranges (numbered from {@link start}), inclusive: the window minus the kept ranges. */
	hidden: [number, number][];
	/**
	 * A list read's part read its file whole (no line selector): a tail of the file lies in it. Always false for a single
	 * window, whose call target tells.
	 */
	wholeFile: boolean;
}

export interface SpotlightOriginalFacts {
	url: string | null;
	/** The single window's file, start and hidden lines; of a multi-window original null, 1 and its hidden positions. */
	path: string | null;
	start: number;
	lines: number;
	hidden: [number, number][];
	hiddenLines: number;
	/** The windows it is made of, in order: one for an original without `windows`. */
	windows: SpotlightWindowFacts[];
	/** Spotlight's per-line heat (`0`–`9`, `-` unscored) over the first lines; null when the trace has none. */
	heat: string | null;
	/** Kept runs, 1-based positions in the original (of a held-out result: what the cut would have kept). */
	kept: [number, number][];
}

/**
 * `spotlight_needs` row (merged on upsert): original lines (1-based positions in the whole original) a shaped read's
 * later calls needed. Ranges of later parses are added to the stored ones; `open` is the latest. One row per call:
 * `file` is the read's file, of a `;`/`,` list read the file of its first window that shows one (the first row
 * stored keeps it).
 */
export interface SpotlightNeedRow {
	sessionFile: string;
	toolCallId: string;
	file: string;
	/** Still collecting: some window's file has no edit, whole-file read or later shaped read yet. */
	open: boolean;
	/** Lines later `read` selections covered. */
	reread: [number, number][];
	/** Lines later `edit` Find blocks located in the original. */
	edit: [number, number][];
}

/** `spotlight_calls` row: one tool call of an experiment session. */
export interface SpotlightCallRow {
	sessionFile: string;
	toolCallId: string;
	entryId: string;
	timestamp: number;
	seq: number;
	toolName: string;
	callsInTurn: number;
	target: string;
	/** Files an `edit`/`write`/`ast_edit` call changes, as written (relative paths unresolved); null for other calls. */
	edits: string[] | null;
	/** {@link argumentTokens} of the call, for the generic rerun rule; null for `read` and `bash` (own rules). */
	argTokens: string[] | null;
}

/** Result facts of a recorded call, applied as an update (the result can land in a later tail parse). */
export interface SpotlightCallResultLink {
	sessionFile: string;
	toolCallId: string;
	resultChars: number;
	artifacts: number[];
}

/** `spotlight_requests` row: a main-loop assistant message of an experiment session (side requests excluded). */
export interface SpotlightRequestRow {
	sessionFile: string;
	entryId: string;
	timestamp: number;
}

/** Everything one parse extracted for the Spotlight tables. */
export interface SpotlightParseRows {
	sessions: SpotlightSessionRow[];
	/** Title changes of experiment sessions seen after their marker. */
	titles: { sessionFile: string; title: string }[];
	shapes: SpotlightShapeRow[];
	calls: SpotlightCallRow[];
	callResults: SpotlightCallResultLink[];
	requests: SpotlightRequestRow[];
	needs: SpotlightNeedRow[];
}

export function emptySpotlightRows(): SpotlightParseRows {
	return { sessions: [], titles: [], shapes: [], calls: [], callResults: [], requests: [], needs: [] };
}

export function spotlightRowCount(rows: SpotlightParseRows): number {
	return (
		rows.sessions.length +
		rows.titles.length +
		rows.shapes.length +
		rows.calls.length +
		rows.callResults.length +
		rows.requests.length +
		rows.needs.length
	);
}

function finite(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Legacy `artifact://N`, the spill URL before spills moved to the `local://` root. */
const LEGACY_ARTIFACT_RE = /artifact:\/\/(\d+)/g;
const LEGACY_ARTIFACT_URL_RE = /^artifact:\/\/(\d+)$/;

/** Distinct spill ids a text names (`local://N.log`, or `artifact://N` in older transcripts), ascending. */
export function artifactIds(text: string): number[] {
	const spills = spillUrlIds(text);
	if (!text.includes("artifact://")) return spills;
	const ids = new Set<number>(spills);
	for (const match of text.matchAll(LEGACY_ARTIFACT_RE)) ids.add(Number(match[1]));
	return [...ids].sort((a, b) => a - b);
}

/**
 * What a call asked for, as recovery detection compares it: a read's path with its selector, a bash command, a
 * search pattern with its path, eval code. Clipped to {@link SPOTLIGHT_TARGET_CHARS}.
 */
export function callTarget(toolName: string, args: unknown): string {
	const a: Record<string, unknown> = isRecord(args) ? args : {};
	const str = (key: string): string => {
		const value = a[key];
		return typeof value === "string" ? value : "";
	};
	let target: string;
	if (toolName === "read") target = str("path");
	else if (toolName === "bash") target = str("command");
	else if (toolName === "eval") target = str("code");
	else if (typeof a.pattern === "string") target = [str("pattern"), str("path")].filter(Boolean).join(" ");
	else if (typeof a.query === "string") target = [str("query"), str("path")].filter(Boolean).join(" ");
	else if (typeof a.path === "string") target = str("path");
	else {
		try {
			target = JSON.stringify(args ?? {});
		} catch {
			target = "";
		}
	}
	return target.slice(0, SPOTLIGHT_TARGET_CHARS);
}

/** Top-level arguments that say why, not what: the intent note every omp tool takes. */
const NOTE_ARGUMENTS = new Set(["i"]);
/** Argument keys whose string values are paths (or URLs), kept as one token even with spaces. */
const PATH_ARGUMENT = /(?:^|_)(?:path|file|dir|cwd|url)s?$/i;
/** Most tokens kept per call (the first distinct ones), and the longest token. */
const ARGUMENT_TOKEN_LIMIT = 256;
const ARGUMENT_TOKEN_CHARS = 200;

/**
 * A call's arguments as a token set for the generic rerun rule (two calls of the same tool rerun when their sets'
 * Jaccard similarity is high): every JSON leaf as `key=value`, the key being the nearest object key; strings split
 * on whitespace except under path keys (`path`, `paths`, `file`, `cwd`, `url`, …), which stay whole; nulls dropped;
 * the top-level intent note `i` left out. Distinct tokens in first-seen order, at most
 * {@link ARGUMENT_TOKEN_LIMIT}, each clipped to {@link ARGUMENT_TOKEN_CHARS} chars.
 */
export function argumentTokens(args: unknown): string[] {
	const tokens = new Set<string>();
	const add = (key: string, value: string) => {
		if (tokens.size < ARGUMENT_TOKEN_LIMIT) tokens.add(`${key}=${value}`.slice(0, ARGUMENT_TOKEN_CHARS));
	};
	const visit = (value: unknown, key: string, top: boolean): void => {
		if (tokens.size >= ARGUMENT_TOKEN_LIMIT || value === null || value === undefined) return;
		if (Array.isArray(value)) {
			for (const item of value) visit(item, key, false);
		} else if (isRecord(value)) {
			for (const child in value) {
				if (!(top && NOTE_ARGUMENTS.has(child))) visit(value[child], child, false);
			}
		} else if (typeof value === "string") {
			if (PATH_ARGUMENT.test(key)) {
				const whole = value.trim();
				if (whole) add(key, whole);
			} else {
				for (const part of value.split(/\s+/)) if (part) add(key, part);
			}
		} else if (typeof value === "number" || typeof value === "boolean") {
			add(key, String(value));
		}
	};
	visit(args, "", true);
	return [...tokens];
}

const URL_SCHEME = /^[a-z][\w+.-]*:\/\//i;
/** Patch headers naming a changed file: `*** Edit File: PATH` (optionally ` all`), apply-patch headers too. */
const EDIT_HEADER = /^\*\*\* (Edit|Update|Add|Delete) File: (.+?)(?: all)?\s*$|^\*\*\* Move to: (.+?)\s*$/gm;

function unquotePath(value: string): string {
	const trimmed = value.trim();
	if (!trimmed.startsWith('"')) return trimmed;
	try {
		const parsed: unknown = JSON.parse(trimmed);
		return typeof parsed === "string" ? parsed : trimmed;
	} catch {
		return trimmed;
	}
}

function filePaths(values: readonly unknown[]): string[] {
	const paths = new Set<string>();
	for (const value of values) {
		if (typeof value !== "string") continue;
		const file = unquotePath(value);
		if (file && !URL_SCHEME.test(file)) paths.add(file);
	}
	return [...paths];
}

/**
 * Files a call changes: an `edit`'s patch headers (or its `path`), a `write`'s `path`, an `ast_edit`'s `paths`
 * (globs kept as written). Null when the call is no file edit (other tools, or a write to an internal URL such as
 * `proc://…/kill`).
 */
export function editedPaths(toolName: string, args: unknown): string[] | null {
	if (!isRecord(args)) return null;
	let paths: string[];
	if (toolName === "edit") {
		const headers: unknown[] = [];
		if (typeof args.input === "string") {
			if (patchInputDialect(args.input) === "sloppy") {
				const files = new Set<string>();
				for (const file of patchInputPaths(args.input, "sloppy")) if (!URL_SCHEME.test(file)) files.add(file);
				return files.size > 0 ? [...files] : null;
			}
			let sloppy: boolean | undefined;
			for (const match of args.input.matchAll(EDIT_HEADER)) {
				sloppy ??= match[1] === "Edit";
				// Update File and Move to headers are literal text inside raw sloppy bodies.
				if (!sloppy || match[1] === "Edit") headers.push(match[2] ?? match[3]);
			}
		}
		paths = filePaths(headers.length > 0 ? headers : [args.path]);
	} else if (toolName === "ast_edit") {
		paths = filePaths(Array.isArray(args.paths) ? args.paths : [args.path]);
	} else if (toolName === "write") {
		paths = filePaths([args.path]);
	} else {
		return null;
	}
	return paths.length > 0 ? paths : null;
}

/** A read target split into its path and selected lines. */
export interface ReadSelection {
	path: string;
	/** Selected inclusive line ranges; empty with `tail` null means the whole file. */
	ranges: [number, number][];
	/** `:-N`: the last N lines. */
	tail: number | null;
}

const SELECTOR_CHUNK = /:(raw|conflicts|img|-?\d+(?:[-+]\d*)?(?:,-?\d+(?:[-+]\d*)?)*)$/i;

/** Split a read path into the path and its selector (`file.ts:10-40`, `:50+20`, `:-30`, `:5-9,20`, `:raw`). */
export function parseReadSelection(target: string): ReadSelection {
	let rest = target.trim();
	const ranges: [number, number][] = [];
	let tail: number | null = null;
	for (let match = SELECTOR_CHUNK.exec(rest); match && match.index > 0; match = SELECTOR_CHUNK.exec(rest)) {
		const chunk = match[1];
		rest = rest.slice(0, match.index);
		if (/^(?:raw|conflicts|img)$/i.test(chunk)) continue;
		for (const part of chunk.split(",")) {
			const tailMatch = /^-(\d+)$/.exec(part);
			if (tailMatch) {
				tail = Number(tailMatch[1]);
				continue;
			}
			const range = /^(\d+)(?:([-+])(\d*))?$/.exec(part);
			if (!range) continue;
			const start = Number(range[1]);
			const bound = range[3] ? Number(range[3]) : null;
			if (range[2] === "+" && bound !== null) ranges.push([start, start + Math.max(bound, 1) - 1]);
			else if (range[2] === "-" && bound !== null) ranges.push([start, bound]);
			else ranges.push([start, Number.POSITIVE_INFINITY]);
		}
	}
	return { path: rest, ranges, tail };
}

/** A read selection's lines; null for the whole file. */
export function selectedLines(selection: ReadSelection): [number, number][] | null {
	return selection.ranges.length === 0 && selection.tail === null ? null : selection.ranges;
}

/** A path as written, resolved against the session's working directory (URLs and absolute paths kept). */
export function resolveReadPath(target: string, cwd: string | null): string {
	if (URL_SCHEME.test(target) || !cwd || path.isAbsolute(target)) return target;
	return path.resolve(cwd, target);
}

/** Old-side lines of a sloppy edit operation and the file it edits (null: the call's `path`). */
export interface EditFindBlock {
	file: string | null;
	/** The operation replaces every occurrence. */
	all: boolean;
	lines: string[];
}

const EDIT_FILE_HEADER = /^\*\*\* (Edit|Update) File: (.+?)( all)?\s*$/;
// Insertion actions and retired transcript operations also end a raw Find anchor.
const OTHER_ACTION =
	/^\*\*\* (?:(?:Cut|(?:Insert|Paste) (?:Before|After))\s*$|(?:Delete|Cut|Replace|(?:Insert|Paste) (?:Before|After)) Block:)/;

/** Source lines matched by raw Find/action pairs or archived standalone diff hunks. */
export function editFindBlocks(input: string): EditFindBlock[] {
	const blocks: EditFindBlock[] = [];
	if (patchInputDialect(input) === "sloppy") {
		visitSloppyHistory(input, { find: (file, lines, all) => blocks.push({ file, lines, all }) });
		return blocks;
	}
	let file: string | null = null;
	let fileAll = false;
	let sloppy = false;
	let find: EditFindBlock | undefined;
	let hunk: EditFindBlock | undefined;
	for (const line of input.split(/\r?\n/)) {
		if (line.startsWith("*** ")) {
			const header = EDIT_FILE_HEADER.exec(line);
			if (header && (!sloppy || header[1] === "Edit")) {
				sloppy = header[1] === "Edit";
				file = unquotePath(header[2]);
				fileAll = header[3] !== undefined;
				find = hunk = undefined;
				continue;
			}
			const marker = line.trimEnd();
			if (marker === "*** Find" || marker === "*** Find all") {
				find = { file, all: fileAll || marker === "*** Find all", lines: [] };
				blocks.push(find);
				hunk = undefined;
				continue;
			}
			if (marker === "*** Replace" || marker === "*** ReplaceN") {
				if (find) {
					find.all ||= marker === "*** ReplaceN";
					find = undefined; // The following raw rows are writes, regardless of prefix.
				} else {
					hunk = { file, all: marker === "*** ReplaceN", lines: [] };
					blocks.push(hunk);
				}
				continue;
			}
			if (OTHER_ACTION.test(marker) || (hunk && marker === "*** End Patch")) {
				find = hunk = undefined;
				continue;
			}
		}
		if (find) find.lines.push(line);
		else if (hunk && (line.startsWith("-") || line.startsWith(" "))) hunk.lines.push(line.slice(1));
	}
	return blocks;
}

const GAP = "…";

/** Whether original line `line` matches Find line `find`: equal up to trailing space, or its `…`-split pieces in order. */
function findLineMatches(line: string, find: string): boolean {
	if (!find.includes(GAP)) return line.trimEnd() === find.trimEnd();
	let at = 0;
	for (const piece of find.split(GAP)) {
		const literal = piece.trim();
		if (!literal) continue;
		const found = line.indexOf(literal, at);
		if (found === -1) return false;
		at = found + literal.length;
	}
	return true;
}

/**
 * Where a Find block's text lies in `original` (lines): every match as 1-based inclusive `[first, last]` positions.
 * A Find line ending in `…` (or a lone `…` line) may skip original lines before the next Find line matches; blank
 * lines around the block are ignored.
 */
export function locateFind(original: readonly string[], find: readonly string[], all = false): [number, number][] {
	let lo = 0;
	let hi = find.length;
	while (lo < hi && find[lo].trim() === "") lo++;
	while (hi > lo && find[hi - 1].trim() === "") hi--;
	const block = find.slice(lo, hi);
	while (block.length > 0 && block[0].trim() === GAP) block.shift();
	if (block.length === 0) return [];
	// An all-match replacement of a bare identifier can match within lines, but never inside a larger word.
	const word = all && block.length === 1 ? block[0].trim() : "";
	if (/^[\p{Alphabetic}_$][\p{Alphabetic}\p{Number}_$]*$/u.test(word)) {
		const adjacent = "[\\p{Alphabetic}\\p{Number}_$]";
		const token = new RegExp(`(?<!${adjacent})${word.replaceAll("$", "\\$")}(?!${adjacent})`, "u");
		const spans: [number, number][] = [];
		for (let i = 0; i < original.length; i++) if (token.test(original[i])) spans.push([i + 1, i + 1]);
		return spans;
	}
	const spans: [number, number][] = [];
	for (let first = 0; first < original.length; first++) {
		if (!findLineMatches(original[first], block[0])) continue;
		let at = first;
		let gap = block[0].trimEnd().endsWith(GAP);
		let matched = true;
		for (let k = 1; k < block.length && matched; k++) {
			const find = block[k];
			if (find.trim() === GAP) {
				gap = true;
				continue;
			}
			if (gap) {
				let next = at + 1;
				while (next < original.length && !findLineMatches(original[next], find)) next++;
				matched = next < original.length;
				at = next;
			} else {
				matched = at + 1 < original.length && findLineMatches(original[at + 1], find);
				at++;
			}
			gap = find.trimEnd().endsWith(GAP);
		}
		if (!matched) continue;
		spans.push([first + 1, at + 1]);
		first = at;
	}
	return spans;
}

/** Union of inclusive ranges, sorted and merged (touching ranges join). */
export function mergeRanges(ranges: readonly (readonly [number, number])[]): [number, number][] {
	const sorted = ranges.map(([a, b]): [number, number] => [a, b]).sort((x, y) => x[0] - y[0] || x[1] - y[1]);
	const out: [number, number][] = [];
	for (const [a, b] of sorted) {
		const last = out.at(-1);
		if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b);
		else out.push([a, b]);
	}
	return out;
}

/** Hidden absolute ranges of a window `[start, start + lines - 1]` whose kept ranges are 1-based within it. */
export function hiddenRanges(start: number, lines: number, kept: readonly [number, number][]): [number, number][] {
	const sorted = [...kept].sort((x, y) => x[0] - y[0]);
	const hidden: [number, number][] = [];
	let next = 1;
	for (const [a, b] of sorted) {
		if (a > next) hidden.push([start + next - 1, start + Math.min(a - 1, lines) - 1]);
		next = Math.max(next, b + 1);
		if (next > lines) break;
	}
	if (next <= lines) hidden.push([start + next - 1, start + lines - 1]);
	return hidden.filter(([a, b]) => b >= a);
}

function parseKept(value: unknown): [number, number][] {
	if (!Array.isArray(value)) return [];
	const out: [number, number][] = [];
	for (const pair of value) {
		if (Array.isArray(pair) && typeof pair[0] === "number" && typeof pair[1] === "number")
			out.push([pair[0], pair[1]]);
	}
	return out;
}

/** Ranges of 1-based original positions clipped to a window (`at + 1 … at + lines`), renumbered 1-based within it. */
export function windowRanges(ranges: readonly [number, number][], at: number, lines: number): [number, number][] {
	const out: [number, number][] = [];
	for (const [a, b] of ranges) {
		const from = Math.max(a - at, 1);
		const to = Math.min(b - at, lines);
		if (from <= to) out.push([from, to]);
	}
	return out;
}

/** The original's windows: its `windows` when it joins several reads, else the one window it is. */
function parseWindows(
	value: Record<string, unknown>,
	lines: number,
	kept: readonly [number, number][],
): SpotlightWindowFacts[] {
	const raw: Record<string, unknown>[] = Array.isArray(value.windows) ? value.windows.filter(isRecord) : [value];
	return raw.map(window => {
		const own = window === value;
		const start = finite(window.start) || 1;
		const at = own ? 0 : finite(window.at);
		const count = own ? lines : finite(window.lines);
		return {
			path: typeof window.path === "string" ? window.path : null,
			start,
			lines: count,
			at,
			hidden: hiddenRanges(start, count, windowRanges(kept, at, count)),
			// A single window's call target tells whether it is whole (the aggregator reads it there).
			wholeFile: !own && window.wholeFile === true,
		};
	});
}

function parseOriginal(value: unknown): SpotlightOriginalFacts | null {
	if (!isRecord(value)) return null;
	const lines = finite(value.lines);
	const kept = parseKept(value.kept);
	const windows = parseWindows(value, lines, kept);
	const single = windows.length === 1 ? windows[0] : null;
	const hidden = single ? single.hidden : hiddenRanges(1, lines, kept);
	return {
		url: typeof value.url === "string" ? value.url : null,
		path: single ? single.path : null,
		start: single ? single.start : 1,
		lines,
		hidden,
		hiddenLines: hidden.reduce((sum, [a, b]) => sum + b - a + 1, 0),
		windows,
		heat: typeof value.heat === "string" ? value.heat : null,
		kept,
	};
}

/** A count the trace may lack (written before pi recorded it): null then. */
function optionalCount(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseSteps(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((step): step is string => typeof step === "string") : [];
}

/** The row a `spotlight:shape` entry's data describes, or null when it names no call. */
export function shapeFromEntry(
	sessionFile: string,
	data: Record<string, unknown>,
	timestamp: number,
): SpotlightShapeRow | null {
	if (typeof data.toolCallId !== "string" || typeof data.tool !== "string") return null;
	const usage: Record<string, unknown> = isRecord(data.spotlight) ? data.spotlight : {};
	const fallback: Record<string, unknown> = isRecord(data.fallback) ? data.fallback : {};
	return {
		sessionFile,
		toolCallId: data.toolCallId,
		timestamp,
		tool: data.tool,
		inChars: finite(data.inChars),
		outChars: finite(data.outChars),
		inTokens: finite(data.inTokens),
		outTokens: finite(data.outTokens),
		plainChars: optionalCount(data.plainChars),
		plainTokens: optionalCount(data.plainTokens),
		cappedTokens: optionalCount(data.cappedTokens),
		scoreFree: data.scoreFree === true,
		steps: parseSteps(data.steps),
		hasDetails: false,
		holdout: data.holdout === true,
		gated: data.gated === true,
		original: null,
		artifacts: null,
		spotlight: {
			calls: finite(usage.calls),
			failures: finite(usage.failures),
			failureCauses: parseFailureCauses(usage.failureCauses),
			ms: finite(usage.ms),
			costUsd: finite(usage.costUsd) + finite(fallback.costUsd),
			// The fallback reranks the whole call; one failed chunk leaves it to the no-score rules.
			reranked: finite(fallback.calls) > 0 && finite(fallback.failures) === 0,
		},
		shapeMs: finite(data.ms),
	};
}

/**
 * Failed calls by cause, keeping positive finite counts; null when none is left. Normalizes both a shape entry's
 * `failureCauses` at ingest and the decoded `sp_failure_causes` column at aggregation.
 */
export function parseFailureCauses(value: unknown): Record<string, number> | null {
	if (!isRecord(value)) return null;
	const causes: Record<string, number> = {};
	for (const [cause, count] of Object.entries(value)) {
		if (typeof count === "number" && Number.isFinite(count) && count > 0) causes[cause] = count;
	}
	return Object.keys(causes).length > 0 ? causes : null;
}

/** The row a result message's `details.spotlight` describes, or null when it carries none. */
export function shapeFromDetails(
	sessionFile: string,
	toolCallId: string,
	details: unknown,
	text: string,
	timestamp: number,
): SpotlightShapeRow | null {
	if (!isRecord(details) || !isRecord(details.spotlight)) return null;
	const s = details.spotlight;
	if (typeof s.tool !== "string") return null;
	const original = parseOriginal(s.original);
	const holdout = s.holdout === true;
	const gated = s.gated === true;
	const artifacts = new Set(artifactIds(text));
	// A held-out or gated result's original artifact was never shown to the model: it cannot fetch from it.
	if (!holdout && !gated) for (const id of artifactIds(original?.url ?? "")) artifacts.add(id);
	return {
		sessionFile,
		toolCallId,
		timestamp,
		tool: s.tool,
		inChars: finite(s.inChars),
		outChars: finite(s.outChars),
		inTokens: finite(s.inTokens),
		outTokens: finite(s.outTokens),
		plainChars: optionalCount(s.plainChars),
		plainTokens: optionalCount(s.plainTokens),
		cappedTokens: optionalCount(s.cappedTokens),
		scoreFree: s.scoreFree === true,
		steps: parseSteps(s.steps),
		hasDetails: true,
		holdout,
		gated,
		original,
		artifacts: [...artifacts].sort((a, b) => a - b),
		spotlight: null,
		shapeMs: null,
	};
}

/**
 * Directories a session's artifacts can live in: its own (`<session>/`, spills under its `local/`), else, for a
 * subagent transcript (`<parent>/<name>.jsonl`), its parent's and further ancestors' up to the project folder.
 */
function artifactDirs(sessionFile: string): string[] {
	const dirs = [sessionFile.replace(/\.jsonl$/, "")];
	const sessionsDir = getSessionsDir();
	for (let dir = path.dirname(sessionFile); ; dir = path.dirname(dir)) {
		const rel = path.relative(sessionsDir, dir);
		// The project folder (`<sessions>/<folder>`) holds transcripts, not artifacts.
		if (rel.startsWith("..") || path.isAbsolute(rel) || rel.split(path.sep).length < 2) break;
		dirs.push(dir);
	}
	return dirs;
}

/**
 * The lines of spill `url` of a session: `local://N.log` (file `local/N.log`) or, in older transcripts,
 * `artifact://N` (file `N.*`); null when it cannot be found or read.
 */
async function readArtifactLines(
	sessionFile: string,
	url: string,
	listings: Map<string, Promise<string[]>>,
): Promise<string[] | null> {
	const spill = parseSpillUrl(url);
	if (spill !== undefined) {
		// A bare URL only: an original names its whole spill, never a selector into it.
		if (url !== spillUrl(spill)) return null;
		for (const dir of artifactDirs(sessionFile)) {
			try {
				return (await Bun.file(path.join(dir, "local", spillFileName(spill))).text()).split("\n");
			} catch (err) {
				if (!isEnoent(err)) return null;
			}
		}
		return null;
	}
	const id = LEGACY_ARTIFACT_URL_RE.exec(url)?.[1];
	if (id === undefined) return null;
	for (const dir of artifactDirs(sessionFile)) {
		let listing = listings.get(dir);
		if (!listing) {
			listing = fs.readdir(dir).catch(() => []);
			listings.set(dir, listing);
		}
		const name = (await listing).find(entry => entry.startsWith(`${id}.`));
		if (!name) continue;
		try {
			return (await Bun.file(path.join(dir, name)).text()).split("\n");
		} catch {
			return null;
		}
	}
	return null;
}

/** Message time in ms: the message's own timestamp, else the entry's ISO time, else 0 (as the parser stores it). */
function entryTime(messageTimestamp: unknown, isoTimestamp: unknown): number {
	if (typeof messageTimestamp === "number" && Number.isFinite(messageTimestamp) && messageTimestamp > 0) {
		return messageTimestamp;
	}
	const parsed = typeof isoTimestamp === "string" ? Date.parse(isoTimestamp) : Number.NaN;
	return Number.isFinite(parsed) ? parsed : 0;
}

function joinedText(content: unknown): string {
	if (!Array.isArray(content)) return "";
	let text = "";
	for (const block of content) {
		if (isRecord(block) && block.type === "text" && typeof block.text === "string") text += block.text;
	}
	return text;
}

/**
 * Reduces one transcript's entries to {@link SpotlightParseRows}, carrying {@link SpotlightParserState} across tail
 * parses. With `record` false it only advances the state (a prefix scan that rebuilds the state of a cursor without
 * one). An entry visited as `inherited` (a reset fork's copy of its parent's entry) advances the state the same way
 * but emits none of the rows keyed by the copied entry or its calls, which belong to the parent's transcript.
 *
 * Needed lines: once a shaped read's result lands (applied, held out or score-free: any read with
 * `details.spotlight.original`), later calls of the session, all from later requests, add to its needs: a `read` of the
 * same file with a line selection adds the selected lines; an `edit` of it adds the lines its old-side blocks
 * locate in the original (read from the session's artifact directory in {@link finish}). Collecting stops at the
 * file's first edit (after recording its lines; any edit tool), a later whole-file read, or a later shaped read of
 * the file (after recording its selection), which starts collecting for itself.
 */
export class SpotlightCollector {
	readonly rows: SpotlightParseRows = emptySpotlightRows();
	readonly state: SpotlightParserState;
	readonly #sessionFile: string;
	readonly #folder: string;
	readonly #record: boolean;
	/** The entry being visited is a reset fork's copy; see {@link visit}. */
	#inherited = false;
	/** Rows of this parse by call id, so a shape entry and its result details merge before the upsert. */
	readonly #shapes = new Map<string, SpotlightShapeRow>();
	/** Need rows of this parse by call id (the changes this parse makes; the upsert merges them). */
	readonly #needs = new Map<string, SpotlightNeedRow>();
	/** Find blocks to locate in an original once its text is read ({@link finish}). */
	readonly #locates: { read: SpotlightOpenRead; blocks: EditFindBlock[] }[] = [];

	constructor(sessionFile: string, folder: string, state: SpotlightParserState, record = true) {
		this.#sessionFile = sessionFile;
		this.#folder = folder;
		this.state = { ...state, open: (state.open ?? []).map(read => ({ ...read })) };
		this.#record = record;
	}

	/**
	 * Locate the parse's edit Find blocks in their reads' originals (artifact files) and add the lines to the needs;
	 * an original that cannot be read adds none.
	 */
	async finish(): Promise<void> {
		const texts = new Map<string, Promise<string[] | null>>();
		const listings = new Map<string, Promise<string[]>>();
		for (const { read, blocks } of this.#locates) {
			const url = read.url ?? "";
			let text = texts.get(url);
			if (!text) {
				text = readArtifactLines(this.#sessionFile, url, listings);
				texts.set(url, text);
			}
			const original = await text;
			if (!original) continue;
			const row = this.#need(read);
			const at = read.at ?? 0;
			// A list read's original joins several windows: a Find block lies in its own window's lines.
			const lines = original.slice(at, at + read.lines);
			for (const block of blocks) {
				const spans = locateFind(lines, block.lines, block.all);
				// Without `all` the edit needs exactly one match; more is a Find this text cannot place.
				const located = block.all ? spans : spans.length === 1 ? spans : [];
				for (const [a, b] of located) row.edit.push([a + at, Math.min(b, read.lines) + at]);
			}
			row.edit = mergeRanges(row.edit);
		}
		this.#locates.length = 0;
	}

	/** Whether rows keyed by the visited entry or its calls are emitted. */
	get #emits(): boolean {
		return this.#record && !this.#inherited;
	}

	/** Whether this transcript files `read`'s need row: never for a read its parent opened. */
	#owns(read: SpotlightOpenRead): boolean {
		return this.#emits && read.inherited !== true;
	}

	#need(read: SpotlightOpenRead): SpotlightNeedRow {
		let row = this.#needs.get(read.toolCallId);
		if (!row) {
			row = {
				sessionFile: this.#sessionFile,
				toolCallId: read.toolCallId,
				file: read.file,
				open: true,
				reread: [],
				edit: [],
			};
			this.#needs.set(read.toolCallId, row);
			this.rows.needs.push(row);
		}
		return row;
	}

	#close(read: SpotlightOpenRead): void {
		const open = (this.state.open ?? []).filter(other => other !== read);
		this.state.open = open;
		// A list read collects until none of its windows does.
		if (this.#owns(read)) this.#need(read).open = open.some(other => other.toolCallId === read.toolCallId);
	}

	/**
	 * Start collecting for a shaped read whose result just landed, one open read per window showing a file that shaping
	 * cut (hid lines of, or would have: a held-out window's would-be cut); a window shown unchanged was never ranked.
	 * Each stops an earlier read's window of the same file.
	 */
	#openRead(row: SpotlightShapeRow): void {
		const original = row.original;
		if (row.tool !== "read" || !original) return;
		if ((this.state.open ?? []).some(read => read.toolCallId === row.toolCallId)) return;
		for (const window of original.windows) {
			if (!window.path || window.lines <= 0 || window.hidden.length === 0) continue;
			const file = resolveReadPath(window.path, this.state.cwd);
			for (const read of this.state.open ?? []) {
				if (read.file === file && read.toolCallId !== row.toolCallId) this.#close(read);
			}
			const read: SpotlightOpenRead = {
				toolCallId: row.toolCallId,
				file,
				start: window.start,
				lines: window.lines,
				at: window.at,
				url: original.url,
				...(this.#inherited && { inherited: true as const }),
			};
			this.state.open = [...(this.state.open ?? []), read];
			if (this.#emits) this.#need(read);
		}
	}

	/** What a later call needs of the open reads, and which ones it stops. */
	#noteCall(toolName: string, args: unknown): void {
		const open = this.state.open ?? [];
		if (open.length === 0 || !isRecord(args)) return;
		if (toolName === "read" && typeof args.path === "string") {
			const selection = parseReadSelection(args.path);
			const file = resolveReadPath(selection.path, this.state.cwd);
			for (const read of open) {
				if (read.file !== file) continue;
				const ranges = selectedLines(selection);
				if (ranges === null) {
					this.#close(read);
					continue;
				}
				if (!this.#owns(read)) continue;
				// Positions in the whole original: the window's own, past the windows before it.
				const at = read.at ?? 0;
				const end = read.start + read.lines - 1;
				const offset = at - read.start + 1;
				const positions: [number, number][] = [];
				for (const [a, b] of ranges) {
					const from = Math.max(a, read.start);
					const to = Math.min(b, end);
					if (from <= to) positions.push([from + offset, to + offset]);
				}
				// The last N lines are known only when the original reaches the file's end: a whole-file read's does.
				if (selection.tail !== null && read.start === 1)
					positions.push([Math.max(1, read.lines - selection.tail + 1) + at, read.lines + at]);
				const row = this.#need(read);
				row.reread = mergeRanges([...row.reread, ...positions]);
			}
			return;
		}
		const edited = editedPaths(toolName, args);
		if (!edited) return;
		const exact = new Set<string>();
		const globs: Bun.Glob[] = [];
		for (const file of edited) {
			const resolved = resolveReadPath(file, this.state.cwd);
			if (/[*?[{]/.test(file)) globs.push(new Bun.Glob(resolved));
			else exact.add(resolved);
		}
		const blocks = toolName === "edit" && typeof args.input === "string" ? editFindBlocks(args.input) : [];
		const fallback = typeof args.path === "string" ? args.path : null;
		for (const read of open) {
			if (!exact.has(read.file) && !globs.some(glob => glob.match(read.file))) continue;
			if (this.#owns(read)) {
				const own = blocks.filter(block => {
					const file = block.file ?? fallback;
					return file !== null && resolveReadPath(file, this.state.cwd) === read.file;
				});
				if (own.length > 0) this.#locates.push({ read, blocks: own });
			}
			this.#close(read);
		}
	}

	visit(entry: unknown, inherited = false): void {
		this.#inherited = inherited;
		try {
			this.#visit(entry);
		} finally {
			this.#inherited = false;
		}
	}

	#visit(entry: unknown): void {
		if (!isRecord(entry)) return;
		const state = this.state;
		switch (entry.type) {
			case "session":
				if (typeof entry.cwd === "string") state.cwd = entry.cwd;
				if (typeof entry.title === "string") state.title = entry.title;
				return;
			case "title":
			case "title_change":
				if (typeof entry.title !== "string") return;
				state.title = entry.title;
				if (state.experiment && this.#record)
					this.rows.titles.push({ sessionFile: this.#sessionFile, title: entry.title });
				return;
			case "custom":
				this.#custom(entry);
				return;
			case "message":
				if (isRecord(entry.message)) this.#message(entry, entry.message);
				return;
		}
	}

	#custom(entry: Record<string, unknown>): void {
		if (!isRecord(entry.data)) return;
		const timestamp = entryTime(undefined, entry.timestamp);
		if (experimentMarker(entry.customType, entry.data)) {
			// A later marker (the session moved files, or its settings changed) keeps the first one's start.
			if (this.state.experiment) return;
			this.state.experiment = true;
			if (!this.#record) return;
			this.rows.sessions.push({
				sessionFile: this.#sessionFile,
				folder: this.#folder,
				markedAt: timestamp,
				cwd: this.state.cwd,
				title: this.state.title,
			});
		} else if (entry.customType === "spotlight:shape" && this.state.experiment && this.#emits) {
			const row = shapeFromEntry(this.#sessionFile, entry.data, timestamp);
			if (row) this.#addShape(row);
		}
	}

	#message(entry: Record<string, unknown>, message: Record<string, unknown>): void {
		const state = this.state;
		if (message.role === "toolResult") {
			if (typeof message.toolCallId !== "string") return;
			const details = message.details;
			// Traces count only from the session's Spotlight marker on.
			const traced = state.experiment && isRecord(details) && isRecord(details.spotlight);
			if (!this.#emits) {
				// A prefix scan only rebuilds the open reads.
				if (traced) {
					const row = shapeFromDetails(this.#sessionFile, message.toolCallId, details, "", 0);
					if (row) this.#openRead(row);
				}
				return;
			}
			if (!state.experiment) return;
			const text = joinedText(message.content);
			const timestamp = entryTime(message.timestamp, entry.timestamp);
			if (traced) {
				const row = shapeFromDetails(this.#sessionFile, message.toolCallId, details, text, timestamp);
				if (row) {
					this.#addShape(row);
					this.#openRead(row);
				}
			}
			this.rows.callResults.push({
				sessionFile: this.#sessionFile,
				toolCallId: message.toolCallId,
				resultChars: text.length,
				artifacts: artifactIds(text),
			});
			return;
		}
		if (message.role !== "assistant" || !state.experiment || typeof entry.id !== "string") return;
		const timestamp = entryTime(message.timestamp, entry.timestamp);
		if (this.#emits) this.rows.requests.push({ sessionFile: this.#sessionFile, entryId: entry.id, timestamp });
		if (!Array.isArray(message.content)) return;
		const blocks = message.content.filter(
			(block): block is Record<string, unknown> =>
				isRecord(block) &&
				block.type === "toolCall" &&
				typeof block.id === "string" &&
				typeof block.name === "string",
		);
		for (const block of blocks) {
			const seq = state.seq++;
			const toolName = String(block.name).trim();
			this.#noteCall(toolName, block.arguments);
			if (!this.#emits) continue;
			this.rows.calls.push({
				sessionFile: this.#sessionFile,
				toolCallId: String(block.id),
				entryId: entry.id,
				timestamp,
				seq,
				toolName,
				callsInTurn: blocks.length,
				target: callTarget(toolName, block.arguments),
				edits: editedPaths(toolName, block.arguments),
				argTokens: toolName === "read" || toolName === "bash" ? null : argumentTokens(block.arguments),
			});
		}
	}

	#addShape(row: SpotlightShapeRow): void {
		const seen = this.#shapes.get(row.toolCallId);
		if (!seen) {
			this.#shapes.set(row.toolCallId, row);
			this.rows.shapes.push(row);
			return;
		}
		if (row.hasDetails) {
			seen.hasDetails = true;
			seen.original = row.original;
			seen.artifacts = row.artifacts;
			seen.inChars = row.inChars;
			seen.outChars = row.outChars;
			seen.inTokens = row.inTokens;
			seen.outTokens = row.outTokens;
			seen.steps = row.steps;
		}
		seen.plainChars ??= row.plainChars;
		seen.plainTokens ??= row.plainTokens;
		seen.cappedTokens ??= row.cappedTokens;
		seen.scoreFree ||= row.scoreFree;
		seen.holdout ||= row.holdout;
		seen.gated ||= row.gated;
		seen.spotlight ??= row.spotlight;
		seen.shapeMs ??= row.shapeMs;
	}
}
