import { preloadFilm, Section, TernReplay, type TernReplayState, theme } from '@stencil-hq/ui';
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from 'solid-js';
import { TURNS } from './casts/turns.gen';
import { CHANNELS, channelNumber, filmOf } from './channels.data';
import './transmissions.css';

/** How long a channel must stay current, in ms, before its turn starts: passing over the list plays nothing. */
const DWELL = 160;

/** Scroll given to the pending prompt before channel 01, as a share of one channel's. */
const LEAD = 0.5;

/** A longer gap between frames than this, in ms, is a tab that slept: the session resumes where it stood. */
const LONGEST_FRAME = 100;

/** Widest page, in px, that gets the narrow films. */
const NARROW = '(max-width: 640px)';

/**
 * One omp session over the page's sky, and the eight channels it runs
 * through. The terminal waits with `omp` typed at the shell prompt. The first
 * channel submits it; every other is the next turn in that same session, a film that
 * starts where the channel before it left the terminal.
 *
 * Scrolling past the section steps through the channels in order; where the
 * terminal can fill the viewport it is pinned for that stretch. Hovering,
 * focusing or pressing a channel goes to it directly. The terminal's ground is
 * plain at first and frosts over once the section is reached.
 */
export function Transmissions() {
   const [current, setCurrent] = createSignal<number>();
   /** The channel whose turn is on the terminal: the current one, once it has stayed so a moment. */
   const [played, setPlayed] = createSignal<number>();
   /** How far into that turn the terminal is, in ms. */
   const [elapsed, setElapsed] = createSignal(0);
   const [reached, setReached] = createSignal(false);
   const [near, setNear] = createSignal(false);
   const [narrow, setNarrow] = createSignal(false);
   const [pane, setPane] = createSignal<TernReplayState>('poster');
   const entries: HTMLButtonElement[] = [];
   let track: HTMLDivElement | undefined;
   let pin: HTMLDivElement | undefined;
   let dwell: number | undefined;

   const channelAt = (index: number | undefined) =>
      index === undefined ? undefined : CHANNELS[index];
   const grid = () => (narrow() ? 'narrow' : 'wide');
   const film = createMemo(() => filmOf(channelAt(played()), grid()));
   const turn = () => TURNS[channelAt(played())?.id ?? 'pending'];

   // Runs the turn, once its film is on screen, until its last frame is.
   createEffect(() => {
      const { from, until } = turn();
      if (pane() !== 'playing') return;
      let last = performance.now();
      const tick = (now: number) => {
         const step = Math.min(Math.max(now - last, 0), LONGEST_FRAME);
         last = now;
         if (setElapsed(at => at + step) < until - from) frame = requestAnimationFrame(tick);
      };
      let frame = requestAnimationFrame(tick);
      onCleanup(() => cancelAnimationFrame(frame));
   });
   // The channel most likely to come next is at hand before it is asked for.
   createEffect(() => {
      const next = CHANNELS[(played() ?? -1) + 1];
      if (!near() || !next || (pane() !== 'playing' && played() !== undefined)) return;
      const { track: frames, atlas } = filmOf(next, grid());
      preloadFilm(frames, atlas[theme()]);
   });
   const play = () => {
      if (current() === played()) return;
      setElapsed(0);
      setPlayed(current());
   };
   const select = (index: number, wait: number) => {
      window.clearTimeout(dwell);
      setCurrent(index);
      dwell = window.setTimeout(play, wait);
   };

   /**
    * The stretch of scrolling that steps through the channels, in px of `scrollY`: the one the
    * section is pinned for or, where it is not, the one that has most of the terminal in view.
    */
   const travel = (): { from: number; length: number; pinned: boolean } | undefined => {
      if (!track || !pin) return undefined;
      const box = track.getBoundingClientRect();
      const top = box.top + window.scrollY;
      const held = box.height - pin.offsetHeight;
      if (held > 1) {
         return { from: top - Number.parseFloat(getComputedStyle(pin).top), length: held, pinned: true };
      }
      const from = top + 0.75 * box.height - window.innerHeight;
      return { from, length: top + 0.25 * box.height - from, pinned: false };
   };
   /** The channel scrolling last stepped to; a channel picked by hand stays until scrolling steps again. */
   let stepped: number | undefined;
   const onScroll = () => {
      const stretch = travel();
      if (!stretch) return;
      const at = (window.scrollY - stretch.from) / stretch.length;
      const step = Math.floor(at * (CHANNELS.length + LEAD) - LEAD);
      if (at > 1 || step < 0 || step >= CHANNELS.length || step === stepped) return;
      stepped = step;
      select(step, DWELL);
   };
   /** Picks a channel by hand. While the section is pinned the page moves to that channel's place too, unseen. */
   const pick = (index: number) => {
      const stretch = travel();
      if (stretch?.pinned) {
         const at = (window.scrollY - stretch.from) / stretch.length;
         if (at >= 0 && at <= 1) {
            stepped = index;
            const place = (index + LEAD + 0.5) / (CHANNELS.length + LEAD);
            window.scrollTo({ top: stretch.from + place * stretch.length, behavior: 'instant' });
         }
      }
      select(index, 0);
   };

   onMount(() => {
      if (!pin) return;
      const width = window.matchMedia(NARROW);
      const onWidth = () => setNarrow(width.matches);
      onWidth();
      width.addEventListener('change', onWidth);
      window.addEventListener('scroll', onScroll, { passive: true });
      const watcher = new IntersectionObserver(
         observed => {
            const seen = observed.at(-1);
            if (!seen) return;
            if (seen.intersectionRatio >= 0.6) setReached(true);
            else if (!seen.isIntersecting) setReached(false);
            if (seen.isIntersecting) setNear(true);
         },
         { threshold: [0, 0.6] }
      );
      watcher.observe(pin);
      onCleanup(() => {
         watcher.disconnect();
         window.removeEventListener('scroll', onScroll);
         width.removeEventListener('change', onWidth);
         window.clearTimeout(dwell);
      });
   });

   return (
      <Section id="transmissions" title="Transmissions">
         <div
            class="oh-tx"
            ref={element => {
               track = element;
            }}
         >
            <div
               class={reached() ? 'oh-tx-pin is-reached' : 'oh-tx-pin'}
               ref={element => {
                  pin = element;
               }}
            >
               <div class="oh-tx-terminal">
                  <div class="oh-tx-ground" />
                  <div class="oh-tx-pane">
                     <TernReplay at={turn().from + elapsed()} film={film()} onState={setPane} />
                  </div>
                  <Show when={current() === undefined}>
                     <button
                        type="button"
                        class="oh-tx-submit"
                        aria-label="Submit omp"
                        onClick={() => pick(0)}
                     />
                  </Show>
               </div>
               <ol class="oh-tx-list">
                  <For each={CHANNELS}>
                     {(entry, index) => (
                        <li>
                           <button
                              ref={element => {
                                 entries[index()] = element;
                              }}
                              type="button"
                              class={index() === current() ? 'oh-ch is-current' : 'oh-ch'}
                              aria-current={index() === current()}
                              onPointerEnter={event => {
                                 if (event.pointerType === 'mouse') select(index(), DWELL);
                              }}
                              onClick={() => pick(index())}
                              onFocus={event => {
                                 if (event.currentTarget.matches(':focus-visible')) pick(index());
                              }}
                              onKeyDown={event => {
                                 const ahead =
                                    event.key === 'ArrowDown' || event.key === 'ArrowRight';
                                 const back = event.key === 'ArrowUp' || event.key === 'ArrowLeft';
                                 if (!ahead && !back) return;
                                 event.preventDefault();
                                 const next = index() + (ahead ? 1 : -1) + CHANNELS.length;
                                 entries[next % CHANNELS.length]?.focus();
                              }}
                           >
                              <i class="oh-ch-led" aria-hidden="true" />
                              <span class="oh-ch-no mono">{channelNumber(index())}</span>
                              <span class="oh-ch-label stencil">{entry.label}</span>
                              <span class="oh-ch-caption">{entry.caption}</span>
                           </button>
                        </li>
                     )}
                  </For>
               </ol>
            </div>
         </div>
      </Section>
   );
}
