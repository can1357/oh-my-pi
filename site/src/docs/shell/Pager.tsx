import { Icon } from '@stencil-hq/ui';
import { Show } from 'solid-js';
import { type DocsPage, PAGES } from './pages';
import './pager.css';

/** Props of one pager plate. */
interface TurnProps {
   way: 'previous' | 'next';
   /** The neighbour in that direction; absent at either end of the manual. */
   page: DocsPage | undefined;
}

/** One plate of the pager: the neighbour's section, title and summary, or the end of the run. */
function Turn(props: TurnProps) {
   return (
      <Show
         when={props.page}
         fallback={
            <div class={`dx-turn dx-turn--${props.way} is-end`}>
               <span class="stencil">
                  {props.way === 'previous' ? 'First page of the manual' : 'Last page of the manual'}
               </span>
            </div>
         }
      >
         {page => (
            <a
               class={`dx-turn dx-turn--${props.way}`}
               href={page().href}
               rel={props.way === 'previous' ? 'prev' : 'next'}
            >
               <span class="dx-turn-way stencil">
                  <Icon
                     name={props.way === 'previous' ? 'arrow-left' : 'arrow-right'}
                     size={12}
                     aria-hidden="true"
                  />
                  {props.way === 'previous' ? 'Previous' : 'Next'}
                  <i class="mono">§ {page().section.numeral}</i>
               </span>
               <span class="dx-turn-title">{page().title}</span>
               <Show when={page().summary}>
                  <span class="dx-turn-line">{page().summary}</span>
               </Show>
            </a>
         )}
      </Show>
   );
}

/** The foot of a docs page: the previous and the next page of the manual as two plates. */
export function Pager(props: { page: DocsPage }) {
   return (
      <nav class="dx-pager" aria-label="Previous and next page">
         <Turn way="previous" page={PAGES[props.page.ordinal - 2]} />
         <Turn way="next" page={PAGES[props.page.ordinal]} />
      </nav>
   );
}
