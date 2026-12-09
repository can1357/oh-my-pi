/**
 * Markdown → terminal rows at a width under a theme.
 *
 * Blocks are separated by one blank row (none inside list items); paragraphs
 * keep the source's line breaks; code fences keep their fence lines; lists
 * hang wrapped rows under the item text; quotes draw a border and the quote
 * style; tables are fitted grids; display math is typeset in rows. With
 * `textSizing`, a top-level H1 that fits draws at double size (OSC 66) over
 * its row and the blank row reserved below it.
 */
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import { listMayContinueAt } from "@oh-my-pi/pi-utils/marked-list";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import {
	appendSelection,
	BLANK_LINE_ROW,
	clipSelectionRow,
	DECORATIVE_ROW,
	offsetSelectionRow,
	selectableSpanRow,
	type SelectionRow,
	trimmedEndCol,
	wrapWithSelection,
} from "../../term/selection";
import { type Theme, themeCacheId } from "../../theme/contract";
import { highlightCode, supportsLanguage } from "../highlight";
import { type LatexOptions, latexToUnicode } from "../latex";
import { latexToBlock } from "../latex-block";
import { textSized } from "../osc";
import { stripControl } from "../sanitize";
import { tokens as ansiTokens } from "../ansi";
import { pieces, spaces, truncate, visibleWidth, widthEpoch } from "../width";
import { FORMATTING_TAGS, type InlineContext, type InlineEnvironment, PLAIN_CONTEXT, renderInline } from "./inline";
import {
	lexInline,
	lexMarkdown,
	lexWithPriorDefinitions,
	type MathToken,
	type RuleToken,
	type Token,
	type Tokens,
	type TokensList,
} from "./lexer";
import { EXTENSION_LINK_ID, extensionLinkTest } from "./links";
import { mermaidRows } from "./mermaid";
import { markdownLook } from "./look";
import { type MarkdownStyles, markdownStyles, stylePrefix } from "./styles";
import { growingTableCell, repairOrphanClosingFence, speculativeStreamingSource } from "./stream";
import { renderTableWithSelection } from "./table";

/** How a document is drawn. */
export interface MarkdownOptions {
	readonly theme: Theme;
	/** Blank columns left and right of the text (default 0). */
	readonly paddingX?: number;
	/** Blank rows above and below the text (default 0). */
	readonly paddingY?: number;
	/** Palette hues for headings, emphasis, inline code and table headers (default: the host's {@link markdownLook}). */
	readonly colorful?: boolean;
	/** Wrap links in OSC 8 hyperlinks (default false). */
	readonly hyperlinks?: boolean;
	/**
	 * Draw ` (href)` after a link label that is not the href itself (default:
	 * the host's {@link markdownLook}). Only honored with `hyperlinks`: an
	 * unlinked label alone would lose the destination.
	 */
	readonly linkUrls?: boolean;
	/**
	 * Draw top-level H1 headings at double size with OSC 66 text sizing, over
	 * their row and one reserved blank row (default false: the terminal must
	 * draw OSC 66).
	 */
	readonly textSizing?: boolean;
	/** Draw ```mermaid fences as diagrams (default: the host's {@link markdownLook}). */
	readonly mermaid?: boolean;
	/** TSP span tokens every prose run is drawn with (`"muted em"` for thinking traces). */
	readonly textStyle?: string;
	/** The hyperlink target of an href; the href itself when undefined. */
	readonly linkTarget?: (href: string) => string | undefined;
	/**
	 * Link schemes the host routes itself (lowercase, without `:`): such a
	 * link draws its label alone, underlined in `mdExtensionLink`, inside an
	 * extension link marker (`./links`) the host takes out of the rows.
	 */
	readonly linkSchemes?: readonly string[];
	/** Literal runs drawn as these spans wherever they occur in prose. */
	readonly marks?: readonly TspSpan[];
	/**
	 * The source is a prefix of a document still arriving: an open link or
	 * math span in the last block renders closed, and the row being written
	 * at the end of a table keeps the table's layout and height.
	 */
	readonly stream?: boolean;
	/**
	 * Columns code fence bodies are indented by (default 2). 0 draws them and
	 * their ``` fence rows literally: at the row's column 0 whatever quote,
	 * list or padding holds them, wrapped by cells, so copying the rows yields
	 * the code and copying the whole block yields its markdown (with
	 * {@link codeFrame} on, the copied fence rows are hairlines instead).
	 */
	readonly codeIndent?: number;
	/**
	 * Draw code blocks, fenced and indented, as a dashed hairline carrying the
	 * language above the code and a bare one below, in place of the literal ```
	 * rows (default: the host's {@link markdownLook}). The frame adds no
	 * characters to the body rows, so copying them yields the same text;
	 * copying the whole block yields the hairlines, not the fence markdown.
	 */
	readonly codeFrame?: boolean;
}

/** A rendered row paired with its selection metadata (`literal` draws at column 0 outside containers). */
interface StyledRow {
	readonly text: string;
	readonly selection: SelectionRow;
	readonly literal?: true;
}

/** Paired rows and selection metadata emitted by a rendered Markdown part or cached block. */
interface RenderedRows {
	readonly rows: readonly string[];
	readonly selection: readonly SelectionRow[];
}

function wrapStyledRows(text: string, width: number, literal = false): StyledRow[] {
	const wrapped = wrapWithSelection(text, width);
	return wrapped.rows.map((line, i) => ({
		text: line,
		selection: wrapped.selection[i]!,
		...(literal ? { literal: true as const } : {}),
	}));
}

function appendStyledRows(out: StyledRow[], source: readonly StyledRow[], nextTableId: number): number {
	const rowOffset = out.length;
	let maxId = nextTableId - 1;
	for (const row of source) {
		const selection = offsetSelectionRow(row.selection, rowOffset, 0, nextTableId);
		for (const seg of selection.segments) {
			if (seg.table && seg.table.tableId > maxId) maxId = seg.table.tableId;
		}
		out.push({ text: row.text, selection, ...(row.literal ? { literal: true as const } : {}) });
	}
	return maxId + 1;
}

/**
 * `rows` with `first` before the first text row and `rest` before the others; literal rows pass through.
 * When `includeFirstPrefix` is true, row 0's prefix (a list marker) is kept inside its selectable span.
 */
