/**
 * Ordered-dither thresholds and the stateless noise every lab canvas shares.
 * Charts and the printed mark use the fine 8×8 matrix; halos and rings use the coarse 4×4.
 */
/** Bayer 8×8 threshold in (0, 1) at integer cell (x, y). */
export declare function bayer8(x: number, y: number): number;
/** Bayer 4×4 threshold in (0, 1) at integer cell (x, y). */
export declare function bayer4(x: number, y: number): number;
/** Deterministic per-cell noise in [0, 1): a redraw never reshuffles the stars. */
export declare function hash(x: number, y: number): number;
/** Whether the star at cell (x, y) is lit at `time` seconds; about a quarter are dark at any instant. */
export declare function starLit(x: number, y: number, time: number): boolean;
