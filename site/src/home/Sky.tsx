import { Eclipse, type EclipseShape, OmpMark, rimPoint } from '@stencil-hq/ui';
import { createSignal, onCleanup, onMount } from 'solid-js';
import { OMP_HUE } from '../site/eclipse';
import './sky.css';

/** A body without its kind: centre and radius in fractions of a box (the radius of its width). */
interface Disc {
   x: number;
   y: number;
   radius: number;
}

/** What the page measures of itself to place the sky: sizes in px, scroll positions in px of `scrollY`. */
interface Layout {
   width: number;
   height: number;
   compact: boolean;
   /** The opening in the hero, in page coordinates. */
   hole: { left: number; top: number; width: number; height: number };
   /** Scroll at which the body has closed into its ring behind Transmissions. */
   ringAt: number;
   /** Scroll over which the ring opens out and sets under the catalogue. */
   growFrom: number;
   growTo: number;
}

/** The limb at the top of the wide page, in fractions of the hero's opening: the dark body fills the upper left, its lit mass rises from the lower right. */
const OPENING_LIMB: Disc = { x: 0.02, y: -0.67, radius: 1.1 };
/** Where on that rim the π stands, in turns clockwise from three o'clock. */
const OPENING_PERCH = 0.136;

/** The same limb on the compact page, where the opening starts below the fold: in fractions of the viewport. */
const COMPACT_LIMB: Disc = { x: -0.25, y: 0.25, radius: 1.6 };
const COMPACT_PERCH = 1 / 6;

/** The ring behind Transmissions, in fractions of the viewport. Agreed with the section's owner: it stands behind the right half of the terminal, clear of the session's text column. */
const RING: { wide: Disc; compact: Disc } = {
   wide: { x: 0.47, y: 0.53, radius: 0.13 },
   compact: { x: 0.5, y: 0.42, radius: 0.28 },
};

/** Under the catalogue and the footer the body has set: a great disc whose crest is this far down, below the viewport's edge, so only its glow rises into the page. */
const HORIZON = { crest: 1.16, radius: 1.3 };

/** Share of the way to the ring by which the opening has given way to the whole viewport. */
const ESCAPED = 0.7;
/** The stretch of that way over which the hero's opening heals back into wall, and the π has left by. */
const HEAL = { from: 0.35, to: 0.75 };
const PI_GONE = 0.3;
/** Past this share of a leg the body is drawn as the kind it is becoming. */
const TURN = 0.45;

/**
 * When the wall gives way, as shares of the escape, in four steps. Under the
 * hero the wall goes the whole width of the window at once: first down to the
 * foot of the band, then to the foot of the viewport. Then the opening's head
 * and far jamb go to the viewport's edges, and last what is left beside the
 * hero's plate. An edge only ever rests on a line no lettering crosses.
 */
const GIVE = { band: 0.12, foot: 0.32, head: 0.52, all: 0.72 };

function clamp(value: number): number {
   return Math.min(1, Math.max(0, value));
}

/** The body `share` of the way from `from` to `to`: the radius travels geometrically and the centre follows it, as when the view pulls back. */
function between(from: Disc, to: Disc, share: number): Disc {
   const radius = from.radius * (to.radius / from.radius) ** share;
   const along = (radius - from.radius) / (to.radius - from.radius);
   return {
      x: from.x + (to.x - from.x) * along,
      y: from.y + (to.y - from.y) * along,
      radius,
   };
}

/**
 * The page's sky: omp's eclipse, one body on one canvas fixed behind the
 * whole landing. At the top it is seen only through the hero's opening, the
 * limb with the π standing on its rim. Scrolling down, the opening gives way
 * edge by edge to the viewport's edges while the body travels down through
 * the band, pulling back into a ring behind Transmissions, and opens out
 * again to set under the catalogue; the hero's opening heals over behind
 * it. Every step is a function of the scroll position, so scrolling
 * up plays it backwards. Under reduced motion the sky is contained in the
 * hero, or the whole page's, with nothing in between.
 */
