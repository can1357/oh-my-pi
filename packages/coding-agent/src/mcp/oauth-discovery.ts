/**
 * MCP OAuth Auto-Discovery
 *
 * Automatically detects OAuth requirements from MCP server responses
 * and extracts authentication endpoints.
 */
import * as AIError from "@oh-my-pi/pi-ai/error";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { wrapFetchForExtraCa } from "@oh-my-pi/pi-utils";
import { withTimeoutSignal } from "../utils/fetch-timeout";
import { MCPOAuthLoginRequiredError } from "./errors";

/** Per-request abort deadline for each OAuth discovery metadata fetch. */
const DISCOVERY_FETCH_TIMEOUT_MS = 10_000;

export interface OAuthEndpoints {
	authorizationUrl: string;
	tokenUrl: string;
	/** Authorization-server issuer URL used for metadata discovery. */
	issuerUrl?: string;
	clientId?: string;
	/** Dynamic client registration endpoint advertised by the authorization server. */
	registrationUrl?: string;
	scopes?: string;
	resource?: string;
	/** The metadata issuer matched `oauth.authorizationServer`; callers must not reprobe other issuers for dynamic client registration. */
	issuerPinned?: boolean;
}

function readRegistrationUrl(metadata: Record<string, unknown>): string | undefined {
	const value =
		metadata.registration_endpoint ??
		metadata.registrationEndpoint ??
		metadata.registration_url ??
		metadata.registrationUrl ??
		metadata.registration_uri ??
		metadata.registrationUri;
	return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function readIssuerUrl(metadata: Record<string, unknown>): string | undefined {
	const value = metadata.issuer ?? metadata.issuer_url ?? metadata.issuerUrl;
	return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function readResourceField(obj: Record<string, unknown>): string | undefined {
	const resource = obj.resource;
	if (typeof resource === "string" && resource.trim() !== "") return resource;
	const resourceUri = obj.resource_uri;
	if (typeof resourceUri === "string" && resourceUri.trim() !== "") return resourceUri;
	const camelResourceUri = obj.resourceUri;
	if (typeof camelResourceUri === "string" && camelResourceUri.trim() !== "") return camelResourceUri;
	return undefined;
}

function parseJsonErrorBody(message: string): Record<string, unknown> | undefined {
	const jsonMatch = message.match(/\{[\s\S]*\}/);
	if (!jsonMatch) return undefined;
	try {
		const body: unknown = JSON.parse(jsonMatch[0]);
		return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : undefined;
	} catch {
		return undefined;
	}
}

function readJsonBodyResource(body: Record<string, unknown>): string | undefined {
	const nested = body.oauth || body.authorization || body.auth;
	return (
		(nested && typeof nested === "object" && !Array.isArray(nested)
			? readResourceField(nested as Record<string, unknown>)
			: undefined) ?? readResourceField(body)
	);
}

function readEndpointsFromObject(obj: Record<string, unknown>): OAuthEndpoints | null {
	const authorizationUrl =
		(obj.authorization_url as string | undefined) ||
		(obj.authorizationUrl as string | undefined) ||
		(obj.authorization_endpoint as string | undefined) ||
		(obj.authorizationEndpoint as string | undefined) ||
		(obj.authorization_uri as string | undefined) ||
		(obj.authorizationUri as string | undefined);
	const tokenUrl =
		(obj.token_url as string | undefined) ||
		(obj.tokenUrl as string | undefined) ||
		(obj.token_endpoint as string | undefined) ||
		(obj.tokenEndpoint as string | undefined) ||
		(obj.token_uri as string | undefined) ||
		(obj.tokenUri as string | undefined);

	if (!authorizationUrl || !tokenUrl) return null;

	const scopeFromArray = Array.isArray(obj.scopes_supported)
		? (obj.scopes_supported as unknown[]).filter(v => typeof v === "string").join(" ")
		: undefined;
	const scopes = (obj.scopes as string | undefined) || (obj.scope as string | undefined) || scopeFromArray;
	const clientId =
		(obj.client_id as string | undefined) ||
		(obj.clientId as string | undefined) ||
		(obj.default_client_id as string | undefined) ||
		(obj.public_client_id as string | undefined);

	const resource = readResourceField(obj);

	return {
		authorizationUrl,
		tokenUrl,
		issuerUrl: readIssuerUrl(obj),
		registrationUrl: readRegistrationUrl(obj),
		clientId,
		scopes,
		resource,
	};
}

function clientIdFromAuthUrl(authorizationUrl: string): string | undefined {
	try {
		return new URL(authorizationUrl).searchParams.get("client_id") ?? undefined;
	} catch {
		return undefined;
	}
}

function scopeFromAuthUrl(authorizationUrl: string): string | undefined {
	try {
		return new URL(authorizationUrl).searchParams.get("scope") ?? undefined;
	} catch {
		return undefined;
	}
}

// Many MCP servers return JSON with OAuth endpoints in error body
function readJsonBodyEndpoints(body: Record<string, unknown>): OAuthEndpoints | null {
	// Check for OAuth endpoints in error body
	if (body.oauth || body.authorization || body.auth) {
		const oauthData = (body.oauth || body.authorization || body.auth) as Record<string, unknown>;
		const endpoints = readEndpointsFromObject(oauthData);
		if (endpoints) {
			return {
				...endpoints,
				clientId: endpoints.clientId || clientIdFromAuthUrl(endpoints.authorizationUrl),
				scopes: endpoints.scopes || scopeFromAuthUrl(endpoints.authorizationUrl),
			};
		}
	}

	const topLevelEndpoints = readEndpointsFromObject(body);
	if (topLevelEndpoints) {
		return {
			...topLevelEndpoints,
			clientId: topLevelEndpoints.clientId || clientIdFromAuthUrl(topLevelEndpoints.authorizationUrl),
			scopes: topLevelEndpoints.scopes || scopeFromAuthUrl(topLevelEndpoints.authorizationUrl),
		};
	}
	return null;
}

function readChallengeEndpoints(errorMsg: string): OAuthEndpoints | null {
	const challengeEntries = Array.from(errorMsg.matchAll(/([a-zA-Z_][a-zA-Z0-9_-]*)="([^"]+)"/g));
	if (challengeEntries.length > 0) {
		const challengeValues = new Map<string, string>();
		for (const [, rawKey, value] of challengeEntries) {
			challengeValues.set(rawKey.toLowerCase(), value);
		}

		const authorizationUrl =
			challengeValues.get("authorization_uri") ||
			challengeValues.get("authorization_url") ||
			challengeValues.get("authorization_endpoint") ||
			challengeValues.get("authorize_url") ||
			challengeValues.get("realm");
		const tokenUrl =
			challengeValues.get("token_url") || challengeValues.get("token_uri") || challengeValues.get("token_endpoint");
		const resource = challengeValues.get("resource") || challengeValues.get("resource_uri");

		if (authorizationUrl && tokenUrl) {
			return {
				authorizationUrl,
				tokenUrl,
				issuerUrl: challengeValues.get("issuer") || challengeValues.get("issuer_url"),
				registrationUrl:
					challengeValues.get("registration_endpoint") ||
					challengeValues.get("registration_url") ||
					challengeValues.get("registration_uri"),
				clientId: challengeValues.get("client_id") || clientIdFromAuthUrl(authorizationUrl),
				scopes: challengeValues.get("scope") || challengeValues.get("scopes") || scopeFromAuthUrl(authorizationUrl),
				resource,
			};
		}
	}

	// Try to extract from WWW-Authenticate header format
	// Example: Bearer realm="https://auth.example.com/oauth/authorize" token_url="https://auth.example.com/oauth/token"
	const wwwAuthMatch = errorMsg.match(/realm="([^"]+)".*token_url="([^"]+)"/);
	if (wwwAuthMatch) {
		return {
			authorizationUrl: wwwAuthMatch[1],
			tokenUrl: wwwAuthMatch[2],
			clientId: clientIdFromAuthUrl(wwwAuthMatch[1]),
			scopes: scopeFromAuthUrl(wwwAuthMatch[1]),
		};
	}

	return null;
}

function readClientId(metadata: Record<string, unknown>): string | undefined {
	for (const key of ["client_id", "clientId", "default_client_id", "public_client_id"]) {
		const value = metadata[key];
		if (typeof value === "string") return value;
	}
	return undefined;
}

export interface AuthDetectionResult {
	requiresAuth: boolean;
	authType?: "oauth" | "apikey" | "unknown";
	oauth?: OAuthEndpoints;
	authServerUrl?: string;
	resourceMetadataUrl?: string;
	/** RFC 8707 resource named by the challenge: an inline JSON 401 body's (its endpoint block's, else a nested or top-level resource), else the WWW-Authenticate challenge's (an endpoint challenge's, else resource=). */
	resource?: string;
	/**
	 * OAuth scopes advertised by the challenge (RFC 6750 `scope=` on
	 * `WWW-Authenticate`) or by protected-resource metadata. Passed through
	 * `discoverOAuthEndpoints` as `protectedScopes` so the eventual
	 * authorization request retains the resource/challenge requirement rather
	 * than adopting the authorization server's supported-scope catalogue.
	 */
	scopes?: string;
	message?: string;
}

export function extractMcpAuthServerUrl(error: Error, serverUrl?: string): string | undefined {
	const match = error.message.match(/Mcp-Auth-Server:\s*([^;\]\s]+)/i);
	if (!match?.[1]) return undefined;

	try {
		return new URL(match[1], serverUrl).toString();
	} catch {
		return undefined;
	}
}

/**
 * Pull the `scope`/`scopes` parameter out of a `WWW-Authenticate` challenge
 * embedded in the error message. RFC 6750 lets servers advertise the missing
 * scopes when they reject a bearer token with `insufficient_scope`, and RFC
 * 8414-adjacent MCP gateways sometimes list the required scopes there rather
 * than in `scopes_supported`. Returns the raw space-separated value, or
 * `undefined` when the challenge does not carry one.
 */
export function extractOAuthChallengeScopes(error: Error): string | undefined {
	const entries = error.message.matchAll(/([a-zA-Z_][a-zA-Z0-9_-]*)="([^"]+)"/g);
	for (const [, rawKey, value] of entries) {
		const key = rawKey.toLowerCase();
		if ((key === "scope" || key === "scopes") && value.trim() !== "") {
			return value;
		}
	}
	return undefined;
}

