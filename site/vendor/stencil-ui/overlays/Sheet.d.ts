import { type JSX } from 'solid-js';
/** Props for {@link Sheet}. */
export interface SheetProps {
    /** Whether the drawer is shown. */
    open: boolean;
    /** Requested by Escape, a press on the scrim, or the close key. */
    onClose: () => void;
    /** Heading; also the accessible name (`Details` when omitted). */
    title?: string;
    /** Width in px at the 80px module; scales with the wall. Default 480, six tiles. */
    width?: number;
    /** Keys for the actions strip docked at the foot. */
    actions?: JSX.Element;
    children: JSX.Element;
}
/**
 * Right-docked glass drawer for details and side tasks: full height, its body scrolls
 * on its own, and it shares the dialog's focus, Escape and scroll-lock behaviour.
 * While open it publishes `--overlay-inset-end` / `--overlay-inset-bottom` on `<html>`.
 */
export declare function Sheet(props: SheetProps): JSX.Element;
