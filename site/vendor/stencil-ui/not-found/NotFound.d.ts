/** Props for {@link NotFound}. */
export interface NotFoundProps {
    /** Where "Go home" leads. Default `/`. */
    home?: string;
    /** Lettering of the home key. Default "Go home". */
    homeLabel?: string;
    /** Requested path to display; defaults to `window.location.pathname`. */
    path?: string;
}
/**
 * The one 404 of every site: the code spelled in wall tiles, the way out, the
 * request as received, and the cake. Content only, so it sits inside whatever
 * chrome the app has.
 */
export declare function NotFound(props?: NotFoundProps): import("solid-js").JSX.Element;
