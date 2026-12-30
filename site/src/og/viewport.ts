import { type Accessor, createSignal, onCleanup, onMount } from 'solid-js';
import { ARTBOARD_HEIGHT, ARTBOARD_WIDTH } from './size';

/** What the artboard needs to know about the window it is shown in. */
export interface Viewport {
   /** Window width, px. */
   width: number;
   /** Window height, px. */
   height: number;
   /** Root font size, px: the wall's module shrinks it on narrow windows, and the artboard must not follow. */
   rem: number;
}

function measure(): Viewport {
   return {
      width: window.innerWidth,
      height: window.innerHeight,
      rem: parseFloat(getComputedStyle(document.documentElement).fontSize),
   };
}

/** The window's size and root font size, kept current across resizes for the lifetime of the calling component. */
export function createViewport(): Accessor<Viewport> {
   const [viewport, setViewport] = createSignal<Viewport>({
      width: ARTBOARD_WIDTH,
      height: ARTBOARD_HEIGHT,
      rem: 16,
   });
   onMount(() => {
      const update = () => setViewport(measure());
      update();
      window.addEventListener('resize', update);
      onCleanup(() => window.removeEventListener('resize', update));
   });
   return viewport;
}
