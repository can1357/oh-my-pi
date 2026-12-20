import { LRUCache } from "./lru";
import {
	compile,
	fenceMarker,
	Fragment,
	PromptDocument,
	type PromptTemplate,
	type Rendered,
	type RenderOptions,
	registerFilter,
	type Template,
	TemplateError,
} from "./template";

export {
	type Filter,
	type Fragment,
	type PromptTemplate,
	type RenderOptions,
	registerFilter as filter,
	TemplateError,
} from "./template";

export type PromptRenderPhase = "pre-render" | "post-render";

export interface PromptFormatOptions {
	renderPhase?: PromptRenderPhase;
	replaceAsciiSymbols?: boolean;
	normalizeRfc2119?: boolean;
}

// Only an ordered list starting at 1 can interrupt a paragraph in Markdown.
const LIST_START = /^[ \t]*(?:[-+*]|1[.)])[ \t]+\S/;

// Opening XML tag (not self-closing, not closing)
const OPENING_XML = /^<([a-z_-]+)(?:\s+[^>]*)?>$/;

/**
 * Closing XML tag matcher, manual equivalent of `/^<\/([a-z_-]+)>$/` — avoids a
 * RegExp exec (and match array allocation) per `<`-prefixed line. Caller
 * guarantees `s` starts `</`.
 */
function closingTagName(s: string): string | null {
	const n = s.length;
	if (n < 4 || s.charCodeAt(n - 1) !== 62 /* > */) return null;
	for (let j = 2; j < n - 1; j++) {
		const c = s.charCodeAt(j);
		if (!((c >= 97 /* a */ && c <= 122) /* z */ || c === 45 /* - */ || c === 95) /* _ */) return null;
	}
	return s.slice(2, n - 1);
}

/**
 * Manual equivalent of {@link OPENING_XML}. Caller guarantees `s` starts with
 * `<` but not `</`. Falls back to the regex when the char after the tag name
 * is non-ASCII (possible unicode whitespace).
 */
function openingTagName(s: string): string | null {
	const n = s.length;
	if (n < 3 || s.charCodeAt(n - 1) !== 62 /* > */) return null;
	let j = 1;
	while (j < n - 1) {
		const c = s.charCodeAt(j);
		if ((c >= 97 /* a */ && c <= 122) /* z */ || c === 45 /* - */ || c === 95 /* _ */) j++;
		else break;
	}
	if (j === 1) return null;
	if (j === n - 1) return s.slice(1, j); // `<tag>`
	const c = s.charCodeAt(j);
	if (c !== 32 /* space */ && c !== 9 /* tab */) {
		if (c < 128) return null;
		const match = OPENING_XML.exec(s);
		return match ? match[1] : null;
	}
	// `\s+[^>]*>$` ⇔ no further `>` before the final char.
	return s.indexOf(">", j + 1) === n - 1 ? s.slice(1, j) : null;
}
// Table row
const TABLE_ROW = /^\|.*\|$/;
// Table separator (|---|---|)
const TABLE_SEP = /^\|[-:\s|]+\|$/;
// Any non-whitespace char — blank-line check without allocating a trimmed copy
const NON_BLANK = /\S/;

/**
 * RFC 2119 keywords (plus project aliases NEVER/AVOID) wrapped in markdown bold
 * — `**MUST**`, `**MUST NOT**`, `**NEVER**`, etc.
 */
const RFC2119_BOLD = /\*\*(MUST NOT|SHOULD NOT|RECOMMENDED|REQUIRED|OPTIONAL|SHOULD|MUST|MAY|NEVER|AVOID)\*\*/g;

/**
 * Fast pre-check for {@link normalizeRfc2119}: a line that lacks every one of
 * these substrings is untouched by all three replacements, so the
 * split/replace/join machinery can be skipped entirely.
 */
const RFC2119_GUARD = /\*\*(?:MUST|SHOULD|RECOMMENDED|REQUIRED|OPTIONAL|MAY|NEVER|AVOID)|MUST NOT|SHOULD NOT/;
const MUST_NOT = /\bMUST NOT\b/g;
const SHOULD_NOT = /\bSHOULD NOT\b/g;

function applyRfc2119(text: string): string {
	return text.replace(RFC2119_BOLD, "$1").replace(MUST_NOT, "NEVER").replace(SHOULD_NOT, "AVOID");
}

/**
 * Normalize RFC 2119 markers per project convention:
 *   - Strip `**KEYWORD**` bold (visual noise, no semantics).
 *   - Alias `MUST NOT` → `NEVER` and `SHOULD NOT` → `AVOID` (single-token equivalents).
 * Skips spans inside inline code (`` `…` ``) so alias definitions can be quoted literally.
 */
