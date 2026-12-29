/**
 * omp's rich blocks as marked extensions, all producing one token shape:
 * `:::name Title` directives (flat and Pandoc closer styles), GitHub/Obsidian
 * `> [!KIND] Title` alerts, HTML `<details><summary>…</summary>` folds
 * (spanning form included), and inline tags (`[INFERENCE]`).
 */
import {
	blockquoteAt,
	type Lexer,
	type Token,
	type TokenizerAndRendererExtension,
	type TokenizerThis,
} from "@oh-my-pi/pi-utils/marked";

/** A rich block's canonical name (aliases resolved). */
export type DirectiveName =
	| "note"
	| "tip"
	| "important"
	| "warning"
	| "caution"
	| "insight"
	| "details"
	| "tabs"
	| "tab"
	| "columns"
	| "column"
	| "steps"
	| "stats"
	| "tree"
	| "cards"
	| "card";

/** What a rich block is. */
export type DirectiveKind =
	| "callout"
	| "fold"
	| "tabs"
	| "tab"
	| "columns"
	| "column"
	| "steps"
	| "stats"
	| "tree"
	| "cards"
	| "card";

/** A rich block's or inline tag's tone, named for the hue both surfaces draw it in. */
export type RichTone = "accent" | "success" | "violet" | "warning" | "error" | "teal" | "neutral";

interface DirectiveSpec {
	readonly kind: DirectiveKind;
	/** The label a callout shows, or a fold's summary, without a title ("" for none). */
	readonly label: string;
	readonly tone: RichTone;
}

/** The vocabulary. */
export const DIRECTIVES: Readonly<Record<DirectiveName, DirectiveSpec>> = {
	note: { kind: "callout", label: "Note", tone: "accent" },
	tip: { kind: "callout", label: "Tip", tone: "success" },
	important: { kind: "callout", label: "Important", tone: "violet" },
	warning: { kind: "callout", label: "Warning", tone: "warning" },
	caution: { kind: "callout", label: "Caution", tone: "error" },
	insight: { kind: "callout", label: "Insight", tone: "teal" },
	details: { kind: "fold", label: "Details", tone: "neutral" },
	tabs: { kind: "tabs", label: "", tone: "neutral" },
	tab: { kind: "tab", label: "", tone: "neutral" },
	columns: { kind: "columns", label: "", tone: "neutral" },
	column: { kind: "column", label: "", tone: "neutral" },
	steps: { kind: "steps", label: "", tone: "neutral" },
	stats: { kind: "stats", label: "", tone: "neutral" },
	tree: { kind: "tree", label: "", tone: "neutral" },
	cards: { kind: "cards", label: "", tone: "neutral" },
	card: { kind: "card", label: "", tone: "neutral" },
};

/** Lowercase names and aliases → canonical name. */
const NAMES = new Map<string, DirectiveName>([
	...(Object.keys(DIRECTIVES) as DirectiveName[]).map(name => [name, name] as const),
	["info", "note"],
	["hint", "tip"],
	["warn", "warning"],
	["danger", "caution"],
	["error", "caution"],
	["fold", "details"],
	["timeline", "steps"],
	["metrics", "stats"],
	["grid", "cards"],
]);

/** The canonical name of a directive name or alias (ASCII case-insensitive); undefined outside the vocabulary. */
export function directiveName(word: string): DirectiveName | undefined {
	return NAMES.get(word.toLowerCase());
}

/** A rich block: a callout, fold, stepper, tile set, tree, a group (tabs, columns, cards) or one member of one. */
export type DirectiveToken = {
	readonly type: "directive";
	/** Source; the lexer drops its final line break when blank lines follow. */
	raw: string;
	readonly name: DirectiveName;
	/** Title source, trimmed ("" for none): a callout's label, a fold's summary, a tab's or column's label. */
	readonly title: string;
	readonly titleTokens: Token[];
	/** The body's blocks. */
	readonly tokens: Token[];
	/**
	 * Whether a closer (`:::`, `</details>`) ended it. Text appended later can grow a block without one: an
	 * unclosed block runs to the end of its container, an alert to the end of its quote.
	 */
	readonly closed: boolean;
	/** A `tabs`/`columns`/`cards` group the lexer formed from consecutive sibling `tab`/`column`/`card` blocks. */
	readonly implicit?: true;
};

