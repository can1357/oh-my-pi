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
 * Share of the page's text tokens the Readability article must hold to be returned instead of the whole page.
 * On LexBench-Web-Fetch pages, articles that lost required content covered at most 84%, and kept ones at least 89%.
 */
const MIN_ARTICLE_COVERAGE = 0.85;

function* coverageTokens(text: string): Iterable<string> {
	for (const [token] of text
		.normalize("NFKC")
		.toLowerCase()
		.matchAll(/[\p{L}\p{M}\p{N}]+/gu)) {
		yield token;
	}
}

function articleCoverage(pageText: string, articleText: string): number {
	const remaining = new Map<string, number>();
	let total = 0;
	for (const token of coverageTokens(pageText)) {
		remaining.set(token, (remaining.get(token) ?? 0) + 1);
		total++;
	}
	if (!total) return 0;

	let matched = 0;
	for (const token of coverageTokens(articleText)) {
		const count = remaining.get(token);
		if (!count) continue;
		remaining.set(token, count - 1);
		matched++;
	}
	return matched / total;
}

/** Preserve long code spans individually, and never let an article lose all code. */
const SIGNIFICANT_CODE_CHARS = 200;
const MATH_CLASS = /(?:^|\s)(?:katex(?:-display)?|mathjax(?:_(?:display|chtml|svg|mathml))?)(?:\s|$)/i;

function isDataTable(table: DomNs.Element): boolean {
	let rows = 0;
	let hasColumns = false;
	for (let group = table.firstElementChild; group; group = group.nextElementSibling) {
		const tag = group.tagName.toUpperCase();
		if (tag !== "TR" && tag !== "THEAD" && tag !== "TBODY" && tag !== "TFOOT") continue;
		if (isHidden(group)) continue;
		for (let row = tag === "TR" ? group : group.firstElementChild; row; row = row.nextElementSibling) {
			if (row.tagName.toUpperCase() === "TR" && !isHidden(row)) {
				rows++;
				if (!hasColumns) {
					let columns = 0;
					for (let cell = row.firstElementChild; cell; cell = cell.nextElementSibling) {
						const cellTag = cell.tagName.toUpperCase();
						if ((cellTag === "TD" || cellTag === "TH") && !isHidden(cell) && ++columns > 1) {
							hasColumns = true;
							break;
						}
					}
				}
				if (rows > 1 && hasColumns) return true;
			}
			if (tag === "TR") break;
		}
	}
	return false;
}

/**
 * Compare structures by their kind and content, not just by counts: losing one block
 * must not be hidden by keeping a different block of similar length. Canonicalizing
 * math whitespace tolerates changes to its wrappers; code keeps its line breaks.
 */
function visitStructures(root: DomNs.Element | null, record: (key: string) => void): boolean {
	let hasCode = false;
	function visit(node: DomNs.Element): void {
		if (isHidden(node)) return;
		const tag = node.tagName.toUpperCase();
		if (
			tag === "MATH" ||
			tag === "MJX-CONTAINER" ||
			MATH_CLASS.test(node.getAttribute("class") ?? "") ||
			(tag === "SCRIPT" && node.getAttribute("type")?.startsWith("math/tex"))
		) {
			const source =
				node.querySelector('annotation[encoding="application/x-tex"]')?.textContent ||
				node.getAttribute("aria-label") ||
				(node.querySelector("math") ?? node).textContent ||
				"";
			record(`math:${source.replace(/\s+/g, "")}`);
			return; // A KaTeX/MathJax wrapper and its MathML are one formula.
		}
		if (SKIP_TAGS.has(tag)) return;
		if (tag === "PRE" || tag === "CODE") {
			const code = blockText(node).trim();
			// A bare URL is often shown in monospace in reference/copy controls.
			// It is not a source example that should force the whole page.
			if (tag === "CODE" && /^https?:\/\/\S+$/i.test(code)) return;
			hasCode ||= code.length > 0;
			if (code.length >= (tag === "PRE" ? 1 : SIGNIFICANT_CODE_CHARS)) record(`${tag}:${code}`);
			return; // A code element inside pre is not a second block.
		}
		if (tag === "TABLE" && isDataTable(node)) record(`table:${blockText(node)}`);
		if (tag === "DETAILS" && !node.hasAttribute("open")) {
			for (let child = node.firstElementChild; child; child = child.nextElementSibling) {
				if (child.tagName.toUpperCase() === "SUMMARY") {
					visit(child);
					break;
				}
			}
			return;
		}
		for (let child = node.firstElementChild; child; child = child.nextElementSibling) visit(child);
	}
	if (root) visit(root);
	return hasCode;
}