function normalizeRfc2119(line: string): string {
	if (!RFC2119_GUARD.test(line)) return line;
	if (!line.includes("`")) return applyRfc2119(line);
	const segments = line.split("`");
	for (let i = 0; i < segments.length; i += 2) {
		segments[i] = applyRfc2119(segments[i]);
	}
	return segments.join("`");
}

/** Compact a table row by trimming cell padding */
function compactTableRow(line: string): string {
	const cells = line.split("|");
	return cells.map(c => c.trim()).join("|");
}

/** Compact a table separator row */
function compactTableSep(line: string): string {
	const cells = line.split("|").filter(c => c.trim());
	const normalized = cells.map(c => {
		const trimmed = c.trim();
		const left = trimmed.startsWith(":");
		const right = trimmed.endsWith(":");
		if (left && right) return ":---:";
		if (left) return ":---";
		if (right) return "---:";
		return "---";
	});
	return `|${normalized.join("|")}|`;
}

const HTML_COMMENT_OPEN = "<!--";
const HTML_COMMENT_CLOSE = "-->";

type HtmlCommentState = {
	inHtmlComment: boolean;
};

// Single-pass alternation equivalent to the former chain of seven .replace()
// calls. Alternative order mirrors the old sequential order (`<->` before
// `->`/`<-`), and every replacement emits a non-ASCII char, so one pass
// produces byte-identical output to the sequential passes.
const ASCII_SYMBOLS = /\.{3}|<->|->|<-|!=|<=|>=/g;
const ASCII_SYMBOL_REPLACEMENTS: Record<string, string> = {
	"...": "…",
	"<->": "↔",
	"->": "→",
	"<-": "←",
	"!=": "≠",
	"<=": "≤",
	">=": "≥",
};
const replaceAsciiSymbol = (match: string): string => ASCII_SYMBOL_REPLACEMENTS[match];

function replaceCommonAsciiSymbols(line: string): string {
	return line.replace(ASCII_SYMBOLS, replaceAsciiSymbol);
}

function replaceCommonAsciiSymbolsOutsideHtmlComments(line: string, state: HtmlCommentState): string {
	// When not inside a comment, a line without `<!--` takes the fast path even
	// if it contains `-->`: the slow path would hit openIndex === -1 and replace
	// the whole line identically.
	if (!state.inHtmlComment && !line.includes(HTML_COMMENT_OPEN)) {
		return replaceCommonAsciiSymbols(line);
	}

	let result = "";
	let cursor = 0;

	while (cursor < line.length) {
		if (state.inHtmlComment) {
			const closeIndex = line.indexOf(HTML_COMMENT_CLOSE, cursor);
			if (closeIndex === -1) {
				return result + line.slice(cursor);
			}
			result += line.slice(cursor, closeIndex + HTML_COMMENT_CLOSE.length);
			cursor = closeIndex + HTML_COMMENT_CLOSE.length;
			state.inHtmlComment = false;
			continue;
		}

		const openIndex = line.indexOf(HTML_COMMENT_OPEN, cursor);
		if (openIndex === -1) {
			result += replaceCommonAsciiSymbols(line.slice(cursor));
			return result;
		}

		result += replaceCommonAsciiSymbols(line.slice(cursor, openIndex));
		const closeIndex = line.indexOf(HTML_COMMENT_CLOSE, openIndex + HTML_COMMENT_OPEN.length);
		if (closeIndex === -1) {
			result += line.slice(openIndex);
			state.inHtmlComment = true;
			return result;
		}

		result += line.slice(openIndex, closeIndex + HTML_COMMENT_CLOSE.length);
		cursor = closeIndex + HTML_COMMENT_CLOSE.length;
	}

	return result;
}

/**
 * Width of `line`'s leading whitespace: spaces and tabs, or any Unicode whitespace when the first other
 * character is non-ASCII. Counts without allocating a trimmed copy on the ASCII path.
 */
function lineIndent(line: string): number {
	let s = 0;
	let first = line.charCodeAt(0);
	while (first === 32 /* space */ || first === 9 /* tab */) first = line.charCodeAt(++s);
	// Possible unicode leading whitespace — defer to trimStart for exactness.
	return first >= 128 ? line.length - line.trimStart().length : s;
}

/** Whether `line`, indented by `indent`, opens or closes a code fence for {@link format}. */
function isFenceLine(line: string, indent: number): boolean {
	return line.startsWith("```", indent) || line.startsWith("~~~", indent);
}

/**
 * `text` with a closing fence appended when it ends inside a code fence by {@link format}'s rule, so an
 * unclosed fence in one inserted text never leaves the text after it unformatted.
 */
export function closeCodeFence(text: string): string {
	let open: string | undefined;
	for (const line of text.split("\n")) {
		const marker = fenceMarker(line, open);
		if (marker) open = open ? undefined : marker;
	}
	if (!open) return text;
	return text.endsWith("\n") ? `${text}${open}` : `${text}\n${open}`;
}

