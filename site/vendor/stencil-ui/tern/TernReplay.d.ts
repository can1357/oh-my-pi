import { type Theme } from '../theme';
/**
 * What a replay is showing: its `poster`, because the reader asked for
 * stillness or thrift or the film did not load; the poster, or the film
 * before, while the film is `loading`; or the film, `playing`.
 */
export type TernReplayState = 'poster' | 'loading' | 'playing';
/** A baked film of a Tern pane: the files `film.py` writes, and what a page needs to place them. */
export interface TernFilm {
    /** URL of the track. */
    track: string;
    /** URL of the atlas in each palette. */
    atlas: Record<Theme, string>;
    /** URL of the still shown until the film plays, in each palette. */
    poster: Record<Theme, string>;
    /** Text alternative: what the pane shows, start to end. */
    label: string;
    /** Width over height: the box the pane takes where its container gives it no height. */
    aspect: number;
}
/** Props for {@link TernReplay}. */
export interface TernReplayProps {
    /** A change keeps the old film's picture until the new one can draw. */
    film: TernFilm;
    /** The moment shown, in ms of the recording. The replay keeps no clock: the page's moves it. */
    at: number;
    /** Overrides the film's text alternative. */
    label?: string | undefined;
    /** Lets a little of what is behind the pane through. */
    translucent?: boolean;
    onState?: (state: TernReplayState) => void;
    class?: string;
}
/**
 * A Tern pane in the page, replayed from a film Tern's own renderer drew
 * ahead of time: exact, and as cheap as moving a few images. It needs no
 * WebGPU and does nothing between frames. It fills its box, and takes the
 * film's aspect where the box has no height.
 *
 * The film is fetched once the pane is within half a screen of the viewport;
 * until then, and for good under `prefers-reduced-motion` or Save-Data, the
 * box shows its poster.
 *
 * ```tsx
 * <TernReplay at={clock()} film={FILMS.graphics.wide} onState={setLamp} />
 * ```
 */
export declare function TernReplay(props: TernReplayProps): import("solid-js").JSX.Element;
