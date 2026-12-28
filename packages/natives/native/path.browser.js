/** Browser-safe path helpers: Windows 8.3 long/short path rewriting is unavailable and paths pass through unchanged. */

/** Return `path` unchanged in browser environments (no Windows 8.3 expansion exists). */
export function expandWindowsLongPath(path) {
	return path;
}

/** Return `null` in browser environments (the POSIX `/tmp` alias is Windows-only). */
export function msysTmpAlias() {
	return null;
}

/** Return `path` unchanged in browser environments (no Windows short-path lookup exists). */
export function getWindowsShortPath(path) {
	return path;
}