/**
 * Extract readable content from raw HTML. By default, keep the article if it retains most
 * visible text and the page's significant structures, otherwise render the whole page.
 * Selectors, filters and outlines keep their existing extraction paths.
 */
export async function extractReadableFromHtml(
	html: string,
	url: string,
	format: ReadableFormat,
	options: ReadableExtractOptions = {},
): Promise<ReadableResult | null> {
	const renderOptions = { mode: "full", hidden: "drop", baseUrl: url } as const;
	const pageMarkdown =
		options.selector || options.filter || options.outline ? undefined : await renderHtml(html, renderOptions);
	// An article cannot retain any visible text when the whole-page rendering is empty.
	if (pageMarkdown !== undefined && !/\S/.test(pageMarkdown)) return null;

	modules ??= Promise.all([import("@oh-my-pi/pi-utils/dom"), import("@oh-my-pi/pi-utils/readability")]);
	const [{ parseHTML, Element }, { Readability }] = await modules;
	const { document } = parseHTML(html);
	const selected = options.selector ? document.querySelector(options.selector) : null;
	if (options.selector && !selected) return null;

	if (pageMarkdown !== undefined) {
		let pageText: string | undefined;
		const title = document.title;
		// Readability consumes the parsed document, so record the original structures first.
		const structures = new Map<string, number>();
		const pageHasCode = visitStructures(document.documentElement, key =>
			structures.set(key, (structures.get(key) ?? 0) + 1),
		);
		const article = new Readability(document, {
			serializer: node => (node instanceof Element ? node : null),
		}).parse();
		const content = article?.content;
		const articleHasCode =
			(pageHasCode || structures.size > 0) &&
			visitStructures(content ?? null, key => {
				const count = structures.get(key);
				if (count === 1) structures.delete(key);
				else if (count) structures.set(key, count - 1);
			});
		if (article && content && structures.size === 0 && (!pageHasCode || articleHasCode)) {
			const fragment = content.innerHTML;
			const articleMarkdown = await renderHtml(fragment, renderOptions);
			const articleText = markdownToPlainText(articleMarkdown);
			if (
				articleText.trim() &&
				articleCoverage((pageText ??= markdownToPlainText(pageMarkdown)), articleText) >= MIN_ARTICLE_COVERAGE
			) {
				const output = format === "text" ? blockText(content).trimEnd() : articleMarkdown.trim();
				return buildReadableResult(url, format, output, article);
			}
		}

		const output = format === "text" ? (pageText ?? markdownToPlainText(pageMarkdown)) : pageMarkdown;
		return buildReadableResult(url, format, /\S/.test(output) ? output : undefined, { title });
	}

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
			return await toReadableResult(url, format, undefined, () => html, { title: document.title }, options);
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

// Match the native writer's fenced blocks and inline spans before stripping their surrounding markup.
const MARKDOWN_CODE =
	/^([ \t>]*)(`{3,})(?!`)[^`\n]*\n([\s\S]*?)^\1\2[ \t]*$|\\[\\`]|(`+)(?!`)([^\n]+?)(?<!`)\4(?!`)|`+/gm;

function markdownToPlainText(markdown: string): string {
	const code: string[] = [];
	let marker = "\0";
	while (markdown.includes(marker)) marker += "\0";
	const protectedMarkdown = markdown.replace(
		MARKDOWN_CODE,
		(source, prefix = "", _fence, block: string | undefined, _ticks, span: string | undefined) => {
			if (block === undefined && span === undefined) return source;
			const text =
				block === undefined
					? span!.replace(/^ (.*) $/, "$1")
					: block
							.slice(0, -1)
							.split("\n")
							.map(line => (line.startsWith(prefix) ? line.slice(prefix.length) : line))
							.join("\n");
			return `${marker}${code.push(text) - 1}${marker}`;
		},
	);
	const plain = protectedMarkdown
		.replace(/^#{1,6}\s+/gm, "")
		.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
		.replace(/^\s*[-*+]\s+/gm, "")
		.replace(PLAIN_TEXT_MARKUP, (_match, escaped?: string) => escaped ?? "")
		.trim();
	return code.length
		? plain.replace(new RegExp(`${marker}(\\d+)${marker}`, "g"), (_, index) => code[Number(index)]!)
		: plain;
}

type ReadableMetadata = { title?: string | null; byline?: string | null; excerpt?: string | null };

/** Apply explicit extraction options to selected or article content. */
async function toReadableResult(
	url: string,
	format: ReadableFormat,
	textContent: string | null | undefined,
	htmlContent: () => string | null | undefined,
	meta: ReadableMetadata,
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
	return buildReadableResult(url, format, content, meta);
}

function buildReadableResult(
	url: string,
	format: ReadableFormat,
	content: string | undefined,
	meta: ReadableMetadata,
): ReadableResult | null {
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
