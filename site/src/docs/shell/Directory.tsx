import { For, Show } from 'solid-js';
import { SECTIONS, twoDigits } from './pages';
import './directory.css';

/** How many page titles a placard lists before it says how many more there are. */
const LISTED = 3;

/**
 * The overview's directory: one placard per section of the manual, carrying its numeral,
 * name, page count and first pages. The numeral opens the section; each title opens its page.
 */
export function Directory() {
   return (
      <nav class="dx-directory" aria-label="Sections of the manual">
         <For each={SECTIONS}>
            {section => {
               // The first section opens on the overview itself: its door leads one page on.
               const door = section.pages[0].path === '' ? section.pages[1] : section.pages[0];
               return (
                  <section class="dx-placard">
                     <a
                        class="dx-placard-door"
                        href={door.href}
                        aria-label={`Section ${section.numeral}: ${section.heading}`}
                     >
                        <span class="dx-placard-numeral" aria-hidden="true">
                           {section.numeral}
                        </span>
                        <span class="dx-placard-name stencil">{section.heading}</span>
                     </a>
                     <span class="dx-placard-count mono">
                        {twoDigits(section.pages.length)} pages
                     </span>
                     <ul class="dx-placard-pages">
                        <For each={section.pages.slice(0, LISTED)}>
                           {page => (
                              <li>
                                 <a href={page.href} title={page.summary}>
                                    {page.title}
                                 </a>
                              </li>
                           )}
                        </For>
                     </ul>
                     <Show when={section.pages.length > LISTED}>
                        <span class="dx-placard-more mono">
                           + {section.pages.length - LISTED} more
                        </span>
                     </Show>
                  </section>
               );
            }}
         </For>
      </nav>
   );
}
