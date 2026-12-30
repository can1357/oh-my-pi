import { loadNative } from "./loader-state.js";

/** Copy text to the clipboard, loading the native addon on first use. */
export function copyToClipboard(text) {
	return loadNative().copyToClipboard(text);
}

/** Read an image, optionally preserving its original clipboard encoding. */
export function readImageFromClipboard(options) {
	return loadNative().readImageFromClipboard(options);
}

/** Resolve selected Finder file URLs without interpreting ordinary text as a path. */
export function readMacFileUrlsFromClipboard() {
	return loadNative().readMacFileUrlsFromClipboard();
}

/** Read plain text from the clipboard, loading the native addon on first use. */
export function readTextFromClipboard() {
	return loadNative().readTextFromClipboard();
}
