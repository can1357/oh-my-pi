import { InstallTabs, LinkButton, Masthead } from '@stencil-hq/ui';
import { createSignal, onMount, Show } from 'solid-js';
import { INSTALL_METHODS } from './install.data';
import './opening.css';

/**
 * The opening's lettering, on a flat plate beside the sky: eyebrow, the
 * headline in three tones, the one sentence, the install line and the two
 * keys. The install line confirms a copy in place.
 */
export function Hero() {
   const [windows, setWindows] = createSignal(false);
   onMount(() => setWindows(navigator.userAgent.includes('Windows')));

   return (
      <Masthead
         cols={6}
         rows={7}
         eyebrow="omp², soon!"
         title={
            <>
               <span class="oh-hero-line" id="overview">
                  A coding agent
               </span>{' '}
               <span class="oh-hero-line oh-hero-dim">with the</span>{' '}
               <span class="oh-hero-line oh-hero-accent">IDE wired in.</span>
            </>
         }
         lede={
            <>
               <p>
                  An agentic harness with all you need built in, powered by a native Rust core,
                  with every tool tuned against real sessions.
               </p>
               <Show when={windows()}>
                  <p class="oh-hero-windows">
                     Windows-native, skip the <s>WSL.</s>
                  </p>
               </Show>
            </>
         }
         actions={
            <>
               <InstallTabs
                  methods={INSTALL_METHODS}
                  aria-label="Install method"
                  wrap
               />
               <LinkButton variant="primary" size="lg" href="/docs" trailingIcon="arrow-right">
                  Read the docs
               </LinkButton>
               <LinkButton size="lg" href="#transmissions" trailingIcon="arrow-down">
                  Watch a session
               </LinkButton>
            </>
         }
      />
   );
}
