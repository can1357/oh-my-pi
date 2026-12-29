import { type JSX } from 'solid-js';
import { type IconName } from './glyphs';
/** Props for {@link Icon}; anything else lands on the `<svg>`. */
export interface IconProps extends JSX.SvgSVGAttributes<SVGSVGElement> {
    /** Which glyph of the set to draw. */
    name: IconName;
    /** Edge length in px at the full module (it scales with the wall); 16 is the control default. */
    size?: 12 | 14 | 16 | 18 | 20 | 24;
}
/**
 * One glyph of the set in `currentColor`, cut like the panels: 1.75 stroke,
 * square caps, mitred joins. Decorative unless it is given an `aria-label`.
 * `<Icon name="download" size={14} />`
 */
export declare function Icon(props: IconProps): JSX.Element;
