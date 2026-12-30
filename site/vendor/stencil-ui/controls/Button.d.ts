import { type JSX } from 'solid-js';
import { type IconName } from '../icons';
/** Visual props shared by {@link Button} and {@link LinkButton}. */
export interface KeyProps {
    /** Rank of the key. Default `secondary`, the ceramic keycap. */
    variant?: 'secondary' | 'primary' | 'accent' | 'ghost' | 'danger' | undefined;
    /** Height: `--h-sm`, `--h-md` (default) or `--h-lg`. */
    size?: 'sm' | 'md' | 'lg' | undefined;
    /** Icon before the label. */
    icon?: IconName;
    /** Icon after the label. */
    trailingIcon?: IconName;
    /** Shortcut printed as a trailing keycap legend. */
    kbd?: string;
    /** Work in progress: shows the square shimmer, sets `aria-busy` and blocks presses. */
    busy?: boolean;
    /** Fill the row. */
    block?: boolean;
}
/** Props for {@link Button}. */
export type ButtonProps = KeyProps & JSX.ButtonHTMLAttributes<HTMLButtonElement>;
/** Props for {@link LinkButton}. */
export type LinkButtonProps = KeyProps & JSX.AnchorHTMLAttributes<HTMLAnchorElement>;
/**
 * A keycap: travels 1px when pressed. `<Button variant="primary" icon="play" onClick={start}>Begin run</Button>`.
 */
export declare function Button(props: ButtonProps): JSX.Element;
/** The same keycap on an `<a>`, for actions that navigate. */
export declare function LinkButton(props: LinkButtonProps): JSX.Element;
