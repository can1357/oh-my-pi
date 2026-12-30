import { type JSX } from 'solid-js';
import { type IconName } from '../icons';
/** Props for {@link IconButton}. */
export type IconButtonProps = {
    /** Accessible name, also shown as the tooltip title. */
    label: string;
    icon: IconName;
    /** Side of the square: `--h-sm` or `--h-md` (default). */
    size?: 'sm' | 'md' | undefined;
    /** Lit blue square in the corner: something behind this key wants attention. */
    pip?: boolean;
} & JSX.ButtonHTMLAttributes<HTMLButtonElement>;
/** A square flat key holding one icon: `<IconButton label="Filter runs" icon="filter" />`. */
export declare function IconButton(props: IconButtonProps): JSX.Element;
