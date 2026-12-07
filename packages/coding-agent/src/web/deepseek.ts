import { parseWebServiceUrl } from "./service-url";

const OFFICIAL_BASE_URL = "https://api.deepseek.com/v1";

/** Resolve the API root and gateway credential as a pair so the official key stays on the official host. */
export function resolveDeepSeekTools(): { baseUrl: string; apiKey?: string } | { error: string } {
	const configured = process.env.DEEPSEEK_TOOLS_BASE_URL?.trim();
	const apiKey = process.env.DEEPSEEK_TOOLS_API_KEY?.trim();
	if (!configured && !apiKey) return { baseUrl: OFFICIAL_BASE_URL };
	if (!configured) return { error: "Set DEEPSEEK_TOOLS_BASE_URL when using DEEPSEEK_TOOLS_API_KEY." };
	const parsed = parseWebServiceUrl(configured, "DEEPSEEK_TOOLS_BASE_URL");
	if ("error" in parsed) return parsed;
	const { url, path } = parsed;
	if (url.href.includes("?") || url.href.includes("#")) {
		return { error: "Invalid DEEPSEEK_TOOLS_BASE_URL: query strings and fragments are not allowed." };
	}
	if (!apiKey) return { error: "Set DEEPSEEK_TOOLS_API_KEY when using DEEPSEEK_TOOLS_BASE_URL." };
	url.pathname = path.endsWith("/v1") ? path : `${path}/v1`;
	return { baseUrl: url.href, apiKey };
}
