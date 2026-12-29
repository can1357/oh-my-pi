import { type Theme } from './theme';
/**
 * Polarity `element` is shown in: that of the nearest enclosing `.is-dark` /
 * `.is-light` (the element itself included), else the current theme. Canvases
 * call it to pick their inks, so a figure on a pinned plate prints in the
 * plate's polarity. An unpinned element reads `theme()`, so an effect that
 * calls this reruns on a flip.
 */
export declare function polarityOf(element: Element): Theme;
