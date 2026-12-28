/** A viewport position in CSS px. */
export interface Point {
    x: number;
    y: number;
}
/** One polarity flip of the whole wall. */
export interface TileFlip {
    /** Where the wave starts, in viewport px. */
    origin: Point;
    /** Applies the new polarity to the document; runs once, before any tile turns. */
    swap: () => void;
}
/**
 * Turns the wall over tile by tile and resolves when the last tile has landed.
 * Without view transitions, or under reduced motion, the polarity swaps at once.
 */
export declare function runTileFlip(flip: TileFlip): Promise<void>;
