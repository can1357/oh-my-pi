/**
 * Credential helpers for the Vibe CLI transport. `vibe-acp` reads the user's
 * own `~/.vibe` login (OIDC or API key); omp only stores the account marker
 * that proves the provider was signed in, and the CLI rotates its own tokens.
 */
import * as AIError from "../../error";

const PROVIDER = "vibe-cli";
/** Non-secret marker stored as the credential's `token` and `refreshToken`. */
export const VIBE_CLI_CREDENTIAL_MARKER = "vibe-cli-local-session";

export interface VibeCliCredential {
	access: string;
	refresh: string;
	expires: number;
	accountId?: string;
}

function invalid(message: string): AIError.OAuthError {
	return new AIError.OAuthError(message, { kind: "validation", provider: PROVIDER });
}

function nonempty(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

/** Decode the registry's structured api-key envelope for this provider. */
export function parseVibeCliApiKey(apiKey: string): VibeCliCredential {
	let parsed: unknown;
	try {
		parsed = JSON.parse(apiKey);
	} catch {
		throw invalid("Vibe CLI credentials are not valid JSON; use /login vibe-cli");
	}
	const value = parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
	if (
		!value ||
		!nonempty(value.token) ||
		!nonempty(value.refreshToken) ||
		typeof value.expiresAt !== "number" ||
		!Number.isFinite(value.expiresAt) ||
		value.expiresAt <= 0
	) {
		throw invalid("Vibe CLI requires sign-in. Run /login vibe-cli.");
	}
	return {
		access: value.token,
		refresh: value.refreshToken,
		expires: value.expiresAt,
		accountId: nonempty(value.accountId) ? value.accountId : undefined,
	};
}

/** Stable account namespace: the stored marker never changes for one installation. */
export function vibeCliAccountKey(apiKey: string): string {
	const credential = parseVibeCliApiKey(apiKey);
	const identity = credential.accountId ?? credential.refresh;
	return Bun.SHA256.hash(`vibe-cli:${identity}`, "hex");
}

/** Revision of the local Vibe login the credential represents; a changed value restarts the subprocess. */
export function vibeCliCredentialVersion(apiKey: string): string {
	return vibeCliAccountKey(apiKey);
}
