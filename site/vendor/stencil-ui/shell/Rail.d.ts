/** A named stop down the wall, anchored to the element with this id. */
export interface Waypoint {
    id: string;
    label: string;
}
/** Props for {@link Rail}. */
export interface RailProps {
    /** Stops down the wall, top first. */
    waypoints: Waypoint[];
}
/**
 * The indicator line down the wall's left margin: one numbered sign per
 * waypoint, wired together with square dots. Signs light blue as the reader
 * reaches them, so the margin doubles as scroll position, and each sign links
 * to its section. Mount it in a `position: relative` box that coincides with
 * the wall: it occupies the blank tile column to the left, and is hidden below
 * 1080px where that column does not exist.
 */
export declare function Rail(props: RailProps): import("solid-js").JSX.Element;
