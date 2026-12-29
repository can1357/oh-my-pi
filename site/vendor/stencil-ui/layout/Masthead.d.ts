import { type JSX } from 'solid-js';
interface MastheadProps {
    /** Stencilled line above the title. */
    eyebrow?: string;
    title: JSX.Element;
    lede?: JSX.Element;
    /** Buttons set at the foot of the plate. */
    actions?: JSX.Element;
    /** Width in tiles. Default 16. */
    cols?: number;
    /** Least height in tiles: the plate takes more rather than clip its lettering. Without it the plate is fitted. */
    rows?: number;
}
/**
 * The flat lettered plate that titles a page: eyebrow, display headline, lede
 * and actions. No seams run under the type; a registration cross marks every
 * tile corner the plate covers.
 */
export declare function Masthead(props: MastheadProps): JSX.Element;
export {};
