/** Validate the normalized console Cookie without exposing its contents in diagnostics. */
export function alibabaTokenPlanCookieError(cookie: string): string | undefined {
	if (cookie.includes("…")) {
		return "QwenCloud Cookie header appears truncated. Use the Raw request headers or Copy as cURL in DevTools to copy the complete Cookie value.";
	}
	for (let i = 0; i < cookie.length; i++) {
		const code = cookie.charCodeAt(i);
		if (code < 0x20 || code === 0x7f || code > 0xff) {
			return "Invalid QwenCloud Cookie header: contains characters that cannot be sent in an HTTP Cookie header. Copy the complete Cookie value from the Raw request headers.";
		}
	}
	return undefined;
}
