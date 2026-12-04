import { loadNative } from "./loader-state.js";

/** Copy text to the clipboard (the Linux primary selection with `primary`), loading the native addon on first use. */
export function copyToClipboard(text, primary) {
	return loadNative().copyToClipboard(text, primary);
}

/** Read an image from the clipboard, loading the native addon on first use. */
export function readImageFromClipboard() {
	return loadNative().readImageFromClipboard();
}

/** Read plain text from the clipboard, loading the native addon on first use. */
export function readTextFromClipboard() {
	return loadNative().readTextFromClipboard();
}
