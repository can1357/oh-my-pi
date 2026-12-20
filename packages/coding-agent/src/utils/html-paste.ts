/**
 * Rich pastes: the HTML a clipboard holds (a web page's selection, a document's, a copy from
 * Tern's composer) as the Markdown the composer takes, the images it carries inline (`data:`
 * URLs) becoming attachments where they stood.
 *
 * Text keeps its characters (no Markdown escaping: the reader is a model, not a renderer).
 * Preformatted HTML keeps its text verbatim: `<pre>` code becomes a fenced block, and an
 * element styled `white-space: pre*` (a code editor's copy, Tern's composer) its exact text.
 * HTML that is all preformatted and carries no image (code copied from an editor, a lone
 * code block) is pasted as that text alone, as its plain text would be.
 *
 * Copies from omp and Tern may carry exact RichText atoms alongside the external HTML fallback.
 */
import type { ImageContent } from "@oh-my-pi/pi-ai";
import TurndownService, { gfm, parseHtmlFragment, type TurndownNode } from "@oh-my-pi/pi-utils/turndown";
import { flattenRichText, type RichText } from "@oh-my-pi/pi-wire";
import { decodeClipboardImage, decodeRichTextClipboardHtml } from "../atoms/clipboard";
import { richTextToPlainCopy } from "../atoms/format";
import { isBlankImage } from "./image-resize";

/** One piece of a paste into a destination that only handles text and media. */
export type HtmlPastePart = string | ImageContent;

export type HtmlPasteParts = HtmlPastePart[] & {
	/** Exact structured data for destinations that accept atoms. */
	readonly richText?: RichText;
	/** Matching bitmap bytes by attachment number minus one; absent slots are sparse. */
	readonly images?: readonly (ImageContent | undefined)[];
};

/** Stands in for an image while the Markdown is built; split on afterwards. */
const IMAGE_SLOT = "\uE000";
const PREFORMATTED_STYLE = /white-space\s*:\s*(?:pre|pre-wrap|pre-line|break-spaces)\b/i;
const NORMAL_WEIGHT_STYLE = /font-weight\s*:\s*(?:normal|[1-4]00)\b/i;
/** Elements whose content is never text the user meant to paste. */
const DROPPED = ["head", "title", "meta", "link", "style", "script", "noscript", "template"];
/** Elements that start a line inside preformatted text. */
const LINE_ELEMENTS: Readonly<Record<string, true>> = {
	DIV: true,
	P: true,
	LI: true,
	TR: true,
	PRE: true,
	BLOCKQUOTE: true,
	H1: true,
	H2: true,
	H3: true,
	H4: true,
	H5: true,
	H6: true,
};

/**
 * `html` as paste parts: Markdown text with the images it carries between. Undefined when it
 * holds nothing to paste.
 */
export function htmlToPaste(html: string): HtmlPasteParts | undefined {
	const clipboard = decodeRichTextClipboardHtml(html);
	if (clipboard) {
		const parts: HtmlPastePart[] = [];
		const append = (rich: RichText) => {
			for (const part of flattenRichText(rich)) {
				if (typeof part !== "string") {
					if (part.type === "paste") {
						append(part.content);
						continue;
					}
					if (part.type === "image" || part.type === "video") {
						const image = clipboard.images[part.n - 1];
						if (image) parts.push(image);
						continue;
					}
				}
				const plain = typeof part === "string" ? part : richTextToPlainCopy(part);
				if (!plain) continue;
				const last = parts[parts.length - 1];
				if (typeof last === "string") parts[parts.length - 1] = last + plain;
				else parts.push(plain);
			}
		};
		append(clipboard.richText);
		return Object.assign(parts, clipboard);
	}
	const root = parseHtmlFragment(html);
	const images: ImageContent[] = [];
	const markdown = allPreformatted(root) ? verbatim(root, images).trim() : convert(root, images);
	const parts: HtmlPastePart[] = [];
	markdown.split(IMAGE_SLOT).forEach((text, index) => {
		const image = index > 0 ? images[index - 1] : undefined;
		if (image) parts.push(image);
		if (text) parts.push(text);
	});
	return parts.some(part => typeof part !== "string" || part.trim()) ? parts : undefined;
}

/** Pixels one paste may decode looking for blank images; past them, the rest are kept unchecked. */
const BLANK_CHECK_PIXELS = 4_000_000;

/**
 * `parts` without their blank images (see {@link isBlankImage}): the stand-in a page shows while a
 * picture loads, copied in its place, carries nothing to attach. The text around each joins up.
 */
export async function withoutBlankImages(
	parts: readonly HtmlPastePart[],
): Promise<{ parts: HtmlPastePart[]; blank: number }> {
	const budget = { pixels: BLANK_CHECK_PIXELS };
	const kept: HtmlPastePart[] = [];
	let blank = 0;
	for (const part of parts) {
		// One decode at a time: a page full of images never holds all their pixels at once.
		if (typeof part !== "string" && (await isBlankImage(part, budget))) {
			blank++;
			continue;
		}
		const last = kept[kept.length - 1];
		if (typeof part === "string" && typeof last === "string") kept[kept.length - 1] = last + part;
		else kept.push(part);
	}
	// A blank image dropped at either end leaves the line breaks that set it apart.
	const head = kept[0];
	if (typeof head === "string" && typeof parts[0] !== "string") kept[0] = head.replace(/^\n+/, "");
	const end = kept.length - 1;
	const tail = kept[end];
	if (typeof tail === "string" && typeof parts[parts.length - 1] !== "string") kept[end] = tail.replace(/\n+$/, "");
	return { parts: kept, blank };
}

