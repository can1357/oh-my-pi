import { type JSX } from 'solid-js';
import type { Tone } from '../dither';
import { type IconName } from '../icons';
/** Props of `Callout`: tone, bold lead-in, optional icon and an actions slot. */
export type CalloutProps = {
    tone?: Tone;
    lead?: string;
    icon?: IconName;
    actions?: JSX.Element;
} & JSX.HTMLAttributes<HTMLDivElement>;
/** Inline note under a hazard band in its tone, marked by a lit square or an icon. */
export declare function Callout(props: CalloutProps): JSX.Element;