function prefixRows(rows: readonly StyledRow[], first: string, rest: string, includeFirstPrefix = false): StyledRow[] {
	const firstWidth = visibleWidth(first);
	const restWidth = visibleWidth(rest);
	return rows.map((row, i) => {
		if (row.literal) return row;
		const prefix = i === 0 ? first : rest;
		const colOffset = i === 0 ? firstWidth : restWidth;
		let selection = offsetSelectionRow(row.selection, 0, colOffset);
		if (i === 0 && includeFirstPrefix && firstWidth > 0) {
			const lead = selection.segments[0];
			if (lead && !lead.table && lead.startCol === firstWidth) {
				selection = {
					segments: [{ startCol: 0, endCol: lead.endCol, join: lead.join }, ...selection.segments.slice(1)],
				};
			} else if (selection.segments.length === 0) {
				const end = trimmedEndCol(first);
				if (end > 0) selection = selectableSpanRow(0, end);
			}
		}
		return { text: prefix + row.text, selection };
	});
}

/** Widest a horizontal rule draws. */
const MAX_RULE = 80;
/** Cells a nested list is indented by under its item. */
const NESTED_LIST_INDENT = 2;

interface Renderer {
	readonly options: MarkdownOptions;
	readonly styles: MarkdownStyles;
	readonly inline: InlineEnvironment;
	/** Context of top-level prose. */
	readonly prose: InlineContext;
	/** Context of table header cells: the prose style without its color when headers take a hue. */
	readonly header: InlineContext;
	/** The table whose last row is still being written, and its open cell. */
	readonly growing?: { readonly table: Tokens.Table; readonly cell: number };
	/**
	 * The fenced code block a streaming part consists of, and how many of its rows are final once
	 * drawn ({@link streamingFence}): `renderCode` records the count as it draws them.
	 */
	readonly fence?: { readonly token: Tokens.Code; head: number };
	/** The full row width literal code rows wrap at. */
	readonly fullWidth: number;
}

const ATTRIBUTE_TOKENS: Readonly<Record<string, true>> = {
	strong: true,
	em: true,
	underline: true,
	strike: true,
	faint: true,
	inverse: true,
};

function proseContext(theme: Theme, tokens: string | undefined): InlineContext {
	if (!tokens) return PLAIN_CONTEXT;
	const text = (value: string): string => theme.style(tokens, value);
	return { text, restore: stylePrefix(text) };
}

/** Tokens that draw nothing and take no separator. */
function isBlank(token: Token): boolean {
	if (token.type === "space" || token.type === "checkbox") return true;
	if (token.type === "html") return /^\s*(?:<!--[\s\S]*?-->\s*)+$/.test((token as Tokens.HTML).raw);
	return false;
}

/** Rows of a block list: blocks separated by a blank row, or stacked when `tight`. */
function renderBlocks(
	r: Renderer,
	tokens: readonly Token[],
	width: number,
	ctx: InlineContext,
	tight: boolean,
): StyledRow[] {
	const out: StyledRow[] = [];
	let nextTableId = 0;
	let previous: Token | undefined;
	for (const token of tokens) {
		if (isBlank(token)) {
			previous = token;
			continue;
		}
		// A reference definition draws nothing but still ends the block before it with a blank row.
		const rows = token.type === "def" ? [] : renderBlock(r, token, width, ctx);
		if (rows.length === 0 && token.type !== "def") continue;
		// A list that interrupts a paragraph (no blank source line between them) follows it directly.
		const interrupts = previous?.type === "paragraph" && token.type === "list";
		if (!tight && out.length > 0 && !interrupts) out.push({ text: "", selection: BLANK_LINE_ROW });
		nextTableId = appendStyledRows(out, rows, nextTableId);
		previous = token;
	}
	return out;
}

function renderBlock(r: Renderer, token: Token, width: number, ctx: InlineContext): StyledRow[] {
	switch (token.type) {
		case "paragraph":
			return wrapStyledRows(renderInline(r.inline, (token as Tokens.Paragraph).tokens, ctx), width);
		case "text": {
			const text = token as Tokens.Text;
			const inline = text.tokens ? renderInline(r.inline, text.tokens, ctx) : ctx.text(text.text);
			return wrapStyledRows(inline, width);
		}
		case "heading":
			return wrapStyledRows(renderHeading(r, token as Tokens.Heading, ctx), width);
		case "code":
			return renderCode(r, token as Tokens.Code, width);
		case "blockquote":
			return renderQuote(r, token as Tokens.Blockquote, width);
		case "list":
			return renderList(r, token as Tokens.List, width, ctx);
		case "table": {
			const table = renderTableWithSelection(
				{
					cellText: (cell, header) =>
						renderInline(r.inline, cell.tokens, header ? (ctx === r.prose ? r.header : ctx) : ctx),
					tableHeader: r.styles.tableHeader,
					box: r.options.theme.symbols.sharp,
				},
				token as Tokens.Table,
				width,
				r.growing?.table === token ? r.growing.cell : -1,
			);
			return table.rows.map((text, i) => ({ text, selection: table.selection[i]! }));
		}
		case "hr":
			return [{ text: renderRule(r, (token as unknown as RuleToken).char, width), selection: DECORATIVE_ROW }];
		case "html":
			return renderHtmlBlock(r, (token as Tokens.HTML).raw.replace(/\n+$/, ""), width, ctx);
		case "math":
			return renderDisplayMath(r, (token as unknown as MathToken).text, width, ctx);
		default:
			return token.raw.trim() ? wrapStyledRows(ctx.text(token.raw.replace(/\n+$/, "")), width) : [];
	}
}

const HTML_TAG = /<\/?([a-z][a-z0-9]*)\b[^>]*>/gi;

/**
 * An HTML block: built only from formatting tags (lists, paragraphs, breaks,
 * code, rules, quotes) it is drawn as that structure; anything else shows as
 * written.
 */
