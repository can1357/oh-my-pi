/**
 * Inline Markdown → one styled string (may hold `\n` from hard breaks and
 * soft line breaks; the block renderer wraps it).
 */
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { languageKey } from "../../theme/symbols";
import { SgrState, sgrParams } from "../ansi";
import { languageFromPath } from "../lang";
import { type LatexOptions, latexToUnicode } from "../latex";
import { latexToBlock } from "../latex-block";
import { visibleWidth } from "../width";
import { INLINE_TAGS, type InlineTagToken, type LocationToken, type MathToken, type Token, type Tokens } from "./lexer";
import { extensionLinkMarker } from "./links";
import type { MarkdownStyles } from "./styles";

/** How plain text is drawn where inline content sits. */
export interface InlineContext {
	/** Style of plain text runs. */
	text(text: string): string;
	/** What re-opens the surrounding style after a styled run closed its attributes or color. */
	readonly restore: string;
}

/** Context of unstyled prose. */
export const PLAIN_CONTEXT: InlineContext = { text: text => text, restore: "" };

/** Inputs of inline rendering that do not change per token. */
export interface InlineEnvironment {
	readonly styles: MarkdownStyles;
	/** Wrap links in OSC 8 hyperlinks. */
	readonly hyperlinks: boolean;
	/** Draw ` (href)` after a link label that is not the href itself (default true). */
	readonly linkUrls?: boolean;
	/** The hyperlink target of an href (a resolved relative path); the href itself when undefined. */
	readonly linkTarget?: (href: string) => string | undefined;
	/** Whether an href is an extension link (its scheme registered by the host). */
	readonly extensionLink?: (href: string) => boolean;
	/** Marks drawn over their literal runs wherever those occur in prose; `from`/`to` ranges are not consulted here. */
	readonly marks?: readonly TspSpan[];
	/** Options forwarded to inline LaTeX rendering (color depth, italics support). */
	readonly latex?: LatexOptions;
	/** Cells per row where display math alone on its source line may take several rows; unset where it stays inline. */
	readonly mathWidth?: number;
	/** Inside a link's label: file:line and commit chips draw as the text they were written as. */
	readonly inLink?: boolean;
}

const ENTITY: Readonly<Record<string, string>> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
};

/** Decode HTML character references (`&amp;`, `&#128512;`, `&#x1F600;`). */
export function decodeEntities(text: string): string {
	if (!text.includes("&")) return text;
	return text.replace(/&(#\d+|#x[\da-f]+|[a-z]+);/gi, (whole, body: string) => {
		if (body[0] === "#") {
			const code = body[1] === "x" || body[1] === "X" ? Number.parseInt(body.slice(2), 16) : Number(body.slice(1));
			return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
		}
		return ENTITY[body.toLowerCase()] ?? whole;
	});
}

