/** Props for {@link Command}. */
export interface CommandProps {
    /** The command (or other machine string) shown and copied. */
    text: string;
    /** Blue `$` before the text and the binary in full ink; turn off for non-commands such as tokens. Default true. */
    prompt?: boolean;
    /** Wrap long text onto more lines instead of ending in an ellipsis (for strings that must be read whole). */
    wrap?: boolean;
    /** `md` is `--h-lg` tall, `sm` is `--h-md`. */
    size?: 'sm' | 'md';
    /** Accessible name of the copy key. Default "Copy command". */
    copyLabel?: string;
    /** Called with the text once it is on the clipboard. */
    onCopy?: (text: string) => void;
}
/** One-line copyable command in a well: blue `$`, mono text, copy key. Long text ends in an ellipsis and shows whole on hover. */
export declare function Command(props: CommandProps): import("solid-js").JSX.Element;
