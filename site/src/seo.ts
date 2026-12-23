/* ---------------------------------------------------------------- *
 *  Shared SEO constants + pure helpers. Used by the client <Seo/>
 *  tree (React 19 <title>/<meta> hoisting keeps document.head in
 *  sync on client-side navigation) and by the build-time prerender
 *  step (src/entry-server.tsx + scripts/prerender.ts), so static
 *  files and client navigation always agree.
 * ---------------------------------------------------------------- */

export const SITE = "https://omp.sh";

export const HOME_TITLE = "omp — a coding agent with the IDE wired in";
export const HOME_DESCRIPTION =
	"omp is a coding agent for the terminal: subagents, plan mode, LSP, DAP, hindsight memory, hashline edits, and time-traveling rules — with a native Rust engine doing the heavy lifting. Built by Stencil Labs.";
export const HOME_OG_DESCRIPTION =
	"Subagents, plan mode, LSP, DAP, hindsight memory, hashline edits, time-traveling rules — with a native Rust engine doing the heavy lifting.";

export const DOCS_INDEX_TITLE = "Docs — omp";

export const NOT_FOUND_TITLE = "Page not found — omp";
export const NOT_FOUND_DESCRIPTION =
	"We couldn't find that page. It may have moved, or the address is wrong — start from the docs overview or pick a guide.";

/** Absolute canonical URL: no trailing slash, except `/` which keeps `https://omp.sh/`. */
export function canonicalFor(path: string): string {
	return path === "/" ? `${SITE}/` : `${SITE}${path}`;
}

const NAMED_ENTITIES: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	nbsp: " ",
	rsquo: "’",
	lsquo: "‘",
	ldquo: "“",
	rdquo: "”",
	mdash: "—",
	ndash: "–",
	hellip: "…",
};

/** Decode the HTML entities React escapes into static markup. */
export function decodeEntities(text: string): string {
	return text.replace(/&(#\d+|#x[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]+);/g, (entity, body: string) => {
		if (body[0] === "#") {
			const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
			if (Number.isFinite(code)) return String.fromCodePoint(code);
			return entity;
		}
		return NAMED_ENTITIES[body] ?? entity;
	});
}

/** Length after React's attribute escaping (`&` → `&amp;`, `'` → `&#x27;`, …). */
function escapedLength(text: string): number {
	let len = 0;
	for (const ch of text) {
		len += ch === "&" ? 5 : ch === "<" || ch === ">" ? 4 : ch === '"' || ch === "'" ? 6 : 1;
	}
	return len;
}

/* Cut at a word boundary so the escaped meta content is ≤ max chars,
   appending `…` only when cut. Measures the escaped length because
   React escapes quotes/apostrophes after truncation. */
export function truncateDescription(text: string, max = 155): string {
	const clean = text.replace(/\s+/g, " ").trim();
	if (escapedLength(clean) <= max) return clean;
	let end = max;
	for (;;) {
		const cut = clean.lastIndexOf(" ", end);
		const candidate = cut <= 0 ? clean.slice(0, end) : clean.slice(0, cut);
		if (escapedLength(candidate) + 1 <= max) return `${candidate}…`;
		end = cut > 0 ? cut - 1 : end - 8;
		if (end <= 0) return "…";
	}
}

/** Text of the page's first rendered paragraph: the first `<p>` after the `<h1>`. */
export function firstParagraph(html: string): string {
	const h1 = html.search(/<h1[\s>]/);
	const scope = h1 >= 0 ? html.slice(h1) : html;
	const match = /<p\b[^>]*>([\s\S]*?)<\/p>/.exec(scope);
	if (!match) return "";
	return decodeEntities(match[1].replace(/<[^>]*>/g, ""))
		.replace(/\s+/g, " ")
		.trim();
}

/* Per-route tags rendered inside the route tree. The prerender step
   moves this same markup into <head> of each static file, so strip
   the inline copies out of the prerendered body fragment. */
const INLINE_SEO_PATTERNS = [
	/<title>[\s\S]*?<\/title>/,
	/<meta\b[^>]*\bname="description"[^>]*>/,
	/<link\b[^>]*\brel="canonical"[^>]*>/,
	/<meta\b[^>]*\bproperty="og:(?:title|description|url)"[^>]*>/g,
	/<meta\b[^>]*\bname="twitter:(?:title|description)"[^>]*>/g,
	/<meta\b[^>]*\bname="robots"[^>]*\bcontent="noindex"[^>]*>/,
];

/** Remove the in-tree <Seo/> tags from a prerendered body fragment. */
export function stripInlineSeo(html: string): string {
	let out = html;
	for (const pattern of INLINE_SEO_PATTERNS) {
		pattern.lastIndex = 0;
		out = out.replace(pattern, "");
	}
	return out;
}
