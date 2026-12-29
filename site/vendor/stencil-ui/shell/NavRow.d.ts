import { type JSX } from 'solid-js';
import { type IconName } from '../icons';
/** Props for {@link NavRow}; other element attributes (`onClick`, `title`, `aria-*`) pass through. */
export type NavRowProps = {
    /** Marks the row as the current location: blue wash, heavier lettering, a lit square at its end, `aria-current="page"`. */
    active?: boolean;
    /** Icon in the leading column. */
    icon?: IconName | undefined;
    /** Trailing count in mono. */
    count?: number | undefined;
    /** Makes the row a link; without it the row is a button. */
    href?: string;
    /** Takes the row out of service. */
    disabled?: boolean;
} & Omit<JSX.HTMLAttributes<HTMLElement>, 'ref'>;
/** One sidebar row: icon, label, mono count. A link when `href` is given, otherwise a button. */
export declare function NavRow(props: NavRowProps): JSX.Element;
