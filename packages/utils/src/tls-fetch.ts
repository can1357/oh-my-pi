/**
 * `NODE_EXTRA_CA_CERTS` shim for Bun's `fetch`.
 *
 * Node's TLS layer honours `NODE_EXTRA_CA_CERTS` natively, but Bun's
 * `fetch` does not, and both the provider streams (`openai-responses`,
 * `openai-completions`, `openai-codex-responses`, `ollama-chat`, ...) and
 * catalog model discovery (`/models` probes) route every request through
 * Bun's runtime. Without this wrapper, corporate relays and private
 * gateways behind a custom CA bundle fail with
 * `unknown certificate verification error` even when the env var is set.
 *
 * The wrapper merges the resolved CA bundle into Bun's `RequestInit.tls.ca`.
 * Bun's `tls.ca` REPLACES the default trust store when set, so the wrapper
 * always seeds `tls.getCACertificates("default")` (bundled, system when
 * `NODE_USE_SYSTEM_CA=1`, and extra roots) when the caller has not already
 * curated their own CA list.
 *
 * {@link readPemValue} is the one reader of PEM material, inline or from a
 * file, for every TLS option (`NODE_EXTRA_CA_CERTS` and Foundry's client
 * certificate and key), and {@link wrapFetchForClientCertificate} presents a
 * client certificate and key for mutual TLS, merged into `RequestInit.tls`.
 */
import * as fs from "node:fs";
import * as tls from "node:tls";
import { $env } from "./env";
import { isEnoent } from "./fs-error";

/**
 * `fetch`-compatible function. Accepts any callable matching the standard
 * fetch signature; `preconnect` is optional because non-Bun runtimes
 * (browsers, test mocks) won't expose it.
 */
export type FetchImpl = ((input: string | URL | Request, init?: RequestInit) => Promise<Response>) & {
	preconnect?: typeof globalThis.fetch.preconnect;
};

/** Bun extension to `RequestInit` for the TLS options we touch. */
type BunTlsOptions = {
	ca?: string | string[];
	cert?: string;
	key?: string;
	rejectUnauthorized?: boolean;
	serverName?: string;
	ciphers?: string;
};

type BunTlsRequestInit = RequestInit & { tls?: BunTlsOptions };

const EXTRA_CA_FETCH_MARKER = Symbol("omp.extraCaFetch");
type ExtraCaFetch = FetchImpl & { [EXTRA_CA_FETCH_MARKER]?: true };

/**
 * The PEM text of `NODE_EXTRA_CA_CERTS`, or `undefined` when it is unset or
 * blank, read by {@link readPemValue}.
 */
export function resolveExtraCa(): string | undefined {
	return readPemValue($env.NODE_EXTRA_CA_CERTS, "NODE_EXTRA_CA_CERTS");
}

/** Test seam: drop the cached PEM text so a follow-up read re-reads the variables. */
export function __resetExtraCaCache(): void {
	pemCache.clear();
}

/**
 * Merge `extraCa` into `init.tls.ca`. When the caller has not supplied a CA
 * list, the runtime default trust store is included alongside the extra bundle —
 * Bun's `tls.ca` replaces the default trust store, so omitting roots would
 * break every public host. When the caller already curated a list (e.g.
 * Anthropic Foundry's mTLS options, which already seed
 * `tls.getCACertificates("default")`), only the extra CA is appended.
 */
export function withExtraCaInit(init: RequestInit | undefined, extraCa: string): RequestInit {
	const existingTls = (init as BunTlsRequestInit | undefined)?.tls;
	const existingCa = existingTls?.ca;
	let mergedCa: string[];
	if (existingCa === undefined) {
		mergedCa = [...tls.getCACertificates("default"), extraCa];
	} else if (Array.isArray(existingCa)) {
		mergedCa = [...existingCa, extraCa];
	} else {
		mergedCa = [existingCa, extraCa];
	}
	return { ...init, tls: { ...existingTls, ca: mergedCa } } as RequestInit;
}

/**
 * Wrap `fetchImpl` so every call honours `NODE_EXTRA_CA_CERTS`. Idempotent:
 * a fetch already wrapped is returned unchanged so repeated composition
 * (Anthropic auth-retry replays, request-debug fan-out) never stacks
 * wrappers. When the env var is unset the original fetch is returned, so
 * default deployments pay nothing.
 */
