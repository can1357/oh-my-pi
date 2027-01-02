/** What a surface hands its `draw` on every frame. The object is reused between frames. */
export interface Frame {
    /** Context pre-scaled to CSS px and cleared. */
    ctx: CanvasRenderingContext2D;
    /** Canvas width in CSS px. */
    width: number;
    /** Canvas height in CSS px. */
    height: number;
    /** Device pixels per CSS px. */
    dpr: number;
    /** Seconds on the page clock. */
    time: number;
    /** Wall scale: 1 when a tile is 80px. Multiply pixel constants by it. */
    k: number;
    /** False for a one-off repaint of a canvas that is off screen: draw the settled state. */
    visible: boolean;
}
/** How a surface animates. */
export interface SurfaceOptions {
    /** Redraws per second while on screen; 0 redraws only when invalidated. Default 0. */
    fps?: number;
}
/** Handle returned by {@link createSurface}. */
export interface Surface {
    /** Ref callback for the `<canvas>` to drive. */
    ref: (canvas: HTMLCanvasElement) => void;
    /** Requests a redraw on the next frame. */
    invalidate: () => void;
}
/** Repaints every mounted surface: something all of them draw with (the inks, the faces) has changed. */
export declare function repaintSurfaces(): void;
/**
 * Binds `draw` to a canvas for the lifetime of the calling component.
 * `draw` runs outside any reactive scope: read signals freely, and call
 * `invalidate` from an effect when they change.
 */
export declare function createSurface(draw: (frame: Frame) => void, options?: SurfaceOptions): Surface;