export function PageSky(props: { hole: HTMLElement | undefined }) {
   const [shape, setShape] = createSignal<EclipseShape>({ kind: 'limb', ...OPENING_LIMB });
   let layer: HTMLDivElement | undefined;
   let rider: SVGSVGElement | undefined;
   /** The band under the hero: the line its foot draws is the sill's first stop. */
   let band: HTMLElement | undefined;
   let layout: Layout | undefined;
   let pending = 0;

   let calm: MediaQueryList | undefined;

   const measure = () => {
      const hole = props.hole;
      if (!layer || !hole) return;
      const scrolled = window.scrollY;
      const height = layer.clientHeight;
      const box = hole.getBoundingClientRect();
      const top = (id: string) =>
         (document.getElementById(id)?.getBoundingClientRect().top ?? 0) + scrolled;
      const ringAt = Math.max(1, top('transmissions') - height * 0.12);
      // The ring holds for as long as Transmissions has the viewport, pinned or not: until the catalogue's heading is half way up it.
      const growFrom = Math.max(ringAt + 1, top('box') - height * 0.45);
      layout = {
         width: layer.clientWidth,
         height,
         compact: window.matchMedia('(max-width: 1079px)').matches,
         hole: { left: box.left, top: box.top + scrolled, width: box.width, height: box.height },
         ringAt,
         growFrom,
         growTo: growFrom + height * 0.6,
      };
   };

   const frame = () => {
      pending = 0;
      const hole = props.hole;
      const page = layout;
      if (!layer || !hole || !page) return;
      const scrolled = window.scrollY;
      const aspect = page.width / page.height;
      const held = calm?.matches;
      const toRing = held
         ? Number(scrolled >= page.hole.height)
         : clamp(scrolled / page.ringAt);
      const toHorizon = held
         ? Number(scrolled >= page.growTo)
         : clamp((scrolled - page.growFrom) / (page.growTo - page.growFrom));

      const limb: Disc = page.compact
         ? COMPACT_LIMB
         : {
              x: (page.hole.left + OPENING_LIMB.x * page.hole.width) / page.width,
              y: (page.hole.top + OPENING_LIMB.y * page.hole.height) / page.height,
              radius: (OPENING_LIMB.radius * page.hole.width) / page.width,
           };
      const ring = page.compact ? RING.compact : RING.wide;
      const horizon: Disc = {
         x: 0.5,
         y: HORIZON.crest + HORIZON.radius * aspect,
         radius: HORIZON.radius,
      };
      const body =
         toHorizon > 0 ? between(ring, horizon, toHorizon) : between(limb, ring, toRing);
      const closed = toHorizon > 0 ? toHorizon < TURN : toRing > TURN;
      const next: EclipseShape = { kind: closed ? 'ring' : 'limb', ...body };
      const last = shape();
      if (
         last.kind !== next.kind ||
         last.x !== next.x ||
         last.y !== next.y ||
         last.radius !== next.radius
      )
         setShape(next);

      if (rider) {
         const foot = rimPoint(next, page.compact ? COMPACT_PERCH : OPENING_PERCH, aspect);
         rider.style.left = `${foot.x * 100}%`;
         rider.style.top = `${foot.y * 100}%`;
         rider.style.opacity = String(1 - clamp(toRing / PI_GONE));
      }
      hole.style.setProperty(
         '--oh-heal',
         String(clamp((toRing - HEAL.from) / (HEAL.to - HEAL.from)))
      );

      const escape = clamp(toRing / ESCAPED);
      if (escape >= GIVE.all) {
         layer.style.clipPath = 'none';
         return;
      }
      // The window is the hero's opening and, under it, the full width down to the sill.
      const opening = hole.getBoundingClientRect();
      const wide = page.width;
      const head = escape >= GIVE.head ? 0 : Math.max(0, opening.top);
      const far = escape >= GIVE.head ? wide : opening.right;
      const shelf = Math.max(head, opening.bottom);
      const sill =
         escape >= GIVE.foot
            ? page.height
            : escape >= GIVE.band
              ? Math.max(shelf, band?.getBoundingClientRect().bottom ?? shelf)
              : shelf;
      layer.style.clipPath = `polygon(${opening.left}px ${head}px, ${far}px ${head}px, ${far}px ${shelf}px, ${wide}px ${shelf}px, ${wide}px ${sill}px, 0px ${sill}px, 0px ${shelf}px, ${opening.left}px ${shelf}px)`;
   };

   const schedule = () => {
      if (pending === 0) pending = requestAnimationFrame(frame);
   };
   const settle = () => {
      measure();
      schedule();
   };

   onMount(() => {
      const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
      calm = motion;
      band = document.getElementById('compatible') ?? undefined;
      // The page's own box changes height as its plates are fitted and its faces load.
      const watcher = new ResizeObserver(settle);
      if (layer?.parentElement) watcher.observe(layer.parentElement);
      window.addEventListener('scroll', schedule, { passive: true });
      window.addEventListener('resize', settle);
      motion.addEventListener('change', schedule);
      // The wall's plates arrive on a transform: the opening is where it belongs once that has ended.
      const hole = props.hole;
      hole?.addEventListener('animationend', settle);
      onCleanup(() => {
         hole?.removeEventListener('animationend', settle);
         watcher.disconnect();
         window.removeEventListener('scroll', schedule);
         window.removeEventListener('resize', settle);
         motion.removeEventListener('change', schedule);
         cancelAnimationFrame(pending);
      });
      settle();
   });

   return (
      <div
         ref={element => {
            layer = element;
         }}
         class="oh-pagesky"
         aria-hidden="true"
      >
         <Eclipse shape={shape()} hue={OMP_HUE} ground="auto" quiet />
         <OmpMark
            ref={element => {
               rider = element;
            }}
            class="oh-sky-pi"
         />
      </div>
   );
}
