/**
 * Canvas inks per polarity. Canvases cannot read CSS variables per pixel, so the
 * dither palettes mirror `tokens.css` here: on ceramic the dots are printed ink,
 * on the dark side they are light. An app that re-points the colour tokens in
 * its stylesheet re-inks its canvases to match with {@link configureInks}.
 */
import type { Theme } from '../theme/theme';
/** Canvas font stack for figure lettering; mirrors `--font-mono`. */
export declare const MONO = "'Ioskeley Mono Term', ui-monospace, monospace";
/** Semantic color family of a mark. */
export type Tone = 'blue' | 'purple' | 'red' | 'neutral';
/** One tone's dither triple, as CSS colors and packed {@link DitherLayer} words. */
export interface Ink {
    /** Body of a dithered fill. */
    fill: number;
    /** Bright edge: curve strokes, caps, rims. */
    line: number;
    /** Sparse sparkle scattered through a fill. */
    star: number;
    fillCss: string;
    lineCss: string;
}
/** Everything a chart or figure needs to draw in one polarity. */
export interface Inks {
    tones: Record<Tone, Ink>;
    /** Hairline grid behind data. */
    grid: string;
    /** Stronger rule: axes, thresholds, hover guides. */
    rule: string;
    /** Axis and tick lettering. */
    label: string;
    /** Emphasised lettering and markers. */
    strong: string;
    /** The pane surface the canvas sits on. */
    pane: string;
}
/** One tone's dither triple as opaque CSS colours (hex, `rgb()`, `oklch()`, …). */
export interface InkSpec {
    /** Body of a dithered fill. */
    fill: string;
    /** Bright edge: curve strokes, caps, rims. */
    line: string;
    /** Sparse sparkle scattered through a fill. */
    star: string;
}
/** Tones to re-ink, per polarity; whatever is left out keeps its ink. */
export interface InkPalette {
    light?: Partial<Record<Tone, InkSpec>>;
    dark?: Partial<Record<Tone, InkSpec>>;
}
/** Builds the ink a canvas draws one tone with from its three colours. */
export declare function inkOf(spec: InkSpec): Ink;
/** Inks for `theme`. */
export declare function inksFor(theme: Theme): Inks;
/**
 * Re-inks tones for every canvas on the page: charts, dither surfaces,
 * sparklines, meters, everything that draws with {@link inksFor}. For an app
 * or a page whose stylesheet re-points the colour tokens (`--blue*`,
 * `--purple*`): give the same slots their canvas inks here, before the app
 * mounts or when the page does. Mounted surfaces repaint. Returns a function
 * that puts the previous inks back and repaints again; a page that re-inks
 * itself calls it when it unmounts. `TileWall` takes its accent from the
 * `--blue` token instead, so it follows the stylesheet on its own.
 *
 * @example
 * onCleanup(configureInks({ dark: { blue: { fill: '#8a1f6b', line: '#ff5fc4', star: '#ffe3f6' } } }));
 */
export declare function configureInks(palette: InkPalette): () => void;
