/**
 * The credential parts of a model-list request: which headers carry its key.
 * Every list fetcher builds them here. No scheme puts a key in a URL, which
 * logs, proxies and error messages record.
 */
import { isAnthropicOAuthToken } from "../utils";

/** How a model-list request carries its key. */
export type ListCredentialScheme = "bearer" | "x-api-key" | "anthropic" | "x-goog-api-key";

export interface ListRequestCredentials {
	/** Credential-bearing headers, lowercase names. */
	headers: Record<string, string>;
}

/** The credential parts of a model-list request carrying `key` by `scheme`; empty without a key. Synchronous. */
export function listRequestCredentials(scheme: ListCredentialScheme, key: string | undefined): ListRequestCredentials {
	if (!key) return { headers: {} };
	switch (scheme) {
		case "bearer":
			return { headers: { authorization: `Bearer ${key}` } };
		case "x-api-key":
			return { headers: { "x-api-key": key } };
		case "anthropic":
			// Anthropic's list API takes an OAuth token as a bearer and an API key in `x-api-key`.
			return listRequestCredentials(isAnthropicOAuthToken(key) ? "bearer" : "x-api-key", key);
		case "x-goog-api-key":
			// Google's list API takes the key in this header as well as in a `key` query parameter.
			return { headers: { "x-goog-api-key": key } };
	}
}

/**
 * `headers` with `credentials` laid over them. A credential header replaces any
 * header of the same name in `headers`, whatever its case, so the request
 * carries the credential alone rather than a comma-joined pair.
 */
export function withCredentialHeaders(
	headers: Record<string, string> | undefined,
	credentials: Record<string, string>,
): Record<string, string> {
	const merged: Record<string, string> = {};
	for (const name in headers) {
		if (!Object.hasOwn(credentials, name.toLowerCase())) merged[name] = headers[name];
	}
	return Object.assign(merged, credentials);
}
