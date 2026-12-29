import { type JSX } from 'solid-js';
interface SectionProps {
    /** Anchor for links and the margin rail. */
    id?: string;
    /** Section number or code stencilled before the title, e.g. `02`. */
    code?: string;
    title: string;
    lede?: string;
    /** Keys that act on the whole section, at the right end of the band on the title's line. */
    tools?: JSX.Element;
    /** The panes of the section, mounted in its wall. */
    children: JSX.Element;
}
/**
 * A numbered stretch of the page: a band lettered straight onto the bare wall
 * (code, title, lede, tools, closed by a rule), then the section's own wall of panes.
 * The band is the first row of that wall, so it too spans whole tiles.
 */
export declare function Section(props: SectionProps): JSX.Element;
export {};
