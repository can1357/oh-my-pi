import { Icon, NotFound, type NotFoundProps } from '@stencil-hq/ui';
import { For } from 'solid-js';
import { pageAt } from './pages';
import './missing.css';

/** The four pages a lost reader is most likely after, with the original's line for each. */
const WAYS = [
   { slug: 'quickstart', line: 'Install omp and run your first task.' },
   { slug: 'settings', line: 'Change how omp works.' },
   { slug: 'slash', line: 'Commands you can use during a session.' },
   { slug: 'cli', line: 'Terminal commands and options.' },
].flatMap(way => {
   const page = pageAt(way.slug);
   return page ? [{ page, line: way.line }] : [];
});

/**
 * omp's page for an address that leads nowhere: the shared 404 of every site, and under it
 * the four docs pages a lost reader is most likely after. `home` and `homeLabel` set where
 * the 404's way out leads (the home page, or the overview inside the docs).
 */
export function MissingPage(props: NotFoundProps) {
   return (
      <>
         <NotFound home={props.home} homeLabel={props.homeLabel} />
         <nav class="dx-ways" aria-label="Pages you may be looking for">
            <For each={WAYS}>
               {way => (
                  <a class="dx-way" href={way.page.href}>
                     <span class="dx-way-section stencil">
                        § {way.page.section.numeral} · {way.page.section.heading}
                     </span>
                     <span class="dx-way-title">{way.page.title}</span>
                     <span class="dx-way-line">{way.line}</span>
                     <Icon class="dx-way-arrow" name="arrow-right" size={16} aria-hidden="true" />
                  </a>
               )}
            </For>
         </nav>
      </>
   );
}
