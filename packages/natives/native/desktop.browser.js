/** Browser-safe desktop automation stubs: desktop sessions and window inspection are host-only. */

const UNAVAILABLE = "Desktop automation is unavailable in browser environments.";

function unavailable(operation) {
	throw new Error(`${UNAVAILABLE} \`${operation}\` requires the native desktop addon.`);
}

/** Constructing a desktop session is unavailable in browser environments. */
export function createDesktopSession() {
	unavailable("createDesktopSession");
}

/** Physical-Escape stop counts are unavailable in browser environments. */
export function desktopEscapeStops() {
	unavailable("desktopEscapeStops");
}

/** Clearing physical-Escape stop counts is unavailable in browser environments. */
export function forgetDesktopEscapeStops() {
	unavailable("forgetDesktopEscapeStops");
}

/** Desktop event tap cleanup is unavailable in browser environments. */
export function closeDesktopEventTaps() {
	unavailable("closeDesktopEventTaps");
}

/** Sampling on-screen windows is unavailable in browser environments. */
export function desktopWindowRoster() {
	unavailable("desktopWindowRoster");
}
