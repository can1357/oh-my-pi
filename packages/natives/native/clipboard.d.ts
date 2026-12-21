import type { ClipboardImage, ClipboardImageOptions } from "./index.js";

export type { ClipboardImage, ClipboardImageOptions } from "./index.js";

/** Copy text to the clipboard, loading the native addon on first use. */
export declare function copyToClipboard(text: string): void;

/** Read an image, optionally preserving its original clipboard encoding. */
export declare function readImageFromClipboard(options?: ClipboardImageOptions): Promise<ClipboardImage | undefined | null>;

/** Resolve selected Finder file URLs without interpreting ordinary text as a path. */
export declare function readMacFileUrlsFromClipboard(): Promise<string[]>;

/** Read plain text from the clipboard, loading the native addon on first use. */
export declare function readTextFromClipboard(): Promise<string | undefined | null>;
