/**
 * Syntax highlighting as theme-token spans. The native highlighter colors
 * code with sentinel SGRs, one per token class; they are read back into
 * spans whose style is the theme key (`syntaxKeyword`, …), so the same
 * result serves TSP spans and terminal rows under any theme.
 */
import {
	type HighlightColors,
	HighlightStream,
	highlightCode as nativeHighlight,
	supportsLanguage as nativeSupports,
} from "@oh-my-pi/pi-natives";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import type { Theme } from "../theme/contract";
import { sgrParams, tokens } from "./ansi";

/** Theme keys of the token classes, in sentinel order (`38;5;<index + 1>`). */
const TOKEN_KEYS = [
	"syntaxComment",
	"syntaxKeyword",
	"syntaxFunction",
	"syntaxVariable",
	"syntaxString",
	"syntaxNumber",
	"syntaxType",
	"syntaxOperator",
	"syntaxPunctuation",
	"toolDiffAdded",
	"toolDiffRemoved",
] as const;

const sentinel = (index: number): string => `\x1b[38;5;${index + 1}m`;

const SENTINELS: HighlightColors = {
	comment: sentinel(0),
	keyword: sentinel(1),
	function: sentinel(2),
	variable: sentinel(3),
	string: sentinel(4),
	number: sentinel(5),
	type: sentinel(6),
	operator: sentinel(7),
	punctuation: sentinel(8),
	inserted: sentinel(9),
	deleted: sentinel(10),
};

/** One row of highlighted code. */
export type HighlightedLine = TspSpan[];

/** Whether `lang` (a name or alias: `ts`, `python`, `diff`) has a grammar. */
export function supportsLanguage(lang: string): boolean {
	return nativeSupports(lang);
}

/** Read sentinel-colored text back into spans, one list per line (open token state carries across). */
class SpanReader {
	#token: string | undefined;
	#lines: HighlightedLine[] = [[]];

