/** One entry of a {@link Toc}: the id of an `h2` (depth 2) or `h3` (depth 3) and its lettering. */
export interface TocItem {
    id: string;
    label: string;
    depth: 2 | 3;
}
/** Props for {@link Toc}. */
export interface TocProps {
    items: TocItem[];
    /** Id of the entry to light. Omit it and the list follows the reader's scroll position itself. */
    active?: string;
}
/** "On this page": the headings of a long page, the one being read washed, inked and marked by a lit square. */
export declare function Toc(props: TocProps): import("solid-js").JSX.Element;
