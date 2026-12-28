import { type Accessor } from 'solid-js';
import type { Body } from './shape';
/** The ground a sky is drawn on: `auto` follows the polarity of the page where the sky stands. */
export type EclipseGround = 'dark' | 'light' | 'auto';
/**
 * Whether a sky asked for `ground` is on the lit one. `anchor` is the element whose surroundings
 * decide for `auto`: a pinned ancestor, else the theme, so the answer follows a flip.
 */
export declare function createLit(ground: Accessor<EclipseGround | undefined>, anchor: Accessor<Element | undefined | null>): Accessor<boolean>;
/** The ground of one eclipse, written on its host for `eclipse.css` to draw. */
export interface Ground {
    /** Starts the change to the lit ground or back. */
    turn: (lit: boolean) => void;
    /** Whether a change is under way. */
    turning: () => boolean;
    /** Ends a change at once: under reduced motion, or out of sight. */
    settle: () => void;
    /** Moves a change on by `step` ms round `body`, which stands in a box of `width` x `height` CSS px. */
    advance: (step: number, body: Body, width: number, height: number) => void;
    /** The corona's reach now, in its own reach: more than 1 while the ground changes. */
    flare: () => number;
}
/** Binds the ground of the eclipse in `host`, lit or not to begin with. */
export declare function createGround(host: HTMLElement, lit: boolean): Ground;
