import { type JSX } from 'solid-js';
declare const GLYPHS: {
    panel: () => JSX.Element;
    dither: () => JSX.Element;
    layers: () => JSX.Element;
    mirror: () => JSX.Element;
    chart: () => JSX.Element;
    signal: () => JSX.Element;
    mark: () => JSX.Element;
    terminal: () => JSX.Element;
    key: () => JSX.Element;
    shield: () => JSX.Element;
    clock: () => JSX.Element;
    package: () => JSX.Element;
    radio: () => JSX.Element;
    cloud: () => JSX.Element;
    lock: () => JSX.Element;
    warning: () => JSX.Element;
};
/** Name of a placard pictogram. */
export type PictogramName = keyof typeof GLYPHS;
/** Props for {@link Pictogram}. */
export interface PictogramProps {
    name: PictogramName;
}
/**
 * A signage pictogram: a solid silhouette in `currentColor` on a 24-unit
 * square, drawn to be read from across a room. Decoration: label its container.
 */
export declare function Pictogram(props: PictogramProps): JSX.Element;
export {};