/**
 * The GFM converter rich pastes build on: `~~` strikethrough, unescaped heading periods, and
 * single-space list markers, as the shared converter did before the web engine replaced it.
 */
function createPasteConverter(): TurndownService {
	const turndown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced", bulletListMarker: "-" });
	turndown.use(gfm);
	// GFM spec uses ~~ (double tilde), not ~ (single)
	turndown.addRule("strikethrough", {
		filter: ["del", "s", "strike"],
		replacement(content) {
			return `~~${content}~~`;
		},
	});
	// Unescape the backslash turndown inserts before periods in headings ("1." -> "1\.")
	turndown.addRule("heading", {
		filter: ["h1", "h2", "h3", "h4", "h5", "h6"],
		replacement(content, node) {
			const level = Number(node.nodeName.charAt(1));
			const cleaned = content.replace(/\\([.])/g, "$1").trim();
			return `\n\n${"#".repeat(level)} ${cleaned}\n\n`;
		},
	});
	// Single space after the marker (turndown hardcodes three)
	turndown.addRule("listItem", {
		filter: "li",
		replacement(content, node, options) {
			const body = content.replace(/^\n+/, "").replace(/\n+$/, "\n").replace(/\n/gm, "\n  ");
			const parent = node.parentNode;
			let prefix = `${options.bulletListMarker} `;
			if (parent?.nodeName === "OL") {
				const start = parent.getAttribute("start");
				const index = node.elementIndex ?? Array.prototype.indexOf.call(parent.children, node);
				prefix = `${(start ? Number(start) : 1) + index}. `;
			}
			return prefix + body + (node.nextSibling ? "\n" : "");
		},
	});
	return turndown;
}

/** Markdown of `root`, its `data:` images replaced by {@link IMAGE_SLOT}s appended to `images`. */
function convert(root: TurndownNode, images: ImageContent[]): string {
	const turndown = createPasteConverter();
	turndown.escape = text => text;
	turndown.remove(DROPPED);
	turndown.addRule("lineBreak", { filter: "br", replacement: () => "\n" });
	turndown.addRule("pastedImage", {
		filter: node => node.nodeName === "IMG" && (node.getAttribute("src") ?? "").startsWith("data:"),
		replacement: (_content, node) => image(node, images),
	});
	turndown.addRule("preformattedStyle", {
		filter: node => node.nodeName !== "PRE" && PREFORMATTED_STYLE.test(node.getAttribute("style") ?? ""),
		skipContent: true,
		replacement: (_content, node) => {
			const text = verbatim(node, images);
			return LINE_ELEMENTS[node.nodeName] ? `\n\n${text.replace(/\n+$/, "")}\n\n` : text;
		},
	});
	// Google Docs wraps a whole copy in `<b style="font-weight:normal">`.
	turndown.addRule("normalWeight", {
		filter: node =>
			(node.nodeName === "B" || node.nodeName === "STRONG") &&
			NORMAL_WEIGHT_STYLE.test(node.getAttribute("style") ?? ""),
		replacement: content => content,
	});
	return turndown.turndown(root);
}

/** The text of `node` as written, line elements on their own lines and `data:` images as slots. */
function verbatim(node: TurndownNode, images: ImageContent[]): string {
	let out = "";
	for (const child of Array.from(node.childNodes)) {
		if (child.nodeType === 3) {
			out += child.textContent ?? "";
		} else if (child.nodeType !== 1 || DROPPED.includes(child.nodeName.toLowerCase())) {
			continue;
		} else if (child.nodeName === "BR") {
			out += "\n";
		} else if (child.nodeName === "IMG") {
			out += (child.getAttribute("src") ?? "").startsWith("data:")
				? image(child, images)
				: (child.getAttribute("alt") ?? "");
		} else if (LINE_ELEMENTS[child.nodeName]) {
			// A line's closing `<br>` ends it; it adds no line of its own.
			const line = verbatim(child, images).replace(/\n$/, "");
			if (out && !out.endsWith("\n")) out += "\n";
			out += `${line}\n`;
		} else {
			out += verbatim(child, images);
		}
	}
	return out;
}

/** A slot for `img`'s `data:` image, appended to `images`; its `alt` when the URL holds no image. */
function image(img: TurndownNode, images: ImageContent[]): string {
	const content = decodeClipboardImage(img);
	if (!content) return img.getAttribute("alt") ?? "";
	images.push(content);
	return IMAGE_SLOT;
}

/** Whether every non-blank text of `root` is preformatted and no `data:` image is in it. */
function allPreformatted(root: TurndownNode): boolean {
	let text = false;
	const visit = (node: TurndownNode, pre: boolean): boolean => {
		if (node.nodeType === 3) {
			if (!(node.textContent ?? "").trim()) return true;
			text = true;
			return pre;
		}
		if (node.nodeType === 1) {
			const name = node.nodeName;
			if (DROPPED.includes(name.toLowerCase())) return true;
			if (name === "IMG" && (node.getAttribute("src") ?? "").startsWith("data:")) return false;
			pre ||= name === "PRE" || PREFORMATTED_STYLE.test(node.getAttribute("style") ?? "");
		}
		return Array.from(node.childNodes).every(child => visit(child, pre));
	};
	return visit(root, false) && text;
}
