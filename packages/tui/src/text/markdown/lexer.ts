/**
 * Markdown → tokens: GFM via the shared marked lexer plus omp's dialect —
 * LaTeX math (inline `$…$`/`\(…\)`, own-line `$$`/`\[` blocks, bare math
 * environments), rules drawn with any box/dash character, strict `~~`
 * strikethrough, autolinks only at a word boundary, ANSI escape sequences
 * kept outside Markdown, and rich blocks (`./directives`): `:::name` directives,
 * `> [!KIND]` alerts and `<details>` folds as one token, inline `[INFERENCE]` tags,
 * and file:line chips (`./location`).
 */
import {
	Lexer,
	Marked,
	type Token,
	type TokenizerAndRendererExtension,
	type TokenizerThis,
	type Tokens,
	type TokensList,
} from "@oh-my-pi/pi-utils/marked";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import { mathBlockInContext, mathSpanInContext, mathStartIndex } from "@oh-my-pi/pi-utils/math-delimiters";
import { escapeLength } from "@oh-my-pi/pi-utils/ansi-escape";
import { alertExtension, detailsExtension, directiveExtension, inlineTagExtension } from "./directives";
import { locationExtension } from "./location";

/** A math span or block. */
export interface MathToken {
	readonly type: "math";
	readonly raw: string;
	readonly text: string;
	readonly display: boolean;
	/** An inline display span with nothing else on its source lines. */
	readonly ownLine?: boolean;
}

/** A horizontal rule, remembering the character it was drawn with. */
export interface RuleToken {
	readonly type: "hr";
	readonly raw: string;
	readonly char: string;
}

export type { Token, Tokens, TokensList };
export {
	DIRECTIVES,
	type DirectiveKind,
	type DirectiveName,
	type DirectiveToken,
	GROUP_MEMBER,
	INLINE_TAGS,
	type InlineTagToken,
	isDirective,
	type RichTone,
} from "./directives";
export { type Location, type LocationToken, parseLocation } from "./location";

const RULE = /^ {0,3}([-*_─━═=–—])[ \t]*(?:\1[ \t]*){2,}(?:\n+|$)/;

const ruleExtension: TokenizerAndRendererExtension = {
	name: "omp-rule",
	level: "block",
	tokenizer(src) {
		const match = RULE.exec(src);
		return match ? { type: "hr", raw: match[0], char: match[1] } : undefined;
	},
};

const mathBlockExtension: TokenizerAndRendererExtension = {
	name: "omp-math-block",
	level: "block",
	tokenizer(src) {
		const block = mathBlockInContext(this, src);
		return block ? { type: "math", raw: block.raw, text: block.body, display: true } : undefined;
	},
};

/** LaTeX environments that are math on their own, without `$$` fences. */
const MATH_ENVIRONMENTS: Readonly<Record<string, true>> = {
	equation: true,
	"equation*": true,
	align: true,
	"align*": true,
	aligned: true,
	alignat: true,
	"alignat*": true,
	gather: true,
	"gather*": true,
	gathered: true,
	multline: true,
	"multline*": true,
	split: true,
	flalign: true,
	"flalign*": true,
	cases: true,
	matrix: true,
	pmatrix: true,
	bmatrix: true,
	Bmatrix: true,
	vmatrix: true,
	Vmatrix: true,
	smallmatrix: true,
	array: true,
	eqnarray: true,
	"eqnarray*": true,
	displaymath: true,
	math: true,
};

