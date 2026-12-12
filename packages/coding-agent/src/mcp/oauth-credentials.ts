import {
	type DisabledCredentialSummary,
	REMOTE_REFRESH_SENTINEL,
	type StoredOAuthRefreshResult,
} from "@oh-my-pi/pi-ai";
import { isDefinitiveOAuthFailure } from "@oh-my-pi/pi-ai/error";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/oauth/types";
import { getActiveProfile } from "@oh-my-pi/pi-utils/dirs";
import { expandEnvVarsDeep } from "../discovery/helpers";
import type { AuthStorage } from "../session/auth-storage";
import {
	isManagedMCPOAuthCredentialId,
	type MCPStoredOAuthCredential,
	mcpOAuthCredentialId,
	mcpOAuthCredentialProfile,
	mcpOAuthServerUrlFromCredentialId,
	refreshMCPOAuthToken,
} from "./oauth-flow";
import type { MCPAuthConfig, MCPServerConfig } from "./types";

export interface MCPOAuthCredentialLookup {
	credentialId: string;
	credential: MCPStoredOAuthCredential;
}

export type MCPOAuthRefreshMaterial = MCPStoredOAuthCredential | MCPAuthConfig | undefined;

export function mcpOAuthCredentialIdsForServerUrl(serverUrl: string | undefined): string[] {
	if (!serverUrl) return [];
	const ids: string[] = [];
	for (const url of [expandEnvVarsDeep(serverUrl), serverUrl]) {
		const id = mcpOAuthCredentialId(url);
		if (!ids.includes(id)) ids.push(id);
	}
	return ids;
}

export function hasMcpAuthorizationHeader(config: MCPServerConfig): boolean {
	if (config.type !== "http" && config.type !== "sse") return false;
	return Object.keys(config.headers ?? {}).some(header => header.toLowerCase() === "authorization");
}

/**
 * The credential ids a lookup consults, in order: the auth block's explicit id (a `mcp_oauth:profile:` id only when
 * it is this server's own), then, unless `allowUrlKeyedFallback` is false, the server URL's keyed ids.
 */
function mcpOAuthCredentialIdCandidates(
	auth: MCPAuthConfig | undefined,
	serverUrl: string | undefined,
	allowUrlKeyedFallback: boolean,
): string[] {
	if (auth && auth.type !== "oauth") return [];
	const urlKeyedCredentialIds = mcpOAuthCredentialIdsForServerUrl(serverUrl);
	const ids: string[] = [];
	if (
		auth?.credentialId &&
		(!auth.credentialId.startsWith("mcp_oauth:profile:") || urlKeyedCredentialIds.includes(auth.credentialId))
	) {
		ids.push(auth.credentialId);
	}
	if (allowUrlKeyedFallback) {
		for (const credentialId of urlKeyedCredentialIds) {
			if (!ids.includes(credentialId)) ids.push(credentialId);
		}
	}
	return ids;
}

/** The credential ids {@link lookupMcpOAuthCredential} consults for `config`, in order. */
function mcpOAuthCredentialIdsForConfig(config: MCPServerConfig): string[] {
	if (config.type !== "http" && config.type !== "sse") {
		return mcpOAuthCredentialIdCandidates(config.auth, undefined, true);
	}
	// A client-supplied bearer header disables the URL-keyed fallback.
	return mcpOAuthCredentialIdCandidates(config.auth, config.url, !hasMcpAuthorizationHeader(config));
}

function lookupFirstMcpOAuthCredential(
	authStorage: AuthStorage,
	credentialIds: readonly string[],
): MCPOAuthCredentialLookup | undefined {
	for (const credentialId of credentialIds) {
		const credential = authStorage.credentials.get(credentialId);
		if (credential?.type === "oauth") {
			return { credentialId, credential };
		}
	}
	return undefined;
}

export function lookupMcpOAuthCredentialForServer(
	authStorage: AuthStorage | null | undefined,
	auth: MCPAuthConfig | undefined,
	serverUrl: string | undefined,
	options: { allowUrlKeyedFallback?: boolean } = {},
): MCPOAuthCredentialLookup | undefined {
	if (!authStorage) return undefined;
	return lookupFirstMcpOAuthCredential(
		authStorage,
		mcpOAuthCredentialIdCandidates(auth, serverUrl, options.allowUrlKeyedFallback !== false),
	);
}

export function lookupMcpOAuthCredential(
	authStorage: AuthStorage | null | undefined,
	config: MCPServerConfig,
): MCPOAuthCredentialLookup | undefined {
	if (!authStorage) return undefined;
	return lookupFirstMcpOAuthCredential(authStorage, mcpOAuthCredentialIdsForConfig(config));
}