/** Pull the resource parameter out of a WWW-Authenticate challenge. */
export function extractOAuthChallengeResource(error: Error): string | undefined {
	return error.message.match(/\bresource\s*=\s*"([^"]+)"/i)?.[1]?.trim() || undefined;
}

/** Pull the RFC 9728 resource_metadata URL out of a WWW-Authenticate challenge. */
export function extractOAuthChallengeResourceMetadataUrl(error: Error): string | undefined {
	return error.message.match(/resource_metadata\s*=\s*"([^"]+)"/i)?.[1];
}

/**
 * Scopes an RFC 6750 §3.1 `insufficient_scope` challenge asks for: the
 * `scope` parameter of the first `WWW-Authenticate` value whose `error` is
 * `insufficient_scope` (`""` when it names none). Undefined when no value is
 * such a challenge. The tool bridge treats a defined result as a step-up
 * request; `reauthorizeMcpServer` adds the scopes to the grant.
 */
export function insufficientScopeOf(challenges: readonly string[]): string | undefined {
	for (const challenge of challenges) {
		if (!/\berror\s*=\s*"?insufficient_scope\b/i.test(challenge)) continue;
		return challenge.match(/\bscope\s*=\s*"([^"]*)"/i)?.[1]?.trim() ?? "";
	}
	return undefined;
}

