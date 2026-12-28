import type { TernPlayer } from './player';
/**
 * One event of an `.ompcast` version 2 recording (what Tern's Record pane
 * writes): a screen snapshot, UTF-8 output, other output as base64, or a
 * resize of the grid, each stamped with its ms into the recording.
 */
export type CastEvent = readonly [at: number, kind: 'k', snapshot: string] | readonly [at: number, kind: 'o', text: string] | readonly [at: number, kind: 'x', bytes: string] | readonly [at: number, kind: 'r', cols: number, rows: number];
/** A parsed recording: the pane's grid as recording started, and its events in order. */
export interface Cast {
    cols: number;
    rows: number;
    /** Length in ms: the last event's time. */
    duration: number;
    events: readonly CastEvent[];
    /** Indices of the `k` events, ascending. */
    keyframes: readonly number[];
}
/** The drawing calls a recording is played through: the subset of {@link TernPlayer} that events use. */
export type CastSink = Pick<TernPlayer, 'keyframe' | 'clear' | 'feed' | 'resize'>;
/** Fetches and parses the recording at `url`, once per page however many panes play it; a failed fetch is retried on the next call. */
export declare function loadCast(url: string): Promise<Cast>;
/**
 * Brings `sink` from showing the first `applied` events of `cast` to showing
 * every event at or before `target` ms, and returns the new count. Forward it
 * feeds only what is new, jumping over output a later snapshot replaces;
 * backward it restores the last snapshot at or before the target, or the
 * blank grid when there is none, and replays from there.
 */
export declare function showCastAt(sink: CastSink, cast: Cast, applied: number, target: number): number;
