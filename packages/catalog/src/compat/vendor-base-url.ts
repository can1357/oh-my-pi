/**
 * The vendor base URL variables. `OPENAI_BASE_URL` and `ANTHROPIC_BASE_URL`
 * (and, in Foundry mode, `FOUNDRY_BASE_URL` with Foundry's client certificate)
 * replace the vendor's own address on every request that sends the vendor's
 * key for a built-in model. This module is the one reader of those variables,
 * of `CLAUDE_CODE_USE_FOUNDRY`, and of `CLAUDE_CODE_CLIENT_CERT` /
 * `CLAUDE_CODE_CLIENT_KEY`. It reads the environment on each call: this is
 * request-time routing, not KDL policy.
 *
 * The rule is `resolveXaiBaseUrl`'s: an address the provider file sets wins,
 * unless it is the vendor's own address, which the variable replaces; with the
 * variable unset or blank, the address stays as it is.
 */
import {
	$env,
	type ClientCertificate,
	type FetchImpl,
	pemValueCacheKey,
	readPemValue,
	wrapFetchForClientCertificate,
	wrapFetchForExtraCa,
} from "@oh-my-pi/pi-utils";
import { isOfficialAnthropicApiUrl } from "./anthropic";

/** OpenAI's own address, the one every built-in `openai` model carries. */
export const OPENAI_VENDOR_BASE_URL = "https://api.openai.com/v1";
/** Anthropic's own address, the one every built-in `anthropic` model carries. */
export const ANTHROPIC_VENDOR_BASE_URL = "https://api.anthropic.com";

/** A base URL variable's value: trimmed, without trailing slashes, `undefined` when blank. */
function baseUrlFromValue(value: string | undefined): string | undefined {
	return value?.trim().replace(/\/+$/, "") || undefined;
}

/** `OPENAI_BASE_URL`, trimmed and without trailing slashes; `undefined` when unset or blank. */
export function openAIBaseUrlFromEnv(): string | undefined {
	return baseUrlFromValue($env.OPENAI_BASE_URL);
}

/** `ANTHROPIC_BASE_URL`, trimmed and without trailing slashes; `undefined` when unset or blank. */
export function anthropicBaseUrlFromEnv(): string | undefined {
	return baseUrlFromValue($env.ANTHROPIC_BASE_URL);
}

