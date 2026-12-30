import { type JSX } from 'solid-js';
/** Props for {@link Prose}. */
export type ProseProps = JSX.HTMLAttributes<HTMLElement>;
/**
 * Long-form typography for docs, blog and legal: an `article` that styles the plain HTML a
 * Markdown pipeline emits (headings, lists, tables, quotes, code, figures, footnotes, task lists).
 * `h2`s get stencilled chapter numbers (`data-chapters="off"` drops them), headings with an id
 * get anchor links, `> [!NOTE]` blockquotes read as callouts, and `class="prose-lede"` marks a lede.
 * Elements that carry a class are left alone, so library components can sit inside an article.
 */
export declare function Prose(props: ProseProps): JSX.Element;
