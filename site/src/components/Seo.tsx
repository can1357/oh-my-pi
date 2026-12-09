import { canonicalFor } from "../seo";

export type SeoProps = {
	title: string;
	description?: string;
	/** Route path for the canonical + og:url, e.g. "/docs/quickstart". Null omits both (404). */
	path?: string | null;
	ogDescription?: string;
	noindex?: boolean;
};

/* Per-route head tags, rendered inside the route tree so React 19
   hoists them into document.head during SSR and on client-side
   navigation — one mechanism for both. Descriptions arrive final:
   docs call sites truncate to 155 chars, home/404 pass fixed copy.
   The prerender step serializes this same component into <head> of
   each static file (see src/entry-server.tsx) and strips the inline
   copies from the body. */
export function Seo({ title, description, path = null, ogDescription, noindex = false }: SeoProps) {
	const canonical = path == null ? null : canonicalFor(path);
	const shareDescription = (ogDescription ?? description ?? "").trim();
	return (
		<>
			<title>{title}</title>
			{description ? <meta name="description" content={description} /> : null}
			{canonical ? <link rel="canonical" href={canonical} /> : null}
			{noindex ? <meta name="robots" content="noindex" /> : null}
			<meta property="og:title" content={title} />
			{shareDescription ? <meta property="og:description" content={shareDescription} /> : null}
			{canonical ? <meta property="og:url" content={canonical} /> : null}
			<meta name="twitter:title" content={title} />
			{shareDescription ? <meta name="twitter:description" content={shareDescription} /> : null}
		</>
	);
}
