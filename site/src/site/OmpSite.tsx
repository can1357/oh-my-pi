import { createSignal, type ParentProps } from 'solid-js';
import { DocsSearch } from '../docs/shell/DocsSearch';
import { OmpBar } from './OmpBar';
import { OmpFooter } from './OmpFooter';
import './omp-site.css';

/**
 * Frame of every omp.sh page outside the docs: the floating bar, the screen,
 * the closing plate. The bar's search key opens the docs search from here
 * too.
 */
export function OmpSite(props: ParentProps) {
   const [searching, setSearching] = createSignal(false);

   return (
      <>
         <OmpBar search={{ open: searching(), onOpen: () => setSearching(true) }} />
         <div class="os-site">{props.children}</div>
         <OmpFooter />
         <DocsSearch open={searching()} onClose={() => setSearching(false)} headings={undefined} />
      </>
   );
}
