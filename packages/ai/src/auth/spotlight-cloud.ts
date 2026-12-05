import { STREAM_AUTH_PROVIDER } from "@oh-my-pi/pi-wire";
import type { AuthStorage } from "../auth-storage";
import { decodeJwtPayload } from "../registry/engine/common";
import type { OAuthAccess } from "./types";

export const SPOTLIGHT_CLOUD_KEY_ENV = "STENCIL_CLOUD_API_KEY";
const STENCIL_ISSUER = "https://auth.stencil.so";

/** Explicitly authorized for the fixed public Spotlight endpoint, never for a custom gateway. */
export function readSpotlightCloudApiKey(): string | undefined {
	return Bun.env[SPOTLIGHT_CLOUD_KEY_ENV]?.trim() || undefined;
}

/** Do not use provider API-key overrides or a login from a private Stencil issuer. */
export async function resolveSpotlightCloudOAuth(
	storage: AuthStorage,
	sessionId?: string,
	signal?: AbortSignal,
): Promise<OAuthAccess | undefined> {
	const issuer = Bun.env.STENCIL_AUTH_URL?.trim().replace(/\/+$/, "");
	if (issuer && issuer !== STENCIL_ISSUER) return undefined;
	const oauth = await storage.oauth.access(STREAM_AUTH_PROVIDER, sessionId, { signal });
	const tokenIssuer = oauth && decodeJwtPayload(oauth.accessToken)?.iss;
	if (tokenIssuer === STENCIL_ISSUER || tokenIssuer === `${STENCIL_ISSUER}/`) return oauth;
	return undefined;
}
