import { type Component } from 'solid-js';
import { type AppId } from './apps';
/** Props for {@link BarBrand}. It takes no class, size or variant: the cluster is the same everywhere. */
export interface BarBrandProps {
    /** The app this bar belongs to: its tile and name follow the slash. */
    app?: AppId;
    /** Include Auth admin in the switcher for an authorized viewer. */
    admin?: boolean | undefined;
    /** For a product site instead of an app: the product's own mark (drawn without props) and its name follow the slash. */
    product?: {
        name: string;
        mark: Component;
    };
    /** The home of this app or product, where its own row of the app menu leads. Default `/`. */
    home?: string | undefined;
}
/**
 * The brand cluster at the left of every bar of every Stencil app and site:
 * the Stencil logo (mark and wordmark, a link to the Stencil home page), a
 * slash, then the icon and name of the app or product. That last part is flat
 * at rest and becomes the app selector on hover or keyboard focus. With
 * neither `app` nor `product` (the Stencil home site itself) the cluster is
 * the logo alone. Every metric of it is the library's, in px, and cannot be
 * set from outside.
 */
export declare function BarBrand(props: BarBrandProps): import("solid-js").JSX.Element;