function renderHtmlBlock(r: Renderer, raw: string, width: number, ctx: InlineContext): StyledRow[] {
	// The lexer can run an HTML block on past a blank line; what follows it is Markdown again.
	const blank = /\n[ \t]*\n/.exec(raw);
	if (blank) {
		const head = renderHtmlBlock(r, raw.slice(0, blank.index), width, ctx);
		const rest = renderBlocks(r, lexMarkdown(raw.slice(blank.index + blank[0].length)), width, ctx, false);
		const out: StyledRow[] = [];
		const nextTableId = appendStyledRows(out, head, 0);
		if (head.length > 0 && rest.length > 0) out.push({ text: "", selection: BLANK_LINE_ROW });
		appendStyledRows(out, rest, nextTableId);
		return out;
	}
	for (const match of raw.matchAll(HTML_TAG)) {
		if (!FORMATTING_TAGS[match[1]!.toLowerCase()]) return wrapStyledRows(ctx.text(raw), width);
	}
	const trimmed = raw.trim();
	if (/^<hr\s*\/?>$/i.test(trimmed)) return [{ text: renderRule(r, undefined, width), selection: DECORATIVE_ROW }];
	const quote = /^<blockquote\b[^>]*>([\s\S]*)<\/blockquote>$/i.exec(trimmed);
	if (quote) {
		const { styles, options } = r;
		const border = styles.quoteBorder(`${options.theme.symbols.symbol("md.quoteBorder") || "▏"} `);
		const borderWidth = visibleWidth(border);
		const inner = renderInline(r.inline, lexInline(quote[1]!.trim()), {
			text: text => text,
			restore: stylePrefix(styles.quote),
		});
		return wrapStyledRows(inner, Math.max(1, width - borderWidth)).map(row => ({
			text: border + styles.quote(row.text),
			selection: offsetSelectionRow(row.selection, 0, borderWidth),
		}));
	}
	return wrapStyledRows(renderInline(r.inline, lexInline(trimmed), ctx), width);
}

function renderHeading(r: Renderer, token: Tokens.Heading, ctx: InlineContext): string {
	const { styles } = r;
	const color = (text: string): string => styles.heading(token.depth, text);
	const inner = renderInline(r.inline, token.tokens, ctx);
	if (token.depth === 1) return color(styles.bold(styles.underline(inner)));
	if (token.depth === 2) return color(styles.bold(inner));
	return color(styles.bold(`${"#".repeat(token.depth)} ${inner}`));
}

/** Scale of a sized H1: rows tall, and cells per cell of its text. */
const HEADING_SCALE = 2;
const PRINTABLE_ASCII = /^[\x20-\x7e]+$/;

/**
 * A top-level H1 as one OSC 66 row (its text plain, styled as the heading),
 * or undefined when it draws normally: sizing is off, the heading is empty,
 * too wide at scale, or holds an extension link (sized text is plain, so the
 * link's marker would be lost). Links draw their label alone, still linked
 * when hyperlinks are on. ASCII runs share one span; every other grapheme
 * gets its own with an explicit cell count, so the terminal places it in the
 * cells this width accounting gives it.
 */
function sizedHeading(r: Renderer, token: Tokens.Heading, width: number): string | undefined {
	if (token.depth !== 1 || !r.options.textSizing) return undefined;
	const drawn = renderInline({ ...r.inline, linkUrls: false }, token.tokens, PLAIN_CONTEXT);
	if (drawn.includes(EXTENSION_LINK_ID)) return undefined;
	const drawnWidth = visibleWidth(drawn);
	if (drawnWidth === 0 || drawnWidth * HEADING_SCALE > width) return undefined;
	let sized = "";
	let ascii = "";
	const flush = (): void => {
		if (ascii !== "") sized += textSized(ascii, { scale: HEADING_SCALE });
		ascii = "";
	};
	for (const part of ansiTokens(drawn)) {
		if (part.escape) {
			// Hyperlinks stay around the spans of their label; styles give way to the heading's.
			if (part.text.startsWith("\x1b]8;")) {
				flush();
				sized += part.text;
			}
			continue;
		}
		for (const piece of pieces(part.text)) {
			if (PRINTABLE_ASCII.test(piece.text)) {
				ascii += piece.text;
				continue;
			}
			flush();
			sized += textSized(piece.text, { scale: HEADING_SCALE, widthCells: piece.width });
		}
	}
	flush();
	const { styles } = r;
	return styles.heading(1, styles.bold(styles.underline(sized)));
}

/** Padded rows of top-level `token`: a sized H1 over its reserved rows, or the block as `renderBlock` draws it. */
function renderTopBlock(
	r: Renderer,
	token: Token,
	contentWidth: number,
	width: number,
	paddingX: number,
): RenderedRows {
	const sized = token.type === "heading" ? sizedHeading(r, token as Tokens.Heading, contentWidth) : undefined;
	if (sized === undefined) return padRows(renderBlock(r, token, contentWidth, r.prose), width, paddingX);
	const rows: StyledRow[] = [{ text: sized, selection: selectableSpanRow(0, visibleWidth(sized)) }];
	for (let i = 1; i < HEADING_SCALE; i++) rows.push({ text: "", selection: DECORATIVE_ROW });
	return padRows(rows, width, paddingX);
}

function ruleChar(theme: Theme, source: string | undefined): string {
	const ascii = theme.symbols.preset === "ascii";
	switch (source) {
		case "=":
			return "=";
		case "═":
			return ascii ? "=" : "═";
		case "━":
		case "─":
		case "–":
		case "—":
			return ascii ? "-" : source;
		default:
			return theme.symbols.symbol("md.hrChar") || "─";
	}
}

function renderRule(r: Renderer, source: string | undefined, width: number): string {
	return r.styles.rule(ruleChar(r.options.theme, source).repeat(Math.max(1, Math.min(width, MAX_RULE))));
}

function fenceLanguage(token: Tokens.Code): string | undefined {
	const lang = token.lang?.trim().split(/\s+/)[0];
	return lang ? lang : undefined;
}

/**
 * A code frame's dashed hairline, `width` cells wide: with a `lang` it carries
 * the language (`╌╌ lang ╌╌╌╌`), cut to fit; without one it is bare. The label is
 * display text only: escapes and controls in an info string are dropped, since
 * JS width and native truncation disagree on spans such as an out-of-range OSC 66 scale.
 */
