import { type CastSink } from './cast';
/**
 * What a {@link TernLive} is showing: its `poster` (the renderer not asked
 * for yet), the poster while the renderer is `loading`, the live pane
 * `playing`, `paused` on a frame while it is off screen or `ended`, or,
 * because the pane can never run in this browser (`unsupported`: no WebGPU,
 * or the player build or the recording did not load), a drawn approximation.
 */
export type TernLiveState = 'poster' | 'loading' | 'playing' | 'paused' | 'ended' | 'unsupported';
/** One recording of a Tern pane's output and what {@link TernLive} needs to show it. */
export interface TernScenario {
    /** URL of the `.ompcast` version 2 recording. */
    cast: string;
    /** URL of the recording at `still`, shot from Tern's renderer in each palette. */
    poster: {
        light: string;
        dark: string;
    };
    /**
     * Loads the SVG markup drawn from the same pane at `still`, per palette:
     * what a browser shows where the pane can never run. It is set into the
     * page as markup, so it must be the app's own file. Its `<text>` is set in
     * the page's sans face; class `m` sets a run mono, `h` medium, `b` semibold.
     */
    approximation: {
        light: () => Promise<string>;
        dark: () => Promise<string>;
    };
    /** Text alternative: what the pane shows, start to end. */
    label: string;
    /** Width over height of the pane at its natural size: the box that shows it without bars. */
    aspect: number;
    /** The poster's moment, as progress 0..1. */
    still: number;
}
/** Props for {@link TernLive}. */
export interface TernLiveProps {
    /** The recording to play. */
    scenario: TernScenario;
    /** Text alternative; the scenario's own description by default. */
    label?: string;
    class?: string;
    /** `scroll` runs no clock of its own: the pane shows the recording at `progress`. Default `auto`. */
    mode?: 'auto' | 'scroll';
    /** In `scroll` mode, the moment to show, 0..1: another pane's `onProgress`, or scroll travel. */
    progress?: number;
    /**
     * Let the visitor use the pane with a mouse or trackpad: hover and press
     * what it draws, select its text, and, once it has been pressed, scroll it
     * with the wheel. The recording holds while they do and goes on a moment
     * after. It is a recording, not a session: nothing typed or pressed
     * reaches a program. Default false.
     */
    interactive?: boolean;
    /**
     * `translucent` lets what is behind the pane show faintly through its
     * ground, as a Tern window does, while its text stays solid. Default
     * `opaque`.
     */
    ground?: 'opaque' | 'translucent';
    onState?: (state: TernLiveState) => void;
    /** Called with 0..1 at every frame the pane moves. */
    onProgress?: (progress: number) => void;
    /**
     * Called with the pane's drawing calls once it is drawn, and with
     * `undefined` when the pane is released (it left the viewport far behind,
     * or unmounted). A page that writes to the pane itself holds the recording
     * still (`mode="scroll"`, a fixed `progress`) and feeds what follows; a
     * pane mounted again shows only the recording, so the page feeds anew.
     */
    onSink?: (sink: CastSink | undefined) => void;
}
/**
 * A Tern pane in the page: Tern's own renderer (WebAssembly on WebGPU)
 * playing a recording of what a pane's program wrote. It fills its box (and
 * takes the pane's own aspect where the box has no height), keeps the
 * recorded grid, and paints Tern's background to the edges. It has nothing
 * to press: it plays by itself, in a loop, whenever it is on screen.
 *
 * Until the renderer draws, the same box shows the scenario's poster, shot
 * from that renderer: nothing shifts when the canvas takes over. Under
 * `prefers-reduced-motion` or Save-Data the poster is all it shows. Where the
 * pane can never run (no WebGPU, or the player did not load) the box shows
 * an approximation instead: an SVG generated from the same pane at the same
 * moment. The pane is never blank. The renderer is fetched once per page,
 * only when a pane nears the viewport, and released when it is far away
 * again. At most two `auto` panes run at a time; `scroll` panes follow.
 *
 * ```tsx
 * <TernLive scenario="graphics" onState={setLamp} />
 * <TernLive scenario="everywhere" onProgress={setStep} />
 * <TernLive scenario="everywhere" mode="scroll" progress={step()} />
 * ```
 */
export declare function TernLive(props: TernLiveProps): import("solid-js").JSX.Element;
