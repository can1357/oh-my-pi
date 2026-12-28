/** Download and compile progress of the shared Tern WebAssembly module. */
export interface PlayerProgress {
    stage: 'idle' | 'downloading' | 'compiling' | 'ready' | 'failed';
    /** Progress 0..1 while downloading; 1 while compiling or ready. */
    ratio: number;
    loaded: number;
    total: number;
}
declare const playerProgress: import("solid-js").Accessor<PlayerProgress>;
/** Reactive progress of the shared Tern WASM renderer download and compilation. */
export { playerProgress };
/** A Tern pane mounted on one canvas: the page feeds it a recording's events, it draws them. */
export interface TernPlayer {
    /** Replaces the screen with a recorded snapshot (`k` event). */
    keyframe(snapshot: Uint8Array): void;
    /** Replaces the screen with a blank `cols`×`rows` one. */
    clear(cols: number, rows: number): void;
    /** Feeds bytes the pane's program wrote `at` ms into the recording. */
    feed(bytes: Uint8Array, at: number): void;
    /** Resizes the pane's grid (`r` event). */
    resize(cols: number, rows: number): void;
    /** Natural pane width in CSS px at scale 1 for the current grid. */
    width(): number;
    /** Natural pane height in CSS px at scale 1 for the current grid. */
    height(): number;
    /** Switches between Tern's dark and light palettes. */
    set_dark(dark: boolean): void;
    /** Stops rendering and releases the canvas and its GPU resources. */
    free(): void;
}
/** Why Tern cannot draw here: no usable WebGPU, or the build did not load. */
export type PlayerFailure = 'no-gpu' | 'no-module';
/** A mount that failed, carrying which fallback the page owes the reader. */
export declare class PlayerError extends Error {
    readonly failure: PlayerFailure;
    constructor(failure: PlayerFailure, cause: unknown);
}
/**
 * Whether this browser hands out a WebGPU adapter, asked once per page. It is
 * asked before the player is fetched, so a browser that cannot draw never
 * downloads it.
 */
export declare function gpuAvailable(): Promise<boolean>;
/**
 * Mounts a blank `cols`×`rows` Tern pane on `canvas`, one pane at a time and
 * only while the page is not scrolling. Rejects with a {@link PlayerError}:
 * `no-gpu` when the browser cannot draw it, `no-module` when the build could
 * not be fetched or instantiated.
 */
export declare function mountPlayer(canvas: HTMLCanvasElement, size: {
    cols: number;
    rows: number;
    dark: boolean;
}): Promise<TernPlayer>;
