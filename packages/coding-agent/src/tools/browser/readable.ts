import { renderHtml } from "@oh-my-pi/pi-natives";
import type * as DomNs from "@oh-my-pi/pi-utils/dom";
import type * as ReadabilityNs from "@oh-my-pi/pi-utils/readability";

export type ReadableFormat = "text" | "markdown";

/** Options for scoping and reducing readable page extraction. */
export interface ReadableExtractOptions {
	/** Limit extraction to the first element matching this CSS selector. */
	selector?: string;
	/** Return only a compact Markdown-style heading outline. */
	outline?: boolean;
	/** Keep sections whose heading contains this case-insensitive substring. */
	filter?: string;
}

export interface ReadableResult {
	url: string;
	title?: string;
	byline?: string;
	excerpt?: string;
	contentLength: number;
	text?: string;
	markdown?: string;
}

/** Trim to non-empty string or undefined. */
function normalize(text: string | null | undefined): string | undefined {
	return text?.trim() || undefined;
}

// Loaded on first extraction: the DOM and Readability modules stay off the startup path.
let modules: Promise<[typeof DomNs, typeof ReadabilityNs]> | undefined;

/** Elements that end a line of rendered text, which `textContent` runs together. */
const BLOCK_TAG_NAMES =
	"ADDRESS ARTICLE ASIDE BLOCKQUOTE CAPTION DD DETAILS DIALOG DIV DL DT FIELDSET FIGCAPTION FIGURE FOOTER FORM H1 H2 H3 H4 H5 H6 HEADER HR LI MAIN NAV OL P PRE SECTION SUMMARY TABLE TR UL";
const BLOCK_TAGS = new Set(BLOCK_TAG_NAMES.split(" "));
/** Never rendered as text; skipped below the extraction root. */
const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"]);
const ELEMENT_NODE = 1;
const TEXT_NODE = 3;

/**
 * Whether an element is hidden by its own attributes, as `renderHtml` (`hidden: "drop"`) judges it:
 * `hidden`, `aria-hidden="true"`, or an inline `display: none` / `visibility: hidden`.
 */
function isHidden(el: DomNs.Element): boolean {
	if (el.hasAttribute("hidden") || el.getAttribute("aria-hidden")?.trim().toLowerCase() === "true") return true;
	const style = el.getAttribute("style");
	if (!style) return false;
	for (const declaration of style.split(";")) {
		const colon = declaration.indexOf(":");
		if (colon < 0) continue;
		const property = declaration.slice(0, colon).trim().toLowerCase();
		const value = declaration
			.slice(colon + 1)
			.split("!", 1)[0]!
			.trim()
			.toLowerCase();
		if ((property === "display" && value === "none") || (property === "visibility" && value === "hidden")) {
			return true;
		}
	}
	return false;
}

/**
 * Text of a subtree with line breaks where the document has block boundaries. As in
 * `innerText`, `<p>` also leaves a blank line, `<br>` is one line break, and table cells
 * are tab-separated. Whitespace outside `<pre>` is collapsed the way a renderer collapses it;
 * `<pre>` keeps its indentation and blank lines. A raw-text root (`<script>`,
 * `<template>`, …) returns its text as is. Only trailing whitespace is trimmed,
 * so a leading empty-cell tab keeps the first row's columns aligned. Below the root,
 * hidden content is dropped the way `renderHtml` drops it: hidden elements, and all
 * but the first `<summary>` of a closed `<details>`.
 */
