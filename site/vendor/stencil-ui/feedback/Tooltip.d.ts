import { type JSX } from 'solid-js';
/** Props of `Tooltip`: the label, the preferred side, and the element it describes. */
export type TooltipProps = {
    label: JSX.Element;
    placement?: 'top' | 'bottom';
    children: JSX.Element;
};
/** Small glass label shown on hover and focus, wired to its child with `aria-describedby`. */
export declare function Tooltip(props: TooltipProps): JSX.Element;
