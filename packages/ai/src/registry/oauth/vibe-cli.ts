/**
 * `/login vibe-cli`: adopts the Mistral Vibe CLI's existing local sign-in.
 * `vibe-acp` reads its own `~/.vibe` account, so the omp credential only marks
 * that the provider was signed in; the CLI rotates its tokens itself.
 */
import * as AIError from "../../error";
import { probeVibeAcpAuth, type VibeAcpAuthStatus } from "../../providers/vibe-cli/acp";
import { VIBE_CLI_CREDENTIAL_MARKER } from "../../providers/vibe-cli/auth";
import { resolveVibeAcpBinary } from "../../providers/vibe-cli/binary";
import type { OAuthController, OAuthCredentials } from "./types";

const PROVIDER = "vibe-cli";
const CREDENTIAL_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function missingLogin(status: VibeAcpAuthStatus): AIError.OAuthError {
	const detail = status.configError ? ` (${status.configError})` : "";
	return new AIError.OAuthError(
		`Mistral Vibe CLI is not signed in${detail}. Run \`vibe --setup\` in a terminal, then run /login vibe-cli again.`,
		{ kind: "configuration", provider: PROVIDER },
	);
}

function credentialFor(): OAuthCredentials {
	return {
		access: VIBE_CLI_CREDENTIAL_MARKER,
		refresh: VIBE_CLI_CREDENTIAL_MARKER,
		expires: Date.now() + CREDENTIAL_TTL_MS,
		accountId: "vibe-cli",
	};
}

/** Reuses the installed Vibe CLI login; refuses when `vibe-acp` is missing or signed out. */
export async function loginVibeCli(ctrl: OAuthController): Promise<OAuthCredentials> {
	if (ctrl.signal?.aborted) throw new AIError.LoginCancelledError("Mistral Vibe CLI sign-in cancelled");
	ctrl.onProgress?.("Checking the Mistral Vibe CLI sign-in...");
	const binary = await resolveVibeAcpBinary();
	const status = await probeVibeAcpAuth(binary, ctrl.signal);
	if (!status.authenticated) throw missingLogin(status);
	return credentialFor();
}

/** Re-checks the local Vibe login and extends omp's marker; the CLI keeps its own tokens fresh. */
export async function refreshVibeCli(_credentials: OAuthCredentials, signal?: AbortSignal): Promise<OAuthCredentials> {
	const binary = await resolveVibeAcpBinary();
	const status = await probeVibeAcpAuth(binary, signal);
	if (!status.authenticated) throw missingLogin(status);
	return credentialFor();
}