/**
 * Extract OAuth endpoints from error response.
 * Looks for WWW-Authenticate header format or JSON error bodies.
 */
export function extractOAuthEndpoints(error: Error): OAuthEndpoints | null {
	const errorBody = parseJsonErrorBody(error.message);
	return (errorBody ? readJsonBodyEndpoints(errorBody) : null) ?? readChallengeEndpoints(error.message);
}

/**
 * Analyze an error to determine authentication requirements.
 * Returns structured info about what auth is needed.
 */
export function analyzeAuthError(error: Error, serverUrl?: string): AuthDetectionResult {
	// No auth required unless the error carries an HTTP auth status / auth-failure phrasing.
	if (!AIError.is(AIError.classify(error), AIError.Flag.AuthFailed)) {
		return { requiresAuth: false };
	}

	const authServerUrl = extractMcpAuthServerUrl(error, serverUrl);
	// RFC 9728 / MCP: when WWW-Authenticate omits resource_metadata, still probe
	// the path-inserted protected-resource URL. Origin-root authorization-server
	// documents on shared gateways often name a different issuer.
	const resourceMetadataUrl =
		extractOAuthChallengeResourceMetadataUrl(error) ?? rfc9728ProtectedResourceMetadataUrl(serverUrl);

	// A known OAuth login that can no longer authorize: the cure is a new OAuth login, whatever its text mentions.
	if (error instanceof MCPOAuthLoginRequiredError) {
		return {
			requiresAuth: true,
			authType: "oauth",
			authServerUrl,
			resourceMetadataUrl,
			message: error.message,
		};
	}

	// Try to extract OAuth endpoints
	const errorBody = parseJsonErrorBody(error.message);
	const bodyOAuth = errorBody ? readJsonBodyEndpoints(errorBody) : null;
	const oauth = bodyOAuth ?? readChallengeEndpoints(error.message);
	const challengeScopes = extractOAuthChallengeScopes(error);
	const challengeResource = extractOAuthChallengeResource(error);
	// An inline JSON body names the resource ahead of any WWW-Authenticate value,
	// including an endpoint challenge's own resource.
	const bodyResource = errorBody ? (bodyOAuth?.resource ?? readJsonBodyResource(errorBody)) : undefined;
	const resource = bodyResource ?? oauth?.resource ?? challengeResource;

	if (oauth) {
		const mergedScopes = oauth.scopes ?? challengeScopes;
		// Callers on the JSON-error-body path use `authResult.oauth` directly and
		// skip `discoverOAuthEndpoints`; without merging the challenge scope back
		// into the returned endpoints, `/mcp reauth` and `/mcp add` still mint a
		// scope-less grant when the challenge advertised `scope="…"`.
		const mergedOAuth: OAuthEndpoints = mergedScopes === oauth.scopes ? oauth : { ...oauth, scopes: mergedScopes };
		return {
			requiresAuth: true,
			authType: "oauth",
			oauth: mergedOAuth,
			authServerUrl,
			resourceMetadataUrl,
			resource,
			scopes: mergedScopes,
			message: "Server requires OAuth authentication. Launching authorization flow...",
		};
	}

	// Check if it might be API key based
	const errorMsg = error.message.toLowerCase();
	// A JSON 401 that mentions JWT is a bearer/OAuth challenge, not a static
	// API key. The generic "token"/"bearer" heuristic below would otherwise
	// classify it as apikey and skip protected-resource discovery.
	if (/\bjwt\b/.test(errorMsg) && errorMsg.includes("token")) {
		return {
			requiresAuth: true,
			authType: "oauth",
			authServerUrl,
			resourceMetadataUrl,
			resource,
			scopes: challengeScopes,
			message: "Server requires OAuth authentication. Launching authorization flow...",
		};
	}
	if (
		errorMsg.includes("api key") ||
		errorMsg.includes("api_key") ||
		errorMsg.includes("token") ||
		errorMsg.includes("bearer")
	) {
		return {
			requiresAuth: true,
			authType: "apikey",
			authServerUrl,
			resourceMetadataUrl,
			resource,
			scopes: challengeScopes,
			message: "Server requires API key authentication.",
		};
	}

	// Unknown auth type
	return {
		requiresAuth: true,
		authType: "unknown",
		authServerUrl,
		resourceMetadataUrl,
		resource,
		scopes: challengeScopes,
		message: "Server requires authentication but type could not be determined.",
	};
}