/** A hex color written in prose: 6 digits, or 3 digits with at least one letter; not part of a word. */
const PROSE_HEX = /(^|[^\w#&])(#(?:[\da-f]{6}|(?=[\da-f]{0,2}[a-f])[\da-f]{3}))(?![\w-])/gi;
const CODE_HEX = /^#(?:[\da-f]{6}|(?=[\da-f]{0,2}[a-f])[\da-f]{3})$/i;
/** A commit hash: 7–40 lowercase hex digits, at least one a digit and one a letter (`deadbeef`, `1234567` stay code). */
const CODE_COMMIT = /^(?=[\da-f]*\d)(?=[\da-f]*[a-f])[\da-f]{7,40}$/;

function rgbOf(hex: string): [number, number, number] {
	const digits = hex.length === 4 ? hex.slice(1).replace(/./g, "$&$&") : hex.slice(1);
	return [
		Number.parseInt(digits.slice(0, 2), 16),
		Number.parseInt(digits.slice(2, 4), 16),
		Number.parseInt(digits.slice(4, 6), 16),
	];
}

/** A color swatch glyph in the color, then the code on a fill of it with a readable foreground. */
function swatch(env: InlineEnvironment, hex: string): string {
	const [r, g, b] = rgbOf(hex);
	const glyph = env.styles.theme.symbols.symbol("md.colorSwatch") || "■";
	const light = (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.5;
	const ink = light ? "0;0;0" : "255;255;255";
	return `\x1b[38;2;${r};${g};${b}m${glyph}\x1b[39m \x1b[48;2;${r};${g};${b}m\x1b[38;2;${ink}m${hex}\x1b[39m\x1b[49m`;
}

/** A code span: a hex color's swatch, a commit hash's chip (the commit glyph, then the hash, as a link), else code. */
function codeSpan(env: InlineEnvironment, code: string): string {
	if (CODE_HEX.test(code)) return swatch(env, code);
	if (env.inLink || !CODE_COMMIT.test(code)) return env.styles.code(code);
	const glyph = env.styles.theme.symbols.symbol("icon.commit");
	// A no-break space: the glyph wraps with the hash.
	return env.styles.link(glyph ? `${glyph}\u00a0${code}` : code);
}

/** Plain text with marks applied: the first match, the longest of those that start there. */
function markedText(env: InlineEnvironment, ctx: InlineContext, text: string): string {
	const marks = env.marks;
	if (!marks || marks.length === 0) return ctx.text(text);
	let best: { at: number; mark: TspSpan } | undefined;
	for (const mark of marks) {
		if (mark.t === "") continue;
		const at = text.indexOf(mark.t);
		if (at === -1) continue;
		if (!best || at < best.at || (at === best.at && mark.t.length > best.mark.t.length)) best = { at, mark };
	}
	if (!best) return ctx.text(text);
	const before = text.slice(0, best.at);
	const after = text.slice(best.at + best.mark.t.length);
	const styled = env.styles.theme.style(best.mark.s, best.mark.t);
	return (before ? ctx.text(before) : "") + styled + ctx.restore + (after ? markedText(env, ctx, after) : "");
}

/** A prose text run: entities decoded, hex colors swatched, marks applied. */
function proseText(env: InlineEnvironment, ctx: InlineContext, raw: string): string {
	const text = decodeEntities(raw);
	if (!text.includes("#")) return markedText(env, ctx, text);
	let out = "";
	let last = 0;
	PROSE_HEX.lastIndex = 0;
	for (let match = PROSE_HEX.exec(text); match; match = PROSE_HEX.exec(text)) {
		const start = match.index + match[1]!.length;
		if (start > last) out += markedText(env, ctx, text.slice(last, start));
		out += swatch(env, match[2]!) + ctx.restore;
		last = start + match[2]!.length;
	}
	if (last < text.length) out += markedText(env, ctx, text.slice(last));
	return out;
}

/** An HTML tag: its lowercase name, whether it closes, and its attributes. */
interface Tag {
	readonly name: string;
	readonly closing: boolean;
	readonly attributes: string;
}

const TAG = /^<(\/?)([a-z][a-z0-9]*)\b([^>]*)>$/i;
const COMMENT = /^<!--[\s\S]*?-->$/;

/** Tags drawn as structure (breaks, lists, paragraphs, code); any other tag shows as written. */
export const FORMATTING_TAGS: Readonly<Record<string, true>> = {
	br: true,
	hr: true,
	p: true,
	ul: true,
	ol: true,
	li: true,
	code: true,
	span: true,
	text: true,
	blockquote: true,
};

/** Rows of display math alone on its source line; undefined when it draws inline: one row tall, or too wide. */
function mathRows(env: InlineEnvironment, token: MathToken): string[] | undefined {
	const width = env.mathWidth;
	if (width === undefined || !token.ownLine) return undefined;
	const rows = latexToBlock(token.text, env.latex);
	return rows.length > 1 && rows.every(row => visibleWidth(row) <= width) ? rows : undefined;
}

function parseTag(raw: string): Tag | undefined {
	const match = TAG.exec(raw.trim());
	if (!match) return undefined;
	return { name: match[2]!.toLowerCase(), closing: match[1] === "/", attributes: match[3]! };
}

/** Whether styled text ends at the start of a line. */
function atLineStart(text: string): boolean {
	return text === "" || /\n(?:\x1b\[[\d;]*m)*$/.test(text);
}

/** Trailing spaces before a line break are not drawn. */
function trimLineEnd(text: string): string {
	return text.replace(/ +((?:\x1b\[[\d;]*m)*)$/, "$1");
}

function osc8(target: string, text: string): string {
	return `\x1b]8;;${target}\x07${text}\x1b]8;;\x07`;
}

/** Re-open the prose style after a wrapper closed it, then the pre-painted input style over it. */
function restoreStyle(ctx: InlineContext, sgr: SgrState): string {
	return sgr.plain ? ctx.restore : ctx.restore + sgr.open();
}

function renderLink(env: InlineEnvironment, ctx: InlineContext, token: Tokens.Link, sgr: SgrState): string {
	const { styles } = env;
	const href = token.href;
	const labelEnv: InlineEnvironment = env.inLink ? env : { ...env, inLink: true };
	if (env.extensionLink?.(href)) {
		const label = styles.extensionLink(styles.underline(renderInline(labelEnv, token.tokens, ctx, sgr)));
		return extensionLinkMarker(href, label) + restoreStyle(ctx, sgr);
	}
	const label = styles.link(styles.underline(renderInline(labelEnv, token.tokens, ctx, sgr)));
	const target = env.linkTarget?.(href) ?? href;
	const bare = token.text === href || href === `mailto:${token.text}`;
	let out = env.hyperlinks ? osc8(target, label) : label;
	// A label with nothing visible to click (empty, whitespace, an alt-less image)
	// keeps the suffix even with linkUrls off, or the link would vanish.
	const unlabeled = token.text.trim() === "" || visibleWidth(label) === 0;
	if (!bare && (env.linkUrls !== false || unlabeled)) {
		const url = styles.linkUrl(`(${href})`);
		out += ` ${env.hyperlinks ? osc8(target, url) : url}`;
	}
	return out + restoreStyle(ctx, sgr);
}

/** Open HTML lists while rendering a run of inline tokens. */
interface HtmlList {
	readonly ordered: boolean;
	next: number;
}

/** Render inline tokens in `ctx`. */
export function renderInline(
	env: InlineEnvironment,
	tokens: readonly Token[],
	ctx: InlineContext,
	sgr: SgrState = new SgrState(),
): string {
	const { styles } = env;
	let out = "";
	// Keep prose style off while pre-painted SGR is active.
	const activeCtx = (): InlineContext => (sgr.plain ? ctx : PLAIN_CONTEXT);
	let afterBreak = false;
	// A closed `<p>` puts what follows on its own line.
	let pendingBreak = false;
	// Right after an `<li>` marker a `<p>` starts no new line.
	let afterMarker = false;
	const lists: HtmlList[] = [];
	const lineBreak = (): void => {
		out = `${trimLineEnd(out)}\n`;
		afterBreak = true;
	};
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index]!;
		const breakBefore: boolean = afterBreak;
		afterBreak = false;
		if (token.type === "html") {
			const raw = (token as Tokens.HTML).raw;
			const tag = parseTag(raw);
			if (COMMENT.test(raw.trim())) {
				afterBreak = breakBefore;
				continue;
			}
			if (!tag || !FORMATTING_TAGS[tag.name]) {
				if (pendingBreak && !atLineStart(out)) lineBreak();
				pendingBreak = false;
				afterMarker = false;
				out += proseText(env, activeCtx(), raw);
				continue;
			}
			switch (tag.name) {
				case "br":
				case "hr":
					if (!tag.closing) lineBreak();
					break;
				case "span":
				case "text":
				case "blockquote":
					afterBreak = breakBefore;
					break;
				case "code": {
					if (tag.closing) break;
					const close = tokens.findIndex(
						(next, at) => at > index && next.type === "html" && parseTag(next.raw)?.name === "code",
					);
					if (close === -1) break;
					const code = decodeEntities(
						tokens
							.slice(index + 1, close)
							.map(next => next.raw)
							.join(""),
					);
					if (pendingBreak && !atLineStart(out)) lineBreak();
					pendingBreak = false;
					out += styles.code(code) + restoreStyle(ctx, sgr);
					index = close;
					break;
				}
				case "ul":
				case "ol":
					if (tag.closing) {
						lists.pop();
						pendingBreak = true;
					} else {
						const start = /\bstart\s*=\s*["']?(\d+)/i.exec(tag.attributes);
						lists.push({ ordered: tag.name === "ol", next: start ? Number(start[1]) : 1 });
						if (!atLineStart(out)) lineBreak();
					}
					break;
				case "li": {
					if (tag.closing) break;
					if (!atLineStart(out)) lineBreak();
					const list = lists.at(-1);
					const depth = Math.max(0, lists.length - 1);
					const marker = list?.ordered
						? `${list.next++}. `
						: `${styles.theme.symbols.symbol("md.bullet") || "•"} `;
					out += " ".repeat(depth * 2) + styles.bullet(marker);
					pendingBreak = false;
					afterMarker = true;
					continue;
				}
				case "p":
					if (tag.closing) pendingBreak = true;
					else if (!afterMarker && !atLineStart(out)) lineBreak();
					else afterBreak = breakBefore;
					break;
			}
			afterMarker = afterMarker && tag.name === "p" && !tag.closing;
			continue;
		}
		if (token.type === "text" && !(token as Tokens.Text).tokens && (token as Tokens.Text).text.trim() === "") {
			// Formatting whitespace between structural tags draws nothing.
			if (lists.length > 0 || pendingBreak || afterMarker || breakBefore) {
				afterBreak = breakBefore;
				continue;
			}
		}
		if (pendingBreak && !atLineStart(out)) lineBreak();
		pendingBreak = false;
		afterMarker = false;
		switch (token.type) {
			case "text": {
				const text = token as Tokens.Text;
				if (text.tokens) out += renderInline(env, text.tokens, ctx, sgr);
				else {
					const value = breakBefore ? text.text.trimStart() : text.text;
					out += proseText(env, activeCtx(), value);
				}
				break;
			}
			case "escape":
				out += activeCtx().text((token as Tokens.Escape).text);
				break;
			case "strong":
				out += styles.strong(renderInline(env, (token as Tokens.Strong).tokens, ctx, sgr)) + restoreStyle(ctx, sgr);
				break;
			case "em":
				out += styles.em(renderInline(env, (token as Tokens.Em).tokens, ctx, sgr)) + restoreStyle(ctx, sgr);
				break;
			case "del":
				// Its content is lexed as a source of its own, so a formula alone in it is not alone on the line.
				out +=
					styles.strike(renderInline({ ...env, mathWidth: undefined }, (token as Tokens.Del).tokens, ctx, sgr)) +
					restoreStyle(ctx, sgr);
				break;
			case "codespan": {
				const code = decodeEntities((token as Tokens.Codespan).text);
				out += codeSpan(env, code) + restoreStyle(ctx, sgr);
				break;
			}
			case "link":
				out += renderLink(env, ctx, token as Tokens.Link, sgr);
				break;
			case "image":
				out += activeCtx().text((token as Tokens.Image).text);
				break;
			case "br":
				lineBreak();
				break;
			case "math": {
				const math = token as unknown as MathToken;
				const { text } = activeCtx();
				const rows = mathRows(env, math);
				// The rows start at column 0: the source line's indentation is not drawn.
				if (rows) out = trimLineEnd(out) + rows.map(row => text(row)).join("\n");
				else out += text(latexToUnicode(math.text, env.latex));
				break;
			}
			case "location": {
				const location = token as unknown as LocationToken;
				if (env.inLink) {
					out += location.code
						? styles.code(location.text) + restoreStyle(ctx, sgr)
						: activeCtx().text(location.text);
					break;
				}
				const language = languageKey(languageFromPath(location.path));
				const glyph = styles.theme.symbols.symbol(language === undefined ? "icon.file" : `lang.${language}`);
				const target = env.hyperlinks ? env.linkTarget?.(location.text) : undefined;
				// A no-break space: the glyph wraps with the start of its label.
				const chip = styles.code(glyph ? `${glyph}\u00a0${location.text}` : location.text);
				out += (target === undefined ? chip : osc8(target, styles.underline(chip))) + restoreStyle(ctx, sgr);
				break;
			}
			case "tag": {
				const tag = INLINE_TAGS[(token as unknown as InlineTagToken).name]!;
				out += styles.pill(tag.tone, ` ${tag.label} `) + restoreStyle(ctx, sgr);
				break;
			}
			case "checkbox":
				break;
			case "ansi": {
				const raw = token.raw;
				out += raw;
				const params = sgrParams(raw);
				if (params !== undefined) sgr.apply(params);
				afterBreak = breakBefore;
				break;
			}
			default:
				out += activeCtx().text(token.raw);
		}
	}
	return out;
}
