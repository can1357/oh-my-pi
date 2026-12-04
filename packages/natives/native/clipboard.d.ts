import type { ClipboardImage } from "./index.js";

export type { ClipboardImage } from "./index.js";

/** Copy text to the clipboard (the Linux primary selection with `primary`), loading the native addon on first use. */
export declare function copyToClipboard(text: string, primary?: boolean): void;

/** Read an image from the clipboard, loading the native addon on first use. */
export declare function readImageFromClipboard(): Promise<ClipboardImage | undefined | null>;

/** Read plain text from the clipboard, loading the native addon on first use. */
export declare function readTextFromClipboard(): Promise<string | undefined | null>;
