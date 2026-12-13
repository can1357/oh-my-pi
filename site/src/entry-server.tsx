/* ---------------------------------------------------------------- *
 *  Server entry for the build-time prerender step (never shipped to
 *  browsers). Renders each route with React 19 `prerender` — which
 *  waits for the docs' lazy()/Suspense chunks — inside a
 *  StaticRouter, then serializes the same <Seo/> tags the client
 *  hoists into <head> for that route.
 *
 *  Route list, titles and descriptions all derive from the data the
 *  router/sidebar already use (`flatPages` + each page's MDX `meta`
 *  via `pageMeta`); docs descriptions are frontmatter `description`
 *  when present, else the page's first rendered paragraph.
 * ---------------------------------------------------------------- */

import { StrictMode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { prerender } from "react-dom/static";
import { StaticRouter } from "react-router-dom";
import { App } from "./App";
import type { MdxMeta } from "./components/docs/MdxPage";
import { flatPages } from "./components/docs/nav";
import { Seo, type SeoProps } from "./components/Seo";
import {
	DOCS_INDEX_TITLE,
	HOME_DESCRIPTION,
	HOME_OG_DESCRIPTION,
	HOME_TITLE,
	NOT_FOUND_DESCRIPTION,
	NOT_FOUND_TITLE,
	SITE,
	canonicalFor,
	firstParagraph,
	stripInlineSeo,
	truncateDescription,
} from "./seo";

/** Every docs page's MDX frontmatter, keyed by slug ("" is /docs). */
const metaBySlug = new Map<string, MdxMeta>();
const PAGE_DIR = "./routes/docs/pages/";
for (const [file, meta] of Object.entries(
	import.meta.glob<MdxMeta>("./routes/docs/pages/*.mdx", { eager: true, import: "meta" }),
)) {
	const name = file.slice(PAGE_DIR.length, -".mdx".length);
	const slug = name === "index" ? "" : name;
	if (meta.slug !== slug) throw new Error(`${file}: frontmatter slug "${meta.slug}" must be "${slug}"`);
	metaBySlug.set(slug, meta);
}
/* The sidebar (`nav.ts`) and the page files must agree exactly: a page
   missing from either side, or a header that disagrees with its sidebar
   entry, fails the prerender instead of shipping a broken link. */
for (const page of flatPages) {
	const meta = metaBySlug.get(page.path);
	const file = `${PAGE_DIR}${page.path || "index"}.mdx`;
	if (!meta) throw new Error(`nav.ts lists /docs/${page.path} but ${file} does not exist`);
	if (meta.title !== page.title) throw new Error(`${file}: title "${meta.title}" must match nav.ts "${page.title}"`);
	if (meta.group !== page.group) throw new Error(`${file}: group "${meta.group}" must match nav.ts "${page.group}"`);
}
for (const slug of metaBySlug.keys()) {
	if (!flatPages.some(p => p.path === slug))
		throw new Error(`${PAGE_DIR}${slug || "index"}.mdx is missing from nav.ts`);
}

/** One docs page as the Markdown export (`llms.txt`, `.md` copies) lists it, in sidebar order. */
export type DocsPage = { path: string; group: string; title: string; summary: string; lede: string };

/** Every docs page in sidebar order, for the prerender step's Markdown export. */
export function docsPages(): DocsPage[] {
	return flatPages.map(p => ({
		path: p.path,
		group: p.group,
		title: p.title,
		summary: p.summary ?? "",
		lede: metaBySlug.get(p.path)?.lede ?? "",
	}));
}

/** Every prerendered URL, derived from the sidebar's `flatPages` — never hand-copied. */
export function siteRoutes(): string[] {
	return ["/", "/docs", ...flatPages.filter(p => p.path !== "").map(p => `/docs/${p.path}`)];
}

function notFoundSeo(): SeoProps {
	return { title: NOT_FOUND_TITLE, description: NOT_FOUND_DESCRIPTION, path: null, noindex: true };
}

/** Per-route head data for a URL; `html` is the prerendered fragment (for first-paragraph fallback). */
export function routeSeoFor(url: string, html = ""): SeoProps {
	if (url === "/") {
		return { title: HOME_TITLE, description: HOME_DESCRIPTION, ogDescription: HOME_OG_DESCRIPTION, path: "/" };
	}
	const slug = url === "/docs" ? "" : url.startsWith("/docs/") ? url.slice("/docs/".length) : null;
	if (slug !== null) {
		const meta = metaBySlug.get(slug);
		if (meta) {
			return {
				title: slug === "" ? DOCS_INDEX_TITLE : `${meta.title} — omp docs`,
				description: truncateDescription(meta.description ?? firstParagraph(html) ?? meta.lede ?? "") || undefined,
				path: slug === "" ? "/docs" : `/docs/${slug}`,
			};
		}
	}
	return notFoundSeo();
}

/** Absolute sitemap URLs, no trailing slash (home keeps `https://omp.sh/`). */
export function sitemapUrls(): string[] {
	return siteRoutes().map(route => canonicalFor(route));
}

export { SITE };

/** Render one route: stripped body fragment + the <head> tags for the template. */
export async function renderRoute(url: string): Promise<{ html: string; head: string }> {
	const { prelude } = await prerender(
		<StrictMode>
			<StaticRouter location={url}>
				<App />
			</StaticRouter>
		</StrictMode>,
	);
	const decoder = new TextDecoder();
	let raw = "";
	for await (const chunk of prelude as unknown as AsyncIterable<Uint8Array | string>) {
		raw += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
	}
	raw += decoder.decode();
	return { html: stripInlineSeo(raw), head: renderToStaticMarkup(<Seo {...routeSeoFor(url, raw)} />) };
}
