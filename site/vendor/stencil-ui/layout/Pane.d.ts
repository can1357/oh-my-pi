import { type JSX } from 'solid-js';
/** Props for {@link Pane}. */
export interface PaneProps {
    /** Plate code stencilled at the head of the rail, e.g. `TLM-01`. */
    code?: string;
    title?: string;
    /** Controls at the right of the header rail. */
    tools?: JSX.Element;
    /** Stencilled footer strip. */
    foot?: JSX.Element;
    /** Pins the pane to the dark polarity: screens and consoles stay black on a lit wall. */
    dark?: boolean | undefined;
    /** Lets the body run to the pane edges (canvases, tables). */
    bleed?: boolean;
    /** Width in tiles. Default 16. */
    cols?: number;
    /** Height in tiles; the body then scrolls inside. Without it the pane grows with its content. */
    rows?: number | undefined;
    /** 1-based column to start at; without it the wall places the pane itself. */
    col?: number | undefined;
    /** 1-based row to start at. */
    row?: number | undefined;
    class?: string;
    id?: string | undefined;
    children: JSX.Element;
}
/**
 * An instrument plate mounted flush in the wall: an optional header rail with
 * its plate code, title and tools, a body, and an optional footer strip. It
 * always spans whole tiles; a pane without `rows` is fitted to its content one
 * tile at a time.
 */
export declare function Pane(props: PaneProps): JSX.Element;
