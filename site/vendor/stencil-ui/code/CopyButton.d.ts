import { type JSX } from 'solid-js';
/** Props for {@link CopyButton}. */
export interface CopyButtonProps {
    /** Text to copy, or a function read at press time. */
    text: string | (() => string);
    /** Accessible name of the key. Default "Copy" on the icon key; a lettered key is named by its lettering unless this is set. */
    label?: string;
    size?: 'sm' | 'md' | undefined;
    /** Lettering. With it the key is a lettered keycap with the glyph leading; without it, a ghost icon key. */
    children?: JSX.Element;
    /** Rank of a lettered key: the ceramic keycap (default) or flat lettering. The icon key is always flat. */
    variant?: 'secondary' | 'ghost';
    /** Called with the copied text once it is on the clipboard; not called when the clipboard refuses. */
    onCopy?: (text: string) => void;
    /** Holds the lit check on while true, for a copied state that outlives the press. */
    copied?: boolean | undefined;
}
/** How long, in milliseconds, a copy key (and anything that confirms along with it) stays lit after a press. */
export declare const LIT_FOR = 1500;
/**
 * Key that copies text, flips its glyph to a lit check for 1.5s and announces "Copied".
 * A ghost icon key by default; `<CopyButton text={codes}>Copy codes</CopyButton>` is a lettered keycap.
 */
export declare function CopyButton(props: CopyButtonProps): JSX.Element;
