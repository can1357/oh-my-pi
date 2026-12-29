/** The eclipsing body, in fractions of the window's box: centre (x, y) and radius as a fraction of the box's width. */
export type EclipseShape = 
/** A great disc mostly out of frame: its lit rim crosses the window. */
{
    kind: 'limb';
    x: number;
    y: number;
    radius: number;
}
/** The whole ring with its corona. */
 | {
    kind: 'ring';
    x: number;
    y: number;
    radius: number;
};
/** Named hues: `native` 0, and the rotation that turns the whole sky blue (mass and rim in the blue family), plus `pass` 110. */
export declare const ECLIPSE_HUES: {
    native: number;
    blue: number;
    pass: number;
};
/**
 * A point on the body's rim at angle `turn` (0..1), in the same fractions, for things that ride the rim.
 * `turn` 0 is three o'clock and runs clockwise. `aspect` is the box's width over its height (a
 * `SkyWindow`'s `cols / rows`): the radius is a share of the width, so `y` needs it in any box that is not square.
 */
export declare function rimPoint(shape: EclipseShape, turn: number, aspect?: number): {
    x: number;
    y: number;
};
/**
 * Where the top of the body's rim crosses the vertical at `x`, in the same fractions: the footing of a
 * mark that stands on the horizon. `undefined` where the body does not reach `x`. `aspect` as in
 * {@link rimPoint}.
 */
export declare function rimAt(shape: EclipseShape, x: number, aspect?: number): {
    x: number;
    y: number;
} | undefined;
/** The body as the renderers ease it: the shape, how much of a ring it is, and how much dust it carries. */
export interface Body {
    x: number;
    y: number;
    radius: number;
    /** 0 for a limb, 1 for a ring: thins the mass to a corona and the dust to a shallow band. */
    ring: number;
    /** 0 for no star dust, 1 for the full band. */
    dust: number;
}
/** The body a shape settles as. */
export declare function bodyOf(shape: EclipseShape, dust: boolean): Body;
/**
 * Writes into `out` the body `progress` (0..1) of the way from `from` to `to`. The radius travels
 * geometrically and the centre follows it, as when a camera pulls back from the limb to the whole ring.
 */
export declare function mixBody(from: Body, to: Body, progress: number, out: Body): void;
/** One rim of the poster, in canvas pixels: what both renderers draw. */
export interface Rim {
    x: number;
    y: number;
    radius: number;
    /** How far the mass spreads from the rim; 1 is the stock poster. */
    reach: number;
    /** How deep the dust band runs into the void; 1 is the stock poster. */
    dust: number;
    /** The stretch of rim worth covering with dust, radians. */
    start: number;
    end: number;
}
/**
 * The poster's size factor for a `width` x `height` canvas: every length the shader draws (rim,
 * mass, dust) is this many canvas pixels to the design pixel.
 */
export declare function posterScale(width: number, height: number): number;
/** Writes into `out` the rim `body` draws on a `width` x `height` canvas. */
export declare function rimOf(body: Body, width: number, height: number, out: Rim): void;
