/** Props for {@link StencilMark}. */
export interface StencilMarkProps {
    class?: string;
    /** Distance between sheets in mark units. Default 30, the published mark. */
    pitch?: number;
    /**
     * Largest pitch this instance will be asked to show. The viewBox is sized for
     * it and the mark stays centred, so a stack can be pulled apart without the
     * element changing size. Default: `pitch`.
     */
    maxPitch?: number;
}
/**
 * Stencil's mark in `currentColor`: three stacked sheets with a pen struck
 * through them, the top sheet solid and the two beneath it in outline. The
 * sheets are `.mark-sheet`, the shaft `.mark-pen` and the head `.mark-head`,
 * for instruments that light them separately. Size it from the parent.
 */
export declare function StencilMark(props: StencilMarkProps): import("solid-js").JSX.Element;