function frameBar(theme: Theme, width: number, lang?: string): string {
	const dash = theme.symbols.preset === "ascii" ? "-" : "╌";
	// `fenceLanguage()` already drops whitespace; only controls and escapes remain to strip.
	const text = lang === undefined ? "" : stripControl(lang);
	// Two dashes and a space before the label, a space and at least one dash after it.
	const room = width - 5;
	if (!text || room < 1) return dash.repeat(width);
	const label = truncate(text, room, "…");
	return `${dash.repeat(2)} ${label} ${dash.repeat(width - 4 - visibleWidth(label))}`;
}

function renderCode(r: Renderer, token: Tokens.Code, width: number): StyledRow[] {
	const { styles, options } = r;
	const lang = fenceLanguage(token);
	if (lang === "mermaid" && options.mermaid !== false) {
		const art = mermaidRows(token.text, width, options.theme);
		if (art) {
			return art.map(row => {
				const line = visibleWidth(row) > width ? truncate(row, width, "") : row;
				return { text: line, selection: selectableSpanRow(0, trimmedEndCol(line)) };
			});
		}
	}
	const code = token.text;
	const lines =
		lang !== undefined && supportsLanguage(lang) ? highlightCode(code, lang, options.theme) : code.split("\n");
	const indent = options.codeIndent ?? 2;
	const framed = options.codeFrame === true;
	// A literal body takes its fence rows to column 0 with it, so the block stays aligned.
	const border = (text: string): StyledRow[] => {
		const styled = styles.codeBorder(text);
		const rows = wrapStyledRows(styled, indent > 0 ? width : r.fullWidth, indent === 0);
		return framed ? rows.map(row => ({ ...row, selection: DECORATIVE_ROW })) : rows;
	};
	// A frame's hairlines span what the fence rows would (the container's width, or the full row for a literal body),
	// capped like a thematic break so wide terminals do not get a full-width row that reflows in history on resize.
	const barWidth = Math.min(indent > 0 ? width : r.fullWidth, MAX_RULE);
	const out: StyledRow[] = border(framed ? frameBar(options.theme, barWidth, lang) : `\`\`\`${lang ?? ""}`);
	const fence = r.fence?.token === token ? r.fence : undefined;
	const mayHaveUrl = options.hyperlinks === true && code.includes("://");
	for (let i = 0; i < lines.length; i++) {
		// Every line another line follows is final; the last one can still grow or become the closing fence.
		if (fence && i === lines.length - 1) fence.head = out.length;
		const line = mayHaveUrl ? linkUrls(lines[i]!) : lines[i]!;
		if (indent > 0) {
			const wrapped = wrapStyledRows(spaces(indent) + line, width);
			wrapped.forEach((row, part) => {
				if (part === 0 && row.selection.segments.length > 0) {
					const seg = row.selection.segments[0]!;
					const startCol = Math.min(indent, seg.endCol);
					out.push({
						text: row.text,
						selection:
							seg.endCol > startCol
								? { segments: [{ startCol, endCol: seg.endCol, join: seg.join }] }
								: BLANK_LINE_ROW,
					});
				} else {
					out.push(row);
				}
			});
		} else if (line === "") out.push({ text: "", selection: BLANK_LINE_ROW, literal: true });
		else out.push(...wrapStyledRows(line, r.fullWidth, true));
	}
	out.push(...border(framed ? frameBar(options.theme, barWidth) : "```"));
	return out;
}

/**
 * A fence with an info string whose opening line has ended: later text can
 * neither turn its opener back into prose nor drop it as an orphan closing
 * fence ({@link repairOrphanClosingFence} only drops bare fences).
 */
function opensFence(token: Token | undefined): token is Tokens.Code {
	return (
		token?.type === "code" &&
		(token as Tokens.Code).codeBlockStyle !== "indented" &&
		fenceLanguage(token as Tokens.Code) !== undefined &&
		token.raw.includes("\n")
	);
}

/**
 * The fenced code block that makes up a streaming part on its own, when its
 * finished rows are final: the opening fence and every code line another
 * line already follows. The highlighter reads each line in the state the
 * lines before it leave, and each line wraps on its own. Fences whose
 * finished form draws differently stay out: ```` ```mermaid ```` drawn as a
 * diagram, and ```` ```svg ```` (figure Markdown draws a closed one as a
 * picture).
 */
function streamingFence(tokens: readonly Token[], options: MarkdownOptions): Renderer["fence"] {
	let fence: Token | undefined;
	for (const token of tokens) {
		if (isBlank(token)) continue;
		if (fence) return undefined;
		fence = token;
	}
	if (!opensFence(fence)) return undefined;
	const lang = fenceLanguage(fence);
	if (lang === "svg" || (lang === "mermaid" && options.mermaid !== false)) return undefined;
	return { token: fence, head: 0 };
}

