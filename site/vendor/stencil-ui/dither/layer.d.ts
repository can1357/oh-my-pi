/**
 * Cell-addressed bitmap for ordered dither. Cells are written as packed pixels
 * at one-pixel-per-cell and blitted with nearest-neighbour scaling, so every
 * cell lands on a whole number of device pixels and the dither never resamples.
 */
export declare class DitherLayer {
    #private;
    /** Packed little-endian ABGR pixels, row-major; 0 is a clear cell. */
    px: Uint32Array<ArrayBuffer>;
    cols: number;
    rows: number;
    /** Backing bitmap, one pixel per cell, created only when needed in the browser. */
    get canvas(): HTMLCanvasElement;
    /** Sizes the grid and clears it; reallocates only when the size changes. */
    begin(cols: number, rows: number): void;
    /**
     * Uploads the cells and draws them at device pixel (`x`, `y`), each cell
     * `cell` device pixels square. Ignores the target's current transform.
     */
    blit(target: CanvasRenderingContext2D, x: number, y: number, cell: number): void;
}
/** Packs `#rrggbb` into the little-endian ABGR word a {@link DitherLayer} stores. */
export declare function pack(hex: string, alpha?: number): number;