/** Disable cause prefix of a stored MCP OAuth login whose refresh its authorization server definitively refused. */
const MCP_OAUTH_REFRESH_REJECTED_CAUSE = "oauth refresh failed: ";

/**
 * Whether `config`'s server held an OAuth login that its authorization server refused on refresh, with nothing since:
 * the newest torn-down row among the ids {@link lookupMcpOAuthCredential} consults was torn down by a refused
 * refresh. Durable, so it holds on a retry and in every process sharing the store. Row ids grow with each login, so a
 * newer login is an active row that lookup returns first, and its removal supersedes the refusal;
 * {@link removeManagedMcpOAuthCredential} (`/mcp unauth`) forgets the torn-down rows outright.
 */
export async function isMcpOAuthLoginRefreshRejected(
	authStorage: AuthStorage,
	config: MCPServerConfig,
	signal?: AbortSignal,
): Promise<boolean> {
	let newest: DisabledCredentialSummary | undefined;
	for (const credentialId of mcpOAuthCredentialIdsForConfig(config)) {
		for (const row of await authStorage.credentials.listDisabled(credentialId, signal)) {
			if (!newest || row.id > newest.id) newest = row;
		}
	}
	return newest?.cause.startsWith(MCP_OAUTH_REFRESH_REJECTED_CAUSE) === true;
}

export function selectMcpOAuthRefreshMaterial(
	credential: MCPStoredOAuthCredential,
	auth: MCPAuthConfig | undefined,
): MCPOAuthRefreshMaterial {
	return credential.tokenUrl ? credential : auth;
}

/** What keeps `credential` from being renewed by a refresh grant, or undefined when it can be. */
export function mcpOAuthRefreshBlocker(
	credential: MCPStoredOAuthCredential,
	auth: MCPAuthConfig | undefined,
): "refresh_token" | "token_endpoint" | undefined {
	if (!credential.refresh) return "refresh_token";
	if (!selectMcpOAuthRefreshMaterial(credential, auth)?.tokenUrl) return "token_endpoint";
	return undefined;
}

/**
 * Refresh a stored MCP OAuth credential via the standard `refresh_token` grant.
 *
 * Refresh material is taken from the credential itself (self-contained modern
 * credentials embed `tokenUrl`/`clientId`/`clientSecret`/`resource`) or, for
 * legacy credentials that carry none, the server's `auth` block. Shared by the
 * local MCP manager and the `omp auth-broker serve` refresh path so a broker
 * with no access to the MCP config can still refresh `mcp_oauth:*` credentials
 * from the vault.
 *
 * `serverUrl` supplies the RFC 8707 fallback resource indicator when neither
 * the credential nor the auth block advertised one; the manager passes the
 * configured server URL, the broker recovers it from the credential id via
 * {@link mcpOAuthServerUrlFromCredentialId}.
 *
 * @throws when no usable refresh token or token endpoint is available.
 */
export function refreshManagedMcpOAuthCredential(
	credential: MCPStoredOAuthCredential,
	opts: { serverUrl?: string; auth?: MCPAuthConfig; signal?: AbortSignal } = {},
): Promise<OAuthCredentials> {
	const material = selectMcpOAuthRefreshMaterial(credential, opts.auth);
	const tokenUrl = material?.tokenUrl;
	if (!credential.refresh || !tokenUrl) {
		throw new Error("MCP OAuth credential is missing refresh material");
	}
	const authorizationUrl = material && "authorizationUrl" in material ? material.authorizationUrl : undefined;
	const resourceIsFallback = !material?.resource && Boolean(opts.serverUrl);
	const resource = material?.resource ?? (resourceIsFallback ? opts.serverUrl : undefined);
	return refreshMCPOAuthToken(tokenUrl, credential.refresh, material?.clientId, material?.clientSecret, resource, {
		authorizationUrl,
		stripSameOriginResource: resourceIsFallback,
		scope: credential.scope,
		signal: opts.signal,
	});
}

async function refreshBrokeredMcpOAuthCredential(
	authStorage: AuthStorage,
	credentialId: number,
	provider: string,
	signal?: AbortSignal,
): Promise<OAuthCredentials> {
	const entry = await authStorage.oauth.refresh(credentialId, signal);
	if (entry.credential.type !== "oauth") {
		throw new Error(`Broker returned non-OAuth credential for ${provider}`);
	}
	const refreshed = entry.credential;
	return {
		access: refreshed.access,
		refresh: REMOTE_REFRESH_SENTINEL,
		expires: refreshed.expires,
		accountId: refreshed.accountId,
		email: refreshed.email,
		projectId: refreshed.projectId,
		enterpriseUrl: refreshed.enterpriseUrl,
	};
}