const CODE_URL = /\b(?:https?|ftp):\/\/[^\s<>"'`]+/g;
const CLOSERS: Readonly<Record<string, string>> = { ")": "(", "]": "[", "}": "{" };

/** `url` without trailing punctuation and closing brackets it did not open. */
function trimUrl(url: string): string {
	let end = url.length;
	for (;;) {
		const last = url[end - 1]!;
		if (/[.,;:!?'"]/.test(last)) {
			end--;
			continue;
		}
		const opener = CLOSERS[last];
		if (opener === undefined) break;
		const body = url.slice(0, end);
		if (body.split(opener).length >= body.split(last).length) break;
		end--;
	}
	return url.slice(0, end);
}

/** A styled code line with every URL in it wrapped in an OSC 8 hyperlink, across its style changes. */
function linkUrls(line: string): string {
	if (!line.includes(":")) return line;
	const parts = pieces(line);
	let visible = "";
	const offsets: number[] = [];
	parts.forEach((part, index) => {
		if (part.escape) return;
		for (let i = 0; i < part.text.length; i++) offsets.push(index);
		visible += part.text;
	});
	const opens = new Map<number, string>();
	const closes = new Set<number>();
	for (const match of visible.matchAll(CODE_URL)) {
		const url = trimUrl(match[0]);
		if (!url.includes("://") || url.endsWith("://")) continue;
		opens.set(offsets[match.index]!, url);
		closes.add(offsets[match.index + url.length - 1]!);
	}
	if (opens.size === 0) return line;
	let out = "";
	parts.forEach((part, index) => {
		const url = opens.get(index);
		if (url !== undefined) out += `\x1b]8;;${url}\x07`;
		out += part.text;
		if (closes.has(index)) out += "\x1b]8;;\x07";
	});
	return out;
}

function renderQuote(r: Renderer, token: Tokens.Blockquote, width: number): StyledRow[] {
	const { styles, options } = r;
	const border = styles.quoteBorder(`${options.theme.symbols.symbol("md.quoteBorder") || "▏"} `);
	const borderWidth = visibleWidth(border);
	const ctx: InlineContext = { text: text => text, restore: stylePrefix(styles.quote) };
	const inner = renderBlocks(r, token.tokens, Math.max(1, width - borderWidth), ctx, false);
	return inner.map(row =>
		row.literal
			? row
			: {
					text: border + styles.quote(row.text),
					selection: offsetSelectionRow(row.selection, 0, borderWidth),
				},
	);
}

function renderDisplayMath(r: Renderer, latex: string, width: number, ctx: InlineContext): StyledRow[] {
	const rows = latexToBlock(latex, r.inline.latex);
	if (rows.length === 0) return wrapStyledRows(ctx.text(latexToUnicode(latex, r.inline.latex)), width);
	return rows.flatMap(row => wrapStyledRows(row, width));
}

function listMarker(token: Tokens.List, index: number): string {
	if (!token.ordered) return "- ";
	const start = token.start === "" ? 1 : token.start;
	return `${start + index}. `;
}

function renderList(r: Renderer, token: Tokens.List, width: number, ctx: InlineContext): StyledRow[] {
	const out: StyledRow[] = [];
	let nextTableId = 0;
	token.items.forEach((item, index) => {
		nextTableId = appendStyledRows(out, renderListItem(r, item, listMarker(token, index), width, ctx), nextTableId);
	});
	return out;
}

function renderListItem(
	r: Renderer,
	item: Tokens.ListItem,
	marker: string,
	width: number,
	ctx: InlineContext,
): StyledRow[] {
	let markerWidth = visibleWidth(marker);
	const out: StyledRow[] = [];
	let nextTableId = 0;
	let lead = r.styles.bullet(marker);
	if (markerWidth >= width) {
		// The marker alone fills the row: it gets a row of its own and the content goes under it.
		const cut = truncate(lead, width, "");
		out.push({ text: cut, selection: selectableSpanRow(0, trimmedEndCol(cut)) });
		lead = "";
		markerWidth = 0;
	}
	const indent = spaces(markerWidth);
	const checkbox = item.task ? `[${item.checked ? "x" : " "}] ` : "";
	let first = true;
	for (const child of item.tokens) {
		if (isBlank(child)) continue;
		let rows: StyledRow[];
		if (child.type === "list") {
			const nested = renderList(r, child as Tokens.List, Math.max(1, width - NESTED_LIST_INDENT), ctx);
			const pad = spaces(NESTED_LIST_INDENT);
			rows = prefixRows(
				nested,
				first ? lead + spaces(Math.max(0, NESTED_LIST_INDENT - markerWidth)) : pad,
				pad,
				first && lead.length > 0,
			);
		} else if (first && checkbox && (child.type === "text" || child.type === "paragraph")) {
			const hang = markerWidth + checkbox.length;
			rows = prefixRows(renderBlock(r, child, Math.max(1, width - hang), ctx), lead + checkbox, spaces(hang), true);
		} else {
			const content = renderBlock(r, child, Math.max(1, width - markerWidth), ctx);
			rows = prefixRows(content, first ? lead : indent, indent, first && lead.length > 0);
		}
		if (rows.length === 0) continue;
		nextTableId = appendStyledRows(out, rows, nextTableId);
		first = false;
	}
	if (first) {
		const text = lead + checkbox;
		out.push({ text, selection: selectableSpanRow(0, trimmedEndCol(text)) });
	}
	return out;
}

/** The innermost last block of a document (the last item's last block, a quote's last block). */
function lastLeaf(tokens: readonly Token[]): Token | undefined {
	for (let i = tokens.length - 1; i >= 0; i--) {
		const token = tokens[i]!;
		if (isBlank(token)) continue;
		if (token.type === "list") {
			const item = (token as Tokens.List).items.at(-1);
			return item ? (lastLeaf(item.tokens) ?? token) : token;
		}
		if (token.type === "blockquote") return lastLeaf((token as Tokens.Blockquote).tokens) ?? token;
		return token;
	}
	return undefined;
}

/** The renderer of top-level `tokens` (a whole document, or a part of one) under `options`. */
function createRenderer(tokens: readonly Token[], fullWidth: number, options: MarkdownOptions): Renderer {
	const colorful = options.colorful ?? true;
	const styles = markdownStyles(options.theme, colorful);
	const prose = proseContext(options.theme, options.textStyle);
	const latex: LatexOptions = { trueColor: options.theme.depth === "truecolor", italics: options.theme.italics };
	return {
		options,
		styles,
		inline: {
			styles,
			hyperlinks: options.hyperlinks ?? false,
			linkUrls: drawsLinkUrls(options),
			linkTarget: options.linkTarget,
			extensionLink: extensionLinkTest(options.linkSchemes ?? []),
			marks: options.marks,
			latex,
		},
		prose,
		header:
			colorful && options.textStyle
				? proseContext(
						options.theme,
						options.textStyle
							.split(" ")
							.filter(token => ATTRIBUTE_TOKENS[token])
							.join(" "),
					)
				: prose,
		growing: options.stream ? growingTable(tokens) : undefined,
		fence: options.stream ? streamingFence(tokens, options) : undefined,
		fullWidth,
	};
}

/**
 * Padded rows of top-level blocks of a streaming document, by the block's
 * source under a {@link blockKey}: a block renders the same wherever it sits
 * (the table still being written aside), so each frame of a growing answer
 * only renders the blocks that changed. Bounded by count and total size.
 */
const blockRows = new LRUCache<string, RenderedRows>({
	max: 2048,
	maxSize: 8 * 1024 * 1024,
	sizeCalculation: (entry, key) => {
		let size = key.length + entry.selection.length * 32;
		for (const row of entry.rows) size += row.length;
		return Math.max(1, size);
	},
});

const EMPTY_RENDERED: RenderedRows = { rows: [], selection: [] };

/**
 * Rows of top-level `tokens` (a whole document, or the settled head or the
 * tail after it), padded to the full width: `renderBlocks` + `padRows`.
 * With a `key` each block's rows come through {@link blockRows}, except the
 * last one when the part is `open` (the block being written changes every
 * frame: caching it would only evict blocks that recur).
 */
function renderPart(
	tokens: readonly Token[],
	inner: number,
	width: number,
	options: MarkdownOptions,
	key: string | undefined | readonly (string | undefined)[],
	open: boolean,
	stable?: { rows: number },
): RenderedRows {
	const r = createRenderer(tokens, width, options);
	const paddingX = options.paddingX ?? 0;
	const contentWidth = Math.max(1, inner);
	// The table still being written is part of the last block: its rows are not the source's alone.
	let uncachedAt = r.growing || open ? tokens.length - 1 : -1;
	while (uncachedAt >= 0 && isBlank(tokens[uncachedAt]!)) uncachedAt--;
	const out: string[] = [];
	const selection: SelectionRow[] = [];
	let nextTableId = 0;
	let blank: string | undefined;
	let previous: Token | undefined;
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i]!;
		if (isBlank(token)) {
			previous = token;
			continue;
		}
		// A reference definition draws nothing but still ends the block before it with a blank row.
		let rendered: RenderedRows;
		if (token.type === "def") rendered = EMPTY_RENDERED;
		else if ((typeof key === "object" ? key[i] : key) === undefined || i === uncachedAt) {
			rendered = renderTopBlock(r, token, contentWidth, width, paddingX);
		} else {
			const blockKey = `${typeof key === "object" ? key[i] : key}\0${token.raw}`;
			let cached = blockRows.get(blockKey);
			if (!cached) {
				cached = renderTopBlock(r, token, contentWidth, width, paddingX);
				blockRows.set(blockKey, cached);
			}
			rendered = cached;
		}
		if (rendered.rows.length === 0 && token.type !== "def") continue;
		// A list that interrupts a paragraph (no blank source line between them) follows it directly.
		const interrupts = previous?.type === "paragraph" && token.type === "list";
		if (out.length > 0 && !interrupts) {
			out.push((blank ??= spaces(width)));
			selection.push(BLANK_LINE_ROW);
		}
		const rowOffset = out.length;
		for (const row of rendered.rows) out.push(row);
		nextTableId = appendSelection(selection, rendered.selection, rowOffset, 0, nextTableId);
		previous = token;
	}
	if (stable) stable.rows = r.fence?.head ?? 0;
	return { rows: out, selection };
}

