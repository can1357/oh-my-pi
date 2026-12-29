import { type JSX } from 'solid-js';
/** Props for {@link CodeBlock}. */
export type CodeBlockProps = {
    /** Preformatted code: plain text, `Highlight` output, or a `pre.shiki` rendered at build time. */
    children: JSX.Element;
    /** Path lettered in the header rail. */
    filename?: string;
    /** Language stencilled on a plate in the header rail, e.g. `ts`. */
    lang?: string;
    /** Extra keys: in the header rail, or the top-right corner when there is no rail. */
    actions?: JSX.Element;
    /** Adds a copy key that copies exactly this string. */
    copy?: string;
} & JSX.HTMLAttributes<HTMLDivElement>;
/**
 * Multi-line code in a recessed plate, with an optional header rail (language plate,
 * filename, keys). Long lines scroll inside. One-line shell commands belong in `Command`.
 */
export declare function CodeBlock(props: CodeBlockProps): JSX.Element;
