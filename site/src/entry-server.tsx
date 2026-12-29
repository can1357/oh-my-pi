import { generateHydrationScript, renderToString } from 'solid-js/web';
import { App } from './App';
import { type LoadedPage, loadPage, pageForPath, PAGES } from './docs/shell/pages';
import { routeHead } from './seo';

/** A static Pages document and, for docs, the corresponding Markdown export. */
export interface PrerenderedPage {
   url: string;
   html: string;
   head: string;
   manual?: LoadedPage;
   noindex?: boolean;
   missing?: boolean;
}

/** Emit the app's public routes in sitemap order, followed by the OG stage and catch-all. */
export async function* prerenderPages(): AsyncGenerator<PrerenderedPage> {
   for (const url of ['/', ...PAGES.map(page => page.href), '/og', '/__missing__']) {
      const page = pageForPath(url);
      const manual = page ? await loadPage(page) : undefined;
      const missing = url === '/__missing__';
      const html = renderToString(() => <App url={url} initial={manual} />);
      const head = routeHead(url, manual);
      yield {
         url,
         html,
         head: missing ? head : `${head}\n${generateHydrationScript()}`,
         manual,
         missing,
         noindex: missing || url === '/og',
      };
   }
}

export { canonicalFor } from './seo';
