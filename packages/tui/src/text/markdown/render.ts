/**
 * Markdown → terminal rows at a width under a theme.
 *
 * Blocks are separated by one blank row (none inside list items); paragraphs
 * keep the source's line breaks; code fences keep their fence lines; lists
 * hang wrapped rows under the item text; quotes draw a border and the quote
 * style; tables are fitted grids; display math is typeset in rows. Rich
 * blocks are emulated: callouts draw a toned bar, folds stay open, tab groups
 * flatten into labelled panels, columns sit side by side when they fit. With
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
import { padTo, pieces, spaces, truncate, visibleWidth, widthEpoch } from "../width";
import { FORMATTING_TAGS, type InlineContext, type InlineEnvironment, PLAIN_CONTEXT, renderInline } from "./inline";
import {
	DIRECTIVES,
	type DirectiveName,
	type DirectiveToken,
	isDirective,
	lexInline,
	lexMarkdown,
	lexWithPriorDefinitions,
	type MathToken,
	type RichTone,
	type RuleToken,
	type Token,
	type Tokens,
	type TokensList,
} from "./lexer";
import { type DiffLine, diffSections, isDiffLanguage } from "./diff-fence";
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
/** Cells a fold's body is indented by under its summary. */
const FOLD_INDENT = 2;
/** Blank cells between columns drawn side by side. */
const COLUMN_GUTTER = 2;
/** Narrowest a column draws side by side; narrower columns stack. */
const MIN_COLUMN_WIDTH = 30;
/** Narrowest a card's box draws, however little it holds. */
const MIN_CARD_WIDTH = 20;
/** Ends every style a column's row left open, so none paints the gutter or the next column. */
const SGR_RESET = "\x1b[0m";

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
		case "directive":
			return renderDirective(r, token as unknown as DirectiveToken, width, ctx);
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
	switch (token.depth) {
		case 1:
			return color(styles.bold(styles.underline(inner)));
		case 2:
			return color(styles.bold(inner));
		case 3:
			return color(styles.bold(styles.italic(inner)));
		case 4:
			return color(styles.italic(inner));
		case 5:
			return styles.faint(color(styles.bold(inner)));
		default:
			return styles.faint(color(styles.italic(inner)));
	}
}

/** Inline content drawn in `style`, which re-opens after a nested styled run closed. */
function styledInline(r: Renderer, tokens: readonly Token[], style: (text: string) => string): string {
	return style(renderInline(r.inline, tokens, { text: text => text, restore: stylePrefix(style) }));
}

function renderDirective(r: Renderer, token: DirectiveToken, width: number, ctx: InlineContext): StyledRow[] {
	switch (DIRECTIVES[token.name].kind) {
		case "callout":
			return renderCallout(r, token, width, ctx);
		case "fold":
			return renderFold(r, token, width, ctx);
		case "tabs":
			return renderTabs(r, token, "tab", width, ctx);
		case "columns":
			return renderColumns(r, token, "column", width, ctx);
		// A `tab` or `column` outside a group body is lexed into an implicit group; inside one, its group draws it.
		case "tab":
			return renderTabs(r, token, undefined, width, ctx);
		case "column":
			return renderColumns(r, token, undefined, width, ctx);
		case "cards":
			return renderCards(r, token, "card", width, ctx);
		case "card":
			return renderCards(r, token, undefined, width, ctx);
		case "steps":
		case "stats":
		case "tree":
			return renderListBlock(r, token, width, ctx);
	}
}

