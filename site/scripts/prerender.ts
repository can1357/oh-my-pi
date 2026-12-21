#!/usr/bin/env bun
/* Build-time prerender writer. Reads the client build's dist/index.html
   template, fills per-route head + markup from the SSR bundle, and emits
   flat .html files (Cloudflare Pages serves x.html at /x, no trailing
   slash), plus 404.html, sitemap.xml, Markdown copies of the docs,
   llms.txt and the _headers that keep those copies out of search results.
   Removes dist-server afterwards. */
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = resolve(import.meta.dir, "..");
const DIST = join(ROOT, "dist");
const SEO_PLACEHOLDER = "<!--seo-head-->";
const HTML_PLACEHOLDER = "<!--ssr-html-->";
const SHARED_ROBOTS = '<meta name="robots" content="index, follow, max-image-preview:large" />';
const NOINDEX_ROBOTS = '<meta name="robots" content="noindex" />';
/** An unmatched path that only hits the top-level `*` route. */
const MISSING_PATH = "/__missing__";

type ServerBundle = {
	renderRoute(url: string): Promise<{ html: string; head: string }>;
	siteRoutes(): string[];
	sitemapUrls(): string[];
	docsPages(): Array<{ path: string; group: string; title: string; summary: string; lede: string }>;
	SITE: string;
};

function isServerBundle(value: unknown): value is ServerBundle {
	return (
		typeof value === "object" &&
		value !== null &&
		"renderRoute" in value &&
		typeof value.renderRoute === "function" &&
		"siteRoutes" in value &&
		typeof value.siteRoutes === "function" &&
		"sitemapUrls" in value &&
		typeof value.sitemapUrls === "function" &&
		"docsPages" in value &&
		typeof value.docsPages === "function" &&
		"SITE" in value &&
		typeof value.SITE === "string"
	);
}

/* Dynamic import: dist-server/entry-server.js is emitted by the preceding
   `vite build --ssr` step, so no static specifier can resolve at author time. */
const loaded: unknown = await import(pathToFileURL(join(ROOT, "dist-server", "entry-server.js")).href);
if (!isServerBundle(loaded))
	throw new Error("dist-server/entry-server.js has no renderRoute/siteRoutes/sitemapUrls/docsPages/SITE");
const server = loaded;

const template = await readFile(join(DIST, "index.html"), "utf8");
if (!template.includes(SEO_PLACEHOLDER) || !template.includes(HTML_PLACEHOLDER)) {
	throw new Error("dist/index.html is missing the <!--seo-head--> / <!--ssr-html--> placeholders");
}

function fill(head: string, body: string): string {
	return template.replace(SEO_PLACEHOLDER, () => head).replace(HTML_PLACEHOLDER, () => body);
}

const routes = server.siteRoutes();
const emitted: string[] = [];
/** Prerendered docs-route markup, reused for the search index (anchors + section text). */
const docsHtml = new Map<string, string>();
for (const url of routes) {
	const { html, head } = await server.renderRoute(url);
	if (!head.includes("<title>") || !head.includes('rel="canonical"')) {
		throw new Error(`prerender of ${url} produced no title/canonical`);
	}
	if (!/<h1[\s>]/.test(html)) throw new Error(`prerender of ${url} produced no <h1>`);
	if (/<title>/.test(html)) throw new Error(`prerender of ${url} left inline <title> in the body`);
	const out = url === "/" ? join(DIST, "index.html") : join(DIST, `${url.slice(1)}.html`);
	await mkdir(dirname(out), { recursive: true });
	await writeFile(out, fill(head, html));
	emitted.push(url);
	if (url === "/docs" || url.startsWith("/docs/")) docsHtml.set(url, html);
}

/* Unknown paths (including /docs/<typo>) serve 404.html with status 404. The
   template's shared robots tag becomes noindex; drop the in-tree duplicate
   so the head carries exactly one. */
const missing = await server.renderRoute(MISSING_PATH);
if (!missing.head.includes("noindex")) throw new Error("404 head is missing robots noindex");
const missingHead = missing.head.replace(/<meta\b[^>]*\bname="robots"[^>]*>/, "");
if (missingHead === missing.head) throw new Error("404 head has no robots tag to dedupe");
await writeFile(
	join(DIST, "404.html"),
	fill(missingHead, missing.html).replace(SHARED_ROBOTS, () => NOINDEX_ROBOTS),
);

const urls = server.sitemapUrls();
await writeFile(
	join(DIST, "sitemap.xml"),
	`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map(u => `  <url><loc>${u}</loc></url>`).join("\n")}\n</urlset>\n`,
);