export function wrapFetchForExtraCa(fetchImpl: FetchImpl): FetchImpl {
	const maybeWrapped = fetchImpl as ExtraCaFetch;
	if (maybeWrapped[EXTRA_CA_FETCH_MARKER]) return fetchImpl;
	// Peek once at construction — if the env var is unset, skip the wrapper
	// entirely so the hot fetch path stays a single function call. The env
	// is evaluated again per request below to catch in-process updates from
	// tests (`__resetExtraCaCache` + env mutation).
	if (!$env.NODE_EXTRA_CA_CERTS?.trim()) return fetchImpl;

	const wrapped = Object.assign(
		async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			const extraCa = resolveExtraCa();
			return extraCa ? fetchImpl(input, withExtraCaInit(init, extraCa)) : fetchImpl(input, init);
		},
		fetchImpl.preconnect ? { preconnect: fetchImpl.preconnect } : {},
		{ [EXTRA_CA_FETCH_MARKER]: true as const },
	);
	return wrapped;
}

/**
 * A PEM-valued variable names a file that does not exist. This is a config
 * error, not a transient transport fault — it is never retried.
 */
export class PemPathError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PemPathError";
	}
}

/**
 * PEM text read from each variable value, with the {@link pemValueCacheKey}
 * it was read under. One entry per value, so a file rotated on disk replaces
 * its entry instead of adding one.
 */
const pemCache = new Map<string, { key: string; text: string }>();

/**
 * Cache key for a value {@link readPemValue} reads: inline PEM is its own key;
 * a path gets the file's modification time folded in, so a file rotated on
 * disk (short-lived corporate bundles and mTLS certificates) misses the cache
 * instead of pinning the first read forever. `undefined` when unset or blank.
 */
export function pemValueCacheKey(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	if (!trimmed) return undefined;
	if (trimmed.includes("-----BEGIN")) return trimmed;
	try {
		return `${trimmed}@${fs.statSync(trimmed).mtimeMs}`;
	} catch {
		return trimmed;
	}
}

/**
 * PEM text of the variable `name`, or `undefined` when its `value` is unset or
 * blank. Accepts:
 * - Inline PEM (`-----BEGIN ...`). Literal `\n` escapes are expanded so a
 *   single-line PEM can travel through a shell export.
 * - A file path. A value without a PEM header is read as a file, so an
 *   extensionless filename is still a path, as Node reads
 *   `NODE_EXTRA_CA_CERTS`. When no such file exists, it throws
 *   {@link PemPathError}. Other I/O errors bubble.
 */
export function readPemValue(value: string | undefined, name: string): string | undefined {
	const key = pemValueCacheKey(value);
	if (key === undefined) return undefined;
	const trimmed = (value as string).trim();
	const cached = pemCache.get(trimmed);
	if (cached?.key === key) return cached.text;

	let text: string;
	if (trimmed.includes("-----BEGIN")) {
		text = trimmed.replace(/\\n/g, "\n");
	} else {
		try {
			text = fs.readFileSync(trimmed, "utf8");
		} catch (error) {
			if (!isEnoent(error)) throw error;
			throw new PemPathError(`${name} path does not exist: ${trimmed}`);
		}
	}
	pemCache.set(trimmed, { key, text });
	return text;
}

/** A TLS client certificate and its private key, both PEM text. */
export interface ClientCertificate {
	cert: string;
	key: string;
}

/**
 * Wrap `fetchImpl` so every call presents `certificate` for mutual TLS: its
 * `cert` and `key` merge into the call's `init.tls`, as
 * {@link withExtraCaInit} merges `tls.ca`.
 */
export function wrapFetchForClientCertificate(fetchImpl: FetchImpl, certificate: ClientCertificate): FetchImpl {
	return Object.assign(
		(input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			const existingTls = (init as BunTlsRequestInit | undefined)?.tls;
			const tlsInit = { ...init, tls: { ...existingTls, cert: certificate.cert, key: certificate.key } };
			return fetchImpl(input, tlsInit as RequestInit);
		},
		fetchImpl.preconnect ? { preconnect: fetchImpl.preconnect } : {},
	);
}
