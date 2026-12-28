import { type EclipseGround } from './ground';
import { type EclipseShape } from './shape';
/** Props for {@link Eclipse}. */
export interface EclipseProps {
    /**
     * The body, in fractions of the eclipse's box. A change eases from the old shape to the new one,
     * limb to ring included, while the box keeps its size. A resize is not a move: a shape restated
     * because the box changed size (a new aspect, the compact breakpoint) is taken at once.
     */
    shape: EclipseShape;
    /** Degrees, CSS `hue-rotate` semantics; 0 is the native blue rim over violet mass. */
    hue?: number | undefined;
    /** Star dust drifting in from the rim. Default true. */
    dust?: boolean | undefined;
    /**
     * The ground: `dark` (default) is the black sky whatever the page's polarity; `light` is the
     * page's ceramic white, with the rim, mass and corona as ink of the same hue; `auto` follows
     * the polarity where the eclipse stands. A change is not a cut: it starts at the rim and
     * sweeps the ground behind a flaring corona, for as long as the page's tile flip takes.
     */
    ground?: EclipseGround;
    /**
     * A still sky: no WebGPU, no drifting dust. It is painted again only as its shape or its box
     * changes, off the main thread. For a sky behind a whole page, where a canvas that never
     * rests keeps the page's glass and the reader's GPU busy. Read once, at mount.
     */
    quiet?: boolean;
    class?: string;
    /** Names the eclipse as an image; without it the eclipse is decoration. */
    'aria-label'?: string;
}
/** The eclipse on a canvas filling its positioned parent: a dark sky whatever the page's polarity, unless `ground` says otherwise. */
export declare function Eclipse(props: EclipseProps): import("solid-js").JSX.Element;