function blockText(root: DomNs.Element): string {
	if (SKIP_TAGS.has(root.tagName.toUpperCase())) return (root.textContent ?? "").trimEnd();
	// Parts are never empty, so the last part's last character is the output's.
	// Only the last parts are ever rewritten, which keeps the walk linear.
	const parts: string[] = [];
	let pendingBreaks = 0;
	let cellsInRow = 0;
	const append = (text: string): void => {
		if (pendingBreaks > 0) {
			while (parts.length > 0) {
				const last = parts[parts.length - 1]!.replace(/[ \t]+$/, "");
				if (last) {
					parts[parts.length - 1] = last;
					parts.push("\n".repeat(pendingBreaks));
					break;
				}
				parts.pop();
			}
			pendingBreaks = 0;
		}
		parts.push(text);
	};
	const walk = (node: DomNs.Node, pre: boolean): void => {
		if (node.nodeType === TEXT_NODE) {
			let text = node.textContent ?? "";
			if (!pre) {
				// ASCII whitespace only: `&nbsp;` is not collapsed by renderers either.
				text = text.replace(/[ \t\n\r\f]+/g, " ");
				const last = parts[parts.length - 1];
				if (pendingBreaks > 0 || !last || " \n\t".includes(last.at(-1)!)) text = text.replace(/^ /, "");
			}
			if (text) append(text);
			return;
		}
		if (node.nodeType !== ELEMENT_NODE) return;
		const tag = (node as DomNs.Element).tagName.toUpperCase();
		if (node !== root && (SKIP_TAGS.has(tag) || isHidden(node as DomNs.Element))) return;
		if (tag === "BR") {
			if (parts.length > 0) pendingBreaks++;
			return;
		}
		if (tag === "TR") cellsInRow = 0;
		if (tag === "TD" || tag === "TH") {
			// One tab per cell boundary, so empty cells keep later values in their column.
			if (cellsInRow > 0) append("\t");
			cellsInRow++;
		}
		const breaks = tag === "P" ? 2 : BLOCK_TAGS.has(tag) ? 1 : 0;
		pendingBreaks = Math.max(pendingBreaks, breaks);
		const closedDetails = node !== root && tag === "DETAILS" && !(node as DomNs.Element).hasAttribute("open");
		let summary = false;
		for (const child of node.childNodes) {
			if (closedDetails) {
				// A closed `<details>` shows only its first summary.
				const isSummary =
					!summary &&
					child.nodeType === ELEMENT_NODE &&
					(child as DomNs.Element).tagName.toUpperCase() === "SUMMARY";
				if (!isSummary) continue;
				summary = true;
			}
			walk(child, pre || tag === "PRE");
		}
		pendingBreaks = Math.max(pendingBreaks, breaks);
	};
	walk(root, root.parentElement?.closest("pre") != null);
	return parts.join("").trimEnd();
}

/**
 * Extract readable content from raw HTML.
 * Tries Readability (article-isolation scoring) first. A page it finds no article in is rendered whole;
 * otherwise, and for a `selector`, a CSS selector chain over the same pre-parsed DOM is the fallback.
 * Returns null if no path yields usable content.
 */
export async function extractReadableFromHtml(
	html: string,
	url: string,
	format: ReadableFormat,
	options: ReadableExtractOptions = {},
): Promise<ReadableResult | null> {
	modules ??= Promise.all([import("@oh-my-pi/pi-utils/dom"), import("@oh-my-pi/pi-utils/readability")]);
	const [{ parseHTML, Element }, { Readability }] = await modules;
	const { document } = parseHTML(html);
	const selected = options.selector ? document.querySelector(options.selector) : null;
	if (options.selector && !selected) return null;

	// --- Primary: Readability article extraction ---
	if (!selected) {
		// Keep the article element: text mode walks it for block boundaries, which Readability's
		// `textContent` lacks, and markup is serialized only when Markdown is needed.
		const article = new Readability(document, {
			serializer: node => (node instanceof Element ? node : null),
		}).parse();
		if (article) {
			const content = article.content;
			const result = await toReadableResult(
				url,
				format,
				format === "text" && content ? blockText(content) : article.textContent?.trim(),
				() => content?.innerHTML,
				article,
				options,
			);
			if (result) return result;
		} else {
			// Readability consumes the document it parses and, finding no article, leaves its body empty. The
			// page's visible content then comes from the HTML renderer, whose hidden-content policy it applies;
			// a filter or outline renders it in `toReadableResult` instead.
			const plain = format === "text" && !options.filter && !options.outline;
			const text = plain ? markdownToPlainText(await renderHtml(html, { mode: "full" })) : undefined;
			return await toReadableResult(url, format, text, () => html, { title: document.title }, options);
		}
	}

	// --- Fallback: CSS selector chain ---
	const candidates = selected
		? [selected]
		: [
				...["[data-pagefind-body]", "main article", "article", "main", "[role='main']"].map(css =>
					document.querySelector(css),
				),
				document.body,
			];
	for (const el of candidates) {
		if (!el) continue;
		const innerHTML = el.innerHTML?.trim();
		// Block text for markdown too: it is the emptiness check and excerpt, so hidden content must not count.
		const textContent = blockText(el);
		if (!innerHTML || !textContent) continue;
		const meta = { title: document.title, excerpt: textContent.slice(0, 240) };
		const result = await toReadableResult(url, format, textContent, () => innerHTML, meta, options);
		if (result) return result;
	}

	return null;
}

