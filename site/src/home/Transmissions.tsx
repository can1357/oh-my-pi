import {
   type CastSink,
   Section,
   TernLive,
   type TernLiveState,
} from '@stencil-hq/ui';
import { createEffect, createSignal, For, onCleanup, onMount, Show, untrack } from 'solid-js';
import { type ChannelId, CHANNELS, channelNumber, openingOf } from './channels.data';
import { createSession, type Session, type SessionRecording } from './casts/session';
import './transmissions.css';

/** How long a channel must stay current, in ms, before its turn starts: passing over the list plays nothing. */
const DWELL = 160;

/** Scroll given to the pending prompt before channel 01, as a share of one channel's. */
const LEAD = 0.5;

/** A longer gap between frames than this, in ms, is a tab that slept: the session resumes where it stood. */
const LONGEST_FRAME = 100;


/** Widest page, in px, that gets the narrow stills. */
const NARROW = '(max-width: 640px)';

/**
 * One omp session over the page's sky, and the eight channels it runs
 * through. The terminal waits with `omp` typed at the shell prompt. The first
 * channel submits it; from then on every channel is another turn in that same running
 * session, in whatever order they come, and nothing ever starts over.
 *
 * Scrolling past the section steps through the channels in order; where the
 * terminal can fill the viewport it is pinned for that stretch. Hovering,
 * focusing or pressing a channel goes to it directly. The terminal's ground is
 * plain at first and frosts over once the section is reached.
 */
export function Transmissions() {
   const [current, setCurrent] = createSignal<number>();
   const [reached, setReached] = createSignal(false);
   const [pane, setPane] = createSignal<TernLiveState>('poster');
   const [sink, setSink] = createSignal<CastSink>();
   const [recording, setRecording] = createSignal<SessionRecording<ChannelId>>();
   const entries: HTMLButtonElement[] = [];
   let track: HTMLDivElement | undefined;
   let pin: HTMLDivElement | undefined;
   let session: Session<ChannelId> | undefined;
   /** The channel whose turn was last added to the session. */
   let played: number | undefined;
   let dwell: number | undefined;
   let frame: number | undefined;

   const [narrow, setNarrow] = createSignal(false);

   /** Runs the session until its last frame is on screen. */
   const run = () => {
      if (frame !== undefined) return;
      let last = performance.now();
      const tick = (now: number) => {
         const more = session?.advance(Math.min(Math.max(now - last, 0), LONGEST_FRAME)) ?? false;
         last = now;
         frame = more ? requestAnimationFrame(tick) : undefined;
      };
      frame = requestAnimationFrame(tick);
   };
   /** Adds the current channel's turn to the session. */
   const play = () => {
      const index = current();
      const entry = index === undefined ? undefined : CHANNELS[index];
      if (!session || !entry || index === played) return;
      played = index;
      session.play(entry.id);
      run();
   };
   const select = (index: number, wait: number) => {
      window.clearTimeout(dwell);
      setCurrent(index);
      dwell = window.setTimeout(play, wait);
   };

   // A pane that was released far from the viewport comes back at the shell prompt: the session is
   // brought to where it stood, at once.
   createEffect(() => {
      const mounted = sink();
      const recorded = recording();
      if (!mounted || !recorded) {
         session = undefined;
         return;
      }
      session = createSession(recorded, mounted);
      const before = played === undefined ? undefined : CHANNELS[played];
      if (before) {
         session.play(before.id);
         session.finish();
      }
      untrack(play);
   });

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
            if (seen.isIntersecting && !recording()) {
               import('./casts/session.gen').then(module => setRecording(module.SESSION));
            }
         },
         { threshold: [0, 0.6] }
      );
      watcher.observe(pin);
      onCleanup(() => {
         watcher.disconnect();
         window.removeEventListener('scroll', onScroll);
         width.removeEventListener('change', onWidth);
         window.clearTimeout(dwell);
         if (frame !== undefined) cancelAnimationFrame(frame);
      });
   });

   const channel = () => {
      const index = current();
      return index === undefined ? undefined : CHANNELS[index];
   };
   /** The pane never moves here (no WebGPU, reduced motion, Save-Data): a channel is its last frame. */
   const still = () => (pane() === 'poster' || pane() === 'unsupported' ? channel()?.id : undefined);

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
                     <TernLive
                        scenario={openingOf(narrow() ? 'narrow' : 'wide', still() ?? 'pending')}
                        label={channel()?.description}
                        mode="scroll"
                        progress={0}
                        onState={setPane}
                        onSink={setSink}
                     />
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
