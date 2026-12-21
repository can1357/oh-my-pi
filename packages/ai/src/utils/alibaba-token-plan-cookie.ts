export const ALIBABA_TOKEN_PLAN_COOKIE_COPY_GUIDANCE =
	"Use Copy as cURL in DevTools and extract only the complete Cookie value (the -b argument or cookie: header), or use Raw request headers if available. Do not copy the truncated preview.";

/** Validate the normalized console Cookie without exposing its contents in diagnostics. */
export function alibabaTokenPlanCookieError(cookie: string): string | undefined {
	if (cookie.includes("…")) {
		return `QwenCloud Cookie header appears truncated. ${ALIBABA_TOKEN_PLAN_COOKIE_COPY_GUIDANCE}`;
	}
	for (let i = 0; i < cookie.length; i++) {
		const code = cookie.charCodeAt(i);
		if (code < 0x20 || code === 0x7f || code > 0xff) {
			return `Invalid QwenCloud Cookie header: contains characters that cannot be sent in an HTTP Cookie header. ${ALIBABA_TOKEN_PLAN_COOKIE_COPY_GUIDANCE}`;
		}
	}
	return undefined;
}
