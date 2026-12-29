/** Props for {@link SearchKey}. */
export interface SearchKeyProps {
    /** Whether the search this key opens is showing; the key stays pressed and lit for as long. */
    open: boolean;
    /** Asks for the search to be opened. Called once the key has taken focus. */
    onOpen: () => void;
    /** What is searched, e.g. `Search Stencil`: the key's accessible name and its tooltip. */
    label: string;
    /**
     * Whether `mod+K` and `/` reach this key (default `true`). A page has one search, so
     * one key answers the keyboard: pass `false` to every further key mounted beside it,
     * which then binds nothing and shows no shortcut hint.
     */
    hotkeys?: boolean | undefined;
}
/**
 * A site bar's search: one square key beside the polarity key, and the only
 * search surface in the bar; the search itself (a `CommandMenu`, say) belongs
 * to the app. A click, `mod+K` and `/` all take one path: the key takes focus,
 * then asks for the search, so closing it hands focus back to the key. While
 * the search is showing the key stays down and lit.
 */
export declare function SearchKey(props: SearchKeyProps): import("solid-js").JSX.Element;