/** A toned bar on every row; the first row the kind's icon and its title (or label) in bold, the body after it. */
function renderCallout(r: Renderer, token: DirectiveToken, width: number, ctx: InlineContext): StyledRow[] {
	const { styles, options } = r;
	const spec = DIRECTIVES[token.name];
	const tone = (text: string): string => styles.tone(spec.tone, text);
	const headStyle = (text: string): string => tone(styles.bold(text));
	const bar = tone(`${options.theme.symbols.symbol("md.calloutBar") || "┃"} `);
	const inner = Math.max(1, width - visibleWidth(bar));
	const icon = options.theme.symbols.symbol(`md.${token.name}`);
	const label = token.title ? styledInline(r, token.titleTokens, headStyle) : headStyle(spec.label);
	const rows: StyledRow[] = wrapStyledRows(icon ? `${headStyle(icon)} ${label}` : label, inner);
	appendStyledRows(rows, renderBlocks(r, token.tokens, inner, ctx, false), 0);
	return prefixRows(rows, bar, bar);
}

/** Always open: `▾ Summary` in bold, then the body indented under it. */
function renderFold(r: Renderer, token: DirectiveToken, width: number, ctx: InlineContext): StyledRow[] {
	const { styles, options } = r;
	const chevron = options.theme.symbols.symbol("md.fold") || "▾";
	const summary = token.title
		? styledInline(r, token.titleTokens, styles.bold)
		: styles.bold(DIRECTIVES.details.label);
	const rows: StyledRow[] = wrapStyledRows(`${styles.bold(chevron)} ${summary}`, width);
	const body = renderBlocks(r, token.tokens, Math.max(1, width - FOLD_INDENT), ctx, false);
	const pad = spaces(FOLD_INDENT);
	appendStyledRows(rows, prefixRows(body, pad, pad), 0);
	return rows;
}

/** One tab or column of a group: the member block and the blocks of the group's body that join it. */
interface Panel {
	readonly member: DirectiveToken;
	readonly blocks: Token[];
}

/**
 * The panels of a group: each `member` child with the blocks after it (blocks
 * before the first join the first). A lone member (`member` undefined) is a
 * group of one. Undefined when the body holds no member.
 */
function groupPanels(token: DirectiveToken, member: DirectiveName | undefined): Panel[] | undefined {
	if (member === undefined) return [{ member: token, blocks: token.tokens }];
	const panels: Panel[] = [];
	const leading: Token[] = [];
	for (const child of token.tokens) {
		if (isDirective(child) && child.name === member) panels.push({ member: child, blocks: child.tokens.slice() });
		else if (panels.length > 0) panels[panels.length - 1]!.blocks.push(child);
		else leading.push(child);
	}
	if (panels.length === 0) return undefined;
	if (leading.length > 0) panels[0]!.blocks.unshift(...leading);
	return panels;
}

/** A panel's head row: its label as a chip; undefined for an untitled column. */
function panelHead(r: Renderer, panel: Panel, index: number): string | undefined {
	const { chip } = r.styles;
	if (panel.member.title) {
		return chip(
			` ${renderInline(r.inline, panel.member.titleTokens, { text: text => text, restore: stylePrefix(chip) })} `,
		);
	}
	return panel.member.name === "tab" ? chip(` Tab ${index + 1} `) : undefined;
}

/** Flattened: every panel in source order under its label. */
function renderTabs(
	r: Renderer,
	token: DirectiveToken,
	member: DirectiveName | undefined,
	width: number,
	ctx: InlineContext,
): StyledRow[] {
	const panels = groupPanels(token, member);
	if (!panels) return renderBlocks(r, token.tokens, width, ctx, false);
	const out: StyledRow[] = [];
	let nextTableId = 0;
	panels.forEach((panel, index) => {
		if (index > 0) out.push({ text: "", selection: BLANK_LINE_ROW });
		const head = panelHead(r, panel, index);
		if (head !== undefined) out.push(...wrapStyledRows(head, width));
		nextTableId = appendStyledRows(out, renderBlocks(r, panel.blocks, width, ctx, false), nextTableId);
	});
	return out;
}

/**
 * Side by side when every column gets {@link MIN_COLUMN_WIDTH} cells beside
 * {@link COLUMN_GUTTER}-cell gutters, rows padded by visible width; otherwise
 * stacked like flattened tabs.
 */
