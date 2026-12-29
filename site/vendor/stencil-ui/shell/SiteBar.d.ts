import { type Component, type JSX } from 'solid-js';
/** One link of a {@link SiteBar}, as the bar and its folded menu both show it. */
export interface SiteBarLink {
    label: string;
    href: string;
    /** Marks the current link with a lit square. */
    active?: boolean;
    /**
     * A small mark set before the label: a product's own mark, drawn without props. A
     * component rather than an element, because the bar and its folded menu each draw
     * their own copy.
     */
    mark?: Component | undefined;
    /**
     * Starts a new group with this link. In the bar the first such group is pushed to the
     * right end and later ones stand a little apart; in the folded menu a hairline precedes it.
     */
    newGroup?: boolean;
}
/** Props for {@link SiteBar}. */
export interface SiteBarProps {
    /** The site's mark and name, usually a link home. */
    brand: JSX.Element;
    /** Primary links, in order. */
    links: SiteBarLink[];
    /** Controls on the right: search, the polarity switch, a sign-in key. */
    tools?: JSX.Element;
}
/**
 * The floating glass bar of a public site: brand (a `BarBrand`), primary
 * links, tools. Its geometry is fixed in px and the same on every site: one
 * height, top offset, corner and width rule, which nothing outside can set.
 * When the bar is too narrow for its links, at a viewport of about 760px,
 * they fold into a menu key.
 */
export declare function SiteBar(props: SiteBarProps): JSX.Element;