function growingTable(tokens: readonly Token[]): Renderer["growing"] {
	const leaf = lastLeaf(tokens);
	if (leaf?.type !== "table") return undefined;
	const table = leaf as Tokens.Table;
	const cell = growingTableCell(table.raw);
	return cell >= 0 ? { table, cell } : undefined;
}

/** Expand tabs and unify OSC 8 terminators, as the lexer must see the source; close open spans while streaming. */
function normalizeSource(source: string, stream: boolean): string {
	const tabbed = source.includes("\t") ? source.replaceAll("\t", "   ") : source;
	const unified = tabbed.includes("\x1b") ? tabbed.replace(/(\x1b\]8;[^\x07\x1b]*)\x1b\\/g, "$1\x07") : tabbed;
	return stream ? speculativeStreamingSource(unified) : unified;
}

/** Content rows padded to the full width: `paddingX` blank cells on the left (none for literal rows), spaces to the right edge. */
function padRows(rows: readonly StyledRow[], width: number, paddingX: number): RenderedRows {
	const left = spaces(paddingX);
	const out: string[] = [];
	const selection: SelectionRow[] = [];
	for (const row of rows) {
		const line = row.literal ? row.text : left + row.text;
		const free = width - visibleWidth(line);
		out.push(free >= 0 ? line + spaces(free) : truncate(line, width, ""));
		const shifted = row.literal ? row.selection : offsetSelectionRow(row.selection, 0, paddingX);
		selection.push(clipSelectionRow(shifted, width));
	}
	return { rows: out, selection };
}

/** Rows of a document still arriving, and how many of them later text can no longer change. */
export interface MarkdownFrame {
	readonly rows: readonly string[];
	/** Leading rows that stay as they are however the source grows (append-only output may retire them). */
	readonly stable: number;
	/** Per-row selection/copy metadata parallel to `rows`. */
	readonly selection?: readonly SelectionRow[];
}

/** Blocks that end on their own line: what follows them directly cannot pull them into another block. */
const SELF_TERMINATING: Readonly<Record<string, true>> = { heading: true, hr: true, math: true };

/**
 * How many leading top-level tokens are settled: everything before the last
 * block, when a blank line (or a block that ends itself) separates them and
 * no list before it could take a continuation item.
 */
function settledCount(tokens: readonly Token[], source: string): number {
	let last = tokens.length - 1;
	while (last >= 0 && tokens[last]!.type === "space") last--;
	if (last <= 0) return 0;
	// The head ends before the block being written, or before a display math opener left open: it pairs
	// with a closer arriving later, across blank lines.
	let cut = last;
	let next = 0;
	for (let i = 0; i < last; i++) {
		const token = tokens[i]!;
		if (token.type !== "math" && token.type !== "code" && OPEN_DISPLAY_MATH.test(token.raw)) {
			cut = i;
			break;
		}
		next += token.raw.length;
	}
	for (;;) {
		let settled = cut;
		while (settled > 0 && tokens[settled - 1]!.type === "space") settled--;
		if (settled === 0) return 0;
		const before = tokens[settled - 1]!;
		// A fence that interrupts a paragraph ends it as surely as a blank line.
		const separated =
			settled < cut ||
			SELF_TERMINATING[before.type] === true ||
			isClosedFence(before) ||
			(before.type === "paragraph" && opensFence(tokens[settled]));
		if (!separated) return 0;
		// What the block after the head (past the blank lines) may still turn into decides: a block it may
		// still join stays out of the head too.
		if (!joinsAt(before, source, next)) return settled;
		for (let i = settled - 1; i < cut; i++) next -= tokens[i]!.raw.length;
		cut = settled - 1;
	}
}