function renderColumns(
	r: Renderer,
	token: DirectiveToken,
	member: DirectiveName | undefined,
	width: number,
	ctx: InlineContext,
): StyledRow[] {
	const panels = groupPanels(token, member);
	if (!panels) return renderBlocks(r, token.tokens, width, ctx, false);
	const count = panels.length;
	const columnWidth = Math.floor((width - COLUMN_GUTTER * (count - 1)) / count);
	if (count === 1 || columnWidth < MIN_COLUMN_WIDTH) return renderTabs(r, token, member, width, ctx);
	const inColumn = boxedRenderer(r);
	const titled = panels.some(panel => panel.member.title !== "");
	const cells = panels.map((panel, index) => {
		const rows: StyledRow[] = [];
		if (titled) rows.push(...wrapStyledRows(panelHead(r, panel, index) ?? "", columnWidth));
		appendStyledRows(rows, renderBlocks(inColumn, panel.blocks, columnWidth, ctx, false), 0);
		return rows;
	});
	return sideBySide(cells, columnWidth);
}

/** The renderer of blocks drawn beside others or inside a box: literal code rows (column 0 of the full row) take their indented form. */
function boxedRenderer(r: Renderer): Renderer {
	return r.options.codeIndent === 0 ? { ...r, options: { ...r.options, codeIndent: 2 } } : r;
}

/** Rows of `cells` side by side, each but the last padded to `cellWidth` and its styles ended, {@link COLUMN_GUTTER} apart. */
function sideBySide(cells: readonly (readonly StyledRow[])[], cellWidth: number): StyledRow[] {
	let height = 0;
	for (const rows of cells) height = Math.max(height, rows.length);
	const gutter = spaces(COLUMN_GUTTER);
	const multiCol = cells.length > 1;
	const tableOffsets: number[] = [];
	let nextTableId = 0;
	for (const rows of cells) {
		tableOffsets.push(nextTableId);
		let maxId = nextTableId - 1;
		for (const row of rows) {
			for (const seg of row.selection.segments) {
				if (seg.table && seg.table.tableId + nextTableId > maxId) maxId = seg.table.tableId + nextTableId;
			}
		}
		nextTableId = maxId + 1;
	}
	const out: StyledRow[] = [];
	for (let line = 0; line < height; line++) {
		let text = "";
		const segments = [];
		let hasBlank = false;
		let colOffset = 0;
		for (let index = 0; index < cells.length; index++) {
			const cellRow = cells[index]![line];
			const cellText = cellRow?.text ?? "";
			const isLast = index === cells.length - 1;
			if (cellRow) {
				const retained =
					isLast || visibleWidth(cellText) <= cellWidth
						? cellWidth
						: visibleWidth(truncate(cellText, cellWidth, "", false));
				const clipped = isLast ? cellRow.selection : clipSelectionRow(cellRow.selection, retained);
				if (clipped.blank) hasBlank = true;
				const shifted = offsetSelectionRow(clipped, 0, colOffset, tableOffsets[index]!);
				for (const seg of shifted.segments) {
					segments.push(
						multiCol && !seg.table && seg.join !== "newline" ? { ...seg, join: "newline" as const } : seg,
					);
				}
			}
			if (isLast) {
				text += cellText;
			} else {
				const fitted = padTo(cellText, cellWidth);
				text += (fitted.includes("\x1b") ? fitted + SGR_RESET : fitted) + gutter;
				colOffset += cellWidth + COLUMN_GUTTER;
			}
		}
		const selection: SelectionRow = segments.length > 0 ? { segments } : hasBlank ? BLANK_LINE_ROW : DECORATIVE_ROW;
		out.push({ text, selection });
	}
	return out;
}

