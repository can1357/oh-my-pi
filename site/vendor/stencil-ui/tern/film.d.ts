/**
 * Films: recordings of a Tern pane drawn ahead of time by Tern's own renderer
 * and kept as what changes from one frame to the next. `film.py` (in
 * `apps/web/src/tern/real/author`) bakes them; {@link mountFilm} plays them
 * with a handful of 2D copies a frame.
 */
/** One frame: `[ms, copies, patches]`, laid out as `film.py` documents. */
type Frame = readonly [at: number, copies: readonly number[], patches: readonly number[]];
/** A film's frames, in order. The first draws the whole picture. */
export interface Track {
    /** Size of the picture, px. */
    width: number;
    height: number;
    frames: readonly Frame[];
}
/** A film on a canvas. */
export interface FilmScreen {
    /** Shows the picture as it stood at `at`, in ms of the recording. */
    show: (at: number) => void;
}
/** The track at `url`, fetched once a page however many panes play it; a failed fetch is tried again on the next call. */
export declare function loadTrack(url: string): Promise<Track>;
/** Brings a film's files into the browser's cache, for a page that knows which one it shows next. */
export declare function preloadFilm(track: string, atlas: string): void;
/** The atlas at `url`, decoded off the main thread. Whoever loads it closes it. */
export declare function loadAtlas(url: string): Promise<ImageBitmap>;
/**
 * Plays `track` with the patches in `atlas` on `canvas`. Going forward draws
 * the frames in between; going back starts over from the first, which at a
 * few small copies a frame is still well inside one display frame.
 */
export declare function mountFilm(canvas: HTMLCanvasElement, track: Track, atlas: ImageBitmap): FilmScreen;
export {};