	read(colored: string): void {
		for (const token of tokens(colored)) {
			if (token.escape) {
				const params = sgrParams(token.text);
				if (params === undefined) continue;
				const match = /^38;5;(\d+)$/.exec(params);
				this.#token = match === null ? undefined : TOKEN_KEYS[Number(match[1]) - 1];
				continue;
			}
			const parts = token.text.split("\n");
			for (let i = 0; i < parts.length; i++) {
				if (i > 0) this.#lines.push([]);
				const text = parts[i]!;
				if (text === "") continue;
				const line = this.#lines[this.#lines.length - 1]!;
				const last = line[line.length - 1];
				if (last !== undefined && last.s === this.#token) last.t += text;
				else line.push(this.#token === undefined ? { t: text } : { t: text, s: this.#token });
			}
		}
	}

	/** The complete lines read so far (all but the open last one), removed from the reader. */
	takeComplete(): HighlightedLine[] {
		return this.#lines.splice(0, this.#lines.length - 1);
	}

	takeAll(): HighlightedLine[] {
		const lines = this.#lines;
		this.#lines = [[]];
		return lines;
	}
}

/**
 * `code` as spans per line, styled with theme syntax keys. Unknown languages
 * (and no language) give unstyled lines.
 */
export function highlightSpans(code: string, lang: string | undefined): HighlightedLine[] {
	if (lang === undefined || lang === "" || !nativeSupports(lang)) {
		return code.split("\n").map(line => (line === "" ? [] : [{ t: line }]));
	}
	// Callers own the result, including individual spans.
	return sourceRows(code, lang).map(line => line.map(span => ({ ...span })));
}

function uncachedSpans(code: string, lang: string): HighlightedLine[] {
	const reader = new SpanReader();
	reader.read(nativeHighlight(code, lang, SENTINELS));
	return reader.takeAll();
}

/** Spans as a styled terminal string. */
export function renderSpans(spans: readonly TspSpan[], theme: Theme): string {
	let out = "";
	for (const span of spans) out += span.s === undefined ? span.t : theme.style(span.s, span.t);
	return out;
}

/**
 * Highlighted rows by theme, keyed by `lang\0code`: the native highlighter is
 * the most expensive step of drawing a document, and the same code is drawn
 * again and again (every repaint of a streaming answer, every width). Bounded
 * by total size (UTF-16 units of key and rows, plus a per-entry overhead so
 * many one-line snippets still count); the entry cap is only a backstop. Diffs
 * and grep cache each run of adjacent lines on its own, so one tool block takes
 * several entries: a busy session's working set measured ~430 entries, ~140K units.
 */
const kHighlighted = Symbol("pi-tui.text.highlighted");
const HIGHLIGHT_CACHE_ENTRIES = 4096;
const HIGHLIGHT_CACHE_SIZE = 8 * 1024 * 1024;
const HIGHLIGHT_ENTRY_OVERHEAD = 64;

interface HighlightingTheme extends Theme {
	[kHighlighted]?: LRUCache<string, readonly string[]>;
}

function highlightCache(theme: HighlightingTheme): LRUCache<string, readonly string[]> {
	let cache = theme[kHighlighted];
	if (!cache) {
		cache = new LRUCache({
			max: HIGHLIGHT_CACHE_ENTRIES,
			maxSize: HIGHLIGHT_CACHE_SIZE,
			sizeCalculation: (rows, key) => {
				let size = HIGHLIGHT_ENTRY_OVERHEAD + key.length;
				for (const row of rows) size += row.length;
				return size;
			},
		});
		theme[kHighlighted] = cache;
	}
	return cache;
}

type SourceRows = readonly (readonly Readonly<TspSpan>[])[];

const sourceLines = new LRUCache<string, SourceRows>({
	max: HIGHLIGHT_CACHE_ENTRIES,
	maxSize: HIGHLIGHT_CACHE_SIZE,
	sizeCalculation: (rows, key) => HIGHLIGHT_ENTRY_OVERHEAD + key.length + 24 * rows[0]!.length,
});

interface SourceBlock {
	text: string;
	/** Everything consumed by the stream, ending at a newline. */
	prefix: string;
	stream: HighlightStream;
	rows: SourceRows;
}

const sourceBlocks = new LRUCache<string, SourceBlock>({
	max: 64,
	maxSize: HIGHLIGHT_CACHE_SIZE,
	sizeCalculation: ({ text, rows }, key) => {
		let size = HIGHLIGHT_ENTRY_OVERHEAD + key.length + text.length;
		for (const row of rows) size += 8 + 24 * row.length;
		return size;
	},
});

/** Theme-independent spans for a supported grammar. Only the open line is provisional. */
function sourceRows(code: string, lang: string): SourceRows {
	const firstBreak = code.indexOf("\n");
	if (firstBreak < 0) {
		const key = `${lang}\0${code}`;
		const cached = sourceLines.get(key);
		if (cached) return cached;
		const rows = uncachedSpans(code, lang);
		sourceLines.set(key, rows);
		return rows;
	}

	// A literal terminal escape in the source can span a newline; decode it in one pass.
	if (code.includes("\x1b")) return uncachedSpans(code, lang);
	const key = `${lang}\0${code.slice(0, firstBreak)}`;
	const cached = sourceBlocks.get(key);
	if (cached?.text === code) return cached.rows;
	// The first line locates a candidate. Verify the entire committed prefix before reusing its state.
	const previous = cached && code.startsWith(cached.prefix) ? cached : undefined;
	const stream = previous?.stream ?? new HighlightStream(lang, SENTINELS);
	const start = previous?.prefix.length ?? 0;
	const end = code.lastIndexOf("\n") + 1;
	const reader = new SpanReader();
	if (end > start) reader.read(stream.push(code.slice(start, end)));
	if (end < code.length) reader.read(stream.preview(code.slice(end)));
	const delta = reader.takeAll();
	const rows = previous ? previous.rows.slice(0, -1) : delta;
	if (previous) for (const row of delta) rows.push(row);
	sourceBlocks.set(key, { text: code, prefix: code.slice(0, end), stream, rows });
	return rows;
}

/** `code` highlighted for a terminal: one styled string per line (plain lines for unknown languages). */
export function highlightCode(code: string, lang: string | undefined, theme: Theme): string[] {
	if (lang === undefined || lang === "" || !nativeSupports(lang)) return code.split("\n");
	const cache = highlightCache(theme);
	const key = `${lang}\0${code}`;
	let rows = cache.get(key);
	if (!rows) {
		rows = sourceRows(code, lang).map(line => renderSpans(line, theme));
		cache.set(key, rows);
	}
	// A fresh array: callers append to it.
	return [...rows];
}

/**
 * Incremental highlighting of code that arrives in chunks (a file being
 * written): each `push` takes newline-terminated lines (only the last push
 * may end mid-line) and returns the lines it completed; `finish` returns the
 * rest. The result equals highlighting the whole text at once.
 */
export class Highlighter {
	readonly #stream: HighlightStream;
	readonly #reader = new SpanReader();

	constructor(lang: string | undefined) {
		this.#stream = new HighlightStream(lang ?? null, SENTINELS);
	}

	/** Whether the language resolved to a grammar (otherwise lines come back unstyled). */
	get supported(): boolean {
		return this.#stream.supported;
	}

	push(chunk: string): HighlightedLine[] {
		this.#reader.read(this.#stream.push(chunk));
		return this.#reader.takeComplete();
	}

	finish(): HighlightedLine[] {
		return this.#reader.takeAll();
	}
}
