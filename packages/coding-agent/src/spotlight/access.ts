/**
 * Who may call Spotlight, in one place: the auxiliary-model policy gate, clients built on it, and what is known of a
 * session's access without the network. Shaping, `find`, compaction, and `omp spot` all go through these.
 */
import { stencilCloudUrl } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { getAgentDbPath } from "@oh-my-pi/pi-utils";
import { cfgNoSpotlight, cfgOffline } from "../config/auxiliary-model-policy";
import type { Settings } from "../config/settings";
import type { AuthStorage } from "../session/auth-storage";
import { peekStencilAuth, type StencilCredential } from "../stencil/credential";
import { clearSpotlightDenial, SpotlightClient, spotlightAccess } from "./client";
import { cfgSpotlightExperimentEnabled, cfgSpotlightModel, cfgSpotlightTimeoutMs, cfgSpotlightUrl } from "./settings";

/**
 * Whether settings permit Spotlight requests to `url`. Nothing calls Spotlight unless `spotlight.experiment.enabled`;
 * `models.noSpotlight` / `models.offline` forbid it too, except to the default endpoint for a session whose model
 * Stencil itself serves (`sessionProvider` is `stencil`).
 */
export function spotlightAllowed(
	settings: Settings,
	sessionProvider?: string,
	url = cfgSpotlightUrl.get(settings),
): boolean {
	return (
		cfgSpotlightExperimentEnabled.get(settings) &&
		((!cfgNoSpotlight.get(settings) && !cfgOffline.get(settings)) ||
			(url === stencilCloudUrl("/v1/spotlight") && sessionProvider === "stencil"))
	);
}

/** Options for {@link createSpotlightClient}. */
export interface CreateSpotlightClientOptions {
	/** Provider of the session's model, read per request; omitted outside a session. */
	sessionProvider?: () => string | undefined;
	/** The agent session id, read per request; omitted outside a session. */
	sessionId?: () => string | undefined;
	/** Defaults to a {@link StencilCredential} on the stored stencil.so login. */
	credential?: StencilCredential;
	/** Defaults to `spotlight.timeoutMs`. */
	timeoutMs?: number;
}

/**
 * A {@link SpotlightClient} on `settings`' endpoint and model, gated per request by {@link spotlightAllowed}, sharing
 * access verdicts with every omp process through agent.db.
 */
export function createSpotlightClient(settings: Settings, options: CreateSpotlightClientOptions = {}): SpotlightClient {
	const url = cfgSpotlightUrl.get(settings);
	const storage = settings.getStorage();
	return new SpotlightClient({
		url,
		model: cfgSpotlightModel.get(settings),
		timeoutMs: options.timeoutMs ?? cfgSpotlightTimeoutMs.get(settings),
		credential: options.credential,
		allowRequest: () => spotlightAllowed(settings, options.sessionProvider?.(), url),
		sessionId: options.sessionId,
		storage,
		...(storage && { probeLockPath: `${getAgentDbPath(settings.getAgentDir())}.spotlight-access` }),
	});
}

/** Forgets a cached refusal of the session's account: the user asked for Spotlight by name and may have access since. */
export function forgetSpotlightDenial(settings: Settings, authStorage: AuthStorage): void {
	const auth = peekStencilAuth(authStorage);
	if (auth.status !== "present" || !auth.token) return;
	clearSpotlightDenial(cfgSpotlightUrl.get(settings), auth.token, settings.getStorage());
}

/** What is known, without the network, of whether Spotlight serves a session; see {@link spotlightSessionAccess}. */
export type SpotlightSessionAccess = "granted" | "unknown" | "unavailable";

/**
 * What is known, without hitting the network, of whether Spotlight serves this session at `url` (defaults to
 * `spotlight.url`):
 * - `unavailable`: {@link spotlightAllowed} forbids it, no Stencil credential exists (`STENCIL_API_KEY`,
 *   `authStorage`, or Tern), or Cloud refused the account (403 `waitlisted`/`forbidden`, or a 402).
 * - `granted`: permitted, and the account's verdict ({@link spotlightAccess}, shared through agent.db) grants it.
 * - `unknown`: permitted and credentialed, but no verdict for the account stands.
 */
export function spotlightSessionAccess(
	settings: Settings,
	authStorage?: AuthStorage,
	sessionProvider?: string,
	env: Record<string, string | undefined> = process.env,
	url = cfgSpotlightUrl.get(settings),
): SpotlightSessionAccess {
	if (!spotlightAllowed(settings, sessionProvider, url)) return "unavailable";
	const auth = peekStencilAuth(authStorage, env);
	if (auth.status === "missing") return "unavailable";
	if (auth.status === "unknown" || !auth.token) return "unknown";
	const access = spotlightAccess(url, auth.token, settings.getStorage());
	return access === "denied" ? "unavailable" : access;
}