function markdownHeading(line: string): { level: number; title: string } | null {
	const match = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
	return match ? { level: match[1]!.length, title: match[2]! } : null;
}

/** Keep complete Markdown sections selected by a heading substring. */
export function filterMarkdownSections(markdown: string, filter: string): string {
	const needle = filter.trim().toLocaleLowerCase();
	if (!needle) return markdown;
	const lines = markdown.split("\n");
	const keep = new Uint8Array(lines.length);
	for (let index = 0; index < lines.length; index++) {
		const heading = markdownHeading(lines[index]!);
		if (!heading || !heading.title.toLocaleLowerCase().includes(needle)) continue;
		let end = index + 1;
		while (end < lines.length) {
			const next = markdownHeading(lines[end]!);
			if (next && next.level <= heading.level) break;
			end++;
		}
		keep.fill(1, index, end);
	}
	return lines
		.filter((_, index) => keep[index] === 1)
		.join("\n")
		.trim();
}

/** An escaped character (kept as literal text), a `_` run outside a word, or an emphasis or code marker. */
const PLAIN_TEXT_MARKUP = /\\([\\`*_[\]~])|(?<![\p{L}\p{N}_])_+|_+(?![\p{L}\p{N}_])|[*`~]/gu;

function markdownToPlainText(markdown: string): string {
	return markdown
		.replace(/^#{1,6}\s+/gm, "")
		.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
		.replace(/^\s*[-*+]\s+/gm, "")
		.replace(PLAIN_TEXT_MARKUP, (_match, escaped?: string) => escaped ?? "")
		.trim();
}

/** Shared builder for both extraction paths. */
async function toReadableResult(
	url: string,
	format: ReadableFormat,
	textContent: string | null | undefined,
	htmlContent: () => string | null | undefined,
	meta: { title?: string | null; byline?: string | null; excerpt?: string | null },
	options: ReadableExtractOptions,
): Promise<ReadableResult | null> {
	// Text-format content is `blockText` output, already free of leading whitespace except a
	// first-cell tab or `<pre>` indentation, both of which are content.
	const text = format === "text" ? textContent?.trimEnd() || undefined : normalize(textContent);
	let content = text;
	// Unfiltered plain text is `text` itself; rendering Markdown would only repeat its emptiness check.
	if (format === "markdown" || options.filter || options.outline) {
		content = normalize(await renderHtml(htmlContent() ?? "", { mode: "full" }));
		if (content && options.filter) content = normalize(filterMarkdownSections(content, options.filter));
		if (content && options.outline) {
			// Keep only heading lines, preserving their levels.
			content = normalize(
				content
					.split("\n")
					.filter(line => markdownHeading(line) !== null)
					.join("\n"),
			);
		}
		// Plain text only gets here with a filter.
		if (content && format === "text" && !options.outline) content = markdownToPlainText(content);
	}
	if (!content) return null;
	return {
		url,
		title: normalize(meta.title),
		byline: normalize(meta.byline),
		excerpt: normalize(meta.excerpt),
		contentLength: content.length,
		text: format === "text" ? content : undefined,
		markdown: format === "markdown" ? content : undefined,
	};
}