/**
 * Cards in rounded boxes, the title in the top border: two per row when each
 * box gets {@link MIN_COLUMN_WIDTH} cells beside a {@link COLUMN_GUTTER}-cell
 * gutter, otherwise stacked. Every box of a group is as wide as the group's
 * widest content needs (at least {@link MIN_CARD_WIDTH}), up to what the
 * layout leaves it: short cards stay compact instead of stretching across the row.
 */
function renderCards(
	r: Renderer,
	token: DirectiveToken,
	member: DirectiveName | undefined,
	width: number,
	ctx: InlineContext,
): StyledRow[] {
	const panels = groupPanels(token, member);
	if (!panels) return renderBlocks(r, token.tokens, width, ctx, false);
	const { styles } = r;
	const pairWidth = Math.floor((width - COLUMN_GUTTER) / 2);
	const perRow = panels.length > 1 && pairWidth >= MIN_COLUMN_WIDTH ? 2 : 1;
	const limit = perRow === 2 ? pairWidth : width;
	const inColumn = boxedRenderer(r);
	const titleStyle = (text: string): string => styles.tone("accent", styles.bold(text));
	let natural = MIN_CARD_WIDTH;
	const cards = panels.map(panel => {
		const body = renderBlocks(inColumn, panel.blocks, Math.max(1, limit - 4), ctx, false);
		const title = panel.member.title ? styledInline(r, panel.member.titleTokens, titleStyle) : "";
		for (const row of body) natural = Math.max(natural, visibleWidth(row.text) + 4);
		if (title) natural = Math.max(natural, visibleWidth(title) + 6);
		return { title, body };
	});
	const boxWidth = Math.min(limit, natural);
	const boxes = cards.map(card => cardBox(r, card.title, card.body, boxWidth));
	const out: StyledRow[] = [];
	let nextTableId = 0;
	for (let index = 0; index < boxes.length; index += perRow) {
		if (index > 0) out.push({ text: "", selection: BLANK_LINE_ROW });
		const row = boxes.slice(index, index + perRow);
		let height = 0;
		for (const box of row) height = Math.max(height, box.body.length);
		const cells = row.map(box => {
			const rows: StyledRow[] = [box.top, ...box.body];
			while (rows.length <= height) rows.push(box.blank);
			rows.push(box.bottom);
			return rows;
		});
		nextTableId = appendStyledRows(out, sideBySide(cells, boxWidth), nextTableId);
	}
	return out;
}

/** A card's box `width` cells wide: its top border (with the styled `title`), body rows, an empty body row, and bottom border. */
function cardBox(
	r: Renderer,
	title: string,
	rows: readonly StyledRow[],
	width: number,
): { top: StyledRow; body: StyledRow[]; blank: StyledRow; bottom: StyledRow } {
	const { styles, options } = r;
	const box = options.theme.symbols.box;
	const span = Math.max(0, width - 2);
	const inner = Math.max(1, width - 4);
	const side = styles.dim(box.vertical);
	const sideOffset = visibleWidth(box.vertical) + 1;
	const lineText = (text: string): string => {
		const fitted = padTo(text, inner);
		return `${side} ${fitted.includes("\x1b") ? fitted + SGR_RESET : fitted} ${side}`;
	};
	let top: StyledRow = {
		text: styles.dim(`${box.topLeft}${box.horizontal.repeat(span)}${box.topRight}`),
		selection: DECORATIVE_ROW,
	};
	if (title && width >= 7) {
		// `╭─ Title ─╮`: at least one rule cell after the title.
		const fitted = truncate(title, width - 6, "…");
		const rest = width - 5 - visibleWidth(fitted);
		const lead = `${box.topLeft}${box.horizontal}`;
		const titleStart = visibleWidth(lead) + 1;
		top = {
			text: `${styles.dim(lead)} ${fitted}${SGR_RESET} ${styles.dim(`${box.horizontal.repeat(rest)}${box.topRight}`)}`,
			selection: selectableSpanRow(titleStart, titleStart + trimmedEndCol(fitted)),
		};
	}
	return {
		top,
		body: rows.map(row => ({
			text: lineText(row.text),
			selection: offsetSelectionRow(clipSelectionRow(row.selection, inner), 1, sideOffset),
		})),
		blank: { text: lineText(""), selection: DECORATIVE_ROW },
		bottom: {
			text: styles.dim(`${box.bottomLeft}${box.horizontal.repeat(span)}${box.bottomRight}`),
			selection: DECORATIVE_ROW,
		},
	};
}

