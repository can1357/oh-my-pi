const OFFICIAL_BASE_URL = "https://api.deepseek.com/v1";

/** Resolve the API root and gateway credential as a pair so the official key stays on the official host. */
export function resolveDeepSeekTools(): { baseUrl: string; apiKey?: string } | undefined {
	const configured = process.env.DEEPSEEK_TOOLS_BASE_URL?.trim();
	const apiKey = process.env.DEEPSEEK_TOOLS_API_KEY?.trim();
	if (!configured && !apiKey) return { baseUrl: OFFICIAL_BASE_URL };
	if (!configured || !apiKey) return undefined;

	const url = URL.parse(configured);
	if (!url || (url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) {
		return undefined;
	}
	if (url.search || url.hash) return undefined;
	const path = url.pathname.replace(/\/+$/, "");
	url.pathname = path.endsWith("/v1") ? path : `${path}/v1`;
	return { baseUrl: url.href, apiKey };
}