/* Markdown copy of every docs page (/docs/<slug>.md, index.md for /docs)
   plus llms.txt and llms-full.txt (https://llmstxt.org), straight from the
   MDX source minus frontmatter, with site links made absolute.

   They duplicate the HTML docs, so Cloudflare Pages `_headers` gives each
   copy its page as rel=canonical (Google otherwise lists it as a duplicate
   or "crawled, not indexed") and marks llms*.txt noindex. */
const PAGES_DIR = join(ROOT, "src", "routes", "docs", "pages");
/** Pages honours at most this many `_headers` rules and drops the rest. */
const MAX_HEADER_RULES = 100;
const headerRules = ["/llms.txt", "/llms-full.txt"].map(path => `${path}\n  X-Robots-Tag: noindex`);
const llms = ["# omp docs", "", "> omp is a terminal coding agent. Every page below is also served as Markdown."];
const llmsFull: string[] = [];
let llmsGroup = "";
for (const page of server.docsPages()) {
	const file = `${page.path || "index"}`;
	const source = await readFile(join(PAGES_DIR, `${file}.mdx`), "utf8");
	const body = source
		.replace(/^---\n[\s\S]*?\n---\n/, "")
		.replaceAll("](/docs", `](${server.SITE}/docs`)
		.trim();
	const markdown = `# ${page.title}\n\n${page.lede ? `> ${page.lede}\n\n` : ""}${body}\n`;
	await writeFile(join(DIST, "docs", `${file}.md`), markdown);
	headerRules.push(`/docs/${file}.md\n  Link: <${server.SITE}/docs${page.path && `/${page.path}`}>; rel="canonical"`);
	if (page.group !== llmsGroup) {
		llmsGroup = page.group;
		llms.push("", `## ${page.group}`, "");
	}
	llms.push(`- [${page.title}](${server.SITE}/docs/${file}.md): ${page.summary}`);
	llmsFull.push(markdown);
}
await writeFile(join(DIST, "llms.txt"), `${llms.join("\n")}\n`);
await writeFile(join(DIST, "llms-full.txt"), llmsFull.join("\n---\n\n"));

/* Docs search index: one JSON file the palette fetches on first open. Sections
   are cut at the h2/h3 anchors the rehype headingIds plugin emitted into the
   same prerendered markup, so every result deep-links to the exact heading. */
/** Prerendered markup with tags stripped; entity decode covers the head-adjacent set. */
function htmlToText(fragment: string): string {
	return fragment
		.replace(/<(script|style)\b[\s\S]*?<\/\1>/g, " ")
		.replace(/<[^>]+>/g, " ")
		.replaceAll("&amp;", "&")
		.replaceAll("&lt;", "<")
		.replaceAll("&gt;", ">")
		.replaceAll("&quot;", '"')
		.replaceAll("&#39;", "'")
		.replace(/\s+/g, " ")
		.trim();
}

type SearchRecord = { p: string; g: string; t: string; h?: string; a?: string; x?: string };

const searchIndex: SearchRecord[] = [];
for (const page of server.docsPages()) {
	const html = docsHtml.get(`/docs${page.path && `/${page.path}`}`);
	if (!html) throw new Error(`no prerendered markup for /docs${page.path && `/${page.path}`}`);
	/* page-level record keeps the lede so title matches rank first */
	searchIndex.push({ p: page.path, g: page.group, t: page.title, x: page.lede });
	const headings: Array<{ start: number; end: number; heading: string; anchor: string }> = [];
	const headingRe = /<h[23]\b[^>]*\bid="([^"]+)"[^>]*>([\s\S]*?)<\/h[23]>/g;
	for (let m = headingRe.exec(html); m; m = headingRe.exec(html)) {
		headings.push({ start: m.index, end: m.index + m[0].length, heading: htmlToText(m[2]), anchor: m[1] });
	}
	headings.forEach((h, i) => {
		const bodyEnd = i + 1 < headings.length ? headings[i + 1].start : html.length;
		const text = htmlToText(html.slice(h.end, bodyEnd));
		if (!text) return;
		searchIndex.push({ p: page.path, g: page.group, t: page.title, h: h.heading, a: h.anchor, x: text });
	});
}
await Bun.write(join(DIST, "docs-search.json"), `${JSON.stringify(searchIndex)}\n`);

if (headerRules.length > MAX_HEADER_RULES) {
	throw new Error(`_headers needs ${headerRules.length} rules; Cloudflare Pages honours ${MAX_HEADER_RULES}`);
}
await writeFile(join(DIST, "_headers"), `${headerRules.join("\n\n")}\n`);

await rm(join(ROOT, "dist-server"), { recursive: true, force: true });

console.log(
	`prerendered ${emitted.length} routes + 404.html + sitemap.xml (${urls.length} urls) + llms.txt, docs Markdown copies, docs-search.json (${searchIndex.length} records) and _headers`,
);
for (const url of emitted) console.log(`  ${url}`);