/**
 * `steps`, `stats` and `tree`: each list directly in the body drawn as the
 * block's steps, tiles or nodes; other blocks as usual, in source order.
 */
function renderListBlock(r: Renderer, token: DirectiveToken, width: number, ctx: InlineContext): StyledRow[] {
	const out: StyledRow[] = [];
	// Steps are numbered through the whole block.
	let total = 0;
	if (token.name === "steps") {
		for (const child of token.tokens) if (child.type === "list") total += (child as Tokens.List).items.length;
	}
	let number = 0;
	let nextTableId = 0;
	for (const child of token.tokens) {
		if (isBlank(child)) continue;
		let rows: StyledRow[];
		if (child.type !== "list") rows = renderBlock(r, child, width, ctx);
		else if (token.name === "steps") {
			const items = (child as Tokens.List).items;
			rows = renderSteps(r, items, number, total, width, ctx);
			number += items.length;
		} else if (token.name === "stats") rows = renderStats(r, child as Tokens.List, width);
		else rows = renderTree(r, child as Tokens.List, "", width, ctx);
		if (rows.length === 0) continue;
		if (out.length > 0) out.push({ text: "", selection: BLANK_LINE_ROW });
		nextTableId = appendStyledRows(out, rows, nextTableId);
	}
	return out;
}

type StepStatus = "done" | "failed" | "pending";

const STEP_MARKER = /^(✓|✔|\[[xX]\]|✗|✘|\[!\]|○|\[ \])\s+/;
const STEP_STATUS: Readonly<Record<string, StepStatus>> = {
	"✓": "done",
	"✔": "done",
	"[x]": "done",
	"[X]": "done",
	"✗": "failed",
	"✘": "failed",
	"[!]": "failed",
	"○": "pending",
	"[ ]": "pending",
};

/** A step's status and its blocks without the status marker (a GFM task box counts as one). */
function stepOf(item: Tokens.ListItem): { status: StepStatus; blocks: Token[] } {
	if (item.task) return { status: item.checked ? "done" : "pending", blocks: item.tokens };
	const index = item.tokens.findIndex(child => !isBlank(child));
	const first = item.tokens[index] as Tokens.Text | Tokens.Paragraph | undefined;
	const lead = first?.tokens?.[0];
	const marker = lead?.type === "text" ? STEP_MARKER.exec((lead as Tokens.Text).text) : null;
	if (!first || !lead || !marker) return { status: "pending", blocks: item.tokens };
	const text = lead as Tokens.Text;
	const length = marker[0].length;
	const stripped: Tokens.Text = {
		...text,
		text: text.text.slice(length),
		raw: text.raw.startsWith(marker[0]) ? text.raw.slice(length) : text.raw,
	};
	const blocks = item.tokens.slice();
	blocks[index] = { ...first, tokens: [stripped, ...first.tokens!.slice(1)] } as Token;
	return { status: STEP_STATUS[marker[1]!]!, blocks };
}

const STEP_LOOK: Readonly<
	Record<StepStatus, { readonly symbol: string; readonly fallback: string; readonly tone: RichTone | "muted" }>
> = {
	done: { symbol: "md.stepDone", fallback: "✓", tone: "success" },
	failed: { symbol: "md.stepFailed", fallback: "✗", tone: "error" },
	pending: { symbol: "md.stepPending", fallback: "○", tone: "muted" },
};