/**
 * Whether text from `next` on can still join the block `before` it, after
 * blank lines: a same-marker item or an indented line continues a list
 * (`1. a\n\n2`, then `2.`), an indented line continues indented code.
 */
function joinsAt(before: Token, source: string, next: number): boolean {
	if (before.type === "list")
		return !LIST_ENDED.test(source.slice(next, next + 1)) || listMayContinueAt(source, next, before.raw);
	if (before.type === "code" && (before as Tokens.Code).codeBlockStyle === "indented")
		return !INDENT_ENDED.test(source.slice(next, next + 4));
	return false;
}

/** A line whose text starts at column 0: appends can continue a list above it only with a marker. */
const LIST_ENDED = /^\S/;
/** A line whose text starts within three columns: appends cannot make it continue indented code. */
const INDENT_ENDED = /^ {0,3}\S/;
/** A display math opener at the start of a line (after quote or list indentation). */
const OPEN_DISPLAY_MATH = /(?:^|\n)[ \t>]*(?:\$\$|\\\[|\\begin\{)/;

function isClosedFence(token: Token): boolean {
	return token.type === "code" && /\n[ \t]*(?:`{3,}|~{3,})[ \t]*\n?$/.test(token.raw);
}

/** Rows of the settled heads of streaming documents, by prefix (see `renderMarkdownFrame`). */
const settledHeads = new LRUCache<string, RenderedRows>({ max: 64 });

/**
 * A cache key for blocks rendered under `options` at `width` with the
 * document's reference definitions `links`; undefined when options hold
 * callbacks.
 */
function blockKey(width: number, options: MarkdownOptions, links: string): string | undefined {
	if (options.linkTarget || options.marks) return undefined;
	return [
		themeCacheId(options.theme),
		width,
		widthEpoch(),
		options.paddingX ?? 0,
		options.colorful ?? true,
		options.hyperlinks ?? false,
		drawsLinkUrls(options),
		options.textSizing ?? false,
		options.mermaid ?? true,
		options.codeFrame ?? false,
		options.textStyle ?? "",
		options.codeIndent ?? 2,
		options.linkSchemes?.join(",") ?? "",
		links,
	].join("|");
}

/** Whether named links draw their ` (href)` suffix: always without OSC 8, where the label alone loses the target. */
function drawsLinkUrls(options: MarkdownOptions): boolean {
	return options.linkUrls !== false || options.hyperlinks !== true;
}

/** The reference definitions of a lexed document, as a key part ("" when there are none). */
function linksKey(tokens: TokensList): string {
	for (const _ in tokens.links) return JSON.stringify(tokens.links);
	return "";
}

/**
 * A streaming document's settled head, lexed once: the leading top-level
 * tokens that text appended to the document can no longer change
 * ({@link settledCount}). A later frame whose source extends this frame's
 * lexes only what follows the head; the result equals lexing it whole, since
 * the head's tokens are final and every block tokenizer reads only the text
 * from its own start. Two things read across that boundary and keep a head
 * from being kept: reference definitions (they resolve links document-wide)
 * and display math or bare environments (an opener in the head pairs with a
 * closer arriving later).
 */
interface StreamHead {
	/** Source of the stream's latest frame; the next frame reuses the head only when it extends it. */
	source: string;
	/** Concatenated raws of `tokens`: a prefix of every later frame's normalized source. */
	prefix: string;
	tokens: readonly Token[];
}

/** Recent stream heads, most recent first (one per document streaming at once). */
const streamHeads: StreamHead[] = [];
const STREAM_HEADS = 8;
/** What makes a head's tokens depend on text after it: display math openers, bare environments. */
const CROSS_BLOCK = /\$\$|\\\[|\\begin\{/;

/** Tokens of a streaming frame, through the head of an earlier frame `source` extends. */
function lexStream(source: string, normalized: string): { tokens: Token[]; links: string; head?: StreamHead } {
	for (let i = 0; i < streamHeads.length; i++) {
		const head = streamHeads[i]!;
		if (!source.startsWith(head.source) || !normalized.startsWith(head.prefix)) continue;
		const tail = lexMarkdown(normalized.slice(head.prefix.length));
		if (linksKey(tail) !== "") {
			// A definition resolves links document-wide from now on: this stream lexes whole.
			streamHeads.splice(i, 1);
			break;
		}
		if (i > 0) {
			streamHeads.splice(i, 1);
			streamHeads.unshift(head);
		}
		return { tokens: head.tokens.concat(tail), links: "", head };
	}
	const tokens = lexMarkdown(normalized);
	return { tokens, links: linksKey(tokens) };
}

/**
 * Remember the settled head of a streaming frame for the frames after it.
 * {@link settledCount} can call a head settled that the last block, still
 * being written, joins later: a list it asks about where the blank rows
 * before that block start (`1. a\n\n7`, then `7.`), a list or indented code
 * that an indented line continues (`- a\n\n    `, then `    b`). Such a head
 * is not kept; the frames after it lex from the last head kept.
 */
function keepStreamHead(
	source: string,
	tokens: readonly Token[],
	settled: number,
	links: string,
	head: StreamHead | undefined,
): StreamHead | undefined {
	if (links !== "" || source.includes("\r")) return undefined;
	const kept = head?.tokens.length ?? 0;
	if (settled > kept) {
		let added = "";
		for (let i = kept; i < settled; i++) added += tokens[i]!.raw;
		if (!CROSS_BLOCK.test(added)) {
			const prefix = (head?.prefix ?? "") + added;
			if (head) {
				head.prefix = prefix;
				head.tokens = tokens.slice(0, settled);
			} else {
				head = { source, prefix, tokens: tokens.slice(0, settled) };
				streamHeads.unshift(head);
				if (streamHeads.length > STREAM_HEADS) streamHeads.pop();
			}
		}
	}
	if (head) head.source = source;
	return head;
}

/**
 * Rows of a settled head in a document that defines references: each block resolves them against the
 * definitions before it ({@link lexWithPriorDefinitions}), cached per block under those definitions.
 */
function renderPriorDefinitions(
	blocks: readonly Token[],
	from: number,
	inner: number,
	width: number,
	options: MarkdownOptions,
	open: boolean,
	stable?: { rows: number },
): RenderedRows {
	const lexed = lexWithPriorDefinitions(blocks, from);
	const keys = new Map<string, string | undefined>();
	const blockKeys = lexed.keys.map(links => {
		if (!keys.has(links)) keys.set(links, blockKey(width, options, links));
		return keys.get(links);
	});
	return renderPart(lexed.tokens, inner, width, options, blockKeys, open, stable);
}

/** Rows of `source` at `width`, padded to the full width. Empty or blank sources have no rows. */
export function renderMarkdown(source: string, width: number, options: MarkdownOptions): string[] {
	return [...renderMarkdownFrame(source, width, options).rows];
}

/** `options` with the host's look where they leave `colorful`, `mermaid`, `linkUrls` or `codeFrame` unset. */
function withHostLook(options: MarkdownOptions): MarkdownOptions {
	if (
		options.colorful !== undefined &&
		options.mermaid !== undefined &&
		options.linkUrls !== undefined &&
		options.codeFrame !== undefined
	)
		return options;
	const look = markdownLook();
	return {
		...options,
		colorful: options.colorful ?? look.colorful,
		mermaid: options.mermaid ?? look.mermaid,
		linkUrls: options.linkUrls ?? look.linkUrls,
		codeFrame: options.codeFrame ?? look.codeFrame,
	};
}

/**
 * Rows of `source` at `width` and the stable prefix among them: the rows of
 * every block before the last one being written (and the blank row after
 * them), plus the top padding, plus the finished lines when that last block
 * is a fenced code block ({@link streamingFence}). With `stream` off nothing is
 * stable: the caller owns the whole document.
 */
export function renderMarkdownFrame(source: string, width: number, given: MarkdownOptions): MarkdownFrame {
	if (!source.trim()) return { rows: [], stable: 0 };
	const options = withHostLook(given);
	const stream = options.stream ?? false;
	const normalized = normalizeSource(source, stream);
	const inner = Math.max(1, width - 2 * (options.paddingX ?? 0));
	const paddingY = options.paddingY ?? 0;
	if (!stream) {
		const tokens = lexMarkdown(repairOrphanClosingFence(normalized));
		const key = blockKey(width, options, linksKey(tokens));
		const rendered = renderPart(tokens, inner, width, options, key, false);
		const padded = paddingY > 0 ? padVertically(rendered, width, paddingY) : rendered;
		return { rows: padded.rows, stable: 0, selection: padded.selection };
	}
	const lexed = lexStream(source, normalized);
	const tokens = lexed.tokens;
	const settled = settledCount(tokens, normalized);
	const head = keepStreamHead(source, tokens, settled, lexed.links, lexed.head);
	const key = blockKey(width, options, lexed.links);
	// With reference definitions every block resolves them against the ones before it, the open tail
	// too: rows are a function of the source up to them, whatever the settled count is.
	const defined = lexed.links !== "";
	if (settled === 0) {
		const fence = { rows: 0 };
		const rendered = defined
			? renderPriorDefinitions(tokens, 0, inner, width, options, true, fence)
			: renderPart(tokens, inner, width, options, key, true, fence);
		const padded = paddingY > 0 ? padVertically(rendered, width, paddingY) : rendered;
		return {
			rows: padded.rows,
			stable: fence.rows > 0 ? paddingY + fence.rows : 0,
			selection: padded.selection,
		};
	}
	// Rows of a settled head are a function of its source alone (each block resolves reference links
	// against the definitions before it), so they never change as the document grows: the terminal may
	// already hold them in history. Drawn once per prefix, options and width.
	let headRendered: RenderedRows | undefined;
	const headKey = blockKey(width, options, "");
	let settledKey: string | undefined;
	if (headKey !== undefined) {
		let prefix = head?.tokens.length === settled ? head.prefix : undefined;
		if (prefix === undefined) {
			prefix = "";
			for (let i = 0; i < settled; i++) prefix += tokens[i]!.raw;
		}
		settledKey = `${headKey}|${Bun.hash(prefix).toString(36)}|${prefix.length}`;
		headRendered = settledHeads.get(settledKey);
	}
	if (!headRendered) {
		headRendered =
			lexed.links === ""
				? renderPart(tokens.slice(0, settled), inner, width, options, key, false)
				: renderPriorDefinitions(tokens.slice(0, settled), 0, inner, width, options, false);
		if (settledKey !== undefined) settledHeads.set(settledKey, headRendered);
	}
	const fence = { rows: 0 };
	const tailRendered = defined
		? renderPriorDefinitions(tokens, settled, inner, width, options, true, fence)
		: renderPart(tokens.slice(settled), inner, width, options, key, true, fence);
	const separator = headRendered.rows.length > 0 && tailRendered.rows.length > 0;
	const rows: string[] = [];
	const selection: SelectionRow[] = [];
	const blankPad = spaces(width);
	for (let i = 0; i < paddingY; i++) {
		rows.push(blankPad);
		selection.push(DECORATIVE_ROW);
	}
	const headOffset = rows.length;
	for (const row of headRendered.rows) rows.push(row);
	let nextTableId = appendSelection(selection, headRendered.selection, headOffset, 0, 0);
	const stable = rows.length + (separator ? 1 : 0) + fence.rows;
	if (separator) {
		rows.push(blankPad);
		selection.push(BLANK_LINE_ROW);
	}
	const tailOffset = rows.length;
	for (const row of tailRendered.rows) rows.push(row);
	nextTableId = appendSelection(selection, tailRendered.selection, tailOffset, 0, nextTableId);
	for (let i = 0; i < paddingY; i++) {
		rows.push(blankPad);
		selection.push(DECORATIVE_ROW);
	}
	void nextTableId;
	return { rows, stable, selection };
}

/** `rendered` between `count` decorative blank rows above and below. */
function padVertically(rendered: RenderedRows, width: number, count: number): RenderedRows {
	const rows: string[] = [];
	const selection: SelectionRow[] = [];
	const blankPad = spaces(width);
	for (let i = 0; i < count; i++) {
		rows.push(blankPad);
		selection.push(DECORATIVE_ROW);
	}
	for (const row of rendered.rows) rows.push(row);
	appendSelection(selection, rendered.selection, count, 0, 0);
	for (let i = 0; i < count; i++) {
		rows.push(blankPad);
		selection.push(DECORATIVE_ROW);
	}
	return { rows, selection };
}
