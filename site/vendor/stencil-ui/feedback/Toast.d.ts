import type { Tone } from '../dither';
/** Options of `toast()`: tone, second line, one action key, and display time in ms (0 keeps it until dismissed). */
export type ToastOptions = {
    tone?: Tone;
    description?: string;
    action?: {
        label: string;
        onSelect: () => void;
    };
    duration?: number;
};
/** Props of `Toaster`: the corner the stack grows from. */
export type ToasterProps = {
    position?: 'bottom-right' | 'bottom-left';
};
/** Queues a toast on the mounted `Toaster` and returns its id. */
export declare function toast(message: string, options?: ToastOptions): number;
/** Retires the toast with this id, if it is still showing. */
export declare function dismissToast(id: number): void;
/** Mount once near the app root: renders the stack that `toast()` feeds. A Toaster mounted later takes the stack over until it unmounts. */
export declare function Toaster(props: ToasterProps): import("solid-js").JSX.Element;