/**
 * Steps numbered from `start + 1`: the status glyph and number in the status's
 * tone, then the content; continuation rows hang under it, a dim connector in
 * the gutter leading to the next step.
 */
function renderSteps(
	r: Renderer,
	items: readonly Tokens.ListItem[],
	start: number,
	total: number,
	width: number,
	ctx: InlineContext,
): StyledRow[] {
	const { styles, options } = r;
	const digits = String(total).length;
	const connector = styles.dim(options.theme.symbols.symbol("md.vertical") || "│");
	const out: StyledRow[] = [];
	let nextTableId = 0;
	items.forEach((item, index) => {
		const number = start + index + 1;
		const { status, blocks } = stepOf(item);
		const look = STEP_LOOK[status];
		const tone = (text: string): string =>
			look.tone === "muted" ? styles.muted(text) : styles.tone(look.tone, text);
		const glyph = options.theme.symbols.symbol(look.symbol) || look.fallback;
		const head = `${tone(`${glyph} ${String(number).padStart(digits)}.`)} `;
		const gutter = visibleWidth(head);
		const rows = renderBlocks(r, blocks, Math.max(1, width - gutter), ctx, true);
		const hang = (number < total ? connector : " ") + spaces(gutter - 1);
		nextTableId = appendStyledRows(
			out,
			rows.length > 0
				? prefixRows(rows, head, hang, true)
				: [{ text: head, selection: selectableSpanRow(0, trimmedEndCol(head)) }],
			nextTableId,
		);
	});
	return out;
}

/** Plain text of inline tokens (what a stat's numbers and a tree node's `/` are read from). */
function inlinePlain(tokens: readonly Token[]): string {
	let text = "";
	for (const token of tokens) {
		const nested = (token as Tokens.Generic).tokens;
		if (Array.isArray(nested) && token.type !== "text") text += inlinePlain(nested);
		else text += typeof (token as Tokens.Generic).text === "string" ? (token as Tokens.Generic).text : token.raw;
	}
	return text;
}

/** A stat's value as a number and its units (the trimmed rest). */
const STAT_NUMBER = /^([-+]?\d+(?:\.\d+)?)(.*)$/s;

/**
 * The change from `before` to `after` in percent, rounded: only when both
 * start with a number, their units match and `before` is not 0; undefined
 * when it rounds to 0.
 */
function statDelta(before: string, after: string): number | undefined {
	const from = STAT_NUMBER.exec(before.trim());
	const to = STAT_NUMBER.exec(after.trim());
	if (!from || !to || from[2]!.trim() !== to[2]!.trim()) return undefined;
	const base = Number(from[1]);
	if (base === 0) return undefined;
	const pct = Math.round(((Number(to[1]) - base) / base) * 100);
	return pct === 0 ? undefined : pct;
}

/** One tile: `before → **after** (delta) label`, the value alone without an arrow. */
function statTile(r: Renderer, item: Tokens.ListItem): string {
	const { styles, options } = r;
	const source = item.text.replace(/\s*\n\s*/g, " ").trim();
	const cut = source.lastIndexOf(" · ");
	const value = cut < 0 ? source : source.slice(0, cut);
	const label = cut < 0 ? "" : source.slice(cut + 3);
	const arrow = /\s(?:→|->)\s/.exec(value);
	const draw = (text: string, style: (text: string) => string): string => styledInline(r, lexInline(text), style);
	const parts: string[] = [];
	if (arrow) {
		const before = lexInline(value.slice(0, arrow.index));
		const after = lexInline(value.slice(arrow.index + arrow[0].length));
		parts.push(styledInline(r, before, styles.dim));
		parts.push(styles.dim(options.theme.symbols.symbol("md.arrow") || "→"));
		parts.push(styledInline(r, after, styles.bold));
		const delta = statDelta(inlinePlain(before), inlinePlain(after));
		if (delta !== undefined) {
			const minus = options.theme.symbols.symbol("md.minus") || "−";
			parts.push(styles.dim(`(${delta < 0 ? minus : "+"}${Math.abs(delta)}%)`));
		}
	} else parts.push(draw(value, styles.bold));
	if (label) parts.push(draw(label, styles.muted));
	return parts.join(" ");
}