/**
 * Normalize an OAuth issuer URL for RFC 8414 §3.3 comparison: lowercase
 * scheme/host (URL parser already does this), drop fragment/query, strip a
 * trailing slash on the path. The path is otherwise case-sensitive.
 */
function normalizeIssuerUrl(value: string): string | undefined {
	try {
		const u = new URL(value);
		const path = u.pathname.replace(/\/+$/, "");
		return `${u.protocol}//${u.host}${path}`;
	} catch {
		return undefined;
	}
}

/**
 * RFC 8414 §3.3: an authorization-server metadata document's `issuer` MUST
 * equal the URL the client used to construct the metadata URL. When a server
 * hosts metadata for several issuers under one origin (Plane serves a root
 * issuer `https://mcp.plane.so/` at `/.well-known/oauth-authorization-server`
 * *and* a path-scoped issuer `https://mcp.plane.so/http` at the path-prefixed
 * well-known URL), accepting the first hit silently routes the grant to the
 * wrong `/authorize` endpoint and produces opaque `server_error` redirects.
 *
 * Returns true when the metadata is safe to use:
 *   - the document has no `issuer` field (nonstandard / legacy servers — keep
 *     today's permissive behavior), or
 *   - the issuer matches `baseUrl` after trailing-slash normalization.
 */
function issuerMatchesBase(metadataIssuer: unknown, baseUrl: string): boolean {
	if (typeof metadataIssuer !== "string" || !metadataIssuer.trim()) {
		return true;
	}
	const normalizedIssuer = normalizeIssuerUrl(metadataIssuer);
	const normalizedBase = normalizeIssuerUrl(baseUrl);
	if (!normalizedIssuer || !normalizedBase) return true;
	return normalizedIssuer === normalizedBase;
}

/**
 * RFC 9728: insert `/.well-known/oauth-protected-resource` between the origin
 * and the resource path. Origin-root protected-resource metadata on API
 * gateways often names a shared login hub, not the issuer that minted the
 * client's `client_id`.
 */
export function rfc9728ProtectedResourceMetadataUrl(serverUrl: string | undefined): string | undefined {
	if (!serverUrl) return undefined;
	try {
		const parsed = new URL(serverUrl);
		const path = parsed.pathname.replace(/\/+$/, "");
		return `${parsed.origin}/.well-known/oauth-protected-resource${path}`;
	} catch {
		return undefined;
	}
}

/**
 * Read resource scopes from `scopes_supported` or explicit legacy `scopes` / `scope`.
 * Disable supported-scope arrays for authorization-server metadata: those arrays
 * describe its catalogue, not the scopes required by this resource.
 */