/** Whether Anthropic Foundry mode is on (`CLAUDE_CODE_USE_FOUNDRY` is `1`, `true`, `yes` or `on`). */
export function isFoundryEnabled(): boolean {
	const value = $env.CLAUDE_CODE_USE_FOUNDRY;
	if (!value) return false;
	const normalized = value.trim().toLowerCase();
	return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

/** `FOUNDRY_BASE_URL`, trimmed and without trailing slashes, in Foundry mode; else `undefined`. */
export function foundryBaseUrlFromEnv(): string | undefined {
	return isFoundryEnabled() ? baseUrlFromValue($env.FOUNDRY_BASE_URL) : undefined;
}

/** Whether `url` is OpenAI's own API: its host is `api.openai.com`. */
export function isOpenAIVendorUrl(url: string): boolean {
	try {
		return new URL(url).hostname === "api.openai.com";
	} catch {
		return false;
	}
}

/**
 * The address a request for an `openai` model goes to. Another provider keeps
 * `baseUrl`, and so does an address other than OpenAI's own; OpenAI's own
 * address, or none, yields to `OPENAI_BASE_URL` when it is set.
 */
export function resolveOpenAIVendorBaseUrl(provider: string, baseUrl: string): string;
export function resolveOpenAIVendorBaseUrl(provider: string, baseUrl: string | undefined): string | undefined;
export function resolveOpenAIVendorBaseUrl(provider: string, baseUrl: string | undefined): string | undefined {
	if (provider !== "openai") return baseUrl;
	const fromEnv = openAIBaseUrlFromEnv();
	if (!fromEnv) return baseUrl || OPENAI_VENDOR_BASE_URL;
	if (baseUrl && !isOpenAIVendorUrl(baseUrl)) return baseUrl;
	return fromEnv;
}

/**
 * The address a request for an `anthropic` model goes to. Another provider
 * keeps `baseUrl`. Foundry mode's `FOUNDRY_BASE_URL` comes first; then an
 * address other than Anthropic's own; then `ANTHROPIC_BASE_URL` over
 * Anthropic's own address, or none.
 */
export function resolveAnthropicVendorBaseUrl(provider: string, baseUrl: string): string;
export function resolveAnthropicVendorBaseUrl(provider: string, baseUrl: string | undefined): string | undefined;
export function resolveAnthropicVendorBaseUrl(provider: string, baseUrl: string | undefined): string | undefined {
	if (provider !== "anthropic") return baseUrl;
	const foundryBaseUrl = foundryBaseUrlFromEnv();
	if (foundryBaseUrl) return foundryBaseUrl;
	const fromEnv = anthropicBaseUrlFromEnv();
	if (!fromEnv) return baseUrl || ANTHROPIC_VENDOR_BASE_URL;
	if (baseUrl && !isOfficialAnthropicApiUrl(baseUrl)) return baseUrl;
	return fromEnv;
}

/** Whether a request for a model of `provider` at `baseUrl` reaches OpenAI's own API. */
export function reachesOpenAIVendor(provider: string, baseUrl: string): boolean {
	return provider === "openai" && isOpenAIVendorUrl(resolveOpenAIVendorBaseUrl(provider, baseUrl));
}

/**
 * Whether `OPENAI_BASE_URL` sends a request for a model of `provider` at
 * `baseUrl` away from OpenAI's own address: the model is `openai`, its address
 * is OpenAI's own or none, and the variable names another host.
 */
export function isOpenAIVendorRedirect(provider: string, baseUrl: string | undefined): boolean {
	if (provider !== "openai") return false;
	const configured = baseUrl || OPENAI_VENDOR_BASE_URL;
	const resolved = resolveOpenAIVendorBaseUrl(provider, configured);
	return resolved !== configured && !isOpenAIVendorUrl(resolved);
}

/**
 * Whether `ANTHROPIC_BASE_URL` or Foundry mode sends a request for a model of
 * `provider` at `baseUrl` away from the address it has: the model is
 * `anthropic`, and {@link resolveAnthropicVendorBaseUrl} answers another
 * address, which is not Anthropic's own.
 */
export function isAnthropicVendorRedirect(provider: string, baseUrl: string | undefined): boolean {
	if (provider !== "anthropic") return false;
	const configured = baseUrl || ANTHROPIC_VENDOR_BASE_URL;
	const resolved = resolveAnthropicVendorBaseUrl(provider, configured);
	return resolved !== configured && !isOfficialAnthropicApiUrl(resolved);
}

/**
 * The fetch a request that sends a vendor's key uses. The caller's fetch wins.
 * Without one, a request a variable or Foundry mode `redirected` away from the
 * vendor's own address trusts the `NODE_EXTRA_CA_CERTS` CA, as chat does; any
 * other request keeps `fetchImpl` as it is.
 */
export function vendorRequestFetch(
	callerFetch: FetchImpl | undefined,
	redirected: boolean,
	fetchImpl: FetchImpl = fetch,
): FetchImpl {
	if (callerFetch) return callerFetch;
	return redirected ? wrapFetchForExtraCa(fetchImpl) : fetchImpl;
}

/** Only one of `CLAUDE_CODE_CLIENT_CERT` and `CLAUDE_CODE_CLIENT_KEY` is set. */
export class IncompleteClientCertificateError extends Error {
	constructor() {
		super("Both CLAUDE_CODE_CLIENT_CERT and CLAUDE_CODE_CLIENT_KEY must be set for mTLS.");
		this.name = "IncompleteClientCertificateError";
	}
}

/** Last read of Foundry's client certificate, keyed by the raw values and, for a path, the file's mtime. */
let certificateCacheKey: string | undefined;
let certificateCacheValue: ClientCertificate | undefined;

/**
 * Foundry's client certificate and key (`CLAUDE_CODE_CLIENT_CERT`,
 * `CLAUDE_CODE_CLIENT_KEY`, each inline PEM or a path) in Foundry mode;
 * `undefined` outside it or when neither is set. Throws
 * {@link IncompleteClientCertificateError} when only one is set, and
 * `PemPathError` for a path that does not exist. A file rotated on disk is
 * read again.
 */
export function foundryClientCertificateFromEnv(): ClientCertificate | undefined {
	if (!isFoundryEnabled()) return undefined;
	const rawCert = $env.CLAUDE_CODE_CLIENT_CERT;
	const rawKey = $env.CLAUDE_CODE_CLIENT_KEY;
	const cacheKey = JSON.stringify([pemValueCacheKey(rawCert), pemValueCacheKey(rawKey)]);
	if (cacheKey === certificateCacheKey) return certificateCacheValue;

	const cert = readPemValue(rawCert, "CLAUDE_CODE_CLIENT_CERT");
	const key = readPemValue(rawKey, "CLAUDE_CODE_CLIENT_KEY");
	if (cert && key) certificateCacheValue = { cert, key };
	else if (cert || key) throw new IncompleteClientCertificateError();
	else certificateCacheValue = undefined;
	certificateCacheKey = cacheKey;
	return certificateCacheValue;
}

/**
 * `fetchImpl` for a request of a `provider` model to `resolvedBaseUrl`, the
 * answer of {@link resolveAnthropicVendorBaseUrl}: when the provider is
 * `anthropic`, that address is Foundry's and Foundry has a client certificate,
 * every call presents it, as chat's requests do; otherwise `fetchImpl` itself.
 */
export function withAnthropicVendorTls(fetchImpl: FetchImpl, provider: string, resolvedBaseUrl: string): FetchImpl {
	if (provider !== "anthropic") return fetchImpl;
	const foundryBaseUrl = foundryBaseUrlFromEnv();
	if (!foundryBaseUrl || resolvedBaseUrl !== foundryBaseUrl) return fetchImpl;
	const certificate = foundryClientCertificateFromEnv();
	return certificate ? wrapFetchForClientCertificate(fetchImpl, certificate) : fetchImpl;
}
