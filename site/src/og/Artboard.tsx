import {
   Command,
   Eclipse,
   type EclipseShape,
   OmpMark,
   rimPoint,
   StencilMark,
} from '@stencil-hq/ui';
import { OMP_HUE } from '../site/eclipse';
import { ARTBOARD_HEIGHT, ARTBOARD_WIDTH } from './size';
import './og.css';

/**
 * The limb as the original card had it: the dark body fills the upper left and
 * carries the lettering, and the lit mass rises from under the command plate to
 * the right edge.
 */
const LIMB: EclipseShape = { kind: 'limb', x: 0.1145, y: -1.2852, radius: 1.25 };

/** Where on the rim the π stands, in turns from three o'clock: on the rise of the mass, clear of the lettering. */
const PERCH = 0.16;

const FOOT = rimPoint(LIMB, PERCH, ARTBOARD_WIDTH / ARTBOARD_HEIGHT);

/** The install command the card prints. */
const INSTALL = 'curl -fsSL https://omp.sh/install | sh';

/** How much larger than a control the command plate is printed: a link card is read at a fraction of its size. */
const PLATE_SCALE = 1.375;

/** Props for {@link Artboard}. */
export interface ArtboardProps {
   /** Root font size of the page, px. The command plate is a library control sized in rem; the artboard cancels that so the card is the same at every window size. */
   rem: number;
}

/**
 * The link-preview card, always dark and always 1200×630: omp's eclipse with
 * the π standing on its rim, and in the sky beside it the omp lockup, the
 * headline, the install command and the Stencil lockup. Capture `#og-card`.
 */
export function Artboard(props: ArtboardProps) {
   return (
      <article id="og-card" class="oo-card is-dark" aria-label="omp link preview">
         <Eclipse shape={LIMB} hue={OMP_HUE} />
         <OmpMark
            class="oo-pi"
            style={{
               left: `${FOOT.x * 100}%`,
               top: `${FOOT.y * 100}%`,
               '--oo-lean': `${(PERCH - 0.25) * 360}deg`,
            }}
         />

         <header class="oo-lockup">
            <OmpMark class="oo-lockup-mark" />
            omp
         </header>

         <div class="oo-copy">
            <p class="oo-soon">
               <i class="oo-led" aria-hidden="true" />
               omp², soon!
            </p>
            <h1 class="oo-headline">
               A coding agent
               <br />
               <span class="oo-headline-dim">with the</span>
               <br />
               <span class="oo-headline-blue">IDE wired in</span>.
            </h1>
            <p class="oo-lede">
               An agentic harness with all you need built in, powered by a native Rust core.
               <span class="oo-lede-strong">
                  Windows-native, skip the <s>WSL.</s>
               </span>
            </p>
         </div>

         <footer class="oo-foot">
            <div class="oo-plate">
               <div style={{ zoom: (16 / props.rem) * PLATE_SCALE }}>
                  <Command text={INSTALL} />
               </div>
            </div>
            <span class="oo-maker">
               <StencilMark class="oo-maker-mark" />
               Stencil
            </span>
         </footer>
      </article>
   );
}
