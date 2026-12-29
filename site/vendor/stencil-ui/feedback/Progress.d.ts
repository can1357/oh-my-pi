import type { Tone } from '../dither';
/** Props of `Progress`: value out of `max` (default 100), tone, accessible label, and an optional tick count. */
export type ProgressProps = {
    value: number;
    max?: number;
    tone?: Tone;
    label: string;
    ticks?: number;
};
/** Determinate load bar: a checker fill, or a row of lit ticks when `ticks` is set. */
export declare function Progress(props: ProgressProps): import("solid-js").JSX.Element;
/** Props of `Spinner`: size and the accessible name of what is loading. */
export type SpinnerProps = {
    size?: 'sm' | 'md' | 'lg';
    label?: string;
};
/** Busy indicator: four square tiles lighting in turn. */
export declare function Spinner(props: SpinnerProps): import("solid-js").JSX.Element;
/** Props of `Skeleton`: CSS width and height of a bar, or a number of text lines. */
export type SkeletonProps = {
    width?: string;
    height?: string;
    lines?: number;
};
/** Dithered placeholder bars standing in for content that is loading. */
export declare function Skeleton(props: SkeletonProps): import("solid-js").JSX.Element;
