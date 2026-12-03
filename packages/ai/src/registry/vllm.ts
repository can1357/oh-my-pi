import { NO_AUTH_SENTINEL } from "../auth-retry";
import type { ProviderTransport } from "./build";
import { DEFAULT_API_KEY } from "./oauth/vllm";

/**
 * vLLM login stores `{ token, baseUrl }` as JSON, so both model discovery and requests must
 * read the endpoint and key from it. A plain key stored before the endpoint prompt is not JSON
 * and is left as-is.
 */
function parseVllmCredential(raw: string): { token: string | undefined; baseUrl: string | undefined } | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (typeof parsed !== "object" || parsed === null) return undefined;
	const { token, baseUrl } = parsed as { token?: unknown; baseUrl?: unknown };
	return {
		token: typeof token === "string" ? token : undefined,
		baseUrl: typeof baseUrl === "string" ? baseUrl : undefined,
	};
}

export const vllmTransport: ProviderTransport = {
	// The empty-key placeholder is the no-auth marker, in the JSON login form or the bare form stored before it.
	isKeylessApiKey: apiKey => (parseVllmCredential(apiKey)?.token ?? apiKey) === DEFAULT_API_KEY,
	prepareRequest: (model, options) => {
		if (!options.apiKey) return { model, options };
		const credential = parseVllmCredential(options.apiKey);
		if (!credential) return { model, options };
		return {
			model: credential.baseUrl ? { ...model, baseUrl: credential.baseUrl } : model,
			options: { ...options, apiKey: credential.token === DEFAULT_API_KEY ? NO_AUTH_SENTINEL : credential.token },
		};
	},
	prepareModelDiscovery: config => {
		if (!config.apiKey) return config;
		const credential = parseVllmCredential(config.apiKey);
		if (!credential) return config;
		const apiKey = credential.token === DEFAULT_API_KEY ? undefined : credential.token;
		return { ...config, apiKey, baseUrl: credential.baseUrl ?? config.baseUrl };
	},
};
