import { NO_AUTH_SENTINEL } from "../auth-retry";
import type { ProviderTransport } from "./build";
import { DEFAULT_API_KEY } from "./oauth/vllm";
import type { ProviderRequestPreparer } from "./types";

/**
 * vLLM login stores `{ token, baseUrl }` as JSON, so both model discovery and requests must
 * read the endpoint and key from it. Only an object with a string `token` or string `baseUrl`
 * is the envelope; any other value — a plain key, or raw JSON like `{"key":"secret"}` — is
 * left verbatim, never unwrapped.
 */
export function parseVllmCredential(
	raw: string,
): { token: string | undefined; baseUrl: string | undefined } | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (typeof parsed !== "object" || parsed === null) return undefined;
	const { token, baseUrl } = parsed as { token?: unknown; baseUrl?: unknown };
	const envelope = {
		token: typeof token === "string" ? token : undefined,
		baseUrl: typeof baseUrl === "string" ? baseUrl : undefined,
	};
	return envelope.token !== undefined || envelope.baseUrl !== undefined ? envelope : undefined;
}

/** Chat and embeddings both decode the saved login here: the stored endpoint and the stored key. */
const prepareVllmRequest: ProviderRequestPreparer = (model, options) => {
	if (!options.apiKey) return { model, options };
	// Bare legacy marker: no-auth, never a bearer even if isKeyless handling was bypassed.
	if (options.apiKey === DEFAULT_API_KEY) return { model, options: { ...options, apiKey: NO_AUTH_SENTINEL } };
	const credential = parseVllmCredential(options.apiKey);
	if (!credential) return { model, options };
	return {
		model: credential.baseUrl ? { ...model, baseUrl: credential.baseUrl } : model,
		options: { ...options, apiKey: credential.token === DEFAULT_API_KEY ? NO_AUTH_SENTINEL : credential.token },
	};
};

export const vllmTransport: ProviderTransport = {
	// The empty-key placeholder is the no-auth marker, in the JSON login form or the bare form stored before it.
	isKeylessApiKey: apiKey => (parseVllmCredential(apiKey)?.token ?? apiKey) === DEFAULT_API_KEY,
	prepareRequest: prepareVllmRequest,
	prepareEmbeddingRequest: prepareVllmRequest,
	prepareModelDiscovery: config => {
		if (!config.apiKey) return config;
		if (config.apiKey === DEFAULT_API_KEY) return { ...config, apiKey: undefined };
		const credential = parseVllmCredential(config.apiKey);
		if (!credential) return config;
		const apiKey = credential.token === DEFAULT_API_KEY ? undefined : credential.token;
		return { ...config, apiKey, baseUrl: credential.baseUrl ?? config.baseUrl };
	},
};