/** An inline tag such as `[INFERENCE]`. */
export type InlineTagToken = {
	readonly type: "tag";
	readonly raw: string;
	/** Key of {@link INLINE_TAGS}. */
	readonly name: string;
};

/** Inline tags: lowercase name → the label its pill shows and its tone. */
export const INLINE_TAGS: Readonly<Record<string, { readonly label: string; readonly tone: RichTone }>> = {
	inference: { label: "inference", tone: "warning" },
};

/** Whether `token` is a rich block. */
export function isDirective(token: Token | undefined): token is DirectiveToken {
	return token?.type === "directive";
}

const OPENER = /^ {0,3}(:{3,})[ \t]*([A-Za-z][A-Za-z0-9-]*)(?![A-Za-z0-9-])(?=[ \t[]|$)(.*)$/;
const OPENERS = /^ {0,3}:{3,}[ \t]*([A-Za-z][A-Za-z0-9-]*)(?![A-Za-z0-9-])(?=[ \t[]|$)/gm;
const CLOSER = /^ {0,3}(:{3,})[ \t]*$/;
const FENCE_OPENER = /^ {0,3}(?:(`{3,})[^`]*|(~{3,}).*)$/;
/** The first non-space character of a line within 3 columns of indent. */
const LEAD = /^ {0,3}(\S)/;

/** End of the line starting at `pos` (its `\n`, or the end of `src`). */
function lineEnd(src: string, pos: number): number {
	const nl = src.indexOf("\n", pos);
	return nl === -1 ? src.length : nl;
}

/** Start of the line after the one ending at `end`. */
function nextLine(src: string, end: number): number {
	return end < src.length ? end + 1 : end;
}

/** An open code fence: its character and length. */
interface Fence {
	readonly char: string;
	readonly length: number;
}

/** The code fence `line` opens; undefined for any other line (indented 4+ columns included). */
function fenceOpener(line: string): Fence | undefined {
	const match = FENCE_OPENER.exec(line);
	const marker = match?.[1] ?? match?.[2];
	return marker ? { char: marker[0]!, length: marker.length } : undefined;
}

/** Whether `line` closes `fence`. */
function closesFence(line: string, fence: Fence): boolean {
	const match = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
	return !!match && match[1]![0] === fence.char && match[1]!.length >= fence.length;
}

/** Where a block ends: its body's end, its source's end, and whether a closer ended it. */
interface Extent {
	readonly bodyEnd: number;
	readonly end: number;
	readonly closed: boolean;
}

/**
 * Index in `open` (colon counts, outermost first) of the directive a closer of
 * `colons` colons closes: the innermost opened with exactly as many, else the
 * innermost opened with fewer; -1 when none.
 */
function closedIndex(open: readonly number[], colons: number): number {
	for (let i = open.length - 1; i >= 0; i--) if (open[i] === colons) return i;
	for (let i = open.length - 1; i >= 0; i--) if (open[i]! < colons) return i;
	return -1;
}

/**
 * Where the directive opened with `colons` colons, whose body starts at `pos`,
 * ends: the closer rules applied to the lines of its container from there.
 * Openers inside the body nest (out-of-vocabulary names too, so their closer
 * stays theirs); colon lines inside fenced code are code.
 */
function directiveExtent(src: string, pos: number, colons: number): Extent {
	const open = [colons];
	let fence: Fence | undefined;
	while (pos < src.length) {
		const end = lineEnd(src, pos);
		const line = src.slice(pos, end);
		const next = nextLine(src, end);
		if (fence) {
			if (closesFence(line, fence)) fence = undefined;
		} else {
			const lead = LEAD.exec(line)?.[1];
			if (lead === ":") {
				const closer = CLOSER.exec(line);
				if (closer) {
					const at = closedIndex(open, closer[1]!.length);
					if (at === 0) return { bodyEnd: pos, end: next, closed: true };
					if (at > 0) open.length = at;
				} else {
					const opener = OPENER.exec(line);
					if (opener) open.push(opener[1]!.length);
				}
			} else if (lead === "`" || lead === "~") fence = fenceOpener(line);
		}
		pos = next;
	}
	return { bodyEnd: src.length, end: src.length, closed: false };
}

/** A directive's opener line. */
interface Opener {
	readonly name: DirectiveName;
	readonly colons: number;
	readonly title: string;
	/** Where the body starts in the source. */
	readonly bodyStart: number;
}

/** The opener `src` starts with, when its name is in the vocabulary. */
function openerAt(src: string): Opener | undefined {
	const end = lineEnd(src, 0);
	const match = OPENER.exec(src.slice(0, end));
	if (!match) return undefined;
	const name = directiveName(match[2]!);
	if (!name) return undefined;
	let title = match[3]!.trim();
	if (title.startsWith("[") && title.endsWith("]")) title = title.slice(1, -1).trim();
	return { name, colons: match[1]!.length, title, bodyStart: nextLine(src, end) };
}

/** On the body of a group block: the member name whose blocks there form no group of their own. */
const kGroupMember = Symbol("directive.groupMember");

type GroupBody = Token[] & { [kGroupMember]?: DirectiveName };

/** Group name → member name. */
export const GROUP_MEMBER: Partial<Record<DirectiveName, DirectiveName>> = {
	tabs: "tab",
	columns: "column",
	cards: "card",
};
/** Member name → group name. */
const MEMBER_GROUP: Partial<Record<DirectiveName, DirectiveName>> = { tab: "tabs", column: "columns", card: "cards" };

function makeDirective(
	lexer: Lexer,
	name: DirectiveName,
	raw: string,
	title: string,
	body: string,
	closed: boolean,
): DirectiveToken {
	const titleTokens: Token[] = [];
	if (title) lexer.inline(title, titleTokens);
	const tokens: GroupBody = [];
	const member = GROUP_MEMBER[name];
	if (member) tokens[kGroupMember] = member;
	lexer.blockTokens(body, tokens);
	return { type: "directive", raw, name, title, titleTokens, tokens, closed };
}

/** The directive `src` starts with, opened by `opener`. */
function directiveFrom(lexer: Lexer, src: string, opener: Opener): DirectiveToken {
	const extent = directiveExtent(src, opener.bodyStart, opener.colons);
	return makeDirective(
		lexer,
		opener.name,
		src.slice(0, extent.end),
		opener.title,
		src.slice(opener.bodyStart, extent.bodyEnd),
		extent.closed,
	);
}

/**
 * A `tab` (`column`) block outside a `tabs` (`columns`) body, with the closed
 * sibling blocks of its name that follow it after only blank lines: an implicit
 * group (of one for a lone block).
 */
function implicitGroup(lexer: Lexer, src: string, first: DirectiveToken): DirectiveToken {
	const members: Token[] = [first];
	let end = first.raw.length;
	let last = first;
	while (last.closed) {
		let pos = end;
		while (pos < src.length) {
			const lineStop = lineEnd(src, pos);
			if (src.slice(pos, lineStop).trim() !== "") break;
			pos = nextLine(src, lineStop);
		}
		if (pos >= src.length) break;
		const opener = openerAt(src.slice(pos));
		if (opener?.name !== first.name) break;
		const next = directiveFrom(lexer, src.slice(pos), opener);
		if (pos > end) members.push({ type: "space", raw: src.slice(end, pos) });
		members.push(next);
		end = pos + next.raw.length;
		last = next;
	}
	return {
		type: "directive",
		raw: src.slice(0, end),
		name: MEMBER_GROUP[first.name]!,
		title: "",
		titleTokens: [],
		tokens: members,
		closed: last.closed,
		implicit: true,
	};
}

/** `:::name Title` … `:::` blocks. */
export const directiveExtension: TokenizerAndRendererExtension = {
	name: "omp-directive",
	level: "block",
	childTokens: ["titleTokens", "tokens"],
	start(src) {
		OPENERS.lastIndex = 0;
		for (let match = OPENERS.exec(src); match; match = OPENERS.exec(src)) {
			if (directiveName(match[1]!)) return match.index;
		}
		return undefined;
	},
	tokenizer(this: TokenizerThis, src, tokens) {
		if (!/^ {0,3}:/.test(src)) return undefined;
		const opener = openerAt(src);
		if (!opener) return undefined;
		const token = directiveFrom(this.lexer, src, opener);
		if (MEMBER_GROUP[token.name] && (tokens as GroupBody)[kGroupMember] !== token.name) {
			return implicitGroup(this.lexer, src, token);
		}
		return token;
	},
};

const ALERT = /^ {0,3}>[ \t]*\[!([A-Za-z][A-Za-z0-9-]*)\]([^\n]*)/;

/** A quote whose first line is `[!KIND]` (a callout name or alias), with the rest of that line as its title. */
export const alertExtension: TokenizerAndRendererExtension = {
	name: "omp-alert",
	level: "block",
	childTokens: ["titleTokens", "tokens"],
	tokenizer(this: TokenizerThis, src) {
		const match = ALERT.exec(src);
		if (!match) return undefined;
		const name = directiveName(match[1]!);
		if (!name || DIRECTIVES[name].kind !== "callout") return undefined;
		// A quote ends at a blank line at the latest: read only up to one.
		const blank = /\n[ \t]*(?:\n|$)/.exec(src);
		const quote = blockquoteAt(blank ? src.slice(0, blank.index + 1) : src, this.lexer);
		if (!quote) return undefined;
		const nl = quote.text.indexOf("\n");
		const body = nl === -1 ? "" : quote.text.slice(nl + 1);
		return makeDirective(this.lexer, name, quote.raw, match[2]!.trim(), body, false);
	},
};

const DETAILS_OPEN = /^ {0,3}<details(?:\s[^>]*)?>/i;
const SUMMARY = /^[ \t]*<summary(?:\s[^>]*)?>(.*?)<\/summary>/i;
const DETAILS_TAG = /<(\/?)details(?:\s[^>]*)?>/gi;

/** HTML `<details>`, its `<summary>` on the opener line or the next, as the fold `:::details Summary` is. */
export const detailsExtension: TokenizerAndRendererExtension = {
	name: "omp-details",
	level: "block",
	childTokens: ["titleTokens", "tokens"],
	tokenizer(this: TokenizerThis, src) {
		const open = DETAILS_OPEN.exec(src);
		if (!open) return undefined;
		let pos = open[0].length;
		let stop = lineEnd(src, pos);
		let summary = SUMMARY.exec(src.slice(pos, stop));
		if (!summary && src.slice(pos, stop).trim() === "" && stop < src.length) {
			const below = stop + 1;
			const belowStop = lineEnd(src, below);
			summary = SUMMARY.exec(src.slice(below, belowStop));
			if (summary) {
				pos = below;
				stop = belowStop;
			}
		}
		let title = "";
		if (summary) {
			title = summary[1]!.trim();
			pos += summary[0].length;
		}
		const bodyStart = pos;
		let depth = 1;
		let fence: Fence | undefined;
		// The rest of the opener (or summary) line is body text, never a fence.
		let lineStart = false;
		while (pos < src.length) {
			const line = src.slice(pos, stop);
			const opened = fence || !lineStart ? undefined : fenceOpener(line);
			if (fence) {
				if (closesFence(line, fence)) fence = undefined;
			} else if (opened) {
				fence = opened;
			} else {
				DETAILS_TAG.lastIndex = 0;
				for (let tag = DETAILS_TAG.exec(line); tag; tag = DETAILS_TAG.exec(line)) {
					depth += tag[1] ? -1 : 1;
					if (depth === 0) {
						const end = nextLine(src, stop);
						return makeDirective(
							this.lexer,
							"details",
							src.slice(0, end),
							title,
							src.slice(bodyStart, pos + tag.index),
							true,
						);
					}
				}
			}
			pos = nextLine(src, stop);
			stop = lineEnd(src, pos);
			lineStart = true;
		}
		return makeDirective(this.lexer, "details", src, title, src.slice(bodyStart), false);
	},
};

const TAG_NAMES = Object.keys(INLINE_TAGS).join("|");
const TAG = new RegExp(`^\\[(${TAG_NAMES})\\]`, "i");
const TAG_SCAN = new RegExp(`\\[(?:${TAG_NAMES})\\]`, "gi");

/**
 * `[INFERENCE]` and the other {@link INLINE_TAGS}: a tag unless it is a link's
 * label (followed by `(` or `[`) or a reference definition of its name exists.
 * Code spans and code blocks never reach it.
 */
export const inlineTagExtension: TokenizerAndRendererExtension = {
	name: "omp-inline-tag",
	level: "inline",
	startFrom(src, from) {
		TAG_SCAN.lastIndex = from;
		return TAG_SCAN.exec(src)?.index;
	},
	tokenizer(this: TokenizerThis, src) {
		const match = TAG.exec(src);
		if (!match) return undefined;
		const after = src[match[0].length];
		if (after === "(" || after === "[") return undefined;
		const name = match[1]!.toLowerCase();
		if (this.lexer.tokens.links[name]) return undefined;
		return { type: "tag", raw: match[0], name };
	},
};