function readMetadataScopes(
	metadata: Record<string, unknown>,
	options?: { includeSupportedScopes: boolean },
): string | undefined {
	if (options?.includeSupportedScopes !== false && Array.isArray(metadata.scopes_supported)) {
		const joined = metadata.scopes_supported.filter((scope): scope is string => typeof scope === "string").join(" ");
		if (joined) return joined;
	}
	if (typeof metadata.scopes === "string" && metadata.scopes.trim() !== "") return metadata.scopes;
	if (typeof metadata.scope === "string" && metadata.scope.trim() !== "") return metadata.scope;
	return undefined;
}

/**
 * Fetch the RFC 9728 protected-resource metadata document at
 * {@link resourceMetadataUrl} and return any scopes it advertises. Used by
 * `/mcp add` / `/mcp reauth` on the JSON-error-body path, where the caller
 * already holds usable OAuth endpoints but the required scopes live only in
 * the advertised protected-resource metadata — a case `discoverOAuthEndpoints`
 * normally handles but that path is skipped when the body carried endpoints.
 * Returns `undefined` on any error or when no scopes are advertised.
 */
export async function fetchResourceMetadataScopes(
	resourceMetadataUrl: string,
	opts?: { fetch?: FetchImpl; signal?: AbortSignal },
): Promise<string | undefined> {
	const fetchImpl: FetchImpl = opts?.fetch ?? wrapFetchForExtraCa(fetch);
	try {
		const resp = await fetchImpl(resourceMetadataUrl, {
			method: "GET",
			headers: { Accept: "application/json" },
			redirect: "follow",
			signal: withTimeoutSignal(DISCOVERY_FETCH_TIMEOUT_MS, opts?.signal),
		});
		if (!resp.ok) return undefined;
		const meta = (await resp.json()) as Record<string, unknown>;
		return readMetadataScopes(meta);
	} catch {
		return undefined;
	}
}

/** RFC 9728 `authorization_servers` entries of a protected-resource metadata document. */
function readAuthorizationServers(metadata: Record<string, unknown>): string[] {
	return Array.isArray(metadata.authorization_servers)
		? metadata.authorization_servers.filter((entry): entry is string => typeof entry === "string")
		: [];
}

/** An advertised authorization server whose metadata failed RFC 8414 §3.3 issuer validation. */
export interface OAuthIssuerRejection {
	/** Server URL listed in `authorization_servers`. */
	authServer: string;
	/** Protected-resource metadata URL that listed it. */
	advertisedBy: string;
	/** `issuer` reported by the server's metadata. */
	issuer: string;
}

/**
 * Thrown by {@link discoverOAuthEndpoints} when the resource's advertised
 * authorization servers yielded no usable metadata and at least one was
 * rejected for an issuer mismatch. Names the misconfigured server so
 * `/mcp add` / `/mcp reauth` can report it instead of a generic failure.
 */
export class OAuthIssuerMismatchError extends Error {
	constructor(readonly rejections: OAuthIssuerRejection[]) {
		const details = rejections
			.map(
				r =>
					`authorization server ${r.authServer} (advertised by ${r.advertisedBy}) returned metadata with issuer ${r.issuer}`,
			)
			.join("; ");
		super(`Could not discover OAuth endpoints: ${details} (RFC 8414 §3.3 requires an exact match).`);
		this.name = "OAuthIssuerMismatchError";
	}
}

/**
 * Try to discover OAuth endpoints by querying the server's well-known endpoints.
 * This is a fallback when error responses don't include OAuth metadata.
 *
 * RFC 9728 §7.6: once protected-resource metadata for this resource lists
 * `authorization_servers`, only those servers are probed. If none of them
 * yields valid metadata, discovery does not fall back to origin-root
 * documents that describe a different resource or issuer.
 *
 * A configured `oauth.authorizationServer` replaces the advertised list
 * and requires an exact metadata issuer match.
 *
 * @returns endpoints, or null when no usable metadata was found.
 * @throws {OAuthIssuerMismatchError} when no endpoints were found and an
 *   advertised authorization server failed issuer validation.
 */
