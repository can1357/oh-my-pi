/** Browser clipboard helpers backed by the async Clipboard API when available. */

function clipboardApi() {
	return globalThis.navigator?.clipboard;
}

/**
 * Copy text to the clipboard using `navigator.clipboard.writeText`.
 * Throws when this browser environment does not expose the Clipboard API.
 */
export function copyToClipboard(text) {
	const clipboard = clipboardApi();
	if (!clipboard || typeof clipboard.writeText !== "function") {
		throw new Error(
			"Clipboard writes are unavailable in this browser environment: navigator.clipboard.writeText is not available.",
		);
	}
	return clipboard.writeText(String(text));
}

/** Browser clipboards do not expose Finder paths. */
export async function readMacFileUrlsFromClipboard() {
	return [];
}

/** Reading image data from the clipboard requires native platform access and is unavailable in browsers. */
export function readImageFromClipboard() {
	throw new Error("Clipboard image reads are unavailable in browser environments.");
}

/**
 * Read plain text from the clipboard using `navigator.clipboard.readText`.
 * Throws when this browser environment does not expose the Clipboard API.
 */
export function readTextFromClipboard() {
	const clipboard = clipboardApi();
	if (!clipboard || typeof clipboard.readText !== "function") {
		throw new Error(
			"Clipboard reads are unavailable in this browser environment: navigator.clipboard.readText is not available.",
		);
	}
	return clipboard.readText();
}