/**
 * Resolve and refresh one stored MCP OAuth row through the durable credential owner.
 *
 * Local rows use their embedded OAuth metadata; broker-redacted rows delegate the
 * grant to the broker. The MCP manager and standalone credential consumers share
 * this path so rotating refresh tokens are persisted before callers receive them.
 *
 * `serverUrl` supplies the RFC 8707 fallback resource indicator; the manager passes
 * the configured server URL for http/sse servers and `undefined` for stdio servers,
 * whose refresh must NOT advertise a resource. Standalone consumers that hold only
 * the credential id (`omp token`) set `recoverServerUrlFromCredentialId` to derive
 * the same fallback resource the http/sse client would use.
 */
export async function refreshStoredManagedMcpOAuthCredential(
	authStorage: AuthStorage,
	provider: string,
	opts: {
		credentialId?: number;
		serverUrl?: string;
		recoverServerUrlFromCredentialId?: boolean;
		auth?: MCPAuthConfig;
		forceRefresh?: boolean;
		keepCredentialOnRefreshFailure?: boolean;
		onRefreshFailure?: (error: unknown) => void;
	} = {},
): Promise<StoredOAuthRefreshResult<MCPStoredOAuthCredential>> {
	const row = authStorage.credentials
		.list(provider)
		.find(
			entry =>
				entry.credential.type === "oauth" && (opts.credentialId === undefined || entry.id === opts.credentialId),
		);
	if (row?.credential.type !== "oauth") {
		return { credential: undefined, refreshed: false, removed: false };
	}
	const observedCredential: MCPStoredOAuthCredential = row.credential;
	const serverUrl =
		opts.serverUrl ??
		(opts.recoverServerUrlFromCredentialId ? mcpOAuthServerUrlFromCredentialId(provider) : undefined);
	return authStorage.oauth.refreshStored<MCPStoredOAuthCredential>(provider, {
		credentialId: row.id,
		observedCredential,
		credentialFromRow: credential => credential,
		forceRefresh: opts.forceRefresh,
		refreshSkewMs: 5 * 60_000,
		canRefresh: current => mcpOAuthRefreshBlocker(current, opts.auth) === undefined,
		refresh: (current, signal) =>
			current.refresh === REMOTE_REFRESH_SENTINEL
				? refreshBrokeredMcpOAuthCredential(authStorage, row.id, provider, signal)
				: refreshManagedMcpOAuthCredential(current, {
						serverUrl,
						auth: opts.auth,
						signal,
					}),
		mergeRefreshedCredential: (current, refreshed) => {
			const material = selectMcpOAuthRefreshMaterial(current, opts.auth);
			const resourceIsFallback = !material?.resource && Boolean(serverUrl);
			return {
				...current,
				...refreshed,
				tokenUrl: material?.tokenUrl,
				clientId: material?.clientId,
				clientSecret: material?.clientSecret,
				resource: resourceIsFallback ? undefined : material?.resource,
				authorizationUrl: material && "authorizationUrl" in material ? material.authorizationUrl : undefined,
			};
		},
		isDefinitiveFailure: error => isDefinitiveOAuthFailure(error instanceof Error ? error.message : String(error)),
		disabledCause: error =>
			`${MCP_OAUTH_REFRESH_REJECTED_CAUSE}${error instanceof Error ? error.message : String(error)}`,
		keepCredentialOnRefreshFailure: opts.keepCredentialOnRefreshFailure ?? true,
		onRefreshFailure: opts.onRefreshFailure,
	});
}

/**
 * Sign `credentialId` out: disable its active login, then forget its torn-down rows, so a refused refresh no longer
 * reports the server as needing a login ({@link isMcpOAuthLoginRefreshRejected}). True when either existed.
 */
export async function removeManagedMcpOAuthCredential(
	authStorage: AuthStorage,
	credentialId: string | undefined,
): Promise<boolean> {
	if (!isManagedMCPOAuthCredentialId(credentialId)) return false;
	const scopedProfile = mcpOAuthCredentialProfile(credentialId);
	if (scopedProfile !== undefined && scopedProfile !== (getActiveProfile() ?? "default")) return false;
	const active = authStorage.credentials.get(credentialId)?.type === "oauth";
	if (active) await authStorage.credentials.remove(credentialId);
	const forgotten = await authStorage.credentials.forgetDisabled(credentialId);
	return active || forgotten > 0;
}

export async function removeManagedMcpOAuthCredentials(
	authStorage: AuthStorage,
	credentialIds: readonly (string | undefined)[],
): Promise<boolean> {
	let removed = false;
	for (const credentialId of credentialIds) {
		removed = (await removeManagedMcpOAuthCredential(authStorage, credentialId)) || removed;
	}
	return removed;
}