export async function discoverOAuthEndpoints(
	serverUrl: string,
	authServerUrl?: string,
	resourceMetadataUrl?: string,
	opts?: {
		fetch?: FetchImpl;
		protectedScopes?: string;
		signal?: AbortSignal;
		authorizationServer?: string;
		/** A 401 resource hint; protected-resource metadata takes precedence. */
		challengedResource?: string;
	},
): Promise<OAuthEndpoints | null> {
	const authorizationServer = opts?.authorizationServer;
	if (authorizationServer !== undefined) {
		const issuer = URL.parse(authorizationServer);
		if (!issuer || issuer.protocol !== "https:") {
			throw new Error(`Invalid oauth.authorizationServer: ${authorizationServer}`);
		}
	}

	const fetchImpl: FetchImpl = opts?.fetch ?? wrapFetchForExtraCa(fetch);
	// Authorization servers are not protected resources: probing
	// `oauth-protected-resource` here would follow another resource's
	// `authorization_servers` (typically the origin root's) and bypass the
	// issuer check on the server this resource actually advertised.
	const issuerWellKnownPaths = [
		"/.well-known/oauth-authorization-server",
		"/.well-known/openid-configuration",
		"/oauth/metadata",
		"/.mcp/auth",
		"/authorize",
	];
	// Resource-server fallback: probe protected-resource metadata before
	// origin-root authorization-server / OpenID documents. Gateways that front
	// many tenants commonly publish a generic AS at the origin that is not the
	// authorization server for this MCP URL.
	const resourceWellKnownPaths = [
		"/.well-known/oauth-protected-resource",
		"/.well-known/oauth-authorization-server",
		"/.well-known/openid-configuration",
		"/oauth/metadata",
		"/.mcp/auth",
		"/authorize",
	];
	const urlsToQuery: Array<{ url: string; issuerCandidate: boolean; advertisedBy?: string }> = [];
	const visitedAuthServers = new Set<string>();
	const visitedResources = new Set<string>();
	// Advertised authorization servers whose metadata failed issuer validation, keyed by server URL.
	const issuerRejections = new Map<string, OAuthIssuerRejection>();

	let protectedResource = opts?.challengedResource;
	let protectedScopes = opts?.protectedScopes;
	const addDiscoveryBase = (url: string | undefined, issuerCandidate: boolean, advertisedBy?: string): void => {
		if (!url) return;
		const visited = issuerCandidate ? visitedAuthServers : visitedResources;
		if (visited.has(url)) return;
		urlsToQuery.push({ url, issuerCandidate, advertisedBy });
		visited.add(url);
	};
	/**
	 * Adopt protected-resource metadata's resource/scopes and queue its
	 * advertised authorization servers as issuer candidates.
	 */
	const adoptResourceMetadata = (meta: Record<string, unknown>, authServers: string[], metadataUrl: string): void => {
		// MCP Scope Selection Strategy: the challenge's `scope` comes first; `scopes_supported` only fills in
		// without one. A challenge may add scopes the resource does not list, such as `offline_access`.
		protectedScopes = opts?.protectedScopes ?? readMetadataScopes(meta) ?? protectedScopes;
		if (typeof meta.resource === "string" && meta.resource.trim() !== "") {
			protectedResource = meta.resource;
		}
		if (authServers.length > 0) advertisedAuthServers ??= new Set(authServers);
		for (const s of authServers) {
			addDiscoveryBase(s, true, metadataUrl);
		}
	};
	// A configured issuer, or the first list from protected-resource metadata,
	// limits discovery to those servers (no resource-server fallback).
	let advertisedAuthServers: Set<string> | undefined;
	if (authorizationServer !== undefined) {
		advertisedAuthServers = new Set([authorizationServer]);
		addDiscoveryBase(authorizationServer, true, "oauth.authorizationServer");
	}

	// Step 1: Adopt resource/audience and scopes even when overriding the issuer.
	// Unpinned discovery only follows a supplied header URL. A pinned server also
	// probes the RFC 9728 path form and the origin root, because the pin makes the
	// result safe to adopt: the advertised authorization servers are never queried
	// (the pin stays the sole issuer candidate), only resource and scopes are taken.
	const metadataUrls = new Set<string>();
	if (resourceMetadataUrl) metadataUrls.add(resourceMetadataUrl);
	if (authorizationServer !== undefined) {
		const pathUrl = rfc9728ProtectedResourceMetadataUrl(serverUrl);
		if (pathUrl) metadataUrls.add(pathUrl);
		try {
			metadataUrls.add(new URL("/.well-known/oauth-protected-resource", serverUrl).href);
		} catch {
			// Invalid server URL: no origin-root candidate
		}
	}
	for (const metadataUrl of metadataUrls) {
		try {
			const metaResp = await fetchImpl(metadataUrl, {
				method: "GET",
				headers: { Accept: "application/json" },
				redirect: "follow",
				signal: withTimeoutSignal(DISCOVERY_FETCH_TIMEOUT_MS, opts?.signal),
			});
			if (metaResp.ok) {
				const meta = (await metaResp.json()) as Record<string, unknown>;
				const authServers = readAuthorizationServers(meta);
				adoptResourceMetadata(meta, authServers, metadataUrl);
				break;
			}
		} catch {
			// Ignore errors, try the next candidate
		}
	}

	// Step 2: Add explicit authServerUrl as an issuer candidate (skipped by the loop
	// once the resource advertises other servers), then the resource server
	// fallback unless the resource already advertised its servers.
	addDiscoveryBase(authServerUrl, true);
	if (!advertisedAuthServers) addDiscoveryBase(serverUrl, false);

	const findEndpoints = (
		metadata: Record<string, unknown>,
		scopeOptions: { includeSupportedScopes: boolean },
	): OAuthEndpoints | null => {
		const metadataScopes = readMetadataScopes(metadata, scopeOptions);
		if (metadata.authorization_endpoint && metadata.token_endpoint) {
			// RFC 9728 names this MCP server; an auth server's `resource` is its own default audience.
			const resource = protectedResource ?? (typeof metadata.resource === "string" ? metadata.resource : undefined);

			return {
				authorizationUrl: String(metadata.authorization_endpoint),
				tokenUrl: String(metadata.token_endpoint),
				issuerUrl: readIssuerUrl(metadata),
				registrationUrl: readRegistrationUrl(metadata),
				clientId: readClientId(metadata),
				// An authorization server's supported scopes are a catalogue, not a grant request.
				scopes: protectedScopes ?? metadataScopes,
				resource,
			};
		}

		if (metadata.oauth || metadata.authorization || metadata.auth) {
			const oauthData = (metadata.oauth || metadata.authorization || metadata.auth) as Record<string, unknown>;
			if (typeof oauthData.authorization_url === "string" && typeof oauthData.token_url === "string") {
				const resource =
					protectedResource ?? (typeof oauthData.resource === "string" ? oauthData.resource : undefined);

				return {
					authorizationUrl: oauthData.authorization_url || String(oauthData.authorizationUrl),
					tokenUrl: oauthData.token_url || String(oauthData.tokenUrl),
					issuerUrl: readIssuerUrl(oauthData) ?? readIssuerUrl(metadata),
					registrationUrl: readRegistrationUrl(oauthData) ?? readRegistrationUrl(metadata),
					clientId: readClientId(oauthData) ?? readClientId(metadata),
					scopes: protectedScopes ?? metadataScopes ?? readMetadataScopes(oauthData, scopeOptions),
					resource,
				};
			}
		}

		return null;
	};

	bases: for (const base of urlsToQuery) {
		// RFC 9728 §7.6: an advertised list rules out every other issuer, including a header hint.
		if (base.issuerCandidate && advertisedAuthServers && !advertisedAuthServers.has(base.url)) continue;
		const wellKnownPaths = base.issuerCandidate ? issuerWellKnownPaths : resourceWellKnownPaths;
		for (const path of wellKnownPaths) {
			// Try each well-known path at both the absolute origin and relative
			const urlsToTry = buildWellKnownUrls(path, base.url, base.issuerCandidate);
			for (const url of urlsToTry) {
				try {
					const response = await fetchImpl(url.toString(), {
						method: "GET",
						headers: { Accept: "application/json" },
						// A pinned issuer must not be redirected to another host's metadata.
						redirect: authorizationServer !== undefined && base.issuerCandidate ? "manual" : "follow",
						signal: withTimeoutSignal(DISCOVERY_FETCH_TIMEOUT_MS, opts?.signal),
					});

					if (response.ok) {
						const metadata = (await response.json()) as Record<string, unknown>;
						// Authorization-server / OpenID Connect metadata documents carry an
						// `issuer` field that MUST equal the queried base URL only when that
						// URL came from an auth-server source (RFC 8414 §3.3, OIDC Discovery
						// §4.3). Resource-server fallback probes can legitimately return
						// cross-host issuer metadata.
						const requireIssuerMatch =
							base.issuerCandidate &&
							(path === "/.well-known/oauth-authorization-server" ||
								path === "/.well-known/openid-configuration");
						const issuerOk =
							authorizationServer !== undefined
								? metadata.issuer === authorizationServer
								: !requireIssuerMatch || issuerMatchesBase(metadata.issuer, base.url);
						if (!issuerOk && base.advertisedBy && !issuerRejections.has(base.url)) {
							issuerRejections.set(base.url, {
								authServer: base.url,
								advertisedBy: base.advertisedBy,
								issuer: typeof metadata.issuer === "string" ? metadata.issuer : "(none)",
							});
						}
						const isResourceMetadata =
							path === "/.well-known/oauth-protected-resource" ||
							(!base.issuerCandidate && (path === "/oauth/metadata" || path === "/.mcp/auth"));
						const endpoints = issuerOk
							? findEndpoints(metadata, { includeSupportedScopes: isResourceMetadata })
							: null;
						if (endpoints) {
							if (authorizationServer !== undefined) {
								// Only the top-level issuer was validated against the pin.
								endpoints.issuerUrl = authorizationServer;
								endpoints.issuerPinned = true;
							}
							return endpoints;
						}

						// The first protected-resource document that lists authorization
						// servers is authoritative for this resource: queue them and stop
						// probing the resource server, whose remaining (origin-root)
						// documents may describe an unrelated issuer.
						if (path === "/.well-known/oauth-protected-resource") {
							const authServers = readAuthorizationServers(metadata);
							if (authServers.length > 0) {
								adoptResourceMetadata(metadata, authServers, url.toString());
								continue bases;
							}
						}
					}
				} catch {
					// Ignore errors, try next path
				}
			}
		}
	}

	if (issuerRejections.size > 0) throw new OAuthIssuerMismatchError([...issuerRejections.values()]);
	return null;
}

