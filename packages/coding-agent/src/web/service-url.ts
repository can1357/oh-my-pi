/** Parse a configured HTTP service root without including its value in diagnostics. */
export function parseWebServiceUrl(value: string, label: string): { url: URL; path: string } | { error: string } {
	const url = URL.parse(value);
	if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) {
		return { error: `Invalid ${label}: expected an HTTP or HTTPS URL` };
	}
	if (url.username || url.password) {
		return { error: `Invalid ${label}: URL credentials are not allowed` };
	}
	return { url, path: url.pathname.replace(/\/+$/, "") };
}