/**
 * Normalize prompt text: trailing whitespace, blank-line runs, table padding and, on request,
 * ASCII symbols and RFC 2119 markers. Code fences pass through untouched.
 *
 * The authoring-time formatter behind `format-prompts`. Rendering never calls it (the template
 * engine owns layout) except through the `format` filter.
 */
export function format(content: string, options: PromptFormatOptions = {}): string {
	const lines = content.split("\n");
	const {
		renderPhase = "post-render",
		replaceAsciiSymbols = false,
		normalizeRfc2119: shouldNormalizeRfc2119 = false,
	} = options;
	const isPreRender = renderPhase === "pre-render";
	let templateCloser: string | undefined;
	// oxlint-disable-next-line unicorn/no-new-array -- length preallocation
	const result: string[] = new Array(lines.length);
	let n = 0; // logical length of `result` (pops are n--)
	let inCodeBlock = false;

	const htmlCommentState: HtmlCommentState = { inHtmlComment: false };
	const topLevelTags: string[] = [];

	for (let i = 0; i < lines.length; i++) {
		const raw = lines[i];
		// charCode fast paths: only pay for trimEnd when the last char might be
		// whitespace (<= 0x20 ASCII ws/controls, >= 0x80 unicode ws). Untouched
		// lines are pushed as the original string — no allocation.
		const last = raw.charCodeAt(raw.length - 1);
		let line = last <= 32 || last >= 128 ? raw.trimEnd() : raw;
		// `s` is the indent width, `first` the char code there (NaN when the line is blank).
		let s = lineIndent(line);
		let first = line.charCodeAt(s);

		if ((first === 96 /* ` */ || first === 126) /* ~ */ && isFenceLine(line, s)) {
			inCodeBlock = !inCodeBlock;
			result[n++] = line;
			continue;
		}

		if (inCodeBlock) {
			result[n++] = line;
			continue;
		}

		let templateLine = templateCloser !== undefined;
		if (isPreRender) {
			let cursor = 0;
			for (;;) {
				if (templateCloser) {
					const end = line.indexOf(templateCloser, cursor);
					if (end < 0) break;
					cursor = end + 2;
					templateCloser = undefined;
				}
				const open = line.indexOf("{", cursor);
				if (open < 0) break;
				cursor = open + 1;
				const next = line[cursor];
				if (next !== "{" && next !== "%" && next !== "#") continue;
				cursor++;
				templateCloser = `${next === "{" ? "}" : next}}`;
				templateLine = true;
			}
		}

		if (replaceAsciiSymbols && !templateLine) {
			const replaced = replaceCommonAsciiSymbolsOutsideHtmlComments(line, htmlCommentState);
			if (replaced !== line) {
				line = replaced;
				s = lineIndent(line);
				first = line.charCodeAt(s);
			}
		}

		let isClosingLine = false;
		if (first === 60 /* < */) {
			const trimmedStart = s === 0 ? line : line.slice(s);
			if (trimmedStart.charCodeAt(1) === 47 /* / */) {
				const tagName = closingTagName(trimmedStart);
				if (tagName !== null) {
					isClosingLine = true;
					if (topLevelTags.length > 0 && topLevelTags[topLevelTags.length - 1] === tagName) {
						topLevelTags.pop();
					}
				}
			} else if (s === 0 && !trimmedStart.endsWith("/>")) {
				const tagName = openingTagName(trimmedStart);
				if (tagName !== null) topLevelTags.push(tagName);
			}
		} else if (!templateLine && first === 124 /* | */) {
			const trimmedStart = s === 0 ? line : line.slice(s);
			if (TABLE_SEP.test(trimmedStart)) {
				line = `${line.slice(0, s)}${compactTableSep(trimmedStart)}`;
			} else if (TABLE_ROW.test(trimmedStart)) {
				line = `${line.slice(0, s)}${compactTableRow(trimmedStart)}`;
			}
		}

		if (shouldNormalizeRfc2119 && !templateLine) {
			line = normalizeRfc2119(line);
		}

		if (s >= line.length) {
			// Blank line (`line` carries no trailing whitespace, so it is "").
			const next = lines[i + 1];
			// Strip any run of 2+ consecutive blank lines entirely; preserve a single blank.
			if (next === undefined || !NON_BLANK.test(next)) {
				while (n > 0 && result[n - 1] === "") n--;
				let j = i + 1;
				while (j < lines.length && !NON_BLANK.test(lines[j])) j++;
				i = j - 1;
				continue;
			}
			const previous = result[n - 1];
			if (n === 0 || previous === "") continue;
			if (isPreRender && previous.endsWith(":") && (LIST_START.test(next) || isFenceLine(next, lineIndent(next)))) {
				continue;
			}
		}

		// A blank line before `{% endfor %}` separates loop items, so only closing XML tags eat blanks.
		if (isClosingLine) {
			while (n > 0 && result[n - 1] === "") n--;
		}

		result[n++] = line;
	}

	while (n > 0 && result[n - 1] === "") n--;
	result.length = n;

	return result.join("\n");
}

