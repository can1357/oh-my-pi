import { For, Show } from 'solid-js';
import { PROVIDERS } from './providers.data';
import './compatible.css';

/** The roster once, as a run of marks; the copy that names the providers is the one read out. */
function Marks(props: { named?: true }) {
   return (
      <ul
         class="oh-band-set"
         aria-label={props.named ? 'Compatible providers' : undefined}
         aria-hidden={props.named ? undefined : 'true'}
      >
         <For each={PROVIDERS}>
            {provider => (
               <li class="oh-band-mark">
                  <i class="oh-band-glyph" style={{ '--logo': `url("${provider.logo}")` }} />
                  <Show when={props.named}>
                     <span class="oh-band-name">{provider.name}</span>
                  </Show>
               </li>
            )}
         </For>
      </ul>
   );
}

/**
 * Compatible with: the band that splits the page under the opening, as wide
 * as the window. The twenty-six provider marks drift left on a belt, two
 * copies end to end so it never runs out; a second belt in the accent shows
 * through a window in the middle, so each mark lights as it crosses the
 * centre. Under reduced motion the belt stands still.
 */
export function Compatible() {
   return (
      <section
         class="oh-band"
         id="compatible"
         aria-labelledby="oh-band-title"
         style={{ '--tile-cols': 18, '--tile-rows': 2 }}
      >
         <h2 class="oh-band-label stencil" id="oh-band-title">
            compatible
         </h2>
         <div class="oh-band-run">
            <div class="oh-band-belt">
               <Marks named />
               <Marks />
            </div>
            <div class="oh-band-lit" aria-hidden="true">
               <div class="oh-band-belt">
                  <Marks />
                  <Marks />
               </div>
            </div>
         </div>
      </section>
   );
}
