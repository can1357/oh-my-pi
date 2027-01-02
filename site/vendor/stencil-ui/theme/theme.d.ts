import { type Point } from './flip';
/** Polarity of the wall: the lit ceramic face of the panels, or their unlit back. */
export type Theme = 'light' | 'dark';
declare const theme: import("solid-js").Accessor<Theme>;
export { 
/** Current polarity; canvases read it to pick their inks. */
theme, };
/**
 * Turns the wall to the other polarity, tile by tile, in a wave from `origin`
 * (viewport px; defaults to the centre of the viewport). A flip requested while
 * the wall is still turning is dropped.
 */
export declare function flipTheme(origin?: Point): void;