/** Root names actually referenced by a template, excluding comments and literal prose. */
export function parameters(source: string): ReadonlyMap<string, boolean> {
	return compiled(source).parameters;
}

/** Anchor names (`{% block %}` and `{% slot %}`) a template declares. */
export function blocks(source: string): ReadonlySet<string> {
	return compiled(source).blocks;
}

/** Root variables supplied to an untyped runtime template. */
export type TemplateContext = Record<string, unknown>;

// `{{ file.content | format }}`: normalize one value the way `format` normalizes prompt text.
registerFilter("format", value => format(String(value ?? "")));

// Bounded: some callers compile template text that already embeds user arguments.
const compiledTemplateCache = new LRUCache<string, Template>({ max: 256 });

function compiled(template: string, name?: string): Template {
	// Keyed on the raw template so repeat renders skip parsing.
	let cached = compiledTemplateCache.get(template);
	if (!cached) {
		try {
			cached = compile(template);
		} catch (error) {
			if (name && error instanceof TemplateError) error.message = `${name}: ${error.message}`;
			throw error;
		}
		compiledTemplateCache.set(template, cached);
	}
	return cached;
}

/**
 * Render `template` with `context` as its root scope.
 *
 * @throws {TemplateError} on a syntax error, or when the template outputs or iterates a value that
 * is `undefined`/`null` (pass `lenient` for user-authored templates).
 */
type Params<T extends string> = T extends PromptTemplate<infer P extends TemplateContext, string> ? P : TemplateContext;
type Blocks<T extends string> = T extends PromptTemplate<unknown, infer B> ? B : string;
type RenderArgs<T extends string> =
	{} extends Params<T>
		? [context?: Params<T>, options?: RenderOptions]
		: [context: Params<T>, options?: RenderOptions];

export function render<T extends string>(template: T, ...[context, options]: RenderArgs<NoInfer<T>>): string {
	return compiled(template, options?.name).render(context, options).text;
}

/** Prepare a fragment whose authored headings and source ranges are retained when it is placed. */
export function fragment<T extends string>(template: T, ...[context, options]: RenderArgs<NoInfer<T>>): Fragment {
	return new Fragment(compiled(template, options?.name), context ?? {}, options);
}

/** Prepare a document with named insertion anchors; render it after adding contributions. */
export function doc<T extends string>(
	template: T,
	...[context, options]: RenderArgs<NoInfer<T>>
): PromptDocument<Blocks<T>> {
	return new PromptDocument(compiled(template, options?.name), context ?? {}, options);
}

/** UTF-16 range of a tracked item's text in rendered output. */
export interface ItemRange {
	readonly start: number;
	readonly end: number;
}

export interface TrackedRender {
	readonly text: string;
	/** Ranges of `items[i]`, one per tracked iteration that rendered it. */
	readonly ranges: readonly (readonly ItemRange[])[];
}

/**
 * {@link render} that also reports where each of `items` was rendered; the text always equals
 * `render(template, context, options)`. A `{% for %}` iteration over an item is reported when it
 * covers whole lines; its range spans its first to its last non-blank line. An iteration nested
 * inside a reported one is not reported.
 */
export function renderTracked<T extends string>(
	template: T,
	context: Params<NoInfer<T>>,
	items: readonly object[],
	options?: RenderOptions,
): TrackedRender {
	return trackedRanges(
		compiled(template, options?.name).render(context, { ...options, tracked: new Set(items) }),
		items,
	);
}

/** Attribute tracked objects across an assembled document, including its inserted fragments. */
export function renderDocumentTracked(document: PromptDocument, items: readonly object[]): TrackedRender {
	return trackedRanges(document.renderMarked(new Set(items)), items);
}

function trackedRanges({ text, marks }: Rendered, items: readonly object[]): TrackedRender {
	const itemIndex = new Map<unknown, number>(items.map((item, index) => [item, index]));
	const ranges: ItemRange[][] = items.map(() => []);
	let cursor = 0;
	// Iterations finish inner-first; take the outermost first and skip what it contains.
	for (const mark of marks.toSorted((a, b) => a.start - b.start || b.end - a.end)) {
		if (mark.start < cursor) continue;
		ranges[itemIndex.get(mark.item)!].push({ start: mark.start, end: mark.end });
		cursor = mark.end;
	}
	return { text, ranges };
}