/**
 * Find a pinned issuer's dynamic client registration endpoint. Probes only the
 * issuer's RFC 8414 and OpenID metadata documents, without following
 * redirects, and reads `registration_endpoint` only from a document whose
 * `issuer` equals the pin exactly.
 */
export async function discoverPinnedRegistrationUrl(
	issuer: string,
	opts?: { fetch?: FetchImpl; signal?: AbortSignal },
): Promise<string | undefined> {
	const fetchImpl: FetchImpl = opts?.fetch ?? wrapFetchForExtraCa(fetch);
	for (const path of ["/.well-known/oauth-authorization-server", "/.well-known/openid-configuration"]) {
		for (const url of buildWellKnownUrls(path, issuer, true)) {
			try {
				const response = await fetchImpl(url.toString(), {
					method: "GET",
					headers: { Accept: "application/json" },
					redirect: "manual",
					signal: withTimeoutSignal(DISCOVERY_FETCH_TIMEOUT_MS, opts?.signal),
				});
				if (!response.ok) continue;
				const metadata = (await response.json()) as Record<string, unknown>;
				if (metadata.issuer !== issuer) continue;
				const registrationUrl = readRegistrationUrl(metadata);
				if (registrationUrl) return registrationUrl;
			} catch {
				// Ignore errors, try the next candidate
			}
		}
	}
	return undefined;
}