/** Stat tiles in rows `width` wide, separated by a dim ` │ `, wrapping by whole tiles. */
function renderStats(r: Renderer, list: Tokens.List, width: number): StyledRow[] {
	const { styles, options } = r;
	const separator = styles.dim(` ${options.theme.symbols.symbol("md.vertical") || "│"} `);
	const separatorWidth = visibleWidth(separator);
	const out: StyledRow[] = [];
	let row = "";
	let rowWidth = 0;
	for (const item of list.items) {
		const tile = statTile(r, item);
		const tileWidth = visibleWidth(tile);
		if (row !== "" && rowWidth + separatorWidth + tileWidth <= width) {
			row += separator + tile;
			rowWidth += separatorWidth + tileWidth;
			continue;
		}
		if (row !== "") out.push({ text: row, selection: selectableSpanRow(0, trimmedEndCol(row)) });
		row = "";
		rowWidth = 0;
		if (tileWidth > width) out.push(...wrapStyledRows(tile, width));
		else {
			row = tile;
			rowWidth = tileWidth;
		}
	}
	if (row !== "") out.push({ text: row, selection: selectableSpanRow(0, trimmedEndCol(row)) });
	return out;
}

/**
 * Tree nodes under `prefix`: `├── ` before each node and `└── ` before the
 * last, `│   ` (blank under the last) before what hangs under a node: its
 * label's wrapped rows, its other blocks and its children. A directory (a
 * label ending in `/`, or a node with children) is bold in the accent tone.
 */
function renderTree(r: Renderer, list: Tokens.List, prefix: string, width: number, ctx: InlineContext): StyledRow[] {
	const { styles, options } = r;
	const { symbols } = options.theme;
	const vertical = symbols.symbol("md.vertical") || "│";
	const prefixWidth = visibleWidth(prefix);
	const inner = Math.max(1, width - prefixWidth - 4);
	const out: StyledRow[] = [];
	let nextTableId = 0;
	list.items.forEach((item, index) => {
		const last = index === list.items.length - 1;
		const branch = styles.dim(`${symbols.symbol(last ? "md.treeLast" : "md.treeBranch") || (last ? "└──" : "├──")} `);
		const under = prefix + (last ? spaces(4) : `${styles.dim(vertical)}${spaces(3)}`);
		const children: Tokens.List[] = [];
		const others: Token[] = [];
		let label: readonly Token[] | undefined;
		for (const child of item.tokens) {
			if (isBlank(child)) continue;
			if (child.type === "list") children.push(child as Tokens.List);
			else if (label === undefined && (child.type === "text" || child.type === "paragraph"))
				label = (child as Tokens.Text).tokens ?? [];
			else others.push(child);
		}
		const directory = children.length > 0 || (label !== undefined && inlinePlain(label).trimEnd().endsWith("/"));
		const drawn = label
			? directory
				? styledInline(r, label, text => styles.tone("accent", styles.bold(text)))
				: renderInline(r.inline, label, ctx)
			: "";
		out.push(...prefixRows(wrapStyledRows(drawn, inner), prefix + branch, under));
		if (others.length > 0) {
			nextTableId = appendStyledRows(
				out,
				prefixRows(renderBlocks(r, others, inner, ctx, true), under, under),
				nextTableId,
			);
		}
		for (const child of children)
			nextTableId = appendStyledRows(out, renderTree(r, child, under, width, ctx), nextTableId);
	});
	return out;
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
	const diff = isDiffLanguage(lang) ? diffSections(code, token.lang) : undefined;
	let lines: string[];
	/** Line index → the path of the file section that starts there (sections after the first). */
	let sectionStarts: Map<number, string> | undefined;
	if (diff) {
		lines = [];
		for (const [index, section] of diff.entries()) {
			if (index > 0) (sectionStarts ??= new Map()).set(lines.length, section.path ?? "diff");
			for (const line of section.lines) lines.push(diffLine(r.styles, line));
		}
	} else {
		lines =
			lang !== undefined && supportsLanguage(lang) ? highlightCode(code, lang, options.theme) : code.split("\n");
	}
	// A diff's frame names the file it changes.
	const label = diff ? (diff[0]?.path ?? "diff") : lang;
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
	const named = diff?.[0]?.path;
	const out: StyledRow[] = border(
		framed ? frameBar(options.theme, barWidth, label) : `\`\`\`${lang ?? ""}${named ? ` ${named}` : ""}`,
	);
	const fence = r.fence?.token === token ? r.fence : undefined;
	const mayHaveUrl = options.hyperlinks === true && code.includes("://");
	for (let i = 0; i < lines.length; i++) {
		const section = sectionStarts?.get(i);
		if (section !== undefined && framed) out.push(...border(frameBar(options.theme, barWidth, section)));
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
		else {
			for (const row of wrapStyledRows(line, r.fullWidth, true)) out.push(row);
		}
	}
	for (const row of border(framed ? frameBar(options.theme, barWidth) : "```")) out.push(row);
	return out;
}

