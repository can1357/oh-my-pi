import { For } from 'solid-js';
import { Artboard } from '../og/Artboard';
import { ARTBOARD_HEIGHT, ARTBOARD_WIDTH } from '../og/size';
import { createViewport } from '../og/viewport';

const CROPS = ['tl', 'tr', 'bl', 'br'];

/**
 * The link-preview artboard on a bare stage: nothing scrolls, and a window of
 * exactly 1200×630 shows the card and nothing else. A smaller window scales it
 * down to fit; a larger one shows it mounted in the wall between crop marks.
 */
export default function OgScreen() {
   const viewport = createViewport();
   const fit = () =>
      Math.min(1, viewport().width / ARTBOARD_WIDTH, viewport().height / ARTBOARD_HEIGHT);

   return (
      <main
         id="main"
         class="oo-stage"
         style={{
            '--oo-w': `${ARTBOARD_WIDTH}px`,
            '--oo-h': `${ARTBOARD_HEIGHT}px`,
            '--oo-fit': fit(),
         }}
      >
         <div class="oo-mount">
            <Artboard rem={viewport().rem} />
            <For each={CROPS}>
               {corner => <span class={`oo-crop oo-crop--${corner}`} aria-hidden="true" />}
            </For>
            <p class="oo-caption stencil">
               <span>
                  OG-01 · Link preview · {ARTBOARD_WIDTH} × {ARTBOARD_HEIGHT}
               </span>
               <span>
                  Capture <code>#og-card</code> at scale 2 · polarity pinned dark
               </span>
            </p>
         </div>
      </main>
   );
}