/** Build ordered metadata URL candidates for OAuth and OIDC discovery. */
export function buildWellKnownUrls(wellKnownPath: string, baseUrl: string, issuerCandidate: boolean): URL[] {
	let parsed: URL;
	try {
		parsed = new URL(baseUrl);
	} catch {
		return [];
	}

	const absUrl = new URL(wellKnownPath, parsed);
	if (!wellKnownPath.startsWith("/")) return [absUrl];

	const normalizedPath = parsed.pathname.replace(/\/$/, "");
	const lastSlash = normalizedPath.lastIndexOf("/");
	// Bare origin (no path beyond "/") — only the origin-root candidate applies.
	if (lastSlash < 0) return [absUrl];

	// Path-prefixed well-known (common for gateways with sub-path routing).
	// Multi-segment paths drop the trailing segment (typically the MCP endpoint);
	// single-segment paths (lastSlash === 0) are themselves the gateway prefix.
	const prefixPath = lastSlash === 0 ? normalizedPath : normalizedPath.slice(0, lastSlash);
	const relUrl = new URL(wellKnownPath.slice(1), `${parsed.origin}${prefixPath}/`);

	const candidates: URL[] = [];
	const seen = new Set<string>();
	const push = (u: URL): void => {
		if (!seen.has(u.href)) {
			candidates.push(u);
			seen.add(u.href);
		}
	};

	if (!issuerCandidate) {
		// RFC 9728: probe path-inserted metadata first — origin-root documents on
		// shared gateways often describe a different issuer than the path-scoped
		// resource — then the parent-relative gateway fallback.
		if (wellKnownPath.startsWith("/.well-known/")) {
			push(new URL(`${wellKnownPath}${normalizedPath}`, parsed.origin));
		}
		push(relUrl);
	} else if (wellKnownPath === "/.well-known/openid-configuration") {
		// OIDC Discovery §4 standard form is <issuer>/.well-known/openid-configuration;
		// try it before the parent-relative and RFC 8414 compatibility fallbacks.
		push(new URL(`${normalizedPath}${wellKnownPath}`, parsed.origin));
		push(relUrl);
		push(new URL(`${wellKnownPath}${normalizedPath}`, parsed.origin));
	} else if (wellKnownPath.startsWith("/.well-known/")) {
		// RFC 8414 §3.1 standard form is /.well-known/<suffix>/<issuer-path>;
		// try it before the parent-relative and path-appended compatibility fallbacks.
		push(new URL(`${wellKnownPath}${normalizedPath}`, parsed.origin));
		push(relUrl);
		push(new URL(`${normalizedPath}${wellKnownPath}`, parsed.origin));
	} else {
		// Non-metadata paths only have the parent-relative gateway fallback.
		push(relUrl);
	}
	push(relUrl);
	push(absUrl);

	return candidates;
}
