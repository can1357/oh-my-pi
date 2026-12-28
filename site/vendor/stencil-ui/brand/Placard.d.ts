import { type JSX } from 'solid-js';
import { type PictogramName } from './Pictogram';
/** Props for {@link Placard}. */
export interface PlacardProps {
    /** The figure set at signage scale: a number, a count, a code. Two characters fill the plate. */
    numeral: string;
    /** Stencilled line above the numeral saying what is being numbered. */
    label: string;
    /** Position in a run: printed as `at / of` beside a row of cells, the current one blue. */
    index?: {
        at: number;
        of: number;
    };
    /** What the place contains: present entries are solid ink tiles, absent ones are ghosted. */
    pictograms?: {
        name: PictogramName;
        label: string;
        on: boolean;
    }[];
    /** Footer strip: a maker's mark, a serial. */
    foot?: JSX.Element;
}
/**
 * A lightbox sign: a signage-scale numeral under a stencilled label, with an
 * optional index, pictogram grid and footer. It is a light source, so it stays
 * lit on the dark side, and strikes on like a tube once when it is mounted
 * there and once each time the wall turns dark; remount it to strike again.
 * It fills the block it is placed in, inset one pixel like any pane.
 */
export declare function Placard(props: PlacardProps): JSX.Element;
