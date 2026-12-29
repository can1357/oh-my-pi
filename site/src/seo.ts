import { type LoadedPage, pageForPath } from './docs/shell/pages';
import { SITE } from './site/links';

const HOME_TITLE = 'omp — a coding agent with the IDE wired in';
const HOME_DESCRIPTION =
   'omp is a coding agent for the terminal: subagents, plan mode, LSP, DAP, hindsight memory, hashline edits, and time-traveling rules — with a native Rust engine doing the heavy lifting. Built by Stencil Labs.';
const HOME_OG_DESCRIPTION =
   'Subagents, plan mode, LSP, DAP, hindsight memory, hashline edits, time-traveling rules — with a native Rust engine doing the heavy lifting.';

/** An absolute canonical or sitemap URL. */
export function canonicalFor(path: string): string {
   return `${SITE}${path}`;
}

function escapeHtml(text: string): string {
   return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

/** Route-specific head tags shared by the static output and browser navigation. */
export function routeHead(pathname: string, loaded?: LoadedPage): string {
   const path = pathname.replace(/\/$/, '') || '/';
   const page = pageForPath(pathname);
   const meta = page && loaded?.page === page ? loaded.module.meta : undefined;
   let title: string;
   let description: string;
   let canonical: string | undefined;
   if (path === '/') {
      title = HOME_TITLE;
      description = HOME_DESCRIPTION;
      canonical = canonicalFor('/');
   } else if (page) {
      title = page.path ? `${page.title} — omp docs` : 'Docs — omp';
      description = meta?.description ?? page.summary ?? meta?.lede ?? page.title;
      canonical = canonicalFor(page.href);
   } else if (path.toLowerCase() === '/og') {
      title = 'Link preview — omp';
      description = HOME_OG_DESCRIPTION;
      canonical = canonicalFor('/og');
   } else {
      title = 'Page not found — omp';
      description = 'We could not find that page. Start from the docs overview or pick a guide.';
   }

   const robots = path.toLowerCase() === '/og' || !canonical ? 'noindex' : 'index, follow, max-image-preview:large';
   const social = escapeHtml(path === '/' ? HOME_OG_DESCRIPTION : description);
   const escapedTitle = escapeHtml(title);
   return `<title>${escapedTitle}</title>
<meta data-omp-head name="description" content="${escapeHtml(description)}" />
<meta data-omp-head name="robots" content="${robots}" />
<meta data-omp-head property="og:title" content="${escapedTitle}" />
<meta data-omp-head property="og:description" content="${social}" />
<meta data-omp-head name="twitter:title" content="${escapedTitle}" />
<meta data-omp-head name="twitter:description" content="${social}" />${canonical ? `
<link data-omp-head rel="canonical" href="${canonical}" />
<meta data-omp-head property="og:url" content="${canonical}" />` : ''}`;
}