const ENV_BEGIN = /^(?:([^\n]*[=([{][ \t]*)\n)?[ \t]{0,3}\\begin\{([A-Za-z]+\*?)\}/;

/**
 * A bare math environment at the start of a block: `\begin{env}…\end{env}`
 * with no blank line inside, optionally after one `lhs =` line.
 */
function startsWithEnvBegin(src: string, offset: number): boolean {
	let i = offset;
	const limit = offset + 3;
	while (i < limit) {
		const c = src.charCodeAt(i);
		if (c !== 0x20 && c !== 0x09) break;
		i++;
	}
	return src.startsWith("\\begin{", i);
}

const mathEnvironmentExtension: TokenizerAndRendererExtension = {
	name: "omp-math-env",
	level: "block",
	tokenizer(src) {
		if (!startsWithEnvBegin(src, 0)) {
			const nl = src.indexOf("\n");
			if (nl === -1 || !startsWithEnvBegin(src, nl + 1)) return undefined;
		}
		const match = ENV_BEGIN.exec(src);
		if (!match || !MATH_ENVIRONMENTS[match[2]!]) return undefined;
		const close = `\\end{${match[2]}}`;
		const closeAt = src.indexOf(close, match[0].length);
		if (closeAt === -1 || /\n[ \t]*\n/.test(src.slice(0, closeAt))) return undefined;
		let end = closeAt + close.length;
		while (src[end] === " " || src[end] === "\t") end++;
		if (src[end] === "\n") end++;
		const raw = src.slice(0, end);
		return { type: "math", raw, text: raw.replace(/\n[ \t]*$/, ""), display: true };
	},
};

/** Whether only blanks surround `source[start, end)` on the lines it starts and ends on. */
function aloneOnLines(source: string, start: number, end: number): boolean {
	while (source[start - 1] === " " || source[start - 1] === "\t") start--;
	while (source[end] === " " || source[end] === "\t") end++;
	return (start === 0 || source[start - 1] === "\n") && (end === source.length || source[end] === "\n");
}

const mathExtension: TokenizerAndRendererExtension = {
	name: "omp-math",
	level: "inline",
	startFrom: mathStartIndex,
	tokenizer(src) {
		const span = mathSpanInContext(this, src);
		if (!span) return undefined;
		const source = this.source ?? src;
		const start = (this.end ?? source.length) - src.length;
		return {
			type: "math",
			raw: src.slice(0, span.end),
			text: span.body,
			display: span.display,
			ownLine: span.display && aloneOnLines(source, start, start + span.end),
		};
	},
};

const AUTOLINK_SCHEME = /^(?:www\.|https?:\/\/|ftp:\/\/)/i;
const AUTOLINK_BOUNDARY = /[\s*_~(]/;

/** Escape sequences are terminal control, not Markdown: a pre-painted hyperlink's OSC 8 target stays opaque. */
const ansiEscapeExtension: TokenizerAndRendererExtension = {
	name: "omp-ansi-escape",
	level: "inline",
	startFrom(src, from = 0) {
		for (let at = src.indexOf("\x1b", from); at !== -1; at = src.indexOf("\x1b", at + 1)) {
			if (escapeLength(src, at) > 0) return at;
		}
		return undefined;
	},
	tokenizer(src) {
		const length = escapeLength(src, 0);
		return length ? { type: "ansi", raw: src.slice(0, length) } : undefined;
	},
};

/** GFM autolinks start only at a boundary: a scheme glued to a word or path stays text. */
const boundedAutolinkExtension: TokenizerAndRendererExtension = {
	name: "omp-autolink-boundary",
	level: "inline",
	tokenizer(src, tokens) {
		const match = AUTOLINK_SCHEME.exec(src);
		if (!match) return undefined;
		const previous = tokens.at(-1)?.raw?.at(-1);
		if (previous === undefined || AUTOLINK_BOUNDARY.test(previous)) return undefined;
		return { type: "text", raw: match[0], text: match[0] };
	},
};

/** `~~text~~` with no space inside either delimiter; a single `~` is text, and a pair inside an escape is neither. */
function strikeClose(source: string, open: number, end: number): number {
	if (/\s|~/.test(source[open + 2] ?? " ")) return -1;
	const candidates = /~~|\x1b/g;
	candidates.lastIndex = open + 3;
	for (let match = candidates.exec(source); match && match.index + 1 < end; match = candidates.exec(source)) {
		const at = match.index;
		const escape = escapeLength(source, at);
		if (escape > 0) {
			candidates.lastIndex = at + escape;
			continue;
		}
		if (match[0] !== "~~") continue;
		// Overlapping pairs (`~~~`) are retried one character on, as indexOf did.
		candidates.lastIndex = at + 1;
		if (source[at - 1] === "\\" || /\s/.test(source[at - 1] ?? " ")) continue;
		if (source[at + 2] === "~") continue;
		return at;
	}
	return -1;
}

const strikeExtension: TokenizerAndRendererExtension = {
	name: "omp-strike",
	level: "inline",
	tokenizer(this: TokenizerThis, src) {
		if (!src.startsWith("~~")) return undefined;
		const source = this.source ?? src;
		const end = this.end ?? source.length;
		const open = end - src.length;
		const close = strikeClose(source, open, end);
		if (close === -1) return undefined;
		const text = source.slice(open + 2, close);
		return { type: "del", raw: source.slice(open, close + 2), text, tokens: this.lexer.inlineTokens(text) };
	},
};

const parser = new Marked();
parser.use({
	extensions: [
		ruleExtension,
		mathBlockExtension,
		mathEnvironmentExtension,
		mathExtension,
		ansiEscapeExtension,
		boundedAutolinkExtension,
		strikeExtension,
		directiveExtension,
		alertExtension,
		detailsExtension,
		inlineTagExtension,
		locationExtension,
	],
});
parser.use({ tokenizer: { del: () => undefined } });

/** Lex a document. */
export function lexMarkdown(source: string): TokensList {
	return parser.lexer(source);
}

/** Visit `tokens` depth first, the titles and bodies of rich blocks included. */
export function walkMarkdownTokens(tokens: Token[], visit: (token: Token) => void): void {
	parser.walkTokens(tokens, visit);
}

/**
 * The reference-link definitions among top-level `tokens`, one per line ("" for none). A run split
 * out of their document (a chart's prose, a figure's) is prefixed with them so its references still
 * resolve.
 */
export function linkDefinitions(tokens: readonly Token[]): string {
	return tokens
		.filter(token => token.type === "def")
		.map(token => token.raw.trimEnd())
		.join("\n");
}

/**
 * Lex top-level blocks one at a time, each resolving reference links only
 * against the definitions before it (and its own): a block's tokens never
 * change when a definition arrives later. Streaming documents lex this way so
 * rows already in terminal history keep their look. Returns the tokens of the
 * blocks from `from` on (the ones before only define).
 */
export function lexWithPriorDefinitions(blocks: readonly Token[], from = 0): { tokens: Token[]; keys: string[] } {
	const tokens: Token[] = [];
	/** Per token: the definitions it resolved against, as a cache key part ("" for none). */
	const keys: string[] = [];
	let links: TokensList["links"] = Object.create(null);
	let key = "";
	for (let index = 0; index < blocks.length; index++) {
		const block = blocks[index]!;
		// Without a `[` a block holds no reference and defines nothing: its tokens are the same under any definitions.
		if (!block.raw.includes("[")) {
			if (index >= from) {
				tokens.push(block);
				keys.push(key);
			}
			continue;
		}
		const cacheKey = `${key}\0${block.raw}`;
		let entry = priorLexed.get(cacheKey);
		if (!entry) {
			const lexed = [] as unknown as TokensList;
			lexed.links = Object.assign(Object.create(null), links);
			const lexer = new Lexer(parser.defaults);
			lexer.tokens = lexed;
			lexer.blockTokens(block.raw, lexed);
			for (const queued of lexer.inlineQueue) lexer.inlineTokens(queued.src, queued.tokens);
			let next = "";
			for (const _ in lexed.links) {
				next = JSON.stringify(lexed.links);
				break;
			}
			entry = { tokens: [...lexed], links: lexed.links, key: next };
			priorLexed.set(cacheKey, entry);
		}
		if (index >= from) {
			for (const token of entry.tokens) {
				tokens.push(token);
				keys.push(key);
			}
		}
		links = entry.links;
		key = entry.key;
	}
	return { tokens, keys };
}

/** Blocks lexed against the definitions before them, by those definitions and the block's source. */
const priorLexed = new LRUCache<string, { tokens: Token[]; links: TokensList["links"]; key: string }>({ max: 1024 });

/** Lex inline Markdown (an HTML block's content, a cell's text). */
export function lexInline(source: string): Token[] {
	return new Lexer(parser.defaults).inlineTokens(source);
}
