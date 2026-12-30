import { type Component, type JSX } from 'solid-js';
/** Props for {@link SiteFooter}. */
export interface SiteFooterProps {
    /** The plate's own lettering: a closing line, the brand, a sign-up note. */
    note?: JSX.Element;
    /** Link columns, each under a stencilled title. A link's `mark` (a product's own mark, drawn without props) is set before its label. */
    columns?: {
        title: string;
        links: {
            label: string;
            href: string;
            mark?: Component;
        }[];
    }[];
    /** The legal strip along the foot: copyright, terms, registration. */
    legal?: JSX.Element;
}
/**
 * The closing plate of a public site, mounted flush in the wall under the last
 * pane: a note on the left, link columns on tile-wide tracks, a legal strip
 * along the foot. Self-centred on the 16-tile wall (`--site-footer-width`
 * overrides the width); place it after the `Wall`.
 */
export declare function SiteFooter(props: SiteFooterProps): JSX.Element;
