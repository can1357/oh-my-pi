import { STREAM_AUTH_PROVIDER } from "@oh-my-pi/pi-wire";
import type { AuthStorage } from "../auth-storage";
import * as AIError from "../error";
import { decodeJwtPayload } from "../registry/engine/common";
import type { OAuthAccess } from "./types";

export const SPOTLIGHT_CLOUD_KEY_ENV = "STENCIL_CLOUD_API_KEY";
const STENCIL_ISSUER = "https://auth.stencil.so";

/** Explicitly authorized for the fixed public Spotlight endpoint, never for a custom gateway. */
export function readSpotlightCloudApiKey(): string | undefined {
	return Bun.env[SPOTLIGHT_CLOUD_KEY_ENV]?.trim() || undefined;
}

/** True when the configured Stencil issuer is the fixed public Cloud issuer. */
export function isPublicStencilIssuer(env: Record<string, string | undefined> = Bun.env): boolean {
	const issuer = env.STENCIL_AUTH_URL?.trim().replace(/\/+$/, "");
	return !issuer || issuer === STENCIL_ISSUER;
}

/** Whether `token` is a JWT issued by the fixed public Stencil issuer. */
export function isPublicStencilAccessToken(token: string): boolean {
	return decodeJwtPayload(token)?.iss?.replace(/\/+$/, "") === STENCIL_ISSUER;
}

/** Public-issuer Spotlight OAuth only: the selector filters stored rows by issuer before any
 * refresh, and a generic provider key must not suppress the public login on this fixed-endpoint path. */
export async function resolveSpotlightCloudOAuth(
	storage: AuthStorage,
	sessionId?: string,
	signal?: AbortSignal,
): Promise<OAuthAccess | undefined> {
	if (!isPublicStencilIssuer()) return undefined;
	let oauth: OAuthAccess | undefined;
	try {
		oauth = await storage.oauth.access(STREAM_AUTH_PROVIDER, sessionId, {
			signal,
			accessTokenIssuers: [STENCIL_ISSUER],
			ignoreGenericOverride: true,
		});
	} catch (error) {
		// A retryable refresh outage must not escape as a non-Spotlight failure: callers fall back (Tern, then unranked rules).
		if (error instanceof AIError.OAuthRefreshUnavailableError) return undefined;
		throw error;
	}
	if (oauth && isPublicStencilAccessToken(oauth.accessToken)) return oauth;
	return undefined;
}
