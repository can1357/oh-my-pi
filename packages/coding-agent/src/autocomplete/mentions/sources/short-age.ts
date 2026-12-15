/** Compact age of the instant `ms` (`42s`, `5m`, `3h`, `2d`) for the right-hand column of mention rows. */
export function formatShortAge(ms: number): string {
	const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
	if (sec < 60) return `${sec}s`;
	if (sec < 3600) return `${Math.floor(sec / 60)}m`;
	if (sec < 86400) return `${Math.floor(sec / 3600)}h`;
	return `${Math.floor(sec / 86400)}d`;
}