/** A diff fence's line in its class's tone. */
function diffLine(styles: MarkdownStyles, line: DiffLine): string {
	switch (line.kind) {
		case "header":
			return styles.diffHeader(line.text);
		case "hunk":
			return styles.tone("accent", line.text);
		case "add":
			return styles.tone("success", line.text);
		case "del":
			return styles.tone("error", line.text);
		case "note":
			return styles.dim(line.text);
		case "context":
			return line.text;
	}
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
	// A diff's frame label and line classes depend on lines still to come (its `+++ ` header, a `+++ ` after `--- `).
	if (lang === "svg" || isDiffLanguage(lang) || (lang === "mermaid" && options.mermaid !== false)) return undefined;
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
		if (isDirective(token)) return lastLeaf(token.tokens) ?? token;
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
		// A closed rich block bounds its body: a math opener inside pairs with nothing after it.
		const bounded = token.type === "math" || token.type === "code" || (isDirective(token) && token.closed);
		if (!bounded && OPEN_DISPLAY_MATH.test(token.raw)) {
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
		// A fence or directive opener that interrupts a paragraph ends it as surely as a blank line.
		const separated =
			settled < cut ||
			SELF_TERMINATING[before.type] === true ||
			isClosedFence(before) ||
			(isDirective(before) && before.closed) ||
			(before.type === "paragraph" && (opensFence(tokens[settled]) || opensDirective(tokens[settled])));
		if (!separated) return 0;
		// What the block after the head (past the blank lines) may still turn into decides: a block it may
		// still join stays out of the head too.
		if (!joinsAt(before, source, next)) return settled;
		for (let i = settled - 1; i < cut; i++) next -= tokens[i]!.raw.length;
		cut = settled - 1;
	}
}

/** A `:::` directive whose opener line has ended: later text cannot turn the line back into prose. */
function opensDirective(token: Token | undefined): boolean {
	return isDirective(token) && /^ {0,3}:/.test(token.raw) && token.raw.includes("\n");
}

/**
 * Whether text from `next` on can still join the block `before` it, after
 * blank lines: a same-marker item or an indented line continues a list
 * (`1. a\n\n2`, then `2.`), an indented line continues indented code, and a
 * `:::tab` (`:::column`) opener still being written joins the group of tabs
 * (columns) before it.
 */
function joinsAt(before: Token, source: string, next: number): boolean {
	if (isDirective(before) && before.implicit)
		return !source.includes("\n", next) && /^ {0,3}(?::|$)/.test(source.slice(next));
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
